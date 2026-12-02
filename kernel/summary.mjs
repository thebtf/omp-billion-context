import { coveredMessageIds, hasMediaPayload } from 'acp-kernel';
import { maxRecoveryRanges } from './grouped.mjs';

const segmentBytes = 128000;
export const maxSummarySegments = 8;
// Required recovery may carry several standalone answers in one model call, so
// it can offer far more ranges than eight without spending more paid calls. The
// advisory path and its bounded short-batch planner keep their own limit.
const maxCandidates = 4 * maxSummarySegments;
const injected = /^\s*<(?:system[-_](?:reminder|notice|instruction)|developer[-_](?:message|instruction)|environment_context|permissions instructions|turn_aborted|subagent_notification)(?:\s|>)/im;

function eligible(m, covered) {
	if (!m || !m.text || typeof m.text !== 'string' || covered.has(m.id) || hasMediaPayload(m)) return false;
	if (m.rawAnthropicBlock || m.rawOpenaiContent || m.rawOpenaiContentParts || m.encrypted_content || m.summaryOfBlockId || m.id.startsWith('acp_summary_')) return false;
	if (injected.test(m.text)) return false;
	return (m.contentType === 'text' && m.role === 'assistant') ||
		(m.contentType === 'tool-call' && m.role === 'assistant') || (m.contentType === 'tool-result' && m.role === 'tool');
}

// A tool exchange is indivisible. A call with no matching result in the allowed range stays on the original route.
function toolExchangeEnd(messages, start, stop) {
	const pending = new Set();
	let i = start;
	while (i <= stop && messages[i].contentType === 'tool-call') {
		const id = messages[i++].toolCallId;
		if (!id || pending.has(id)) return -1;
		pending.add(id);
	}
	while (i <= stop && pending.size && messages[i].contentType === 'tool-result') {
		if (!pending.delete(messages[i++].toolCallId)) return -1;
	}
	return pending.size ? -1 : i - 1;
}

// Preserve a bounded set of exact references from constraints and error reports. This checks identifiers, not semantic equivalence.
export function evidenceRefs(messages, ids) {
	const refs = new Set();
	for (const m of messages) {
		if (!ids.has(m.id) || !['text', 'tool-result'].includes(m.contentType)) continue;
		for (const line of m.text.split('\n')) {
			if (!/(?:\b(?:must(?: not)?|never|only after|failed|error|blocked|verify|do not|exit code)\b|нельзя|не менять|запрещ|ошибк|проверить|\bE_[A-Z0-9_]+\b)/i.test(line)) continue;
			for (const [id] of line.matchAll(/\b(?:[A-Z][A-Z0-9]{1,15}-\d{1,8}|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/g)) {
				if (id.length > 3 && id.length <= 48) refs.add(id);
				if (refs.size === 12) return refs;
			}
		}
	}
	return refs;
}

export function summarySegments(record, messages, config, extended = false) {
	const strongLimit = extended ? maxRecoveryRanges : maxCandidates;
	const state = record.state, refs = state.messageRefs.byRaw;
	const last = state.lastPassIds;
	if (!Array.isArray(last) || last.length !== messages.length || last.some((id, i) => id !== messages[i].id)) return [];
	const covered = coveredMessageIds(state);
	const indexes = new Map(messages.map((m, i) => [refs[m.id], i]));
	const lastUser = messages.findLastIndex(m => m.role === 'user');
	const stop = Math.min(messages.length - config.preserveRecentMessages - 1, lastUser === -1 ? messages.length - 1 : lastUser - 1);
	const intervals = [];
	for (const [first, last] of record.summaryRanges ?? []) {
		const start = indexes.get(first), lastIndex = indexes.get(last);
		if (start === undefined || lastIndex === undefined || start > stop) continue;
		const end = Math.min(stop, lastIndex), previous = intervals.at(-1);
		if (previous && previous.end + 1 === start) previous.end = end;
		else intervals.push({ start, end });
	}
	// Keep standalones and fill spare slots with the largest short fragments.
	// The planner's bitmask can address at most 32 candidates in total.
	const standalone = [], short = [];
	const keep = segment => {
		if (segment.rawChars >= config.compress.minCompressRange) {
			standalone.push(segment);
		} else {
			const i = short.findIndex(s => s.rawChars < segment.rawChars);
			short.splice(i < 0 ? short.length : i, 0, segment);
		}
		short.length = Math.min(short.length, Math.max(0, maxCandidates - standalone.length));
	};
	for (const { start, end } of intervals) {
		let current, bytes = 0;
		const flush = () => {
			if (current && standalone.length < strongLimit) keep(current);
			current = null; bytes = 0;
		};
		for (let i = start; i <= end && standalone.length < strongLimit; i++) {
			const m = messages[i];
			// 0.0.216 (#3953) truncates a fold at the first protected message
			// interior to the range instead of carving it out, because a summary
			// anchored before a question would answer it before it was asked. A
			// range must therefore never span a user turn: end the segment there
			// and let the batch carry each assistant run as its own range. The
			// batch's combined size still has to clear minCompressRange.
			if (m.role === 'user' && m.contentType !== 'tool-result') { flush(); continue; }
			if (!eligible(m, covered) || m.contentType === 'tool-result') { flush(); continue; }
			let to = i;
			if (m.contentType === 'tool-call') {
				to = toolExchangeEnd(messages, i, end);
				if (to < i) { flush(); while (i < end && messages[i + 1].contentType === 'tool-call') i++; continue; }
			}
			const from = i;
			const group = messages.slice(i, to + 1); i = to;
			if (group.some(item => !eligible(item, covered) || !/^m\d+$/.test(refs[item.id])) || group.reduce((n, item) => n + item.text.length, 0) > segmentBytes) { flush(); continue; }
			const line = group.map(item => `${refs[item.id]} ${item.role}${item.toolName ? ` (${item.toolName})` : ''}: ${item.text}\n`).join('');
			const size = Buffer.byteLength(line);
			if (size > segmentBytes) { flush(); continue; }
			if (bytes + size > segmentBytes) flush();
			if (!current) current = { startId: refs[m.id], start: from, content: '', rawChars: 0, ids: new Set() };
			for (const item of group) {
				current.ids.add(item.id);
				current.rawChars += item.text.length;
			}
			current.endId = refs[messages[to].id]; current.end = to; current.content += line; bytes += size;
		}
		flush();
		if (standalone.length === strongLimit) break;
	}
	return [...standalone, ...short].sort((a, b) => a.start - b.start);
}

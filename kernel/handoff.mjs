import { renderMessage } from 'acp-kernel';
import { randomUUID } from 'node:crypto';

const tailLimit = 32 * 1024;
const summaryLimit = 192 * 1024;
const tailCount = 16;
const harnessMessage = /^\s*<(?:system-(?:reminder|notice|instruction)|developer[-_](?:message|instruction)|environment_context|permissions instructions|turn_aborted|subagent_notification)(?:\s|>)/im;

function visible(m) {
	if (!m || (m.role !== 'user' && m.role !== 'assistant') || m.contentType !== 'text' || typeof m.text !== 'string') return false;
	if (m.summaryOfBlockId || String(m.id ?? '').startsWith('acp_summary_')) return false;
	if (m.rawAnthropicBlock || m.encrypted_content || m.thinkingSignature || m.reasoningContent || m.toolCallId || m.originalRole) return false;
	if (m.rawResponsesItem && (m.rawResponsesItem.type !== 'message' || m.rawResponsesItem.role !== m.role)) return false;
	return Boolean(m.text.trim()) && !harnessMessage.test(m.text) && !['[image]', '[redacted_thinking]'].includes(m.text);
}

function boundedTail(source, blocks) {
	const covered = new Set(blocks.filter(b => b && b.active !== false).flatMap(b => Array.isArray(b.effectiveMessageIds) ? b.effectiveMessageIds : []));
	const messages = [];
	let remaining = tailLimit, truncated = false;
	for (let i = source.length - 1; i >= 0; i--) {
		const m = source[i];
		if (!visible(m) || covered.has(m.id)) continue;
		if (messages.length === tailCount || !remaining) { truncated = true; break; }
		let text = m.text;
		const allowance = Math.min(remaining, tailLimit / 4);
		if (text.length > allowance) { text = text.slice(-allowance).replace(/^[\uDC00-\uDFFF]/, ''); truncated = true; }
		remaining -= text.length;
		messages.push({ id: typeof m.id === 'string' ? m.id.slice(0, 256) : '', role: m.role, contentType: 'text', text });
	}
	return { messages: messages.reverse(), truncated };
}

export function prepareHandoff(record, messages, consent) {
	if (consent) {
		const turn = randomUUID();
		record.handoff = { ...boundedTail(messages, record.state.blocks), turn, consent, pending: true };
		return turn;
	}
	if (record.handoff) {
		delete record.handoff.turn;
		record.handoff.stale = true;
	}
}

export function finishHandoff(record, request, consent) {
	const snapshot = record?.handoff;
	if (!consent || !snapshot?.turn || snapshot.turn !== request.handoffTurn || snapshot.consent !== consent) return false;
	const messages = [...snapshot.messages, { id: 'reply', role: 'assistant', contentType: 'text', text: request.text }];
	const tail = boundedTail(messages, record.state.blocks);
	delete snapshot.turn;
	snapshot.messages = tail.messages;
	snapshot.pending = request.pending === true || !visible(messages.at(-1));
	snapshot.truncated ||= tail.truncated || request.truncated === true;
	return true;
}

function legacyTail(record) {
	const source = Array.isArray(record.messages) ? record.messages : [];
	const last = record.metadata?.handoffResponse;
	const confirmed = Number.isSafeInteger(last?.request) && last.request > 0
		&& last.request === record.stats?.requests && Array.isArray(last.messages) && last.messages.length > 0
		&& last.messages.every(m => m?.role === 'assistant' && typeof m.id === 'string' && ['text', 'reasoning', 'tool-call'].includes(m.contentType));
	const reply = confirmed ? last.messages.filter(visible) : [];
	// Already-folded archives use snapshot-local ids. Never prune that projection a second time.
	const tail = boundedTail([...source, ...reply], record.messagesFolded === true ? [] : record.state.blocks);
	return { ...tail, pending: !reply.length || last.messages.some(m => m.contentType === 'tool-call') };
}

export function sessionHandoff(record, legacy = false) {
	const blocks = record?.state?.blocks;
	if (!Array.isArray(blocks)) return null;
	const snapshot = legacy ? legacyTail(record) : record.handoff;
	const tail = legacy ? snapshot : boundedTail(snapshot?.messages ?? [], blocks);
	const summaries = [];
	let remaining = summaryLimit, truncated = Boolean(snapshot?.truncated || tail.truncated);
	for (let i = blocks.length - 1; i >= 0; i--) {
		const b = blocks[i];
		if (!b || b.active === false || typeof b.summary !== 'string' || !b.summary.trim()) continue;
		if (remaining <= 0) { truncated = true; break; }
		const summary = b.summary.slice(0, remaining).replace(/[\uD800-\uDBFF]$/, '');
		truncated ||= summary.length !== b.summary.length;
		const section = '### ' + String(b.blockId ?? b.id ?? 'Block').slice(0, 128) + '\n\n' + summary;
		summaries.push(section);
		remaining -= section.length + 2;
	}
	const kind = tail.messages.length ? 'conversation' : summaries.length ? 'summaries' : 'empty';
	if (kind === 'empty') return { kind, markdown: '', truncated: false, pending: false };
	const pending = kind === 'conversation' && (snapshot?.pending !== false || snapshot.stale === true);
	const parts = ['# billion-context session handoff'];
	if (kind === 'summaries') parts.push('Only saved block summaries are available. Recent messages and the last reply are missing.');
	if (snapshot?.stale) parts.push('A later turn was not recorded. These excerpts end at an earlier point.');
	if (pending) parts.push('The latest outcome is unconfirmed. Check unfinished work before repeating an action.');
	if (truncated) parts.push('Size limit: some earlier messages or parts of the saved text were omitted.');
	if (summaries.length) parts.push('## Saved block summaries', ...summaries.reverse());
	if (tail.messages.length) {
		parts.push('## Recent visible messages');
		for (const m of tail.messages) parts.push('### ' + m.role, renderMessage(m).trimEnd());
	}
	return { kind, markdown: parts.join('\n\n'), truncated, pending };
}

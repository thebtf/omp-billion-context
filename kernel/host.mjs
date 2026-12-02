import { prepareHandoff, finishHandoff } from './handoff.mjs';
import { startPayback, paybackProjection, observePayback, reserveFirstReplay, settleFirstReplay } from './payback.mjs';
import { markFold, observeCache } from './cache.mjs';
import { isDeepStrictEqual } from 'node:util';
import { createCore, createInitialState, defaultConfig, defaultCountTokens, countMessageTokens, coveredMessageIds, prune, createContentStore, createRenderRefsNode, makeIO, runPipeline, parseCompressArgs, COMPRESS_TOOL, COMPRESS_TOOL_OPENAI, COMPRESS_TOOL_RESPONSES, ACP_STATUS_TOOL, ACP_STATUS_TOOL_OPENAI, ACP_STATUS_TOOL_RESPONSES } from 'acp-kernel';
import { openaiToCore, coreToOpenai, responsesToCore, patchResponsesInput, anthropicToCore, coreToAnthropic, ClusterCounter, deriveMessageId } from 'acp-kernel/wire';
import { applyRequestTitle, cleanTitle, taskSegment, wantsModelTitle } from './title.mjs';
import { summarySegments, evidenceRefs, maxSummarySegments } from './summary.mjs';
import { groupRecovery, maxRecoveryRanges } from './grouped.mjs';
import { createStore, updateSavings, foldSavings } from './store.mjs';
import { recordFoldReceipt, bindFoldUses, finalizeFoldUses } from './receipts.mjs';
import { readTool, readTools, offersReads } from './recover.mjs';

const core = createCore();
// CPA handles a genuine context refusal. The worker must not silently shorten untouched messages.
const foldNodes = core.defaultNodes().filter(node => node.name !== 'emergency-truncate' && node.name !== 'render-refs');
const taggedFoldNodes = [...foldNodes, createRenderRefsNode('text-only')];
const advisoryFoldNodes = foldNodes.map(node => node.name !== 'nudge-inject' ? node : {
	...node,
	run(io, ctx) {
		if (!io.state.blocks.some(block => block.active)) return node.run(io, ctx);
		const tokenCount = io.messages.reduce((n, message) => n + ctx.countTokens(message.text ?? ''), 0);
		return node.run(io, { ...ctx, tokenCount });
	},
});
// The recent-message window is this product's behavior, not the library's
// default: 0.0.216 lowered that default from 5 to 3, which silently narrows
// every foldable range the operator sees on upgrade. State it here so a library
// bump cannot change what the plugin protects or what it recommends.
const baseConfig = { ...defaultConfig(200000), neverPreserveRecentTools: [], preserveRecentMessages: 5 };
const formats = {
	openai: { decode: decodeChat, tools: [COMPRESS_TOOL_OPENAI, ACP_STATUS_TOOL_OPENAI] },
	'openai-response': { decode: decodeResponses, tools: [COMPRESS_TOOL_RESPONSES, ACP_STATUS_TOOL_RESPONSES] },
	claude: { decode: anthropicToCore, tools: [COMPRESS_TOOL, ACP_STATUS_TOOL] },
};
const nameOf = tool => tool.function?.name ?? tool.name;
const summaryRejections = new Map([
	['over_limit', 'The generated summary exceeds the compression worker’s length limit.'],
	['no_visible_text', 'No visible summary was returned. No fold was saved.'],
]);
const digestPattern = /^[0-9a-f]{64}$/;
const turnPattern = /^[0-9a-f]{32}$/;
const validTurn = value => typeof value === 'string' && turnPattern.test(value);
const digest = value => typeof value === 'string' && digestPattern.test(value);
const validReplay = saved => saved?.version === 1 && Number.isSafeInteger(saved.count) && saved.count > 0 && digest(saved.digest) && validTurn(saved.revision);

function matchesSummaryPlan(before, after, planned) {
	const additions = after.blocks.slice(before.blocks.length);
	return additions.length === planned.size && additions.every(block => {
		const ids = planned.get(block.startRef + ':' + block.endRef);
		return ids && !block.directBlockIds.length && block.effectiveMessageIds.length === ids.size && block.effectiveMessageIds.every(id => ids.has(id));
	});
}

// summarySegments supplies at most 32 disjoint ranges. Find an affordable
// batch before paying for any of its kernel previews.
function shortProposal(pool, minimum, remaining, verified) {
	if (pool.reduce((n, s) => n + s.rawChars, 0) < minimum) return null;
	const costs = new Float64Array(maxSummarySegments * minimum).fill(Infinity);
	const picks = new Uint32Array(costs.length);
	costs[0] = 0;
	let best, seenChars = 0;
	for (let i = 0; i < pool.length; i++) {
		const segment = pool[i], bit = 1 << i;
		const charge = segment.work * (verified.has(segment) ? 1 : 2);
		for (let count = Math.min(i, (best?.count ?? maxSummarySegments) - 1); count >= 0; count--) {
			const slot = count * minimum;
			for (let raw = count ? 1 : 0, end = count ? seenChars : 0; raw <= end; raw++) {
				const work = costs[slot + raw] + charge;
				if (work > remaining) continue;
				const chars = raw + segment.rawChars;
				if (chars >= minimum) {
					const size = count + 1;
					if (!best || size < best.count || size === best.count && (chars > best.chars || chars === best.chars && work < best.work)) {
						best = { count: size, chars, work, pick: picks[slot + raw] | bit };
					}
				} else if (count + 1 < maxSummarySegments) {
					const next = slot + minimum + chars;
					if (work < costs[next]) {
						costs[next] = work;
						picks[next] = picks[slot + raw] | bit;
					}
				}
			}
		}
		seenChars = Math.min(minimum - 1, seenChars + segment.rawChars);
		// Ranges at the same cost get the same chance to contribute.
		if (best && pool[i + 1]?.work !== segment.work) {
			return { work: best.work, segments: pool.filter((_, n) => best.pick & (1 << n)) };
		}
	}
	return null;
}

// A required recovery plan is a flat, causal order of verified ranges. How
// many ranges share one physical model call is the caller's decision; the
// worker only guarantees that every range it offers can be folded, and that a
// bounded prefix of them can still be used one call each if a grouped request
// turns out not to fit.
function planSummaries(record, messages, config, protectedMessageIds, proactive) {
	const { state } = record;
	const minimum = config.compress.minCompressRange;
	const retainedIds = state.blocks.reduce((n, block) => n + block.effectiveMessageIds.length, 0);
	const candidates = summarySegments(record, messages, config, !proactive).map(segment => ({
		...segment,
		work: messages.length * (segment.end - segment.start + state.blocks.length + 2) + retainedIds,
	}));
	// Required recovery considers both standalone ranges and batches. Keep the
	// ordinary advisory path in conversation order to preserve its fold boundary.
	if (!proactive) candidates.sort((a, b) => a.work - b.work || a.start - b.start);

	// The pinned core scans the history per covered item and clones its state per probe.
	let remaining = 8_000_000;
	// A dry run needs a summary of legal length. This text never leaves the worker.
	const summary = 'x'.repeat(Math.max(1, config.compress.minSummaryLength));
	const fits = (segments, config) => {
		const work = segments.reduce((n, segment) => n + segment.work, 0);
		if (work > remaining) return false;
		remaining -= work;
		const ranges = segments.map(({ startId, endId }) => ({ startRef: startId, endRef: endId, summary }));
		const planned = new Map(segments.map(s => [s.startId + ':' + s.endId, s.ids]));
		const folded = core.applyCompression({ messages, state, config, ranges, protectedMessageIds });
		return !folded.result.errors.length && matchesSummaryPlan(state, folded.state, planned);
	};
	if (proactive) {
		const segment = candidates.find(s => s.rawChars >= minimum && fits([s], config));
		return { segments: segment ? [segment] : [] };
	}

	const structural = { ...config, compress: { ...config.compress, minCompressRange: 0 } };
	const byStart = (a, b) => a.start - b.start;
	const short = candidates.filter(s => s.rawChars < minimum), verified = new Set();
	const propose = () => shortProposal(short, minimum, remaining, verified);
	let proposal = propose(), fallback = [];
	const verifyFallback = nextWork => {
		while (proposal) {
			if (proposal.work > remaining) {
				proposal = propose();
				continue;
			}
			// A standalone may go first only if a rejection would leave the batch affordable.
			if (nextWork <= remaining - proposal.work) return;
			const rejected = proposal.segments.find(segment => {
				if (verified.has(segment)) return false;
				if (!fits([segment], structural)) return true;
				verified.add(segment);
				return false;
			});
			if (rejected) {
				short.splice(short.indexOf(rejected), 1);
				proposal = propose();
				continue;
			}
			const batch = proposal.segments.sort(byStart);
			if (fits(batch, config)) fallback = batch;
			proposal = null;
		}
	};
	const strong = [];
	for (const segment of candidates) {
		if (segment.rawChars < minimum) continue;
		if (!strong.length) verifyFallback(segment.work);
		if (!fits([segment], config)) continue;
		strong.push(segment);
		if (strong.length === maxSummarySegments) break;
	}
	if (!strong.length) {
		verifyFallback(Infinity);
		return { segments: fallback };
	}
	if (strong.length === 1) return { segments: strong };
	// Each singleton already passed. Check the largest affordable batch in wire order.
	let available = remaining;
	const affordable = [];
	for (const segment of strong) {
		if (segment.work > available) break;
		affordable.push(segment);
		available -= segment.work;
	}
	if (affordable.length > 1 && fits(affordable.sort(byStart), config)) {
		if (affordable.length === maxSummarySegments && candidates.length > maxSummarySegments) {
			const grouped = groupRecovery(candidates.filter(s => s.rawChars >= minimum).sort(byStart), messages);
			if (grouped && grouped.segments.reduce((n, s) => n + s.rawChars, 0) > affordable.reduce((n, s) => n + s.rawChars, 0) && fits(grouped.segments, config)) return grouped;
		}
		return { segments: affordable };
	}
	return { segments: [strong.sort(byStart)[0]] };
}

function summaryPartError(text, refs, { minSummaryLength, maxSummaryLength }) {
	if (text.length > maxSummaryLength) return `Summary has ${text.length} characters; limit ${maxSummaryLength}. Shorten it or split the range.`;
	const length = text.trim().length;
	if (length < minSummaryLength) return `Summary too short (${length} chars, min ${minSummaryLength}). The summary must capture the compressed range's key information.`;
	for (const id of refs) {
		if (!new RegExp('\\b' + id + '\\b').test(text)) return 'The summary omitted a concrete identifier from a constraint or error. No fold was saved.';
	}
	return '';
}

function sourceTokens(messages, segments) {
	const covered = new Set();
	for (const segment of segments) for (const id of segment.ids) covered.add(id);
	let tokens = 0;
	for (const message of messages) if (covered.has(message.id)) tokens += countMessageTokens(message);
	return tokens;
}

function renderedSummaryTokens(blocks) {
	const summaries = prune([], { blocks });
	return summaries.length === blocks.length ? summaries.reduce((n, message) => n + countMessageTokens(message), 0) : Infinity;
}

// A fresh auxiliary note has no topic or absorbed blocks. Only its rendered
// text matters here; an anchor is required by the kernel but never persisted.
const previewSummaryTokens = summary => renderedSummaryTokens([{ active: true, blockId: 'preview', effectiveMessageIds: ['preview-anchor'], summary }]);
// All-ASCII text is the least expensive possible string of this JS length.
const minRenderedSummaryTokens = previewSummaryTokens('x'.repeat(baseConfig.compress.minSummaryLength));

function reducesRenderedContext(additions, feedbackTokens) {
	const removed = additions.reduce((n, block) => n + block.compressedTokens, 0);
	return Number.isFinite(removed) && removed > renderedSummaryTokens(additions) + feedbackTokens;
}

function acceptProof(record, proof) {
	if (proof?.version !== 1 || !Number.isSafeInteger(proof.count) || proof.count <= 0 || !digest(proof.full) || !digest(proof.prefix) || !validTurn(proof.turn)) return false;
	const saved = record.replay;
	if (proof.base !== (validReplay(saved) ? saved.revision : '') || proof.turn === proof.base) return false;
	if (!record.state.blocks.some(block => block.active)) return true;
	return validReplay(saved) && proof.count >= saved.count && proof.prefix === saved.digest && (proof.count !== saved.count || proof.full === saved.digest);
}

// 0.6.4 keyed tool pieces by their wire call ID. Restore that namespace only
// when every saved ID matches, after the raw-wire replay proof was checked.
function archivedToolView(messages, previous) {
	if (!previous.length || previous.length > messages.length) return null;
	const counter = new ClusterCounter(), wireIds = new Map(), archived = [];
	for (const [i, message] of messages.entries()) {
		const { role, contentType, text, toolCallId, toolName } = message;
		let id = message.id;
		if (contentType === 'tool-call' || contentType === 'tool-result') {
			id = counter.next(deriveMessageId(role, contentType, text, { toolCallId, toolName: contentType === 'tool-call' ? toolName : undefined }));
		}
		if ((i < previous.length && previous[i] !== id) || wireIds.has(id)) return null;
		wireIds.set(id, message.id);
		archived.push(id === message.id ? message : { ...message, id });
	}
	return { messages: archived, wireIds };
}

const guidance = 'ACP context management: summarize only completed assistant work or tool exchanges. Never include user messages in a range. Call compress with message refs and a faithful summary. Keep decisions, constraints, and unresolved work. Use acp_status to inspect the current ranges. The <acp> tags annotate history internally: never copy them into a visible reply. Continue the original task after compression.';

// EasyInputMessage legalises a missing `type`; the codec normalises it, so the
// slot it emitted holds a copy rather than the caller's own object.
const easyInput = item => item?.type == null && ['user', 'assistant', 'system', 'developer'].includes(item?.role);
const sameSlot = (slot, item) => slot === item || (easyInput(item) && slot?.type === 'message' && slot.role === item.role && slot.content === item.content);

function decodeResponses(body) {
	const view = responsesToCore(body);
	const instruction = item => (item?.type === 'message' || !item?.type) && (item?.role === 'system' || item?.role === 'developer');
	if (!Array.isArray(body.input) || !body.input.some(instruction)) return view;
	// A codec may hoist a LEADING instruction into systemParts (no core message,
	// no layout slot) while a mid-history one stays a positioned message with its
	// own slot. Rebuild the positions from the slots the codec actually emitted:
	// an instruction without a slot keeps its own position. Reasoning omitted
	// by the codec consumes no slot and must not discard the restored prefix.
	const layout = [];
	let slot = 0;
	for (const item of body.input) {
		const next = view.layout[slot];
		if (next && sameSlot(next.original, item)) {
			// Keep the caller's own item: the codec may have normalised its copy
			// (an EasyInputMessage gains `type: "message"`), and patchResponsesInput
			// re-emits slot.original verbatim for an untouched message.
			layout.push(next.original === item ? next : { ...next, original: item });
			slot++;
			continue;
		}
		if (item?.type === 'reasoning' && view.droppedReasoning > 0) continue;
		if (!instruction(item)) return view;
		layout.push({ original: item });
	}
	if (slot !== view.layout.length) return view;
	return { ...view, layout };
}

function originalClaudeToolResults(body, messages) {
	const results = new Map();
	const decoded = messages.filter(message => message.contentType === 'tool-result');
	let index = 0;
	for (const message of body.messages) {
		if (!Array.isArray(message.content)) continue;
		for (const block of message.content) {
			if (block.type !== 'tool_result') continue;
			const original = decoded[index++];
			if (!original || original.toolCallId !== block.tool_use_id) return null;
			results.set(original.id, { block, original });
		}
	}
	return index === decoded.length && results.size === index ? results : null;
}

function encodeClaudeMessages(messages, decoded) {
	return coreToAnthropic(messages.map(message => {
		const entry = decoded.toolResults.get(message.id);
		if (!entry) return message;
		const { block, original } = entry;
		const sameResult = message.role === original.role && message.contentType === original.contentType
			&& message.toolCallId === original.toolCallId && message.text === original.text;
		return { ...message, rawAnthropicBlock: sameResult ? block : undefined };
	}), decoded.cacheControls);
}

function decodeChat(body) {
	const decoded = openaiToCore(body);
	const userContents = new Map();
	let index = 0;
	for (const message of decoded.msgs) {
		if (message.role !== 'user') continue;
		while (body.messages[index]?.role !== 'user' && index < body.messages.length) index++;
		const source = body.messages[index++];
		if (Array.isArray(source?.content)) userContents.set(message.id, source.content);
	}
	return { ...decoded, userContents };
}

function chatHandoffHistory(source, messages) {
	const hasRefusal = m => m.role === 'assistant' && typeof m.refusal === 'string' && m.refusal.trim();
	if (!source.some(hasRefusal)) return messages;
	const visible = messages.filter(m => (m.role === 'user' || m.role === 'assistant') && m.contentType === 'text');
	const history = [];
	let index = 0;
	for (const m of source) {
		if (m.role === 'user') history.push(visible[index++]);
		if (m.role !== 'assistant') continue;
		// Use the codec to distinguish visible text from demoted thinking, but keep
		// the original occurrence ID so an already-folded message stays covered.
		if (m.content && openaiToCore({ messages: [{ role: m.role, content: m.content, reasoning_content: m.reasoning_content }] }).msgs.some(part => part.contentType === 'text')) history.push(visible[index++]);
		if (hasRefusal(m)) history.push({ id: 'refusal-' + history.length, role: 'assistant', contentType: 'text', text: m.refusal });
	}
	return history;
}

function encodeChatMessages(messages, { userContents }) {
	const encoded = coreToOpenai(messages);
	if (!userContents.size) return encoded;
	let index = 0;
	for (const message of messages) {
		if (message.role !== 'user') continue;
		while (encoded[index]?.role !== 'user' && index < encoded.length) index++;
		const item = encoded[index++];
		const original = userContents.get(message.id);
		if (original && item) item.content = original;
	}
	return encoded;
}

function chatPrefix(messages) {
	const first = messages.findIndex(message => message.role !== 'system' && message.role !== 'developer');
	return first < 0 ? messages : messages.slice(0, first);
}

const feedbackText = feedback => 'Context tool result:\n' + feedback;
const replayFeedbackTokens = (request, dedicated) => !dedicated && !request.singleResponse && request.recoveryFeedback
	? defaultCountTokens(feedbackText(request.recoveryFeedback)) : 0;

function encode(format, original, decoded, messages, feedback, tools) {
	const body = { ...original, tools: [...(original.tools ?? []), ...tools] };
	const reminder = feedback ? [{ role: 'user', content: feedbackText(feedback) }] : [];
	if (format === 'openai') {
		body.messages = [...chatPrefix(original.messages), { role: 'system', content: guidance }, ...encodeChatMessages(messages, decoded), ...reminder];
	} else if (format === 'claude') {
		const system = Array.isArray(original.system) ? original.system : original.system ? [{ type: 'text', text: original.system }] : [];
		body.system = [...system, { type: 'text', text: guidance }];
		body.messages = [...encodeClaudeMessages(messages, decoded), ...reminder];
	} else {
		body.instructions = [original.instructions, guidance].filter(Boolean).join('\n\n');
		const input = patchResponsesInput(decoded, messages);
		body.input = reminder.length ? [...(Array.isArray(input) ? input : [{ role: 'user', content: input }]), ...reminder] : input;
	}
	return body;
}

function dedicatedBody(format, original, decoded, projected) {
	if (format === 'openai-response') return { ...original, input: patchResponsesInput(decoded, projected) };
	if (format === 'claude') return { ...original, messages: encodeClaudeMessages(projected, decoded) };
	return { ...original, messages: [...chatPrefix(original.messages), ...encodeChatMessages(projected, decoded)] };
}


export function createHost(directory) {
	const store = createStore(directory);
	const ownsReplay = (record, revision) => validReplay(record?.replay) && record.replay.revision === revision;
	function addRejection(record, reason) {
		const feedback = reason.slice(0, 280);
		record.events = [...record.events.slice(-63), { kind: 'rejected', message: feedback, at: new Date().toISOString() }];
		return feedback;
	}
	async function rejectFold(record, reason) {
		const feedback = addRejection(record, reason);
		// No fold can commit here. Failing to record the reason cannot make the decision uncertain.
		try { await store.put(record); } catch { }
		return { ok: false, feedback };
	}
	async function perform(request) {
		if (request.op === 'dashboard') return store.dashboard(request.target);
		if (request.op === 'configure') {
			const name = ['summaryModel', 'handoffHistory', 'visibilityMarkers'].find(key => Object.hasOwn(request, key));
			return store.configure(name, request[name], request.summaryEffort);
		}
		if (!/^[0-9a-f]{64}$/.test(request.session)) throw new Error('Invalid session ID');
		if (request.op === 'boundary') return store.boundary(request.session);
		if (request.op === 'summaryAttempt') {
			const record = await store.get(request.session);
			if (!ownsReplay(record, request.revision)) return {};
			const at = new Date().toISOString();
			if (request.rejection !== undefined) {
				const reason = summaryRejections.get(request.rejection);
				if (!reason || (request.model ? request.outcome !== 'failed' : request.outcome !== undefined)) throw new Error('Invalid summary attempt');
				addRejection(record, reason);
			}
			if (!request.model && (request.rejection !== undefined || request.foldReceipt)) {
				const added = recordFoldReceipt(record, request.foldReceipt, { outcome: 'not_saved', at });
				if (added || request.rejection !== undefined) await store.put(record);
				return {};
			}
			return store.summaryAttempt(record, request.model, request.outcome, request.foldReceipt, at);
		}
		if (request.op === 'validateSummaryPart') {
			const record = await store.get(request.session);
			if (!ownsReplay(record, request.revision)) throw new Error('The request no longer owns this replay revision');
			const { remainingTokens, pendingParts } = request;
			const parts = request.parts ?? [request];
			if (!Number.isSafeInteger(remainingTokens) || remainingTokens <= 0 || !Number.isInteger(pendingParts) || pendingParts < 0 || !Array.isArray(parts) || !parts.length || parts.length > 16 || parts.length + pendingParts > maxRecoveryRanges) throw new Error('Invalid summary validation input');
			let usedTokens = 0;
			for (const { summary, requiredRefs } of parts) {
				const refs = requiredRefs ?? [];
				if (typeof summary !== 'string' || !Array.isArray(refs) || refs.length > 12 || refs.some(ref => typeof ref !== 'string' || !/^[A-Z][A-Z0-9_-]{3,47}$/.test(ref))) throw new Error('Invalid summary validation input');
				const feedback = summaryPartError(summary, refs, baseConfig.compress);
				if (feedback) return rejectFold(record, feedback);
				usedTokens += previewSummaryTokens(summary);
			}
			if (usedTokens + minRenderedSummaryTokens * pendingParts >= remainingTokens) return rejectFold(record, 'The rendered summaries cannot reduce context in these ranges. No fold was saved.');
			return { ok: true, usedTokens };
		}
		if (request.op === 'deferRead') {
			const record = await store.get(request.session);
			if (!ownsReplay(record, request.revision)) throw new Error('The request no longer owns this replay revision');
			record.replay.deferredRead = 'pending';
			await store.put(record);
			return {};
		}
		if (request.op === 'handoffReply') {
			const record = await store.get(request.session);
			if (finishHandoff(record, request, store.handoffConsent)) await store.put(record);
			return {};
		}
		if (request.op === 'releaseReplay') {
			const record = await store.get(request.session);
			const pending = record?.payback?.firstReplay;
			if (pending?.state === 'reserved' && pending.ticket === request.ticket) {
				record.payback.firstReplay = { state: 'waiting' };
				await store.put(record);
			}
			return {};
		}
		if (request.op === 'cache') {
			const usage = request.usage ?? {};
			const record = request.phase === 'passthrough' ? null : await store.get(request.session);
			if (!record) { await store.recordPassthrough(request.session, usage, request.phase); return {}; }
			observeCache(record, request.phase, usage);
			settleFirstReplay(record, request, usage);
			if (request.phase !== 'auxiliary' && request.completed) observePayback(record, request.projection, usage);
			await store.put(record);
			return {};
		}
		const adapter = Object.hasOwn(formats, request.format) && formats[request.format];
		if (!adapter || !request.body || !['prepare', 'tool', 'overflow'].includes(request.op)) throw new Error('Unsupported kernel operation');
		const record = await store.get(request.session) ?? { id: request.session, title: '', titleSource: 'none', model: request.body.model, protocol: request.format, blocks: 0, tokensSaved: 0, blockList: [], events: [], state: createInitialState() };
		if (store.isReadOnly(record)) {
			if (request.op === 'prepare') return { body: request.body, untrackedReplay: true };
			throw new Error('Unsupported session record version');
		}
		if (request.op === 'prepare' && Object.hasOwn(request, 'proof')) {
			if (Object.hasOwn(request, 'revision') || !acceptProof(record, request.proof)) return { untrackedReplay: true, body: request.body };
		} else if (Object.hasOwn(request, 'proof') || !ownsReplay(record, request.revision)) {
			if (request.op === 'prepare') return { untrackedReplay: true, body: request.body };
			throw new Error('The request no longer owns this replay revision');
		}
		let decoded;
		if (request.op === 'prepare' && request.format === 'openai') {
			// The Chat codec cannot represent every caller message, even when it can decode the request.
			let compatible = false;
			try {
				decoded = adapter.decode(request.body);
				const source = request.body.messages;
				compatible = isDeepStrictEqual(source, [...chatPrefix(source), ...encodeChatMessages(decoded.msgs, decoded)]);
			} catch { }
			if (!compatible) {
				const wasCurrent = record.handoff && !record.handoff.stale;
				const consent = decoded ? store.handoffConsent : null;
				const handoffTurn = prepareHandoff(record, consent ? chatHandoffHistory(request.body.messages, decoded.msgs) : [], consent);
				if (handoffTurn) {
					record.updatedAt = new Date().toISOString();
					applyRequestTitle(record, decoded.msgs);
				}
				if (handoffTurn || wasCurrent) await store.put(record);
				return { body: request.body, untrackedReplay: true, ...(handoffTurn ? { handoffTurn } : {}) };
			}
		} else decoded = adapter.decode(request.body);
		const foldedHistory = record.state.blocks.some(b => b.active);
		const previous = record.state.lastPassIds ?? [];
		const sameIds = foldedHistory && previous.length > 0 && previous.every((id, i) => decoded.msgs[i]?.id === id);
		// A folded record this build did not write may still key tool pieces the
		// 0.6.4 way. Text ids coincide, so an archive that only ever held text
		// matches the native decode too, while the first appended tool call does
		// not. Verify the whole stored prefix in that namespace before the native
		// one is trusted; only a pass this build wrote and still recognises
		// natively skips the check.
		const archive = foldedHistory && !(record.idNamespace === 'native' && sameIds) ? archivedToolView(decoded.msgs, previous) : null;
		const messages = archive?.messages ?? decoded.msgs;
		const immutable = new Map(messages.filter(m => m.role === 'system' || (m.role === 'user' && m.contentType !== 'tool-result')).map(m => [m.id, m]));
		// A user turn can span dozens of tool calls. Keep the entire active turn outside a fold.
		const lastUser = messages.findLastIndex(m => m.role === 'user' && m.contentType !== 'tool-result');
		const activeLength = lastUser < 0 ? messages.length : messages.length - lastUser;
		const config = activeLength > baseConfig.preserveRecentMessages ? { ...baseConfig, preserveRecentMessages: activeLength } : baseConfig;
		const now = new Date().toISOString();
		const { summaryModel: configuredModel, summaryEffort: configuredEffort } = await store.settings();
		const summaryModel = typeof request.summaryModel === 'string' ? request.summaryModel : configuredModel;
		const summaryEffort = typeof request.summaryModel === 'string' ? (request.summaryEffort ?? '') : configuredEffort;
		const dedicated = request.dedicated === true || Boolean(summaryModel);
		const ownTools = adapter.tools.filter(t => !(request.body.tools ?? []).some(existing => nameOf(existing) === nameOf(t)));
		const canAutoFold = ownTools.some(t => nameOf(t) === 'compress');
		// The read tools ride every eligible inline turn, whether or not a fold
		// exists yet, so their schemas stay a stable prefix. They are withheld
		// whenever part of the original is out of reach of this request.
		const offered = ownTools.length > 0 && offersReads({ format: request.format, body: request.body, decoded, dedicated, singleResponse: request.singleResponse === true });
		// A client that already declares one of these names keeps its own tool: the
		// read is filtered per name, exactly as the plugin's own tools are.
		const tools = offered ? [...ownTools, ...readTools(request.format).filter(tool => !(request.body.tools ?? []).some(existing => nameOf(existing) === nameOf(tool)))] : ownTools;
		const protectedInputRefs = () => new Set(Array.from(immutable.keys(), id => record.state.messageRefs.byRaw[id]));
		if (request.op === 'overflow') {
			if (!canAutoFold) return { segments: [] };
			const { segments, groupSizes } = planSummaries(record, messages, config, protectedInputRefs(), request.proactive);
			return {
				segments: segments.map(({ startId, endId, content }) => ({ startId, endId, content })),
				groupSizes,
				maxSummaryLength: config.compress.maxSummaryLength,
				titleSegment: dedicated && wantsModelTitle(record) ? taskSegment(messages, segments) : '',
				requiredRefs: segments.length > 1 ? Object.fromEntries(segments.map(s => [s.startId, [...evidenceRefs(messages.slice(s.start, s.end + 1), s.ids)]])) : undefined,
				sourceTokens: segments.length > 1 ? sourceTokens(messages, segments) - replayFeedbackTokens(request, dedicated) : undefined,
			};
		}
		const tokens = messages.reduce((n, m) => n + defaultCountTokens(m.text ?? ''), 0);
		if (request.op === 'prepare') {
			if (request.format === 'claude') {
				decoded.toolResults = originalClaudeToolResults(request.body, decoded.msgs);
				if (!decoded.toolResults) return { body: request.body, untrackedReplay: true };
			}
			async function untracked(result) {
				if (record.handoff && !record.handoff.stale) {
					prepareHandoff(record, [], null);
					await store.put(record);
				}
				return result;
			}
			if (!tools.length && !dedicated) return untracked({ body: request.body });
			if (foldedHistory) {
				const covered = coveredMessageIds(record.state);
				// An ID or first-message fingerprint can be reused for a branch. Only append-only history can inherit saved folds.
				if ((!sameIds && !archive) || messages.slice(previous.length).some(m => covered.has(m.id)) || messages.some(m => immutable.has(m.id) && covered.has(m.id))) {
					return { body: request.body, untrackedReplay: true };
				}
			}
			if (request.proof) {
				const { version, count, full, prefix, turn } = request.proof;
				const prior = record.replay;
				let deferredRead;
				if (offered && prior?.deferredRead && prior.digest === prefix) {
					if (prior.digest === full) deferredRead = prior.deferredRead;
					else if (count > prior.count && prior.deferredRead === 'pending') deferredRead = 'remind';
				}
				record.replay = { version, count, digest: full, revision: turn, ...(deferredRead ? { deferredRead } : {}) };
			}
			const named = cleanTitle(request.body.metadata?.session_title);
			if (named) { record.title = named; record.titleSource = 'explicit'; }
			else applyRequestTitle(record, messages);
			const turn = runPipeline(dedicated || request.singleResponse ? advisoryFoldNodes : taggedFoldNodes, makeIO(messages, record.state), {
				config, tokenCount: tokens, countTokens: defaultCountTokens, contentStore: createContentStore(),
			});
			record.state = { ...turn.state, lastPassIds: messages.map(m => m.id) };
			const nudge = turn.effects.nudge;
			record.summaryRanges = (nudge?.compressibleRanges ?? []).slice(0, 128).map(r => [r.startRef, r.endRef]);
			// The kernel marks summaries as system for its internal pruning pipeline. On the wire they carry conversation data, not instructions.
			const summaryIds = new Set(turn.state.blocks.map(b => 'acp_summary_' + b.blockId));
			// ACP annotations must not rewrite caller instructions or user-authored text.
			const retained = turn.messages.map(m => immutable.get(m.id) ?? (m.role === 'system' && summaryIds.has(m.id) ? { ...m, role: 'user' } : m));
			const projection = paybackProjection(record, retained);
			const projected = archive ? retained.map(m => {
				const id = archive.wireIds.get(m.id);
				return id && id !== m.id ? { ...m, id } : m;
			}) : retained;
			const firstReplayTicket = reserveFirstReplay(record, projection);
			const tracking = { projection, ...(firstReplayTicket ? { firstReplayTicket } : {}) };
			const handoffTurn = prepareHandoff(record, messages, store.handoffConsent);
			// A record written here names the id namespace it keeps, so the legacy
			// verification is not repeated on every later pass.
			record.idNamespace = archive ? 'legacy' : 'native';
			record.updatedAt = now;
			await store.put(record);
			if (dedicated) {
				const body = turn.state.blocks.some(b => b.active) ? dedicatedBody(request.format, request.body, decoded, projected) : request.body;
				return { body, ...tracking, ...(handoffTurn ? { handoffTurn } : {}), summaryModel, summaryEffort, foldRecommended: canAutoFold && Boolean(nudge?.shouldInject && record.summaryRanges.length) };
			}
			if (request.singleResponse && request.format === 'openai-response') {
				const body = turn.state.blocks.some(b => b.active) ? { ...request.body, input: patchResponsesInput(decoded, projected) } : request.body;
				return { body, ...tracking, ...(handoffTurn ? { handoffTurn } : {}), foldRecommended: canAutoFold && nudge?.shouldInject === true && record.summaryRanges.length > 0 };
			}
			const deferred = offered && record.replay?.deferredRead === 'remind' ? 'A context read was deferred while your client tool ran. If you still need the folded detail, request the read separately.' : '';
			const feedback = [deferred, request.feedback].filter(Boolean).join('\n');
			return { body: encode(request.format, request.body, decoded, projected, feedback, tools), ...tracking, ...(handoffTurn ? { handoffTurn } : {}) };
		}
		const auxiliary = request.auxiliarySummary === true;
		if (auxiliary && !canAutoFold || !dedicated && !tools.some(t => nameOf(t) === request.name)) throw new Error('Tool belongs to the calling client');
		if (request.name === 'acp_status') {
			const report = core.status(record.state, tokens, config);
			return { ok: true, feedback: JSON.stringify(report).slice(0, 6000) };
		}
		if (request.name === 'search_context' || request.name === 'decompress') {
			if (!offered || !tools.some(t => nameOf(t) === request.name)) throw new Error('Context read was not offered');
			return readTool({
				format: request.format, name: request.name, args: request.args,
				body: request.body, record, messages, proof: request.readProof, revision: request.revision,
			});
		}
		const reject = reason => {
			// A rejected operation still spent its calls. The row is written only
			// when the worker supplies its id, and it can never name a block.
			if (request.foldReceipt) recordFoldReceipt(record, request.foldReceipt, { outcome: 'not_saved', at: now });
			return rejectFold(record, reason);
		};
		let parsed = parseCompressArgs(request.args);
		if (parsed.diagnostics.kind === 'content-not-array' && typeof request.args?.content === 'string' && request.args.content.trimStart().startsWith('{')) {
			let entry;
			try { entry = JSON.parse(request.args.content) } catch { /* Preserve the parser's rejection for truncated input. */ }
			if (entry && typeof entry.summary === 'string' && typeof (entry.startId ?? entry.startRef) === 'string' && typeof (entry.endId ?? entry.endRef) === 'string') {
				parsed = parseCompressArgs({ content: [entry] });
			}
		}
		const { ranges, diagnostics } = parsed;
		if (!diagnostics.ok || diagnostics.invalidItems || diagnostics.kind !== 'ok' || !ranges.length) return reject('Invalid range. Use content: [{startId:"m00001", endId:"m00006", summary:"..."}] with refs from this conversation.');
		let planned, protectedMessageIds;
		if (dedicated || auxiliary) {
			const candidates = new Map(summarySegments(record, messages, config, ranges.length > maxSummarySegments).map(s => [s.startId + ':' + s.endId, s.ids]));
			planned = new Map();
			protectedMessageIds = protectedInputRefs();
			for (const r of ranges) {
				const key = r.startRef + ':' + r.endRef;
				const ids = candidates.get(key);
				if (!ids || planned.has(key)) return reject('The proposed fold no longer matches the safe segments for this turn.');
				planned.set(key, ids);
				const feedback = summaryPartError(r.summary, evidenceRefs(messages, ids), config.compress);
				if (feedback) return reject(feedback);
			}
		} else {
			for (const range of ranges) {
				if (range.summary.length > config.compress.maxSummaryLength) return reject(`Summary has ${range.summary.length} characters; limit ${config.compress.maxSummaryLength}. Shorten it or split the range.`);
			}
		}
		const folded = core.applyCompression({ messages, state: structuredClone(record.state), config, ranges, protectedMessageIds });
		if (folded.result.errors.length || !folded.result.blocksCreated) return reject(folded.result.errors[0] ?? 'No eligible messages in this range. Use acp_status for current references.');
		const additions = folded.state.blocks.slice(record.state.blocks.length);
		if (additions.some(b => b.effectiveMessageIds.some(id => immutable.has(id)))) {
			return reject('This range includes user messages. Choose completed assistant work or tool results only. No fold was saved.');
		}
		if (planned && !matchesSummaryPlan(record.state, folded.state, planned)) {
			return reject('The kernel would replace a different set of messages than the summarizer received. No fold was saved.');
		}
		const before = foldSavings(record.state.blocks), after = foldSavings(folded.state.blocks);
		const delta = before.complete && after.complete ? after.coverage.knownTokens - before.coverage.knownTokens : null;
		if (dedicated || auxiliary) {
			if (delta === null || delta <= 0 || !reducesRenderedContext(additions, replayFeedbackTokens(request, dedicated))) return reject('The proposed summary did not reduce the measured context. No fold was saved.');
		}
		const proposedTitle = dedicated && wantsModelTitle(record) ? cleanTitle(request.sessionTitle) : '';
		if (proposedTitle) { record.title = proposedTitle; record.titleSource = 'model'; }
		// The receipt and the blocks it names enter the record as one unit, so a
		// saved row can never survive without the fold it claims to have kept.
		finalizeFoldUses(record, folded.state.blocks);
		startPayback(record, additions, auxiliary);
		if (request.foldReceipt) {
			const kept = additions.filter(block => block && typeof block.blockId === 'string').map(block => block.blockId);
			if (recordFoldReceipt(record, request.foldReceipt, { outcome: 'saved', at: now, blockIds: kept, estimatedTokensSaved: delta })) bindFoldUses(record, request.foldReceipt.id);
		}
		markFold(record);
		record.lastFoldAt = now;
		// Kernel 0.0.101 clones compression state without the preceding replay identity.
		folded.state.lastPassIds ??= record.state.lastPassIds;
		record.state = folded.state;
		updateSavings(record);
		record.updatedAt = now;
		const savings = delta === null ? '' : delta < 0 ? `, ~${-delta} tokens added` : `, ~${delta} tokens saved`;
		const feedback = `Compressed ${ranges.map(r => r.startRef + '–' + r.endRef).join(', ')} → ${folded.result.blocksCreated} block(s)${savings}.`;
		record.events = [...record.events.slice(-63), { kind: 'compressed', message: feedback, at: now }];
		await store.put(record);
		const settings = await store.settings();
		return { ok: true, feedback, ...(settings.visibilityMarkers ? { marker: '[ACP] ' + feedback } : {}) };
	}
	const tails = new Map();
	return function dispatch(request) {
		const id = request.session;
		if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) return perform(request);
		// A caller can lose interest in an IPC result while its durable write is still in flight.
		const work = (tails.get(id) ?? Promise.resolve()).catch(() => { }).then(() => perform(request));
		tails.set(id, work);
		return work.finally(() => { if (tails.get(id) === work) tails.delete(id) });
	};
}

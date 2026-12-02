import { parseBlockIdArg } from 'acp-kernel';
import { searchReplay } from './replay-search.mjs';
import { readFeedback } from './read-result.mjs';

// Two read-only tools over the verified inline replay. A read never folds,
// never rewrites the record and never answers for a client tool of the same
// name. Only the bytes of the current request are readable: the worker uses the
// body Go proved with its replay witness, and binds every row to a block this
// session already owns. No archive of raw calls is kept, so a read that cannot
// be answered from the live history says so instead of promising a restore.

const SEARCH_DESCRIPTION = 'Search the original messages compression folded away, by literal keyword. Rows name the owning block to pass to decompress; a snippet is a window of the original text, not of the summary.';
const DECOMPRESS_DESCRIPTION = 'Restore the original content of one compressed block. The block stays folded. By default one tier is returned: the block\'s own messages, with nested blocks still shown as their summaries. full:true returns every original message of the block.';

const fields = {
	search_context: {
		query: { type: 'string', description: 'Literal keyword query, 1-256 characters' },
		limit: { type: 'number', description: 'Maximum rows (default 5, 1-20)' },
		planAware: { type: 'boolean', description: 'Prefer summary rows matching the current plan; default false' },
	},
	decompress: {
		blockId: { type: 'string', description: 'Compressed block id, e.g. b5' },
		full: { type: 'boolean', description: 'Restore every original message instead of one tier' },
	},
};

const required = { search_context: ['query'], decompress: ['blockId'] };
export const readNames = new Set(Object.keys(fields));

function schema(format, name) {
	const description = name === 'search_context' ? SEARCH_DESCRIPTION : DECOMPRESS_DESCRIPTION;
	const parameters = { type: 'object', properties: fields[name], required: required[name] };
	if (format === 'claude') return { name, description, input_schema: parameters };
	if (format === 'openai') return { type: 'function', function: { name, description, parameters } };
	return { type: 'function', name, description, parameters };
}

export function readTools(format) {
	return [...readNames].map(name => schema(format, name));
}

// A read is only honest when the whole original is still in the request. A
// separate summarizer, a stored Responses stream, an Anthropic request with
// thinking on and a Responses history whose reasoning items were dropped each
// leave part of the original out of reach, so the tools stay unadvertised.
export function offersReads({ format, body, decoded, dedicated, singleResponse }) {
	if (dedicated || singleResponse) return false;
	if (format === 'claude' && ['enabled', 'adaptive'].includes(body?.thinking?.type)) return false;
	if (format === 'openai-response') {
		if ((decoded?.droppedReasoning ?? 0) > 0) return false;
		if (Array.isArray(body?.input) && body.input.some(item => typeof item?.encrypted_content === 'string' && item.encrypted_content !== '')) return false;
	}
	return true;
}

// Every answer, including a refusal, is one JSON object with a status, so a
// model that asked for content it cannot have reads the same shape as one that
// got it. A refusal names what is supported and never repeats a value it was
// given.
const refused = (reason, extra = {}) => ({ status: 'unavailable', reason, ...extra });
const turnedDown = (name, args) => refused('unsupported_argument', { arguments: Object.keys(args).filter(key => !Object.hasOwn(fields[name], key)).sort() });
const invalid = () => refused('invalid_arguments');

const TEXT_PARTS = new Set(['text', 'input_text', 'output_text']);

const textOf = value => typeof value === 'string' ? value : '';
const bodyOf = message => typeof message?.text === 'string' ? message.text : '';
const readable = message => typeof message?.text === 'string' && message.contentType !== 'reasoning';
const positionOf = messages => new Map(messages.map((message, index) => [message.id, index]));
const refOf = (record, message) => {
	const ref = record.state.messageRefs?.byRaw?.[message.id];
	return typeof ref === 'string' ? ref : '';
};

// --- byte-exactness of what the codec gave back -----------------------------

const wireItem = (format, body, index) => {
	if (!Number.isSafeInteger(index) || index < 0) return null;
	const list = format === 'openai-response' ? body?.input : body?.messages;
	return Array.isArray(list) ? list[index] ?? null : null;
};

// Two different questions, and they must not be confused:
//  - visible: the core text is composed only of text parts, so it is genuine
//    visible original text and may be searched and surfaced.
//  - exact: one whole wire payload equals that text byte for byte, so it may
//    be labelled exact. The codecs split a text-part array into one core per
//    part (each one exact) but join several text parts of one tool result with
//    a newline (visible, not exact). A media or document part means bytes were
//    left out of the core text entirely.
function single(value, text) {
	const exact = typeof value === 'string' && value === text;
	return { visible: exact, exact, omitted: false };
}

function fromParts(parts, text) {
	if (!Array.isArray(parts)) return { visible: false, exact: false, omitted: true };
	const texts = parts.filter(part => TEXT_PARTS.has(part?.type) && typeof part.text === 'string').map(part => part.text);
	const exact = texts.includes(text);
	return { visible: exact || (texts.length > 1 && texts.join('\n') === text), exact, omitted: texts.length !== parts.length };
}

// A tool result is bound to its own call by id. Taking the first result in the
// message would answer for a different call of the same turn.
function claudeContent(item, message) {
	if (typeof item?.content === 'string') return single(item.content, message.text);
	if (!Array.isArray(item?.content)) return { visible: false, exact: false, omitted: false };
	const result = item.content.find(block => block?.type === 'tool_result' && block.tool_use_id === message.toolCallId);
	if (result) {
		// An error result is still an original, but its visible text may be a
		// projection the host must not present as content.
		if (result.is_error === true) return { visible: false, exact: false, omitted: false };
		if (typeof result.content === 'string') return single(result.content, message.text);
		return fromParts(result.content, message.text);
	}
	const call = item.content.find(block => block?.type === 'tool_use' && block.id === message.toolCallId);
	if (call) return single(JSON.stringify(call.input ?? {}), message.text);
	return fromParts(item.content, message.text);
}

function chatContent(item, message) {
	const call = Array.isArray(item?.tool_calls) ? item.tool_calls.find(entry => entry?.id === message.toolCallId) : null;
	if (call) return single((call.function?.arguments ?? ''), message.text);
	if (typeof item?.content === 'string') return single(item.content, message.text);
	if (!Array.isArray(item?.content)) return { visible: false, exact: false, omitted: false };
	return fromParts(item.content, message.text);
}

function responsesItem(item, message) {
	if (!item || typeof item !== 'object') return { visible: false, exact: false, omitted: false };
	switch (item.type) {
		case undefined:
		case 'message': return typeof item.content === 'string' ? single(item.content, message.text) : fromParts(item.content, message.text);
		case 'function_call': return single((item.arguments ?? ''), message.text);
		case 'custom_tool_call': return single((item.input ?? ''), message.text);
		case 'function_call_output':
		case 'custom_tool_call_output':
			if (item.status !== undefined && item.status !== 'completed') return { visible: false, exact: false, omitted: false };
			return typeof item.output === 'string' ? single(item.output, message.text) : fromParts(item.output, message.text);
		default: return { visible: false, exact: false, omitted: false };
	}
}

function exactness(format, body, message) {
	const item = wireItem(format, body, message.wireIndex);
	if (!item) return { visible: false, exact: false, omitted: false };
	if (format === 'openai-response') return responsesItem(item, message);
	if (format === 'claude') return claudeContent(item, message);
	return chatContent(item, message);
}

// --- search_context ---------------------------------------------------------

// The corpus is a lazy walk over the blocks this record owns, so a wide ledger
// stops at the search helper's documented caps instead of copying history. A
// folded message this request no longer carries is missing coverage: an
// incomplete corpus is never reported as "no match".
function* searchDocuments(format, body, record, messages, coverage) {
	const at = positionOf(messages);
	for (const block of record.state.blocks ?? []) {
		if (!Array.isArray(block?.effectiveMessageIds)) { coverage.missing = true; continue; }
		for (const id of block.effectiveMessageIds) {
			const index = at.get(id);
			const message = index === undefined ? null : messages[index];
			if (!readable(message)) { coverage.missing = true; continue; }
			const check = exactness(format, body, message);
			// Searchable is about visible text, not about byte identity: a codec
			// that joins two text parts with a newline still carries both parts.
			// A media payload leaves bytes unsearchable, so that is missing
			// coverage and the answer can never be a bare "no match".
			if (check.omitted || !check.visible) coverage.missing = true;
			if (!check.visible) continue;
			coverage.scanned++;
			yield { blockId: block.blockId, ref: refOf(record, message), source: 'original', text: bodyOf(message), role: message.role, kind: message.contentType };
		}
		yield { blockId: block.blockId, ref: block.blockId, source: 'summary', text: textOf(block.summary), kind: 'summary' };
	}
}

function search({ format, body, record, messages, args }) {
	if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 256) return invalid();
	if (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 20)) return invalid();
	if (args.planAware !== undefined && typeof args.planAware !== 'boolean') return invalid();
	if (!(record.state.blocks ?? []).length) return { ...refused('no_blocks'), matches: [], count: 0 };
	const coverage = { missing: false, scanned: 0 };
	const rows = new Map();
	const documents = (function* collect() {
		for (const doc of searchDocuments(format, body, record, messages, coverage)) {
			rows.set(doc.source + ':' + doc.ref, doc);
			yield doc;
		}
	})();
	// A generator keeps the walk lazy; anything it cannot produce marks the
	// corpus incomplete while the helper still ranks the documents it saw.
	// Plan-aware ranking only reorders summary rows against the current plan and
	// never changes which original a hit names.
	const found = searchReplay(documents, args.query, args.limit ?? 5, true, args.planAware === true ? messages : undefined);
	if (!coverage.scanned && !rows.size) return { ...refused('origins_missing'), matches: [], count: 0 };
	const matches = found.matches.map(match => {
		const row = rows.get(match.source + ':' + match.ref);
		return { blockId: match.blockId, ref: match.ref, source: match.source, role: row?.role ?? null, kind: row?.kind ?? null, snippet: match.snippet };
	});
	const status = coverage.missing && found.status !== 'unavailable' ? 'partial' : found.status;
	const truncated = found.truncated === true || status !== found.status;
	return { status, matches, count: matches.length, ...(truncated ? { truncated: true } : {}), ...(status === 'partial' ? { reason: 'coverage_missing' } : {}) };
}

// --- decompress -------------------------------------------------------------

// One tier means the block's own messages, with a nested block still folded
// shown as its summary in place of the messages it covers. Pinned behaviour:
// only an ACTIVE child stays folded; an inactive one no longer replaces
// anything, so its messages are the block's own visible content.
function childBlocks(record, block, full) {
	if (full) return [];
	const blocks = record.state.blocks ?? [];
	return (block.directBlockIds ?? []).map(id => blocks.find(child => child.blockId === id)).filter(child => child?.active);
}

function decompress({ format, body, record, messages, args }) {
	const blockId = typeof args.blockId === 'string' ? parseBlockIdArg(args.blockId) : null;
	if (!blockId) return invalid();
	if (args.full !== undefined && typeof args.full !== 'boolean') return invalid();
	const full = args.full === true;
	const block = (record.state.blocks ?? []).find(candidate => candidate.blockId === blockId);
	if (!block) return refused('unknown_block', { blockId });
	const nested = childBlocks(record, block, full);
	const folded = full ? null : new Set(nested.flatMap(child => child.effectiveMessageIds ?? []));
	const at = positionOf(messages);
	const entries = [];
	let complete = true, omitted = 0, missing = 0;
	for (const id of block.effectiveMessageIds ?? []) {
		if (folded?.has(id)) continue;
		const index = at.get(id);
		const message = index === undefined ? null : messages[index];
		// Thinking and other invisible payloads are never returned. Visible text
		// is returned even when the wire item proves it is not byte-identical
		// (a joined multi-part result, or one with a media part); such a row is
		// marked complete:false and the answer can never be labelled exact.
		if (!message || message.contentType === 'reasoning') { missing++; complete = false; continue; }
		const check = exactness(format, body, message);
		if (!check.visible) { omitted++; complete = false; continue; }
		if (!check.exact || check.omitted) { complete = false; if (check.omitted) omitted++; }
		entries.push({
			blockId, ref: refOf(record, message), role: message.role, kind: message.contentType, text: bodyOf(message),
			...(check.exact && !check.omitted ? {} : { complete: false }),
		});
	}
	const tiers = nested.map(child => ({ blockId: child.blockId, tier: child.tier, topic: textOf(child.topic), summary: textOf(child.summary) }));
	if (!entries.length && !tiers.length) {
		// A distillation block holds no messages of its own. Its summary is not
		// the original, so it comes back as a partial read and never as exact.
		if (missing) return refused('origins_missing', { blockId });
		return { status: 'partial', blockId, entries: [{ blockId, ref: blockId, role: 'system', kind: 'summary', text: textOf(block.summary), complete: false }], reason: 'summary_only' };
	}
	const status = complete && !tiers.length ? 'exact' : 'partial';
	return {
		status, blockId, entries,
		...(tiers.length ? { nested: tiers } : {}),
		...(omitted ? { omitted } : {}),
		...(status === 'partial' ? { reason: tiers.length ? 'nested_folded' : 'opaque_parts' } : {}),
	};
}

// --- authority --------------------------------------------------------------

// A read inherits the pass only when the record owns this revision, Go's
// witness names the digests and count the record saved, and the decoded body is
// exactly the message list that pass wrote down. A caller's body plus a
// revision alone would let an invented history answer for the real one.
function unverified({ record, messages, proof, revision }) {
	if (!record?.replay || record.replay.revision !== revision) return 'stale_revision';
	if (!proof || typeof proof !== 'object' || proof.full !== record.replay.digest || proof.count !== record.replay.count) return 'stale_revision';
	const previous = record.state.lastPassIds;
	if (!Array.isArray(previous) || !messages.length || previous.length !== messages.length) return 'unverified_history';
	return messages.every((message, index) => previous[index] === message.id) ? '' : 'unverified_history';
}

// The per-call byte bound is the helper's; the per-round budget belongs to Go,
// which is the only side that sees every read in a turn.
const feedbackOf = ({ format, revision }, result) =>
	readFeedback({ ...result, ...(result.status === 'unavailable' ? {} : { source: { protocol: format, revision } }) }).feedback;

export function readTool({ format, name, args, body, record, messages, proof, revision }) {
	if (!readNames.has(name)) return null;
	const answer = result => ({ ok: true, feedback: feedbackOf({ format, revision }, result) });
	if (typeof args === 'string') {
		try { args = JSON.parse(args); } catch { return answer(invalid()); }
	}
	if (!args || typeof args !== 'object' || Array.isArray(args)) return answer(invalid());
	if (Object.keys(args).some(key => !Object.hasOwn(fields[name], key))) return answer(turnedDown(name, args));
	const failure = unverified({ record, messages, proof, revision });
	if (failure) return answer(refused(failure));
	return answer(name === 'search_context' ? search({ format, body, record, messages, args }) : decompress({ format, body, record, messages, args }));
}

// A fold receipt is bili's own evidence: one operation owns the summary calls it
// sent. An id is never matched to anything by model, time or a caller trace.
import { maxRecoveryRanges } from './grouped.mjs';

export const maxReceiptCalls = 16;
export const maxFoldReceipts = 32;
const receiptId = /^[a-f0-9]{32}$/;
const iso = value => typeof value === 'string' && Number.isFinite(new Date(value).valueOf()) ? new Date(value).toISOString() : null;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const ids = value => Array.isArray(value)
	? value.filter(id => typeof id === 'string' && id.length > 0 && id.length <= 128).slice(0, maxRecoveryRanges)
	: [];

// A missing number stays missing. A partial input keeps its own lower bound, and
// a known total already covers it, so the two never describe the same call. A
// call that reported nothing stays as an empty entry: it ran, it is not zero.
function call(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	const input = count(value.inputTokens), output = count(value.outputTokens);
	const bound = input === null ? count(value.inputLowerBound) : null;
	const entry = {};
	if (input !== null) entry.inputTokens = input;
	if (output !== null) entry.outputTokens = output;
	if (bound !== null) entry.inputLowerBound = bound;
	return entry;
}

function calls(value) {
	if (!Array.isArray(value) || !value.length || value.length > maxReceiptCalls) return null;
	const result = value.map(call);
	return result.every(Boolean) ? result : null;
}

// A receipt the dashboard cannot tie to an operation is not evidence, so it is
// dropped. An unusable number only becomes unknown and never removes the row.
export function canonicalReceipt(value) {
	if (!value || typeof value !== 'object' || typeof value.id !== 'string' || !receiptId.test(value.id)) return null;
	const entries = calls(value.calls);
	return entries && { id: value.id, calls: entries };
}

// The row is appended once per operation id. A later acknowledgement, refusal
// or retry of the same id neither duplicates it nor moves what it already says.
export function recordFoldReceipt(record, receipt, { outcome, at, blockIds, estimatedTokensSaved } = {}) {
	const valid = canonicalReceipt(receipt);
	if (!valid) return false;
	const list = Array.isArray(record.foldReceipts) ? record.foldReceipts : [];
	if (list.some(item => item?.id === valid.id)) return false;
	const saved = outcome === 'saved';
	const kept = ids(blockIds);
	// A saved row without its blocks cannot be tied to what reached a request:
	// the commit that names them writes it, not a later status report.
	if (saved && !kept.length) return false;
	list.push({
		id: valid.id, at: iso(at) ?? new Date().toISOString(), outcome: saved ? 'saved' : 'not_saved',
		blockIds: saved ? kept : [], calls: valid.calls,
		// A batch that saved nothing cannot have a gross estimate; a saved one
		// keeps the figure the commit measured, never a later reconstruction.
		estimatedTokensSaved: saved ? count(estimatedTokensSaved) : null,
		// A rejected batch can never appear in a request, so its zero is proven.
		// A saved batch proves nothing until a projection actually carries it.
		observedUses: saved ? null : 0,
	});
	record.foldReceipts = list.slice(-maxFoldReceipts);
	return true;
}

// Confirmed uses are requests whose outgoing projection carried this batch's
// block, counted by the payback tracker while it still owns that batch.
export function bindFoldUses(record, id) {
	if (record?.payback && typeof id === 'string' && receiptId.test(id)) record.payback.receiptId = id;
}

function current(record) {
	const id = record?.payback?.receiptId;
	if (typeof id !== 'string' || !Array.isArray(record.foldReceipts)) return null;
	const target = record.foldReceipts.find(item => item?.id === id);
	return target && target.outcome === 'saved' ? target : null;
}

// Written in the same durable step as the request that proved it: a window with
// no tracked request yet proves nothing and leaves the count unknown.
export function syncFoldUses(record) {
	const target = current(record), used = record?.payback?.requests;
	if (target && used > 0) target.observedUses = used;
}

// A new fold takes the tracker over. A block that still rides later requests
// keeps collecting uses the old window cannot count, and requests seen by the
// new tracker are not attributable to the old batch: the number returns to
// unknown instead of standing in for the block's whole life.
export function finalizeFoldUses(record, nextBlocks) {
	const target = current(record);
	if (!target) return;
	syncFoldUses(record);
	const active = new Set((Array.isArray(nextBlocks) ? nextBlocks : []).filter(block => block && block.active !== false).map(block => block.blockId));
	if (Array.isArray(record.payback.ids) && record.payback.ids.some(id => active.has(id))) target.observedUses = null;
}

// Newest first and bounded, so a long history cannot grow the session detail.
// An older record without a field stays unknown rather than becoming a zero.
export function foldReceiptView(record) {
	const list = Array.isArray(record?.foldReceipts) ? record.foldReceipts : [];
	const view = [];
	for (const item of list) {
		if (!item || typeof item.id !== 'string' || !receiptId.test(item.id)) continue;
		const at = iso(item.at);
		const outcome = item.outcome === 'saved' || item.outcome === 'not_saved' ? item.outcome : '';
		const entries = calls(item.calls);
		if (!at || !outcome || !entries) continue;
		const saved = outcome === 'saved';
		view.push({
			id: item.id, at, outcome,
			blockIds: saved ? ids(item.blockIds) : [],
			calls: entries,
			estimatedTokensSaved: saved ? count(item.estimatedTokensSaved) : null,
			observedUses: count(item.observedUses),
		});
	}
	return view.slice(-maxFoldReceipts).reverse();
}

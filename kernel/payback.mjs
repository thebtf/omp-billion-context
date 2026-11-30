import { computeFoldEconomics, decomposeSample, defaultCountTokens } from 'acp-kernel';
import { randomUUID } from 'node:crypto';
import { measuredCachePair } from './cache.mjs';

const valid = value => Number.isSafeInteger(value) && value >= 0;

export function startPayback(record, blocks, auxiliary) {
	const previous = record.payback;
	delete record.payback;
	if (!blocks.length || !blocks.every(b => b.active && typeof b.blockId === 'string' && valid(b.compressedTokens) && typeof b.summary === 'string')) return;
	const ids = blocks.map(b => b.blockId);
	record.payback = {
		ids, removed: blocks.reduce((n, b) => n + b.compressedTokens, 0),
		summary: blocks.reduce((n, b) => n + Math.ceil(b.summary.length / 4), 0),
		firstReplay: { state: 'waiting' },
		prefix: null, previousInput: record.paybackInput ?? null,
		requests: 0, claims: 0, reread: 0, retired: false, auxiliary,
		incomplete: record.paybackInput == null || Boolean(previous && !previous.retired),
	};
}

// A fallback, a divergent branch or a summary missing from the outgoing projection must never advance the verdict.
export function paybackProjection(record, messages) {
	const fold = record.payback;
	if (!fold) return 'base';
	const missing = new Set(fold.ids.map(id => 'acp_summary_' + id));
	let prefix = 0, found = false;
	for (const m of messages) {
		if (missing.delete(m.id)) found = true;
		if (!found && fold.prefix === null) prefix += defaultCountTokens(m.text ?? '');
	}
	if (missing.size) return '';
	fold.prefix ??= prefix;
	return fold.ids.at(-1);
}

// Reserve in the same durable write as prepare. An interrupted delivery must
// never allow a later response to be shown as the first one.
export function reserveFirstReplay(record, projection) {
	const f = record.payback;
	if (!f || f.requests || f.firstReplay?.state !== 'waiting' || projection !== f.ids.at(-1)) return '';
	const ticket = randomUUID();
	f.firstReplay = { state: 'reserved', ticket };
	return ticket;
}

export function settleFirstReplay(record, request, usage) {
	const f = record.payback, receipt = request.firstReplay;
	if (!receipt?.ticket || f?.firstReplay?.state !== 'reserved' || f.firstReplay.ticket !== receipt.ticket || request.phase === 'auxiliary') return;
	if (!request.completed || !request.projection) {
		f.firstReplay = { state: 'waiting' };
		return;
	}
	if (request.projection !== f.ids.at(-1)) return;
	const boundary = receipt.boundary;
	const known = valid(boundary?.unchangedItems) && valid(boundary?.originalItems) && boundary.unchangedItems <= boundary.originalItems;
	f.firstReplay = {
		state: 'observed', readTokens: valid(usage.readTokens) && (usage.readTokens > 0 || measuredCachePair(usage)) ? usage.readTokens : null,
		unchangedItems: known ? boundary.unchangedItems : null, originalItems: known ? boundary.originalItems : null,
		controlsChanged: typeof boundary?.controlsChanged === 'boolean' ? boundary.controlsChanged : null
	};
}

export function observePayback(record, projection, usage) {
	if (!projection) return;
	const known = measuredCachePair(usage);
	const f = record.payback;
	if (f && projection !== f.ids.at(-1)) return;
	if (!f && projection !== 'base') return;
	record.paybackInput = valid(usage.inputTokens) ? usage.inputTokens : null;
	if (!f) return;
	f.requests++;
	if (!known) {
		if (!f.retired) f.incomplete = true;
		f.previousInput = null;
		return;
	}
	const input = usage.inputTokens, cached = usage.readTokens;
	const warm = input > 0 && cached / input >= 0.85;
	if (!f.retired && (f.claims === 0 || !warm)) {
		if (f.previousInput === null || f.prefix === null) f.incomplete = true;
		else f.reread += decomposeSample({ input: f.previousInput }, { input, cached }, [{ firstFoldStartTokens: f.prefix }]).compRepay;
		f.claims++;
	}
	f.retired ||= warm || f.claims >= 4;
	f.previousInput = input;
}

export function paybackView(record) {
	const f = record?.payback;
	if (!f) return null;
	const firstReplay = f.firstReplay?.state === 'observed' || (f.firstReplay?.state === 'waiting' && !f.requests) ? f.firstReplay : null;
	const common = { blocks: f.ids.length, requests: f.requests, auxiliary: f.auxiliary, firstReplay };
	if (f.incomplete || f.claims === 0) return { ...common, status: f.incomplete ? 'unknown' : 'waiting' };
	const { breakevenTurns } = computeFoldEconomics({ S: f.removed, sigma: f.summary, T: f.reread, requestsAfter: f.requests, turnsToNextFold: null });
	// v0.1.217 uses lifetime requestsAfter; the pinned kernel's paidBack field still uses turnsToNextFold.
	const status = breakevenTurns === null ? 'no_gain' : !f.retired ? 'measuring' : f.requests >= breakevenTurns ? 'paid' : 'pending';
	return { ...common, status, rereadTokens: f.reread, breakEvenRequests: breakevenTurns === null ? null : Math.ceil(breakevenTurns) };
}

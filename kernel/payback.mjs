import { computeFoldEconomics, decomposeSample, defaultCountTokens } from 'acp-kernel';

const valid = value => Number.isSafeInteger(value) && value >= 0;
const paired = usage => valid(usage.inputTokens) && valid(usage.readTokens) && usage.readTokens <= usage.inputTokens;

export function startPayback(record, blocks, auxiliary) {
	const previous = record.payback;
	delete record.payback;
	if (!blocks.length || !blocks.every(b => b.active && typeof b.blockId === 'string' && valid(b.compressedTokens) && typeof b.summary === 'string')) return;
	const ids = blocks.map(b => b.blockId);
	record.payback = {
		ids, removed: blocks.reduce((n, b) => n + b.compressedTokens, 0),
		summary: blocks.reduce((n, b) => n + Math.ceil(b.summary.length / 4), 0),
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

export function observePayback(record, projection, usage) {
	if (!projection) return;
	const known = paired(usage);
	const f = record.payback;
	if (f && projection !== f.ids.at(-1)) return;
	if (!f && projection !== 'base') return;
	record.paybackInput = known ? usage.inputTokens : null;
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
	const common = { blocks: f.ids.length, requests: f.requests, auxiliary: f.auxiliary };
	if (f.incomplete || f.claims === 0) return { ...common, status: f.incomplete ? 'unknown' : 'waiting' };
	const { breakevenTurns } = computeFoldEconomics({ S: f.removed, sigma: f.summary, T: f.reread, requestsAfter: f.requests, turnsToNextFold: null });
	// v0.1.217 uses lifetime requestsAfter; the pinned kernel's paidBack field still uses turnsToNextFold.
	const status = breakevenTurns === null ? 'no_gain' : !f.retired ? 'measuring' : f.requests >= breakevenTurns ? 'paid' : 'pending';
	return { ...common, status, rereadTokens: f.reread, breakEvenRequests: breakevenTurns === null ? null : Math.ceil(breakevenTurns) };
}

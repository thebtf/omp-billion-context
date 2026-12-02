const byteLimit = 8192;
const oversized = Symbol('oversized JSON');

// Stop before JSON.stringify copies an arbitrarily large source string. The
// final byte check also accounts for escaping and multibyte characters.
function within(value, budget) {
	let minimum = 0;
	try {
		const text = JSON.stringify(value, (key, item) => {
			minimum += 1 + (typeof item === 'string' ? item.length : 0);
			if (minimum > budget + 1 || (Array.isArray(item) && item.length > budget / 2)) throw oversized;
			return item;
		});
		return Buffer.byteLength(text) <= budget ? text : null;
	} catch (error) {
		if (error !== oversized && !(error instanceof RangeError)) throw error;
		return null;
	}
}

function preview(entry, budget) {
	const out = { truncated: true };
	for (const key of ['source', 'blockId', 'ref', 'role', 'kind']) {
		if (typeof entry?.[key] === 'string' && entry[key].length <= 128) out[key] = entry[key];
	}
	const raw = entry?.text ?? entry?.snippet ?? entry?.preview ?? entry?.content;
	if (typeof raw !== 'string') return within(out, budget);
	const prefix = [];
	let bytes = 0;
	for (const cp of raw) {
		bytes += Buffer.byteLength(cp);
		if (bytes > budget) break;
		prefix.push(cp);
	}
	let lo = 0, hi = prefix.length;
	while (lo < hi) {
		const n = Math.ceil((lo + hi) / 2);
		if (within({ ...out, preview: prefix.slice(0, n).join('') }, budget)) lo = n;
		else hi = n - 1;
	}
	return within({ ...out, preview: prefix.slice(0, lo).join('') }, budget);
}

export function readFeedback(result) {
	const exact = within(result, byteLimit);
	if (exact !== null) return { ok: true, feedback: exact };
	const meta = { status: 'partial', truncated: true };
	if (typeof result.blockId === 'string' && result.blockId.length <= 128) meta.blockId = result.blockId;
	if (result.source != null && within(result.source, 256) !== null) meta.source = result.source;
	const field = Array.isArray(result.entries) ? 'entries' : Array.isArray(result.matches) ? 'matches' : null;
	if (!field) return { ok: true, feedback: JSON.stringify(meta) };
	const start = JSON.stringify(meta).slice(0, -1) + `,"${field}":[`;
	let room = byteLimit - Buffer.byteLength(start) - 2;
	const rows = [];
	for (const entry of result[field]) {
		if (rows.length) room--;
		if (room < 2) break;
		const encoded = within(entry, room);
		if (encoded === null) {
			const cut = preview(entry, room);
			if (cut !== null) rows.push(cut);
			break;
		}
		rows.push(encoded);
		room -= Buffer.byteLength(encoded);
	}
	return { ok: true, feedback: start + rows.join(',') + ']}' };
}

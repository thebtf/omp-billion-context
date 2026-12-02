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
	const raw = entry?.text ?? entry?.snippet ?? entry?.preview ?? entry?.content ?? entry?.summary;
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
	const fields = ['entries', 'matches', 'nested'].filter(key => Array.isArray(result[key]));
	const out = { ...meta, ...Object.fromEntries(fields.map(key => [key, []])) };
	let room = byteLimit - Buffer.byteLength(JSON.stringify(out));
	let pending = fields.filter(key => result[key].length).length;
	for (const key of fields) {
		if (!result[key].length) continue;
		let share = Math.floor(room / pending--);
		for (const entry of result[key]) {
			const comma = out[key].length ? 1 : 0;
			const available = share - comma;
			if (available < 2) break;
			const whole = within(entry, available);
			const encoded = whole ?? preview(entry, available);
			if (encoded === null) break;
			out[key].push(JSON.parse(encoded));
			const used = Buffer.byteLength(encoded) + comma;
			room -= used;
			share -= used;
			if (whole === null) break;
		}
	}
	return { ok: true, feedback: JSON.stringify(out) };
}

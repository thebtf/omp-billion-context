const valid = n => Number.isSafeInteger(n) && n >= 0;
const empty = () => ({ requests: 0, reported: 0, reads: 0, writes: 0, written: 0, pairedInput: 0, pairedRead: 0, pairs: 0 });

function add(total, sample) {
	total.requests++;
	if (valid(sample.readTokens)) { total.reported++; total.reads += sample.readTokens; }
	if (valid(sample.writeTokens)) { total.writes++; total.written += sample.writeTokens; }
	if (valid(sample.readTokens) && valid(sample.inputTokens) && sample.readTokens <= sample.inputTokens) {
		total.pairs++; total.pairedRead += sample.readTokens; total.pairedInput += sample.inputTokens;
	}
}

export function observeCache(record, phase, sample) {
	const stats = record.cacheStats ??= { total: empty(), before: empty(), after: empty() };
	add(stats.total, sample);
	const lane = phase === 'auxiliary' ? 'auxiliary' : 'chat';
	add(stats[lane] ??= empty(), sample);
	if (phase === 'after_fold') add(stats.after, sample);
	if (phase !== 'auxiliary') stats.last = sample;
}

export function markFold(record) {
	if (record.cacheStats?.last) {
		add(record.cacheStats.before, record.cacheStats.last);
		record.cacheStats.last = null;
	}
}

function display(s) {
	return { requests: s.requests, reported: s.reported, writeReported: s.writes, readTokens: s.reported ? s.reads : null, writeTokens: s.writes ? s.written : null, inputTokens: s.pairs ? s.pairedInput : null, ratio: s.pairedInput ? s.pairedRead / s.pairedInput : null };
}

export function cacheView(records) {
	const merged = { total: empty(), before: empty(), after: empty(), chat: empty(), auxiliary: empty() };
	for (const s of records) {
		if (!s) continue;
		for (const part of Object.keys(merged)) {
			for (const key of Object.keys(merged[part])) merged[part][key] += s[part]?.[key] ?? 0;
		}
	}
	return {
		...display(merged.total),
		chat: merged.chat.requests ? display(merged.chat) : null,
		auxiliary: merged.auxiliary.requests ? display(merged.auxiliary) : null,
		beforeFold: merged.before.requests ? display(merged.before) : null, afterFold: merged.after.requests ? display(merged.after) : null
	};
}

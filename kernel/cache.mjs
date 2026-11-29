const valid = n => Number.isSafeInteger(n) && n >= 0;
const empty = () => ({ requests: 0, reported: 0, reads: 0, writes: 0, written: 0, pairedInput: 0, pairedRead: 0, pairs: 0 });

// Keep large exact totals decimal on disk and in JSON instead of rounding at 2^53.
function addTokens(a = 0, b = 0) {
	if (typeof a === 'number' && typeof b === 'number' && Number.isSafeInteger(a + b)) return a + b;
	return String(BigInt(a) + BigInt(b));
}

export function measuredCachePair(sample) {
	return valid(sample.readTokens) && valid(sample.missTokens) && valid(sample.inputTokens) && sample.readTokens <= sample.inputTokens && sample.missTokens === sample.inputTokens - sample.readTokens;
}

function add(total, sample) {
	total.requests++;
	const measured = measuredCachePair(sample);
	if (measured) {
		total.measuredCalls = (total.measuredCalls ?? 0) + 1;
		total.hitTokens = addTokens(total.hitTokens, sample.readTokens);
		total.missTokens = addTokens(total.missTokens, sample.missTokens);
	} else if (valid(sample.inputTokens)) {
		total.unclassifiedCalls = (total.unclassifiedCalls ?? 0) + 1;
		total.unclassifiedTokens = addTokens(total.unclassifiedTokens, sample.inputTokens);
	} else if (sample.inputTokens == null && valid(sample.readTokens) && sample.readTokens > 0 && sample.missTokens == null) {
		total.partialHitCalls = (total.partialHitCalls ?? 0) + 1;
		total.partialHitTokens = addTokens(total.partialHitTokens, sample.readTokens);
	}
	if (valid(sample.readTokens)) { total.reported++; total.reads += sample.readTokens; }
	if (valid(sample.writeTokens)) { total.writes++; total.written += sample.writeTokens; }
	if (measured) {
		total.pairs++; total.pairedRead += sample.readTokens; total.pairedInput += sample.inputTokens;
	}
}

const tokenFields = ['hitTokens', 'missTokens', 'partialHitTokens', 'unclassifiedTokens'];
const callFields = ['measuredCalls', 'unclassifiedCalls', 'partialHitCalls'];
const storedTokens = v => valid(v) || (typeof v === 'string' && /^(?:0|[1-9]\d{0,31})$/.test(v));

export function validPassthrough(stats) {
	if (!stats?.total || !stats.before || !stats.after) return false;
	return ['total', 'before', 'after', 'chat', 'auxiliary'].every(name => {
		const b = stats[name];
		if (!b) return b === undefined;
		if (!Object.keys(empty()).every(k => Number.isInteger(b[k]) && b[k] >= 0) || !valid(b.requests)) return false;
		if (!callFields.every(k => b[k] === undefined || valid(b[k]))) return false;
		if (!tokenFields.every(k => b[k] === undefined || storedTokens(b[k]))) return false;
		return (b.measuredCalls ?? 0) + (b.unclassifiedCalls ?? 0) + (b.partialHitCalls ?? 0) <= b.requests &&
			(!b.measuredCalls || (storedTokens(b.hitTokens) && storedTokens(b.missTokens))) &&
			(!b.partialHitCalls || storedTokens(b.partialHitTokens)) && (!b.unclassifiedCalls || storedTokens(b.unclassifiedTokens));
	});
}

export function observeCache(record, phase, sample) {
	const stats = record.cacheStats ??= { total: empty(), before: empty(), after: empty() };
	add(stats.total, sample);
	const lane = phase === 'auxiliary' ? 'auxiliary' : 'chat';
	add(stats[lane] ??= empty(), sample);
	if (phase === 'after_fold') add(stats.after, sample);
	if (phase !== 'auxiliary' && phase !== 'passthrough') stats.last = sample;
}

export function markFold(record) {
	if (record.cacheStats?.last) {
		add(record.cacheStats.before, record.cacheStats.last);
		record.cacheStats.last = null;
	}
}

function display(s) {
	const exact = {
		measuredCalls: s.measuredCalls, unknownCalls: s.requests - s.measuredCalls,
		partialHitCalls: s.partialHitCalls, partialHitTokens: s.partialHitCalls ? s.partialHitTokens : null,
		hitTokens: s.measuredCalls ? s.hitTokens : null, missTokens: s.measuredCalls ? s.missTokens : null,
		unclassifiedInputTokens: s.unclassifiedCalls ? s.unclassifiedTokens : null, unknownInputCalls: s.requests - s.measuredCalls - s.unclassifiedCalls
	};
	return { exact, requests: s.requests, reported: s.reported, writeReported: s.writes, readTokens: s.reported ? s.reads : null, writeTokens: s.writes ? s.written : null, inputTokens: s.pairs ? s.pairedInput : null, ratio: s.pairedInput ? s.pairedRead / s.pairedInput : null };
}

export function cacheView(records) {
	const merged = { total: empty(), before: empty(), after: empty(), chat: empty(), auxiliary: empty() };
	const parts = Object.keys(merged);
	const legacyFields = Object.keys(empty());
	for (const part of parts) Object.assign(merged[part], { measuredCalls: 0, unclassifiedCalls: 0, partialHitCalls: 0, partialHitTokens: 0, hitTokens: 0, missTokens: 0, unclassifiedTokens: 0 });
	for (const s of records) {
		if (!s) continue;
		for (const part of parts) {
			const bucket = s[part];
			if (!bucket) continue;
			for (const key of legacyFields) merged[part][key] += bucket[key] ?? 0;
			for (const key of ['measuredCalls', 'unclassifiedCalls', 'partialHitCalls']) merged[part][key] += bucket[key] ?? 0;
			for (const key of ['hitTokens', 'missTokens', 'unclassifiedTokens', 'partialHitTokens']) merged[part][key] = addTokens(merged[part][key], bucket[key] ?? 0);
		}
	}
	return {
		...display(merged.total),
		unavailableRecords: records.filter(record => record === null).length,
		chat: merged.chat.requests ? display(merged.chat) : null,
		auxiliary: merged.auxiliary.requests ? display(merged.auxiliary) : null,
		beforeFold: merged.before.requests ? display(merged.before) : null, afterFold: merged.after.requests ? display(merged.after) : null
	};
}

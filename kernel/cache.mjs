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

function add(total, sample, currentMethod = true) {
	const measured = measuredCachePair(sample);
	// Keep the historical baseline before the old numeric counters first lose precision.
	// Their on-disk type stays unchanged so an older worker can still append to them.
	if (measured && !valid(total.pairedInput + sample.inputTokens)) {
		const oldPairs = total.pairs - (total.measuredCalls ?? 0);
		if (oldPairs > 0 && total.historicalBase?.pairedCalls !== oldPairs) total.historicalBase = historicalPair(total);
	}
	total.requests++;
	if (measured) {
		total.measuredCalls = (total.measuredCalls ?? 0) + 1;
		total.hitTokens = addTokens(total.hitTokens, sample.readTokens);
		total.missTokens = addTokens(total.missTokens, sample.missTokens);
	} else if (currentMethod) {
		if (valid(sample.inputTokens)) {
			total.unclassifiedCalls = (total.unclassifiedCalls ?? 0) + 1;
			total.unclassifiedTokens = addTokens(total.unclassifiedTokens, sample.inputTokens);
		} else if (sample.inputTokens == null && valid(sample.readTokens) && sample.readTokens > 0 && sample.missTokens == null) {
			total.partialHitCalls = (total.partialHitCalls ?? 0) + 1;
			total.partialHitTokens = addTokens(total.partialHitTokens, sample.readTokens);
		} else {
			total.noUsageCalls = (total.noUsageCalls ?? 0) + 1;
		}
	}
	if (valid(sample.readTokens)) { total.reported++; total.reads += sample.readTokens; }
	if (valid(sample.writeTokens)) { total.writes++; total.written += sample.writeTokens; }
	if (measured) {
		total.pairs++; total.pairedRead += sample.readTokens; total.pairedInput += sample.inputTokens;
	}
}

const tokenFields = ['hitTokens', 'missTokens', 'partialHitTokens', 'unclassifiedTokens'];
const callFields = ['measuredCalls', 'unclassifiedCalls', 'partialHitCalls', 'noUsageCalls'];
const identifiedCalls = bucket => callFields.reduce((sum, key) => sum + (bucket[key] ?? 0), 0);
const storedTokens = v => valid(v) || (typeof v === 'string' && /^(?:0|[1-9]\d{0,31})$/.test(v));

export function validPassthrough(stats) {
	if (!stats?.total || !stats.before || !stats.after) return false;
	return ['total', 'before', 'after', 'chat', 'auxiliary'].every(name => {
		const b = stats[name];
		if (!b) return b === undefined;
		if (!Object.keys(empty()).every(k => Number.isInteger(b[k]) && b[k] >= 0) || !valid(b.requests)) return false;
		if (!callFields.every(k => b[k] === undefined || valid(b[k]))) return false;
		if (!tokenFields.every(k => b[k] === undefined || storedTokens(b[k]))) return false;
		return identifiedCalls(b) <= b.requests &&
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
	if (phase !== 'auxiliary' && phase !== 'passthrough') stats.last = { ...sample, currentMethod: true };
}

export function markFold(record) {
	if (record.cacheStats?.last) {
		const last = record.cacheStats.last;
		// An unversioned pending sample may have been recorded before the upgrade.
		add(record.cacheStats.before, last, last.currentMethod === true);
		record.cacheStats.last = null;
	}
}

// Since 0.5.4 only confirmed pairs increment both generations of paired counters.
// Subtract inside each stored bucket, before unrelated sessions can mask an invalid residual.
function historicalPair(b) {
	if (!valid(b.requests) || !valid(b.pairs) || !callFields.every(k => b[k] === undefined || valid(b[k]))) return null;
	const measured = b.measuredCalls ?? 0;
	const pairedCalls = b.pairs - measured;
	if (!valid(pairedCalls) || !pairedCalls || pairedCalls > b.requests - identifiedCalls(b)) return null;
	const base = b.historicalBase?.pairedCalls === pairedCalls ? b.historicalBase : null;
	function residual(all, modern, saved) {
		if (!valid(all)) return Number.isInteger(all) && all > Number.MAX_SAFE_INTEGER && storedTokens(saved) ? saved : null;
		if (modern === null || modern > BigInt(all)) return null;
		return Number(BigInt(all) - modern);
	}
	const hit = !measured ? 0n : storedTokens(b.hitTokens) ? BigInt(b.hitTokens) : null;
	const miss = !measured ? 0n : storedTokens(b.missTokens) ? BigInt(b.missTokens) : null;
	const inputTokens = residual(b.pairedInput, hit !== null && miss !== null ? hit + miss : null, base?.inputTokens);
	const readTokens = residual(b.pairedRead, hit, base?.readTokens);
	if (inputTokens !== null && readTokens !== null && BigInt(readTokens) > BigInt(inputTokens)) return { pairedCalls, inputTokens: null, readTokens: null };
	return { pairedCalls, inputTokens, readTokens };
}

function mergeHistory(total, part) {
	if (!part) return total;
	if (!total) return { ...part };
	total.pairedCalls += part.pairedCalls;
	for (const k of ['inputTokens', 'readTokens']) {
		total[k] = total[k] === null || part[k] === null ? null : addTokens(total[k], part[k]);
	}
	return total;
}

function display(s) {
	const unknownCalls = s.unclassifiedCalls + s.partialHitCalls + s.noUsageCalls;
	const observedCalls = s.measuredCalls + unknownCalls;
	const exact = {
		observedCalls, measuredCalls: s.measuredCalls, unknownCalls,
		partialHitCalls: s.partialHitCalls, partialHitTokens: s.partialHitCalls ? s.partialHitTokens : null,
		hitTokens: s.measuredCalls ? s.hitTokens : null, missTokens: s.measuredCalls ? s.missTokens : null,
		unclassifiedInputTokens: s.unclassifiedCalls ? s.unclassifiedTokens : null, unknownInputCalls: s.partialHitCalls + s.noUsageCalls
	};
	return {
		exact, historical: s.historical, unattributedCalls: s.requests - observedCalls - (s.historical?.pairedCalls ?? 0),
		requests: s.requests, reported: s.reported, writeReported: s.writes,
		readTokens: s.reported ? s.reads : null, writeTokens: s.writes ? s.written : null,
		inputTokens: s.pairs ? s.pairedInput : null, ratio: s.pairedInput ? s.pairedRead / s.pairedInput : null
	};
}

export function cacheView(records, passthrough = []) {
	const merged = { total: empty(), before: empty(), after: empty(), chat: empty(), auxiliary: empty() };
	const parts = Object.keys(merged);
	const legacyFields = Object.keys(empty());
	for (const part of parts) Object.assign(merged[part], { historical: null, measuredCalls: 0, unclassifiedCalls: 0, partialHitCalls: 0, noUsageCalls: 0, partialHitTokens: 0, hitTokens: 0, missTokens: 0, unclassifiedTokens: 0 });
	let unavailableRecords = 0;
	function merge(s, modernOnly) {
		if (!s) {
			if (s === null) unavailableRecords++;
			return;
		}
		for (const part of parts) {
			const bucket = s[part];
			if (!bucket) continue;
			for (const key of legacyFields) merged[part][key] += bucket[key] ?? 0;
			for (const key of callFields) merged[part][key] += bucket[key] ?? 0;
			if (modernOnly) {
				// Passthrough telemetry files first shipped in 0.5.4, including calls with no usage.
				merged[part].noUsageCalls += bucket.requests - identifiedCalls(bucket);
			} else {
				merged[part].historical = mergeHistory(merged[part].historical, historicalPair(bucket));
			}
			for (const key of tokenFields) merged[part][key] = addTokens(merged[part][key], bucket[key] ?? 0);
		}
	}
	for (const record of records) merge(record, false);
	for (const record of passthrough) merge(record, true);
	return {
		...display(merged.total),
		unavailableRecords,
		chat: merged.chat.requests ? display(merged.chat) : null,
		auxiliary: merged.auxiliary.requests ? display(merged.auxiliary) : null,
		beforeFold: merged.before.requests ? display(merged.before) : null, afterFold: merged.after.requests ? display(merged.after) : null
	};
}

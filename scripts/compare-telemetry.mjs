#!/usr/bin/env node
// Offline comparison of two saved execution-telemetry snapshots.
//
//   node scripts/compare-telemetry.mjs BEFORE.json AFTER.json
//
// The input is the JSON the telemetry panel exports, or the authenticated
// webui-data?target=/telemetry answer. Nothing here opens a socket, starts the
// worker or reads a conversation: the two documents are all the evidence.
//
// The documented envelope is validated exactly. A window that does not hold
// the contiguous run of executions ending at `finished` is refused instead of
// being analysed as if it were whole.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const DECIMAL = /^(?:0|[1-9][0-9]*)$/;
const GENERATION = /^[0-9a-f]{32}$/;
// The same grammar the panel's readTelemetry uses, and what the producer
// writes: a UTC instant. A start in another offset is a different document.
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
// The release is the semantic version from VERSION with optional build
// metadata, the grammar the collector stores. An empty string is a build where
// pluginVersion was not injected; it is labelled, not guessed at. Anything else
// could carry a path or a model name into the report, so it is refused.
const RELEASE = /^(?:[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]{1,32})?(?:\+[0-9A-Za-z.-]{1,32})?)?$/;
const RECENT_LIMIT = 128;

const FOLD_TRIGGERS = ['advisory', 'required', 'inline'];
const FOLD_RESULTS = ['saved', 'rejected', 'empty', 'uncertain'];
const FOLD_KEYS = new Set(FOLD_TRIGGERS.flatMap(trigger => FOLD_RESULTS.map(result => trigger + '_' + result)));
const OUTCOMES = ['ok', 'timeout', 'canceled', 'busy', 'storage_error', 'provider_error', 'compression_error', 'unsupported', 'other_error'];
const DECISIONS = ['not_recommended', 'private_tools', 'protected', 'passthrough', 'replay_changed', 'advisory', 'required', 'inline', 'storage_degraded', 'storage_refused', 'managed', 'unobserved'];
const PROTOCOLS = ['chat', 'messages', 'responses'];

export class Refused extends Error { }
export class NotComparable extends Error { }

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function whole(value, field) {
	if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
	// The panel export carries int64 readings that do not fit a JS number as
	// decimal strings; a number that lost precision is not safe to compare.
	if (typeof value === 'string' && DECIMAL.test(value)) return BigInt(value);
	throw new Refused(`${field} is not a non-negative whole number`);
}

function text(value, field) {
	if (typeof value !== 'string') throw new Refused(`${field} is not a string`);
	return value;
}

function classify(value, allowed) {
	return allowed.includes(value) ? value : 'unknown';
}

function readRow(raw, expectedSeq, field) {
	if (!object(raw)) throw new Refused(`${field} is not an object`);
	const seq = whole(raw.seq, `${field}.seq`);
	if (seq !== expectedSeq) throw new Refused(`${field}.seq does not continue the contiguous window`);
	// A reading the producer did not report travels as null from the panel
	// export. It is kept out of the sums and counted in the coverage instead of
	// being read as a zero.
	const optional = (value, name) => (value === null || value === undefined ? null : whole(value, `${field}.${name}`));
	const known = (value, name) => whole(value, `${field}.${name}`);
	const outcome = classify(text(raw.outcome, `${field}.outcome`), OUTCOMES);
	const decision = classify(raw.decision, DECISIONS);
	const elapsed = optional(raw.elapsed_ms, 'elapsed_ms');
	const worker = optional(raw.worker_ms, 'worker_ms');
	const model = optional(raw.model_ms, 'model_ms');
	const main = optional(raw.main_calls, 'main_calls');
	const summary = optional(raw.summary_calls, 'summary_calls');

	if (!object(raw.folds)) throw new Refused(`${field}.folds is not an object`);
	const folds = new Map();
	for (const [key, value] of Object.entries(raw.folds)) {
		if (!FOLD_KEYS.has(key)) throw new Refused(`${field}.folds has a key outside the fixed vocabulary`);
		folds.set(key, known(value, `folds[${key}]`));
	}

	if (!object(raw.cache)) throw new Refused(`${field}.cache is not an object`);
	const cacheRaw = [raw.cache.measured_calls, raw.cache.hit_tokens, raw.cache.miss_tokens];
	// The panel export writes null for a reading the producer did not report. An
	// all-null triple is an unmeasured call, which is not the same as a measured
	// zero; a partly null one would invent the half it kept.
	const cacheNull = cacheRaw.filter(value => value === null || value === undefined).length;
	if (cacheNull !== 0 && cacheNull !== 3) throw new Refused(`${field}.cache reports only part of a measured pair`);
	const cache = cacheNull === 3
		? { measured: 0n, hit: 0n, miss: 0n }
		: {
			measured: whole(raw.cache.measured_calls, `${field}.cache.measured_calls`),
			hit: whole(raw.cache.hit_tokens, `${field}.cache.hit_tokens`),
			miss: whole(raw.cache.miss_tokens, `${field}.cache.miss_tokens`),
		};
	// usage() only adds tokens after it counts a measured pair, so tokens
	// without a pair are a contradiction, not a zero reading.
	if (cache.measured === 0n && (cache.hit !== 0n || cache.miss !== 0n)) {
		throw new Refused(`${field}.cache reports tokens without a measured pair`);
	}

	const protocol = classify(raw.protocol, PROTOCOLS);
	let stream = null;
	if (raw.stream === true || raw.stream === false) stream = raw.stream;
	else if (raw.stream !== null && raw.stream !== undefined) throw new Refused(`${field}.stream is not a boolean`);

	return { seq, outcome, decision, elapsed, worker, model, main, summary, folds, cache, protocol, stream };
}

export function readSnapshot(document, role) {
	let doc;
	try {
		doc = JSON.parse(document);
	} catch (error) {
		const at = /position (\d+)/.exec(String(error?.message));
		throw new Refused(`${role} is not valid JSON${at ? ` (near byte ${at[1]})` : ''}`);
	}
	if (!object(doc)) throw new Refused(`${role} is not a telemetry snapshot object`);
	if (doc.schema !== 1) throw new Refused(`${role}.schema is not 1`);

	// The panel export writes null for a build that did not inject its version;
	// the native document writes the empty string. Both mean "unversioned".
	const release = doc.version === null || doc.version === undefined ? '' : text(doc.version, `${role}.version`);
	if (!RELEASE.test(release)) throw new Refused(`${role}.version is not a semantic release version`);
	const generation = text(doc.generation, `${role}.generation`);
	if (!GENERATION.test(generation)) throw new Refused(`${role}.generation is not 32 lowercase hex characters`);
	const startedAt = text(doc.started_at, `${role}.started_at`);
	if (!INSTANT.test(startedAt) || Number.isNaN(Date.parse(startedAt))) throw new Refused(`${role}.started_at is not an ISO instant`);

	const started = whole(doc.started, `${role}.started`);
	const finished = whole(doc.finished, `${role}.finished`);
	const active = whole(doc.active, `${role}.active`);
	const overwritten = whole(doc.overwritten, `${role}.overwritten`);
	if (finished > started) throw new Refused(`${role}.finished exceeds ${role}.started`);
	if (active !== started - finished) throw new Refused(`${role}.active does not equal started - finished`);

	if (!Array.isArray(doc.recent)) throw new Refused(`${role}.recent is not an array`);
	const listed = BigInt(doc.recent.length);
	if (listed > BigInt(RECENT_LIMIT)) throw new Refused(`${role}.recent lists more than ${RECENT_LIMIT} rows`);
	if (listed > finished) throw new Refused(`${role}.recent lists more rows than finished executions`);
	// The window is the newest rows of this run: dropped rows plus listed rows
	// must be exactly what the run finished, numbered from overwritten + 1.
	if (overwritten + listed !== finished) throw new Refused(`${role}.recent is not the contiguous window ending at finished`);
	// The producer lists the newest min(finished, RECENT_LIMIT) rows and derives
	// overwritten from that same length, so a document can satisfy the sum above
	// and still list fewer rows than the run had. Reporting on it would describe
	// a smaller run than the one that happened; an empty window is what
	// finished = 0 lists, and that stays accepted.
	const expected = finished < BigInt(RECENT_LIMIT) ? finished : BigInt(RECENT_LIMIT);
	if (listed !== expected) throw new Refused(`${role}.recent is a truncated window: ${listed} row(s) listed, the producer keeps min(finished, ${RECENT_LIMIT}) = ${expected}`);

	const rows = doc.recent.map((raw, index) => readRow(raw, overwritten + 1n + BigInt(index), `${role}.recent[${index}]`));
	return { role, release, generation, startedAt, started, finished, active, overwritten, listed, rows };
}

// ── analysis ─────────────────────────────────────────────────────────────────

function group(value) {
	return value.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

// One decimal, rounded half up, from integers only: token sums can exceed what
// a JS number holds exactly.
function tenths(numer, denom) {
	if (denom === 0n) return null;
	const scaled = (numer * 20n + denom) / (denom * 2n);
	return `${scaled / 10n}.${scaled % 10n}`;
}

// Same tenths of a percent from integers only: (numer * 1000 / denom) rounded
// half up, never through a floating-point division.
function percent(numer, denom) {
	if (denom === 0n) return null;
	const scaled = (numer * 2000n + denom) / (denom * 2n);
	if (numer > 0n && scaled === 0n) return '<0.1%';
	return `${scaled / 10n}.${scaled % 10n}%`;
}

// Nearest rank: the k-th smallest value with k = ceil(p/100 * n). Stated in the
// report because a different percentile rule would move the numbers.
function percentile(values, p) {
	if (values.length === 0) return null;
	const sorted = values.slice().sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
	return sorted[rank - 1];
}

function countText(counts, order) {
	const parts = [];
	for (const term of order) {
		const n = counts.get(term);
		if (n) parts.push(`${term} ${group(n)}`);
	}
	const other = counts.get('unknown');
	if (other) parts.push(`unknown ${group(other)}`);
	return parts.length ? parts.join(' · ') : 'none';
}

function cohortOf(rows) {
	const total = BigInt(rows.length);
	const sums = { main: 0n, summary: 0n, measured: 0n, hit: 0n, miss: 0n };
	const missing = { main: 0n, summary: 0n, elapsed: 0n, worker: 0n, model: 0n };
	const folds = new Map();
	const byResult = Object.fromEntries(FOLD_RESULTS.map(result => [result, 0n]));
	const outcomes = new Map();
	const decisions = new Map();
	const elapsed = [];
	const worker = [];
	const model = [];
	let withSummary = 0n;
	let measuredRows = 0n;

	const tally = (values, value, name) => {
		if (value === null) { missing[name]++; return; }
		values.push(value);
	};

	for (const row of rows) {
		if (row.main === null) missing.main++; else sums.main += row.main;
		if (row.summary === null) missing.summary++; else sums.summary += row.summary;
		tally(elapsed, row.elapsed, 'elapsed');
		tally(worker, row.worker, 'worker');
		tally(model, row.model, 'model');
		if (row.summary !== null && row.summary > 0n) withSummary++;
		if (row.cache.measured > 0n) measuredRows++;
		sums.measured += row.cache.measured;
		sums.hit += row.cache.hit;
		sums.miss += row.cache.miss;
		for (const [key, value] of row.folds) {
			if (value === 0n) continue;
			folds.set(key, (folds.get(key) ?? 0n) + value);
			byResult[key.split('_')[1]] += value;
		}
		outcomes.set(row.outcome, (outcomes.get(row.outcome) ?? 0n) + 1n);
		decisions.set(row.decision, (decisions.get(row.decision) ?? 0n) + 1n);
	}

	const tokens = sums.hit + sums.miss;
	// A zero measured count is unknown. Measured pairs that reported no tokens
	// are a measured zero, and a zero-token share has no denominator at all:
	// neither is ever shown as 0%.
	const hitText = sums.measured === 0n ? 'unknown' : group(sums.hit);
	const missText = sums.measured === 0n ? 'unknown' : group(sums.miss);
	const shareText = sums.measured === 0n ? 'unknown (no measured pair)'
		: tokens === 0n ? 'unknown (measured pairs reported no tokens)'
			: percent(sums.hit, tokens);

	return {
		rows: total,
		main: sums.main,
		summary: sums.summary,
		// A per-turn average divides by the turns that reported the reading, so
		// an unreported one never pulls the average down as a zero.
		perTurn: {
			main: tenths(sums.main, total - missing.main) ?? '—',
			summary: tenths(sums.summary, total - missing.summary) ?? '—',
		},
		withSummary,
		missing,
		times: {
			elapsed: { p50: percentile(elapsed, 50), p95: percentile(elapsed, 95), missing: missing.elapsed },
			worker: { p50: percentile(worker, 50), p95: percentile(worker, 95), missing: missing.worker },
			model: { p50: percentile(model, 50), p95: percentile(model, 95), missing: missing.model },
		},
		folds: { byKey: folds, byResult },
		cache: {
			pairs: sums.measured,
			hit: sums.hit,
			miss: sums.miss,
			hitText,
			missText,
			share: shareText,
			measuredRows,
			coverage: percent(measuredRows, total),
			unmeasured: total - measuredRows,
		},
		outcomes,
		decisions,
	};
}

export function analyze(before, after) {
	if (Date.parse(after.startedAt) < Date.parse(before.startedAt)) {
		throw new NotComparable('the after snapshot started before the baseline; pass the older snapshot first');
	}

	const sameRun = before.generation === after.generation;
	let baseline = null;
	let newExecutions = null;
	let evictedNew = null;
	let afterRows = after.rows;

	if (sameRun) {
		if (before.release !== after.release) throw new NotComparable('the snapshots name the same run but different releases');
		if (before.startedAt !== after.startedAt) throw new NotComparable('the snapshots name the same run but different start times');
		if (after.finished < before.finished) throw new NotComparable('the after snapshot finished fewer executions than the baseline of the same run');
		baseline = before.finished;
		newExecutions = after.finished - before.finished;
		// Rows that both snapshots list are one cohort, counted in the baseline.
		// Only executions that finished after the baseline are new evidence.
		afterRows = after.rows.filter(row => row.seq > baseline);
		if (afterRows.length === 0) throw new NotComparable(`no execution finished after seq ${group(baseline)}; there is nothing new to compare`);
		evictedNew = newExecutions - BigInt(afterRows.length);
	}

	const summary = snapshot => ({
		release: snapshot.release,
		generation: snapshot.generation,
		startedAt: snapshot.startedAt,
		started: snapshot.started,
		finished: snapshot.finished,
		active: snapshot.active,
		overwritten: snapshot.overwritten,
		listed: snapshot.listed,
		firstSeq: snapshot.rows.length ? snapshot.rows[0].seq : null,
		lastSeq: snapshot.rows.length ? snapshot.rows[snapshot.rows.length - 1].seq : null,
	});

	return {
		sameRun,
		baseline,
		newExecutions,
		evictedNew,
		before: summary(before),
		after: summary(after),
		cohort: { before: cohortOf(before.rows), after: cohortOf(afterRows) },
	};
}

// ── report ───────────────────────────────────────────────────────────────────

function table(rows) {
	const labelWidth = Math.max(...rows.map(row => row[0].length));
	const beforeWidth = Math.max(...rows.map(row => row[1].length));
	return rows.map(row => `${row[0].padEnd(labelWidth)}  ${row[1].padEnd(beforeWidth)}  ${row[2]}`.trimEnd()).join('\n');
}

const dash = value => (value === null || value === undefined ? '—' : String(value));
const pct = value => (value === null ? 'unknown' : value);
const span = (first, last) => (first === null ? 'no rows listed' : `seq ${group(first)}–${group(last)}`);

export function renderReport(analysis) {
	const { before, after, cohort } = analysis;
	const b = cohort.before;
	const a = cohort.after;
	const sections = [];

	sections.push('Telemetry comparison — two saved snapshots, read offline. No worker, no network, no messages.');

	// A run id is 32 hex characters, so it goes on its own line instead of
	// stretching the two-column tables below it.
	sections.push([
		`run before: ${before.generation}  (${before.release || 'unversioned'}, started ${before.startedAt})`,
		`run after:  ${after.generation}  (${after.release || 'unversioned'}, started ${after.startedAt})`,
	].join('\n'));

	sections.push(table([
		['', 'before', 'after'],
		['executions started', group(before.started), group(after.started)],
		['finished', group(before.finished), group(after.finished)],
		['running now', group(before.active), group(after.active)],
		['dropped by retention', group(before.overwritten), group(after.overwritten)],
		['listed window', `${group(before.listed)} (${span(before.firstSeq, before.lastSeq)})`, `${group(after.listed)} (${span(after.firstSeq, after.lastSeq)})`],
	]));

	if (analysis.sameRun) {
		const missing = analysis.evictedNew > 0n
			? ` ${group(analysis.evictedNew)} of the ${group(analysis.newExecutions)} new executions were dropped by retention before this snapshot and are not represented.`
			: '';
		sections.push(`Same run. The after cohort is only the ${group(a.rows)} execution(s) finished after seq ${group(analysis.baseline)}; rows both snapshots list are counted once, in the baseline.${missing}`);
	} else {
		const reason = before.release === after.release ? 'the run changed under the same release' : 'the release changed';
		sections.push(`Different runs (${reason}). Each side's listed window is its own cohort; nothing is joined across the two runs.`);
	}

	const empty = [b.rows === 0n ? 'before' : null, a.rows === 0n ? 'after' : null].filter(Boolean);
	if (empty.length) {
		sections.push(`No completed turn is listed on the ${empty.join(' and ')} side, so that cohort has no turns to average. That is not evidence of healthy behaviour; it is an empty window.`);
	}

	sections.push(table([
		['', 'before', 'after'],
		['turns sampled', group(b.rows), group(a.rows)],
		['main calls per turn', b.perTurn.main, a.perTurn.main],
		['summary calls per turn', b.perTurn.summary, a.perTurn.summary],
		['turns with a summary call', b.rows === 0n ? '—' : `${group(b.withSummary)} of ${group(b.rows)}`, a.rows === 0n ? '—' : `${group(a.withSummary)} of ${group(a.rows)}`],
	]));

	sections.push(table([
		['milliseconds, p50 / p95', 'before', 'after'],
		['owner (elapsed)', `${dash(b.times.elapsed.p50)} / ${dash(b.times.elapsed.p95)}`, `${dash(a.times.elapsed.p50)} / ${dash(a.times.elapsed.p95)}`],
		['worker', `${dash(b.times.worker.p50)} / ${dash(b.times.worker.p95)}`, `${dash(a.times.worker.p50)} / ${dash(a.times.worker.p95)}`],
		['model', `${dash(b.times.model.p50)} / ${dash(b.times.model.p95)}`, `${dash(a.times.model.p50)} / ${dash(a.times.model.p95)}`],
	]));

	// A percentile divides by the turns that reported the reading, so the count
	// it rests on is stated instead of being implied by the row above.
	const reported = c => {
		const parts = [];
		for (const [name, label] of [['elapsed', 'owner'], ['worker', 'worker'], ['model', 'model']]) {
			const n = c.times[name].missing;
			if (n) parts.push(`${label} ${group(c.rows - n)} of ${group(c.rows)}`);
		}
		return parts.length ? parts.join(' · ') : 'all turns';
	};
	const perTurnGap = c => {
		const parts = [];
		if (c.missing.main) parts.push(`main ${group(c.rows - c.missing.main)} of ${group(c.rows)}`);
		if (c.missing.summary) parts.push(`summary ${group(c.rows - c.missing.summary)} of ${group(c.rows)}`);
		return parts.length ? parts.join(' · ') : 'all turns';
	};
	sections.push(table([
		['turns reporting each reading', 'before', 'after'],
		['time', reported(b), reported(a)],
		['call counts', perTurnGap(b), perTurnGap(a)],
	]));

	sections.push(table([
		['folds by result', 'before', 'after'],
		...FOLD_RESULTS.map(result => [result, group(b.folds.byResult[result]), group(a.folds.byResult[result])]),
	]));

	const triggerText = c => FOLD_TRIGGERS.flatMap(trigger => FOLD_RESULTS.map(result => {
		const n = c.folds.byKey.get(trigger + '_' + result);
		return n ? `${trigger} ${result} ${group(n)}` : null;
	})).filter(Boolean).join(' · ') || 'none recorded';
	sections.push(`fold triggers\n  before: ${triggerText(b)}\n  after:  ${triggerText(a)}`);

	sections.push(table([
		['provider cache (token weighted)', 'before', 'after'],
		['measured pairs', group(b.cache.pairs), group(a.cache.pairs)],
		['turns with a measured split', `${group(b.cache.measuredRows)} of ${group(b.rows)} (${pct(b.cache.coverage)})`, `${group(a.cache.measuredRows)} of ${group(a.rows)} (${pct(a.cache.coverage)})`],
		['hit tokens', b.cache.hitText, a.cache.hitText],
		['miss tokens', b.cache.missText, a.cache.missText],
		['hit share', b.cache.share, a.cache.share],
		['turns without a measurement', `${group(b.cache.unmeasured)} of ${group(b.rows)}`, `${group(a.cache.unmeasured)} of ${group(a.rows)}`],
	]));

	sections.push(table([
		['', 'before', 'after'],
		['outcome counts', countText(b.outcomes, OUTCOMES), countText(a.outcomes, OUTCOMES)],
		['decision counts', countText(b.decisions, DECISIONS), countText(a.decisions, DECISIONS)],
	]));

	sections.push([
		'Limits',
		'- The two windows are not a controlled experiment: traffic mix, models, clients and prompt shapes can differ, and any figure can move because of that alone.',
		'- Durations are bili\'s own ownership and call timings, not client latency, and nothing here is a billing estimate.',
		'- The listed window holds at most 128 finished executions of one run; dropped executions are named, never reconstructed.',
		'- p50 and p95 use the nearest-rank definition.',
		'- A turn without a provider-reported cache split is unknown, never zero; unrecognised vocabulary is reported as unknown.',
		'- A reading the export left null is left out of its average and percentile, and the count it rests on is stated above.',
		'- No cost is computed and no single overall score is produced: the figures belong to different units and to different traffic.',
	].join('\n'));

	return sections.join('\n\n');
}

// ── entry point ──────────────────────────────────────────────────────────────

export function runCli(argv) {
	if (argv.length !== 2) {
		return { code: 2, stdout: '', stderr: 'usage: node scripts/compare-telemetry.mjs BEFORE.json AFTER.json' };
	}
	const roles = ['before', 'after'];
	const documents = [];
	for (const [index, path] of argv.entries()) {
		try {
			documents.push(readFileSync(path, 'utf8'));
		} catch (error) {
			return { code: 2, stdout: '', stderr: `compare-telemetry: refused: ${roles[index]} snapshot could not be read (${error.code ?? 'read error'})` };
		}
	}
	try {
		const before = readSnapshot(documents[0], 'before');
		const after = readSnapshot(documents[1], 'after');
		return { code: 0, stdout: renderReport(analyze(before, after)), stderr: '' };
	} catch (error) {
		if (error instanceof Refused) return { code: 2, stdout: '', stderr: `compare-telemetry: refused: ${error.message}` };
		if (error instanceof NotComparable) return { code: 1, stdout: '', stderr: `compare-telemetry: not comparable: ${error.message}` };
		throw error;
	}
}

const invoked = process.argv[1] ? pathToFileURL(process.argv[1]).href === import.meta.url : false;
if (invoked) {
	const result = runCli(process.argv.slice(2));
	if (result.stdout) process.stdout.write(result.stdout + '\n');
	if (result.stderr) process.stderr.write(result.stderr + '\n');
	process.exitCode = result.code;
}

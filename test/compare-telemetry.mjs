#!/usr/bin/env node
// Offline comparison of two exported execution-telemetry snapshots.
//
//   node --test test/compare-telemetry.mjs
//
// Every document here is synthetic. The scenario the card asks for is a
// release that kept the same number of main calls while spending auxiliary
// calls and model time and losing the cache split; around it the window rules,
// the same-run overlap rule and the refusals are checked.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyze, readSnapshot, renderReport, Refused, NotComparable } from '../scripts/compare-telemetry.mjs';

const script = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', 'scripts', 'compare-telemetry.mjs');
const GEN_A = '0123456789abcdef0123456789abcdef';
const GEN_B = 'fedcba9876543210fedcba9876543210';
const AT_A = '2026-12-02T10:00:00Z';
const AT_B = '2026-12-02T12:00:00Z';

const row = (seq, over = {}) => ({
	seq,
	outcome: 'ok',
	elapsed_ms: 200,
	worker_ms: 50,
	model_ms: 100,
	main_calls: 1,
	summary_calls: 0,
	folds: {},
	cache: { measured_calls: 1, hit_tokens: 900, miss_tokens: 100 },
	protocol: 'chat',
	stream: false,
	decision: 'not_recommended',
	reads: 0,
	...over,
});

const snapshot = ({ generation = GEN_A, version = '0.6.8', startedAt = AT_A, started, finished, active = 0, overwritten = 0, recent }) => ({
	schema: 1,
	version,
	generation,
	started_at: startedAt,
	started: started ?? finished,
	finished,
	active,
	overwritten,
	recent,
});

const read = (document, role) => readSnapshot(JSON.stringify(document), role);
const report = (before, after) => renderReport(analyze(read(before, 'before'), read(after, 'after')));

const beforeRows = Array.from({ length: 10 }, (_, index) => row(index + 1));

// The same conversation shape on the next release: one main call per turn as
// before, but every turn also spends a summary call, holds the model twice as
// long, and no longer reports a provider cache split.
const afterRows = beforeRows.map(turn => row(turn.seq, {
	summary_calls: 1,
	model_ms: 300,
	elapsed_ms: 400,
	cache: { measured_calls: 0, hit_tokens: 0, miss_tokens: 0 },
}));

test('a new release keeps the main count while adding summary calls and model time, and its cache is unknown', () => {
	const text = report(
		snapshot({ finished: 10, recent: beforeRows }),
		snapshot({ generation: GEN_B, version: '0.6.9', startedAt: AT_B, finished: 10, recent: afterRows }),
	);

	assert.match(text, /Different runs \(the release changed\)/, 'the two runs are named as different');
	assert.match(text, /run before: \S+ {2}\(0\.6\.8, started 2026-12-02T10:00:00Z\)/, 'the baseline release and run are stated');
	assert.match(text, /run after: {2}\S+ {2}\(0\.6\.9, started 2026-12-02T12:00:00Z\)/, 'the after release and run are stated');
	assert.match(text, /main calls per turn\s+1\.0\s+1\.0/, 'the main count did not move');
	assert.match(text, /summary calls per turn\s+0\.0\s+1\.0/, 'the auxiliary calls did');
	assert.match(text, /turns with a summary call\s+0 of 10\s+10 of 10/, 'the number of affected turns is stated');
	assert.match(text, /owner \(elapsed\)\s+200 \/ 200\s+400 \/ 400/, 'owner time moved');
	assert.match(text, /model\s+100 \/ 100\s+300 \/ 300/, 'model time moved twice');
	assert.match(text, /hit share\s+90\.0%\s+unknown \(no measured pair\)/, 'a missing cache split is unknown, not zero');
	assert.match(text, /measured pairs\s+10\s+0/, 'the measured pair count is stated');
	assert.match(text, /turns with a measured split\s+10 of 10 \(100\.0%\)\s+0 of 10 \(0\.0%\)/, 'coverage is stated per cohort');
	assert.match(text, /No cost is computed and no single overall score/, 'the report refuses to score');
	assert.match(text, /not a controlled experiment/, 'the limits name the traffic mix');
});

test('a second snapshot of the same run counts only the executions that finished after the baseline', () => {
	const before = snapshot({ finished: 10, recent: beforeRows });
	const after = snapshot({ finished: 14, recent: [...beforeRows, ...Array.from({ length: 4 }, (_, index) => row(11 + index, { main_calls: 3 }))] });

	const analysis = analyze(read(before, 'before'), read(after, 'after'));
	assert.equal(analysis.sameRun, true);
	assert.equal(analysis.cohort.before.rows, 10n, 'the baseline keeps its own window');
	assert.equal(analysis.cohort.after.rows, 4n, 'the overlapping rows are not a second cohort');
	assert.equal(analysis.cohort.after.main, 12n, 'only the four new executions are summed');
	assert.equal(analysis.cohort.after.perTurn.main, '3.0');

	const text = renderReport(analysis);
	assert.match(text, /Same run\. The after cohort is only the 4 execution\(s\) finished after seq 10/);
	assert.match(text, /main calls per turn\s+1\.0\s+3\.0/);
	assert.doesNotMatch(text, /1\.6/, 'the overlapping rows are not averaged into the new cohort');
});

test('a same-run snapshot with nothing new is refused instead of comparing a window with itself', () => {
	const document = snapshot({ finished: 10, recent: beforeRows });
	assert.throws(() => report(document, document), error => error instanceof NotComparable && /nothing new/.test(error.message));
});

test('a same-run pair that names another release or another start is not silently joined', () => {
	const before = snapshot({ finished: 10, recent: beforeRows });
	const relabelled = snapshot({ version: '0.6.9', finished: 12, recent: [...beforeRows, row(11), row(12)] });
	assert.throws(() => report(before, relabelled), error => error instanceof NotComparable && /different releases/.test(error.message));

	const restarted = snapshot({ startedAt: '2026-12-02T11:00:00Z', finished: 12, recent: [...beforeRows, row(11), row(12)] });
	assert.throws(() => report(before, restarted), error => error instanceof NotComparable && /different start times/.test(error.message));
});

test('a full window with dropped executions is accepted and the loss is named', () => {
	const window = (first, last) => Array.from({ length: last - first + 1 }, (_, index) => row(first + index));
	const text = report(
		snapshot({ finished: 200, overwritten: 72, recent: window(73, 200) }),
		snapshot({ generation: GEN_B, version: '0.6.9', startedAt: AT_B, finished: 210, overwritten: 82, recent: window(83, 210) }),
	);
	assert.match(text, /dropped by retention\s+72\s+82/);
	assert.match(text, /128 \(seq 73–200\)\s+128 \(seq 83–210\)/);

	const held = renderReport(analyze(
		read(snapshot({ finished: 200, overwritten: 72, recent: window(73, 200) }), 'before'),
		read(snapshot({ finished: 210, overwritten: 82, recent: window(83, 210) }), 'after'),
	));
	assert.match(held, /Same run/);
	assert.match(held, /only the 10 execution\(s\) finished after seq 200/, 'the ten executions past the baseline are the only new cohort');
	assert.match(held, /main calls per turn\s+1\.0\s+1\.0/);

	// 150 executions finished after the baseline but only 128 fit: the dropped
	// new ones are named instead of being quietly left out of the count.
	const evicted = renderReport(analyze(
		read(snapshot({ finished: 200, overwritten: 72, recent: window(73, 200) }), 'before'),
		read(snapshot({ finished: 350, overwritten: 222, recent: window(223, 350) }), 'after'),
	));
	assert.match(evicted, /22 of the 150 new executions were dropped by retention/, 'the unrepresented new executions are stated');
	assert.match(evicted, /only the 128 execution\(s\) finished after seq 200/);
});

test('a window that is not the contiguous run of executions ending at finished is refused', () => {
	const full = Array.from({ length: 128 }, (_, index) => row(73 + index));
	const swapped = full.slice();
	[swapped[27], swapped[28]] = [swapped[28], swapped[27]];
	const cases = [
		// Full cardinality where the reason matters: this window has 128 rows,
		// so it can only be refused for the order of the rows inside it.
		['two rows out of order', { finished: 200, overwritten: 72, recent: swapped }, /contiguous window/],
		['a gap in the sequence', { finished: 10, recent: beforeRows.filter(turn => turn.seq !== 5) }, /contiguous window/],
		['a repeated seq', { finished: 10, recent: [...beforeRows.slice(0, 9), row(9)] }, /contiguous window/],
		['a row from another position', { finished: 10, overwritten: 1, recent: beforeRows }, /contiguous window/],
		['more rows than finished', { finished: 3, recent: beforeRows }, /more rows than finished/],
		['dropped plus listed not matching finished', { finished: 10, overwritten: 2, recent: beforeRows.slice(3) }, /contiguous window/],
		['more than 128 rows', { finished: 200, recent: Array.from({ length: 129 }, (_, index) => row(index + 1)) }, /more than 128 rows/],
		['recent not an array', { finished: 10, recent: {} }, /recent is not an array/],
	];
	for (const [name, override, message] of cases) {
		assert.throws(() => read(snapshot({ finished: 10, recent: beforeRows, ...override }), 'before'), error => error instanceof Refused && message.test(error.message), name);
	}
});

test('a window shorter than the producer keeps is refused instead of reported on', () => {
	// The producer lists min(finished, 128) rows and derives overwritten from
	// that length, so this fixture is internally consistent and still cannot
	// have been produced. Accepting it would describe one execution out of ten.
	const oneOfTen = snapshot({ finished: 10, overwritten: 9, recent: [row(10)] });
	assert.throws(() => read(oneOfTen, 'before'), error => error instanceof Refused && /truncated window/.test(error.message));

	const cases = [
		['the whole listed window cut to half', { finished: 10, overwritten: 5, recent: beforeRows.slice(5) }, /truncated window/],
		['a full run reporting a short window', { finished: 200, overwritten: 100, recent: Array.from({ length: 100 }, (_, index) => row(101 + index)) }, /truncated window/],
		['an empty window for a run that finished executions', { finished: 10, overwritten: 10, recent: [] }, /truncated window/],
	];
	for (const [name, override, message] of cases) {
		assert.throws(() => read(snapshot({ finished: 10, recent: beforeRows, ...override }), 'before'), error => error instanceof Refused && message.test(error.message), name);
	}

	// The producer's two edges stay accepted: no execution yet, and a run that
	// filled the window and dropped the rest.
	assert.equal(read(snapshot({ finished: 0, recent: [] }), 'before').listed, 0n);
	const evicted = read(snapshot({ finished: 200, overwritten: 72, recent: Array.from({ length: 128 }, (_, index) => row(73 + index)) }), 'before');
	assert.equal(evicted.listed, 128n);
	assert.equal(evicted.overwritten, 72n);
});

test('a snapshot whose counters contradict each other is refused', () => {
	const cases = [
		['another schema', { schema: 2 }, /schema is not 1/],
		['a negative count', { finished: -1 }, /not a non-negative whole number|contiguous window/],
		['a fractional count', { finished: 10.5 }, /non-negative whole number/],
		['a count beyond a safe integer', { started: Number.MAX_SAFE_INTEGER + 2, finished: Number.MAX_SAFE_INTEGER + 2 }, /non-negative whole number/],
		['an infinite count', { started: 1e400, finished: 1e400 }, /non-negative whole number/],
		['finished above started', { started: 5, finished: 10 }, /finished exceeds/],
		['active not the difference', { started: 20, active: 3 }, /active does not equal/],
		['an uppercase generation', { generation: GEN_A.toUpperCase() }, /32 lowercase hex/],
		['a short generation', { generation: GEN_A.slice(1) }, /32 lowercase hex/],
		['an unparsable start', { started_at: 'yesterday' }, /ISO instant/],
		['a release that is not a version', { version: 'release-candidate' }, /semantic release version/],
		['a release that would paint the terminal', { version: '0.6.9\n\u001b[31m' }, /semantic release version/],
		['a release carrying a path', { version: 'C:/private/model-name' }, /semantic release version/],
	];
	for (const [name, override, message] of cases) {
		assert.throws(() => read({ ...snapshot({ finished: 10, recent: beforeRows }), ...override }, 'before'), error => error instanceof Refused && message.test(error.message), name);
	}
});

test('a row outside the fixed vocabulary is reported as unknown and never echoed', () => {
	const hostile = row(1, {
		outcome: 'ok\nINJECTED-OUTCOME',
		decision: '<b>INJECTED-DECISION</b>',
		protocol: 'INJECTED-PROTOCOL',
		folds: { advisory_saved: 2 },
	});
	const text = report(
		snapshot({ finished: 1, recent: [row(1)] }),
		snapshot({ generation: GEN_B, version: '0.6.9', startedAt: AT_B, finished: 1, recent: [hostile] }),
	);
	assert.doesNotMatch(text, /INJECTED/);
	assert.match(text, /outcome counts\s+ok 1\s+unknown 1/);
	assert.match(text, /decision counts\s+not_recommended 1\s+unknown 1/);
	assert.match(text, /advisory saved 2/, 'an allowlisted fold count still travels');
});

test('a fold key outside the fixed vocabulary is refused rather than counted', () => {
	const broken = snapshot({ finished: 1, recent: [row(1, { folds: { advisory_saved: 1, 'system_prompt_leak': 3 } })] });
	assert.throws(() => read(broken, 'before'), error => error instanceof Refused && /fixed vocabulary/.test(error.message));
});

test('a measured zero, an unmeasured turn and zero tokens are three different readings', () => {
	const unmeasured = report(
		snapshot({ finished: 1, recent: [row(1, { cache: { measured_calls: 0, hit_tokens: 0, miss_tokens: 0 } })] }),
		snapshot({ generation: GEN_B, version: '0.6.9', startedAt: AT_B, finished: 1, recent: [row(1, { cache: { measured_calls: 0, hit_tokens: 0, miss_tokens: 0 } })] }),
	);
	assert.match(unmeasured, /hit share\s+unknown \(no measured pair\)\s+unknown \(no measured pair\)/);

	const zeroTokens = report(
		snapshot({ finished: 1, recent: [row(1, { cache: { measured_calls: 1, hit_tokens: 0, miss_tokens: 0 } })] }),
		snapshot({ generation: GEN_B, version: '0.6.9', startedAt: AT_B, finished: 1, recent: [row(1, { cache: { measured_calls: 1, hit_tokens: 0, miss_tokens: 0 } })] }),
	);
	assert.match(zeroTokens, /hit share\s+unknown \(measured pairs reported no tokens\)/, 'a measured pair that reported nothing is not 0%');
	assert.match(zeroTokens, /measured pairs\s+1\s+1/);
});

test('a cache reading that cannot exist is refused', () => {
	const cases = [
		['tokens without a measured pair', { measured_calls: 0, hit_tokens: 10, miss_tokens: 0 }, /tokens without a measured pair/],
		['a negative token count', { measured_calls: 1, hit_tokens: -1, miss_tokens: 0 }, /non-negative whole number/],
		['a fractional token count', { measured_calls: 1, hit_tokens: 1.5, miss_tokens: 0 }, /non-negative whole number/],
		['an infinite token count', { measured_calls: 1, hit_tokens: 1e400, miss_tokens: 0 }, /only part of a measured pair/],
		['one half of a pair missing', { measured_calls: 1, hit_tokens: null, miss_tokens: 0 }, /only part of a measured pair/],
		['an exponent in a token string', { measured_calls: 1, hit_tokens: '1e3', miss_tokens: 0 }, /non-negative whole number/],
	];
	for (const [name, cache, message] of cases) {
		assert.throws(() => read(snapshot({ finished: 1, recent: [row(1, { cache })] }), 'before'), error => error instanceof Refused && message.test(error.message), name);
	}
	// int64 token sums travel as decimal strings from the panel export.
	const large = report(
		snapshot({ finished: 1, recent: [row(1, { cache: { measured_calls: 1, hit_tokens: '9007199254740993', miss_tokens: '1' } })] }),
		snapshot({ generation: GEN_B, version: '0.6.9', startedAt: AT_B, finished: 1, recent: [row(1)] }),
	);
	assert.match(large, /hit tokens\s+9,007,199,254,740,993\s+900/, 'a large reading is compared exactly, not rounded');
});

test('a panel export with null readings keeps them out of the averages instead of reading them as zero', () => {
	const nullRow = row(1, {
		main_calls: null,
		summary_calls: null,
		reads: null,
		protocol: 'unknown',
		stream: null,
		outcome: 'unknown',
		decision: null,
		cache: { measured_calls: null, hit_tokens: null, miss_tokens: null },
	});
	const text = report(
		snapshot({ generation: 'c'.repeat(32), finished: 2, recent: [nullRow, row(2, { main_calls: 2, cache: { measured_calls: null, hit_tokens: null, miss_tokens: null } })] }),
		snapshot({ generation: 'd'.repeat(32), version: '0.6.9', startedAt: AT_B, finished: 1, recent: [row(1)] }),
	);
	assert.match(text, /main calls per turn\s+2\.0\s+1\.0/, 'the average divides by the turn that reported a count');
	assert.match(text, /call counts\s+main 1 of 2/, 'the count the average rests on is stated');
	assert.match(text, /outcome counts\s+ok 1 · unknown 1\s+ok 1/, 'an unknown outcome is named, not dropped');
	assert.match(text, /hit share\s+unknown \(no measured pair\)\s+90\.0%/, 'an all-null cache triple is unmeasured');

	// A partly null triple would invent the half it kept.
	const partial = snapshot({ finished: 1, recent: [row(1, { cache: { measured_calls: 1, hit_tokens: null, miss_tokens: 5 } })] });
	assert.throws(() => read(partial, 'before'), error => error instanceof Refused && /only part of a measured pair/.test(error.message));
});

test('a build that did not inject its version is labelled, not guessed at', () => {
	const text = report(
		snapshot({ version: '', finished: 1, recent: [row(1)] }),
		snapshot({ generation: GEN_B, version: null, startedAt: AT_B, finished: 1, recent: [row(1)] }),
	);
	assert.match(text, /run before: \S+ {2}\(unversioned, started/, 'the empty release is named');
	assert.match(text, /run after: {2}\S+ {2}\(unversioned, started/, 'the null release from the panel export is the same thing');
});

test('an empty window is stated as empty, not as a healthy cohort', () => {
	const text = report(
		snapshot({ generation: '0'.repeat(32), finished: 0, recent: [] }),
		snapshot({ generation: '1'.repeat(32), version: '0.6.9', startedAt: AT_B, finished: 0, recent: [] }),
	);
	assert.match(text, /No completed turn is listed on the before and after side/, 'both empty sides are named');
	assert.match(text, /not evidence of healthy behaviour/, 'an empty window is not called healthy');
	assert.match(text, /turns sampled\s+0\s+0/);
	assert.match(text, /main calls per turn\s+—\s+—/, 'no average is invented for a zero denominator');
	assert.match(text, /hit share\s+unknown \(no measured pair\)/, 'an empty cache is unknown, not 0%');
});

test('the command runs on two files and reports its own refusals through the exit code', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'compare-telemetry-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const write = async (name, body) => {
		const path = join(dir, name);
		await writeFile(path, typeof body === 'string' ? body : JSON.stringify(body));
		return path;
	};
	const before = await write('before.json', snapshot({ finished: 10, recent: beforeRows }));
	const after = await write('after.json', snapshot({ generation: GEN_B, version: '0.6.9', startedAt: AT_B, finished: 10, recent: afterRows }));
	const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });

	const ok = run(before, after);
	assert.equal(ok.status, 0, ok.stderr);
	assert.match(ok.stdout, /main calls per turn\s+1\.0\s+1\.0/);
	assert.match(ok.stdout, /hit share\s+90\.0%\s+unknown/);

	const malformed = run(before, await write('gap.json', snapshot({ finished: 10, recent: beforeRows.slice(1) })));
	assert.equal(malformed.status, 2);
	assert.match(malformed.stderr, /^compare-telemetry: refused: after\.recent is not the contiguous window/);
	assert.equal(malformed.stdout, '', 'a refused comparison prints no table');

	// The snapshot the review named: internally consistent counters, one row
	// listed for ten finished executions. The CLI refuses it instead of
	// reporting a run an order of magnitude smaller than the one that happened.
	const truncated = run(before, await write('truncated.json', snapshot({ finished: 10, overwritten: 9, recent: [row(10)] })));
	assert.equal(truncated.status, 2);
	assert.match(truncated.stderr, /^compare-telemetry: refused: after\.recent is a truncated window/);
	assert.equal(truncated.stdout, '', 'a truncated window prints no table');

	const sameRun = run(before, before);
	assert.equal(sameRun.status, 1);
	assert.match(sameRun.stderr, /^compare-telemetry: not comparable: no execution finished after seq 10/);

	const missing = run(before, join(dir, 'absent.json'));
	assert.equal(missing.status, 2);
	assert.match(missing.stderr, /after snapshot could not be read/);

	const usage = run(before);
	assert.equal(usage.status, 2);
	assert.match(usage.stderr, /^usage: node scripts\/compare-telemetry\.mjs BEFORE\.json AFTER\.json\n$/);
});

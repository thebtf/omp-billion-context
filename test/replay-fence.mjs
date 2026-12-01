import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCaller } from './replay-fixture.mjs';

// These cases are about the replay fence alone: which history may inherit a
// saved fold, and what the record looks like when the caller cannot prove it or
// the disk refuses the write. They never assert a decision label in place of
// the bytes or the state the next request reads.

const root = resolve(process.env.BILI_TEST_TMP ?? '.work/tmp');
const session = '7'.repeat(64);
const summary = 'The earlier test messages settled the durable file format and the model callback contract.';
const history = Array.from({ length: 32 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: i === 31 ? 'Keep the last user instruction exactly.' : `Turn ${i} ` + (`Evidence_${i} `).repeat(510) }));
const body = messages => ({ model: 'test', messages, prompt_cache_key: 'explicit' });
const saved = async dir => readFile(join(dir, 'kernel-v1', session + '.session'), 'utf8');
const stored = raw => JSON.parse(raw.slice(raw.indexOf('\n') + 1));
const blocksOf = raw => stored(raw).state.blocks.filter(block => block.active !== false).length;

async function arena(t, name) {
	await mkdir(root, { recursive: true });
	const dir = await mkdtemp(join(root, name));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

// A first prepare accepts a new branch; the fold that follows belongs to that
// branch. Then ordinary growth and a restart must both see it again.
test('an accepted fold is inherited by an append and survives a restart', async t => {
	const dir = await arena(t, 'fence-append-');
	const caller = createCaller(dir);
	await caller({ op: 'prepare', session, format: 'openai', body: body(history) });
	const fold = await caller({ op: 'tool', session, format: 'openai', body: body(history), name: 'compress', args: { content: [{ startId: 'm00002', endId: 'm00002', summary }] } });
	assert(fold.ok, fold.feedback);
	const replay = (await caller({ op: 'prepare', session, format: 'openai', body: body(history) })).body;
	assert(JSON.stringify(replay).includes(summary), 'An identical resend reuses the saved fold');
	const grown = [...history, { role: 'user', content: 'Continue the original task.' }];
	const next = (await caller({ op: 'prepare', session, format: 'openai', body: body(grown) })).body;
	assert(JSON.stringify(next).includes(summary), 'Ordinary growth inherits the branch it grew from');
	assert(!JSON.stringify(next).includes('Evidence_1 '.repeat(20)));
	const restarted = createCaller(dir);
	assert.deepEqual((await restarted({ op: 'prepare', session, format: 'openai', body: body(grown) })).body, next, 'The same branch reuses the fold after a restart');
});

// The history the digest covers is the evidence. The same item count with one
// rewritten item is a different conversation, and the caller gets its own body
// back with the earlier state intact. The folded range is assistant-only, so the
// older identifier check cannot be what refuses this request: only the digest can.
test('a rewritten prefix cannot inherit a fold and writes nothing', async t => {
	const dir = await arena(t, 'fence-divergent-');
	const caller = createCaller(dir);
	await caller({ op: 'prepare', session, format: 'openai', body: body(history) });
	const fold = await caller({ op: 'tool', session, format: 'openai', body: body(history), name: 'compress', args: { content: [{ startId: 'm00004', endId: 'm00004', summary }] } });
	assert(fold.ok, fold.feedback);
	const settled = await saved(dir);
	assert.equal(blocksOf(settled), 1, 'The divergent case needs an active fold to be able to inherit it');
	const changed = history.map((entry, i) => i === 5 ? { ...entry, content: entry.content + ' (corrected)' } : entry);
	const result = await caller({ op: 'prepare', session, format: 'openai', body: body(changed) });
	assert.equal(result.untrackedReplay, true);
	assert.deepEqual(result.body, body(changed), 'The caller’s current history travels, not the saved projection');
	assert.equal(await saved(dir), settled, 'A conflicting prepare leaves the record byte for byte');
	assert.equal((await caller.boundary(session)).revision, stored(settled).replay.revision, 'The accepted boundary is unchanged');
	// A context-bearing control outside the history is part of what the summary
	// depended on, so a changed one is refused even with identical messages.
	const retuned = await caller({ op: 'prepare', session, format: 'openai', body: { ...body(history), temperature: 0.5 } });
	assert.equal(retuned.untrackedReplay, true, 'A different envelope control is not the recorded request');
	assert.equal(await saved(dir), settled, 'That refusal also writes nothing');
	const resumed = (await caller({ op: 'prepare', session, format: 'openai', body: body([...history, { role: 'user', content: 'Back on the recorded branch.' }]) })).body;
	assert(JSON.stringify(resumed).includes(summary), 'Returning to the verified branch resumes reuse');
});

// A fold round is not a new client history. It may only act on the revision the
// accepted prepare established, so a stale or absent revision is refused before
// any state is written — for the tool call exactly as for overflow.
test('tool and overflow refuse a stale revision without writing', async t => {
	const dir = await arena(t, 'fence-stale-');
	const caller = createCaller(dir);
	await caller({ op: 'prepare', session, format: 'openai', body: body(history) });
	const settled = await saved(dir);
	const revision = caller.revision(session);
	assert.match(revision, /^[0-9a-f]{32}$/);
	for (const op of ['tool', 'overflow']) {
		const fields = { op, session, format: 'openai', body: body(history), revision: 'f'.repeat(32) };
		if (op === 'tool') Object.assign(fields, { name: 'compress', args: { content: [{ startId: 'm00002', endId: 'm00002', summary }] } });
		await assert.rejects(caller.raw(fields), undefined, `${op} with a foreign revision must fail`);
		assert.equal(await saved(dir), settled, `${op} with a foreign revision writes nothing`);
		const absent = { ...fields };
		delete absent.revision;
		await assert.rejects(caller.raw(absent), undefined, `${op} without a revision must fail`);
		assert.equal(await saved(dir), settled, `${op} without a revision writes nothing`);
	}
	const accepted = await caller({ op: 'tool', session, format: 'openai', body: body(history), name: 'compress', args: { content: [{ startId: 'm00002', endId: 'm00002', summary }] } });
	assert(accepted.ok, accepted.feedback);
	assert.equal(blocksOf(await saved(dir)), 1, 'The same request with its own revision still folds');
});

// A file written before witnesses existed may own active folds. Nothing can
// prove they belong to this request, so the anchor stays at zero and the record
// is left exactly as it was found — also after a restart, and also for a fold.
test('a legacy fold without a witness is never inherited, rewritten or folded over', async t => {
	const dir = await arena(t, 'fence-legacy-');
	const caller = createCaller(dir);
	await caller({ op: 'prepare', session, format: 'openai', body: body(history) });
	const fold = await caller({ op: 'tool', session, format: 'openai', body: body(history), name: 'compress', args: { content: [{ startId: 'm00002', endId: 'm00002', summary }] } });
	assert(fold.ok, fold.feedback);
	// What an older worker wrote: state and blocks, and neither half of the
	// witness — the body has no replay record and the header has no boundary.
	const path = join(dir, 'kernel-v1', session + '.session');
	const [header, line] = (await saved(dir)).split('\n');
	const meta = JSON.parse(header), record = JSON.parse(line);
	delete meta.boundary;
	delete record.replay;
	await writeFile(path, JSON.stringify(meta) + '\n' + JSON.stringify(record));
	const legacy = await saved(dir);
	assert.deepEqual(await caller.boundary(session), { count: 0, revision: '' }, 'No witness means no boundary, even with a saved fold');
	for (const worker of [caller, createCaller(dir)]) {
		const attempt = await worker({ op: 'prepare', session, format: 'openai', body: body(history) });
		assert.equal(attempt.untrackedReplay, true, 'An unproved active fold is not reused');
		assert.deepEqual(attempt.body, body(history));
		const grown = await worker({ op: 'prepare', session, format: 'openai', body: body([...history, { role: 'user', content: 'Continue.' }]) });
		assert.equal(grown.untrackedReplay, true);
		assert.equal(await saved(dir), legacy, 'Neither the legacy branch nor a grown one is written');
		const over = await worker.raw({ op: 'tool', session, format: 'openai', body: body(history), name: 'compress', revision: 'a'.repeat(32), args: { content: [{ startId: 'm00003', endId: 'm00003', summary }] } }).then(() => null, error => error);
		assert(over instanceof Error, 'A fold against an unproved record is refused');
		assert.equal(await saved(dir), legacy);
	}
	assert.equal(blocksOf(await saved(dir)), 1, 'The legacy fold is still readable and untouched');
});

// The last accept point is the disk. When the atomic replace fails, neither the
// record nor the boundary may claim the new state, and the same request must
// still work once writes are possible again.
test('a failed diagnostic write preserves a known refusal but never confirms a fold', async t => {
	const dir = await arena(t, 'fence-write-');
	const caller = createCaller(dir);
	const input = [history[0], { role: 'assistant', content: 'a'.repeat(5000) }, ...history.slice(2).filter(m => m.role === 'user')];
	await caller({ op: 'prepare', session, format: 'openai', body: body(input) });
	const before = await saved(dir);
	const boundary = await caller.boundary(session);
	const target = join(dir, 'kernel-v1', session + '.session');
	const helper = (name, source) => writeFile(join(dir, name), source).then(() => join(dir, name));
	// Injected before the worker is imported, so its already-bound rename sees it.
	await helper('fail-rename.mjs', [
		"import { createRequire, syncBuiltinESMExports } from 'node:module';",
		'const require = createRequire(import.meta.url);',
		"const fs = require('node:fs/promises');",
		'const original = fs.rename;',
		'fs.rename = async (from, to) => {',
		"\tif (to === process.env.BILI_FAIL_TARGET) { const error = new Error('injected rename failure'); error.code = 'EPERM'; throw error; }",
		'\treturn original(from, to);',
		'};',
		'syncBuiltinESMExports();',
	].join('\n'));
	const hostPath = pathToFileURL(resolve('kernel/host.mjs')).href, fixturePath = pathToFileURL(resolve('test/replay-fixture.mjs')).href;
	const scenario = await helper('scenario.mjs', [
		`import { createHost } from ${JSON.stringify(hostPath)};`,
		`import { witness } from ${JSON.stringify(fixturePath)};`,
		`const session = ${JSON.stringify(session)}, format = 'openai';`,
		`const history = ${JSON.stringify(input)};`,
		`const body = { model: 'test', messages: history, prompt_cache_key: 'explicit' };`,
		'const host = createHost(process.env.BILI_DIR);',
		'const outcome = [];',
		'const attempt = async (name, fields) => { try { outcome.push({ name, result: await host(fields) }); } catch (error) { outcome.push({ name, error: error?.message }); } };',
		`{ const $ = await host({ op: 'boundary', session });`,
		'\tconst proof = { version: 1, count: history.length,',
		'\t\tprefix: witness(format, body, $.count), full: witness(format, body, history.length),',
		`\t\tbase: $.revision, turn: 'c'.repeat(32) };`,
		`\tconst request = { op: 'tool', session, format, body, name: 'compress', revision: $.revision, auxiliarySummary: true };`,
		`\tconst range = summary => ({ content: [{ startId: 'm00002', endId: 'm00002', summary }] });`,
		`\tawait attempt('nonpositive', { ...request, args: range('決'.repeat(1250)) });`,
		`\tawait attempt('short part', { op: 'validateSummaryPart', session, revision: $.revision, summary: 'x'.repeat(49), remainingTokens: 2000, pendingParts: 1 });`,
		`\tawait attempt('fold', { ...request, args: range(${JSON.stringify(summary)}) });`,
		`\tawait attempt('prepare', { op: 'prepare', session, format, body, proof });`,
		'\tprocess.stdout.write(JSON.stringify({ count: $.count, revision: $.revision, outcome }));',
		'}',
	].join('\n'));
	const child = await new Promise((done, fail) => {
		const proc = spawn(process.execPath, ['--import', pathToFileURL(join(dir, 'fail-rename.mjs')).href, scenario], { env: { ...process.env, BILI_DIR: dir, BILI_FAIL_TARGET: target }, stdio: ['ignore', 'pipe', 'pipe'] });
		let out = '', err = '';
		proc.stdout.on('data', chunk => { out += chunk; });
		proc.stderr.on('data', chunk => { err += chunk; });
		proc.on('error', fail);
		proc.on('close', code => code === 0 ? done(out) : fail(new Error('write-failure child exited ' + code + ': ' + err)));
	});
	const view = JSON.parse(child);
	assert.equal(await saved(dir), before, 'A refused write leaves the exact record bytes');
	assert.deepEqual({ count: view.count, revision: view.revision }, boundary, 'No revision is published without the state it represents');
	assert.deepEqual(await caller.boundary(session), boundary, 'The next read sees the old accepted boundary');
	const [nonpositive, shortPart, fold, prepared] = view.outcome;
	assert.equal(nonpositive.result?.ok, false);
	assert.match(nonpositive.result.feedback, /did not reduce the measured context/);
	assert.equal(shortPart.result?.ok, false);
	assert.match(shortPart.result.feedback, /Summary too short/);
	assert.deepEqual([fold, prepared], [{ name: 'fold', error: 'injected rename failure' }, { name: 'prepare', error: 'injected rename failure' }]);
	assert.equal(blocksOf(await saved(dir)), 0, 'No fold is announced by a write that failed');
	// The same revision still works when the disk accepts it, so the refusal above
	// was the write and not the fence. A fold does not move the revision; the
	// state is what changed.
	const retried = await caller({ op: 'tool', session, format: 'openai', body: body(input), name: 'compress', revision: caller.revision(session), auxiliarySummary: true, args: { content: [{ startId: 'm00002', endId: 'm00002', summary }] } });
	assert(retried.ok, retried.feedback);
	assert.equal(blocksOf(await saved(dir)), 1, 'The successful fold is the one that announces a block');
	assert.equal((await caller.boundary(session)).revision, boundary.revision, 'A fold keeps the revision it was accepted under');
});

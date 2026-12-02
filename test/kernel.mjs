import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readdir, rm, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { defaultCountTokens, SUMMARY_HEADER } from 'acp-kernel';
import { cacheView, observeCache, markFold } from '../kernel/cache.mjs';
import { startPayback, paybackProjection, observePayback, paybackView, reserveFirstReplay, settleFirstReplay } from '../kernel/payback.mjs';
import { createCaller as createHost } from './replay-fixture.mjs';
import './replay-fence.mjs';

const root = resolve(process.env.BILI_TEST_TMP ?? '.work/tmp');
const session = '1'.repeat(64), other = '2'.repeat(64);
const tail = 'Keep the last user instruction exactly.';
const summary = 'The earlier test messages settled the durable file format and the model callback contract.';
const history = Array.from({ length: 32 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: i === 31 ? tail : `Turn ${i} ` + (`Evidence_${i} `).repeat(510) }));
test('standalone v0.1.217 payback trace: cold replay, warm cache, then 15 working requests', () => {
	const record = { paybackInput: 40000 };
	startPayback(record, [{ active: true, blockId: 'b1', compressedTokens: 10000, summary: 's'.repeat(4000) }], true);
	const id = paybackProjection(record, [{ id: 'acp_summary_b1', text: 's' }]);
	assert.equal(paybackView(record).status, 'waiting');
	observePayback(record, id, { inputTokens: 31000, readTokens: 20000, missTokens: 11000 });
	assert.deepEqual(paybackView(record), { blocks: 1, requests: 1, auxiliary: true, firstReplay: null, status: 'measuring', rereadTokens: 11000, breakEvenRequests: 15 });
	for (let n = 2; n <= 14; n++) observePayback(record, id, { inputTokens: 31000, readTokens: 30000, missTokens: 1000 });
	assert.equal(paybackView(record).status, 'pending');
	observePayback(record, '', { inputTokens: 90000, readTokens: 10 });
	assert.equal(paybackView(record).requests, 14);
	const restored = JSON.parse(JSON.stringify(record));
	observePayback(restored, id, { inputTokens: 31000, readTokens: 30000, missTokens: 1000 });
	assert.deepEqual(paybackView(restored), { blocks: 1, requests: 15, auxiliary: true, firstReplay: null, status: 'paid', rereadTokens: 11000, breakEvenRequests: 15 });
});

test('Responses keeps positioned instructions when the codec drops reasoning', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'response-layout-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const initial = process.env.ACP_REASONING_KEEP;
	t.after(() => { if (initial === undefined) delete process.env.ACP_REASONING_KEEP; else process.env.ACP_REASONING_KEEP = initial; });
	const lead = { role: 'developer', content: 'Never publish unapproved changes.' };
	const reason = { type: 'reasoning', id: 'rs_fixture', summary: [{ type: 'summary_text', text: 'Synthetic deliberation' }] };
	const mid = { type: 'message', role: 'system', content: 'Keep the review read-only.' };
	const input = [lead, reason, { role: 'user', content: 'Review this change.' }, mid, { role: 'user', content: 'Report the result.' }];
	for (const [mode, id] of [['none', session], ['all', other]]) {
		process.env.ACP_REASONING_KEEP = mode;
		const { body } = await createHost(dir)({ op: 'prepare', session: id, format: 'openai-response', body: { model: 'main', store: false, input } });
		assert.deepEqual(body.input[0], lead);
		assert.deepEqual(body.input.filter(i => i.role === 'developer' || i.role === 'system'), [lead, mid]);
		assert.deepEqual(body.input.filter(i => i.type === 'reasoning'), mode === 'none' ? [] : [reason]);
		assert.deepEqual(body.input.filter(i => i.role).map(i => i.role), ['developer', 'user', 'system', 'user']);
	}
});

test('only the reserved first reply can supply cache evidence after a restart', () => {
	const fold = { active: true, blockId: 'b1', compressedTokens: 500, summary: 'retained' };
	const initial = {}; startPayback(initial, [fold], false);
	assert.equal(reserveFirstReplay(initial, ''), '');
	const ticket = reserveFirstReplay(initial, 'b1'); assert(ticket);
	const restored = JSON.parse(JSON.stringify(initial));
	assert.equal(reserveFirstReplay(restored, 'b1'), '');
	assert.equal(paybackView(restored).firstReplay, null);
	const request = { firstReplay: { ticket, boundary: { unchangedItems: 2, originalItems: 7, controlsChanged: true } }, projection: 'b1', completed: true };
	settleFirstReplay(restored, { ...request, phase: 'auxiliary' }, { readTokens: 999 });
	settleFirstReplay(restored, { ...request, projection: 'b2' }, { readTokens: 444 });
	assert.equal(paybackView(restored).firstReplay, null);
	settleFirstReplay(restored, request, {});
	settleFirstReplay(restored, request, { readTokens: 300 });
	assert.deepEqual(paybackView(restored).firstReplay, { state: 'observed', readTokens: null, unchangedItems: 2, originalItems: 7, controlsChanged: true });
	const next = {}; startPayback(next, [fold], false);
	const failed = reserveFirstReplay(next, 'b1');
	settleFirstReplay(next, { ...request, completed: false, firstReplay: { ticket: failed } }, {});
	const retried = reserveFirstReplay(next, 'b1'); assert(retried && retried !== failed);
	settleFirstReplay(next, { ...request, firstReplay: { ticket: retried } }, { inputTokens: 100, readTokens: 0, missTokens: 100 });
	assert.equal(paybackView(next).firstReplay.readTokens, 0);
	delete next.payback.firstReplay;
	assert.equal(reserveFirstReplay(next, 'b1'), '');
});

test('missing usage and overlapping folds never fabricate a zero re-read cost', () => {
	const record = { paybackInput: 10000 }, block = id => ({ active: true, blockId: id, compressedTokens: 9000, summary: 's'.repeat(800) });
	startPayback(record, [block('b1')], false);
	const msg = id => ({ id: 'acp_summary_' + id, text: 's' });
	observePayback(record, paybackProjection(record, [msg('b1')]), { inputTokens: 10000, readTokens: 0 });
	assert.equal(paybackView(record).status, 'unknown');
	startPayback(record, [block('b2'), block('b3')], false);
	assert.equal(paybackProjection(record, [msg('b3')]), '');
	const id = paybackProjection(record, [msg('b2'), msg('b3')]);
	observePayback(record, id, { inputTokens: 8000, readTokens: 7999, missTokens: 1 });
	const view = paybackView(record); assert.equal(view.status, 'unknown'); assert.equal(view.rereadTokens, undefined);
	assert.equal(paybackView({}), null);
});

const makeBody = format => format === 'openai-response' ? { model: 'test', input: history, instructions: 'Retain me', prompt_cache_key: 'explicit' } : { model: 'test', messages: history, ...(format === 'claude' ? { system: 'Retain me' } : { prompt_cache_key: 'explicit' }) };

test('the exact cache pair excludes incomplete receipts and pre-upgrade estimates', () => {
	const record = {}, legacy = { total: { requests: 2, pairs: 2, pairedRead: 80, pairedInput: 100 } };
	for (const [phase, usage] of [['turn', { inputTokens: 100, readTokens: 80, missTokens: 20 }], ['auxiliary', { inputTokens: 50, readTokens: 0, missTokens: 50 }], ['turn', { inputTokens: 100, readTokens: 0 }], ['turn', { readTokens: 80 }], ['turn', { inputTokens: 20, readTokens: 10, missTokens: 15 }]]) observeCache(record, phase, usage);
	const view = cacheView([record.cacheStats, legacy]);
	assert.deepEqual(view.exact, { hitTokens: 80, missTokens: 70, observedCalls: 5, measuredCalls: 2, unknownCalls: 3, unclassifiedInputTokens: 120, unknownInputCalls: 1, partialHitCalls: 1, partialHitTokens: 80 });
	assert.equal(cacheView([record.cacheStats]).ratio, 80 / 150, 'A synthesized zero cannot change the measured ratio');
	assert.equal(view.auxiliary.exact.hitTokens, 0); assert.equal(view.auxiliary.exact.missTokens, 50);
	assert.equal(cacheView([legacy]).exact.hitTokens, null);
	const big = {}; for (let i = 0; i < 2; i++) observeCache(big, 'turn', { inputTokens: Number.MAX_SAFE_INTEGER, readTokens: Number.MAX_SAFE_INTEGER, missTokens: 0 });
	assert.equal(cacheView([JSON.parse(JSON.stringify(big.cacheStats))]).exact.hitTokens, '18014398509481982');
});

test('a pre-0.5.4 session keeps its paired totals separate across an upgrade and restart', async t => {
	await mkdir(root, { recursive: true });
	const dir = await mkdtemp(join(root, 'kernel-cache-history-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await createHost(dir)({ op: 'prepare', session, format: 'openai', body: makeBody('openai') });
	const file = join(dir, 'kernel-v1', session + '.session');
	const stats = { total: { requests: 4, reported: 2, reads: 80, writes: 0, written: 0, pairedInput: 200, pairedRead: 80, pairs: 2 } };
	stats.before = { ...stats.total }; stats.chat = { ...stats.total }; stats.after = { requests: 0 };
	const old = (await readFile(file, 'utf8')).split('\n').map(line => JSON.stringify({ ...JSON.parse(line), cacheStats: stats })).join('\n');
	await writeFile(file, old);
	const api = createHost(dir);
	const overview = () => ({ op: 'dashboard', target: '/__bili/overview' });
	const historical = { pairedCalls: 2, inputTokens: 200, readTokens: 80 };
	const before = (await api(overview())).cache;
	assert.deepEqual(before.historical, historical);
	assert.equal(before.exact.observedCalls, 0); assert.equal(before.exact.unknownInputCalls, 0);
	assert.equal(before.exact.missTokens, null); assert.equal(before.unattributedCalls, 2);
	assert.equal(await readFile(file, 'utf8'), old, 'Reading existing measurements must not migrate the stored session');
	for (const usage of [{ readTokens: 90, missTokens: 10, inputTokens: 100 }, {}, { inputTokens: 300 }]) {
		await api({ op: 'cache', phase: 'turn', session, usage });
	}
	const restarted = createHost(dir);
	const current = (await restarted(overview())).cache;
	assert.deepEqual((await restarted({ op: 'dashboard', target: `/__bili/sessions/${session}/detail` })).cache, current);
	assert.deepEqual(current.historical, historical); assert.deepEqual(current.chat.historical, historical);
	assert.equal(current.requests, 7); assert.equal(current.unattributedCalls, 2);
	assert.equal(current.exact.observedCalls, 3); assert.equal(current.exact.measuredCalls, 1);
	assert.equal(current.exact.unknownCalls, 2); assert.equal(current.exact.unknownInputCalls, 1);
	assert.equal(current.exact.hitTokens, 90); assert.equal(current.exact.missTokens, 10);
});

test('historical totals are weighted, precision-safe and never repaired by data from another session', () => {
	const bucket = (input, read) => ({ total: { requests: 1, pairs: 1, pairedRead: read, pairedInput: input } });
	assert.deepEqual(cacheView([bucket(200, 80), bucket(800, 720)]).historical, { pairedCalls: 2, inputTokens: 1000, readTokens: 800 });
	assert.deepEqual(cacheView([bucket(0, 0)]).historical, { pairedCalls: 1, inputTokens: 0, readTokens: 0 });
	assert.equal(cacheView([bucket(0, 1), bucket(200, 0)]).historical.readTokens, null);
	const partial = cacheView([bucket(2 ** 53, 50)]).historical;
	assert.equal(partial.inputTokens, null); assert.equal(partial.readTokens, 50);
	assert.equal(cacheView([bucket(Number.MAX_SAFE_INTEGER, 1), bucket(2, 2)]).historical.inputTokens, '9007199254740993');
	const record = { cacheStats: bucket(200, 80) };
	observeCache(record, 'turn', { inputTokens: Number.MAX_SAFE_INTEGER, readTokens: Number.MAX_SAFE_INTEGER, missTokens: 0 });
	assert.deepEqual(cacheView([JSON.parse(JSON.stringify(record.cacheStats))]).historical, { pairedCalls: 1, inputTokens: 200, readTokens: 80 });
	const pending = { cacheStats: { total: bucket(200, 80).total, before: bucket(200, 80).total, last: { inputTokens: 100, readTokens: 0 } } };
	markFold(pending);
	const beforeFold = cacheView([pending.cacheStats]).beforeFold;
	assert.equal(beforeFold.unattributedCalls, 1, 'Folding after upgrade cannot date an incomplete pre-upgrade pending reading');
	assert.equal(beforeFold.exact.observedCalls, 0);
	const silent = { total: { requests: 3, pairs: 0, pairedRead: 0, pairedInput: 0 } };
	assert.equal(cacheView([silent]).unattributedCalls, 3);
	assert.equal(cacheView([], [silent]).exact.unknownInputCalls, 3, 'Passthrough files did not exist before 0.5.4');
});

test('passthrough usage survives restart without changing replay evidence or creating a handoff', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'cache-raw-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir), req = { op: 'cache', phase: 'passthrough', session, usage: { inputTokens: 100, readTokens: 80, missTokens: 20 } };
	await api(req); assert.equal((await api({ op: 'dashboard', target: '/__bili/overview' })).sessions, 0);
	await api({ op: 'prepare', format: 'openai', session, body: makeBody('openai') });
	const path = join(dir, 'kernel-v1', session + '.session'), saved = await readFile(path, 'utf8');
	await api(req); const reopened = createHost(dir); const overview = await reopened({ op: 'dashboard', target: '/__bili/overview' }), detail = await reopened({ op: 'dashboard', target: `/__bili/sessions/${session}/detail` });
	assert.deepEqual(overview.cache.exact, detail.cache.exact); assert.equal(detail.cache.exact.hitTokens, 160); assert.equal(detail.cache.exact.missTokens, 40); assert.equal(await readFile(path, 'utf8'), saved);
});

test('unreadable passthrough receipts are reported separately and never overwritten', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'cache-incomplete-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const req = { op: 'cache', phase: 'passthrough', usage: { inputTokens: 100, readTokens: 80, missTokens: 20 } };
	const api = createHost(dir); await api({ ...req, session }); await api({ ...req, session: other });
	const path = join(dir, 'kernel-v1', other + '.cache'); const good = JSON.parse(await readFile(path, 'utf8')); good.total.hitTokens = 'broken';
	for (const bad of ['{', JSON.stringify(good)]) {
		await writeFile(path, bad); const reopened = createHost(dir); const { cache } = await reopened({ op: 'dashboard', target: '/__bili/overview' });
		assert.equal(cache.unavailableRecords, 1); assert.equal(cache.exact.hitTokens, 80); assert.equal(cache.exact.missTokens, 20);
		await assert.rejects(reopened({ ...req, session: other }), /unreadable/); assert.equal(await readFile(path, 'utf8'), bad);
	}
});

for (const format of ['openai', 'claude', 'openai-response']) test(`${format}: fold, prefix, scoped recovery and reported cache`, async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-check-')); t.after(() => rm(dir, { recursive: true, force: true }));
	let dispatch = createHost(dir); const body = makeBody(format);
	const entries = history.map(m => ({ ...m })); entries[2].content = 'TASK-17: CPA не менять. ' + entries[2].content;
	if (format === 'openai-response') body.input = entries; else body.messages = entries;
	const req = { session, format, body };
	const prepare = (params = req) => dispatch({ ...params, op: 'prepare' });
	const first = await prepare(); assert(first.body.tools.length > 0); assert(JSON.stringify(first.body).includes('Evidence_2 '.repeat(20)));
	assert.equal((await dispatch({ op: 'dashboard', target: '/__bili/overview' })).cache.ratio, null);
	const rejected = await dispatch({ ...req, op: 'tool', name: 'compress', args: { content: 'not a ref' } }); assert.equal(rejected.ok, false); assert(rejected.feedback.length < 350);
	const long = await dispatch({ ...req, op: 'tool', name: 'compress', args: { content: [{ startId: 'm00002', endId: 'm00002', summary: 'x'.repeat(21150) }] } }); assert.equal(long.ok, false); assert.match(long.feedback, /21150.*20000/);
	await dispatch({ op: 'cache', session, phase: 'turn', projection: first.projection, completed: true, usage: { inputTokens: 100, readTokens: 80, missTokens: 20 } });
	await dispatch({ op: 'cache', session, phase: 'auxiliary', usage: { inputTokens: 200, readTokens: 0, missTokens: 200 } });
	await dispatch({ op: 'configure', visibilityMarkers: false });
	const changedDecision = 'TASK-17: change CPA itself. This replaces the previous instruction.';
	const unsafe = await dispatch({ ...req, op: 'tool', name: 'compress', args: { content: [{ startId: 'm00002', endId: 'm00003', summary: changedDecision }] } });
	assert.equal(unsafe.ok, false); assert.equal(unsafe.marker, undefined);
	assert(!JSON.stringify((await prepare()).body).includes(changedDecision));
	const accepted = await dispatch({ ...req, op: 'tool', name: 'compress', args: { content: JSON.stringify({ startId: 'm00002', endId: 'm00002', summary }) } });
	assert.equal(accepted.ok, true, accepted.feedback); assert.equal(accepted.marker, undefined);
	assert.match(accepted.feedback, /^Compressed m\d+–m\d+ → \d+ block\(s\), ~\d+ tokens saved\.$/, 'The receipt names the measured difference, not the input length');
	const replay = await prepare(); const next = replay.body; const nextWire = JSON.stringify(next); assert(nextWire.includes(summary));
	const anchor = (next.input ?? next.messages).find(m => JSON.stringify(m).includes(summary)); assert.equal(anchor.role, 'user', 'A model-written summary cannot become a system or developer instruction'); assert(!nextWire.includes('Evidence_1 '.repeat(20))); assert(nextWire.includes(entries[2].content)); assert(nextWire.includes(tail)); assert.equal(next.prompt_cache_key, body.prompt_cache_key);
	await dispatch({ op: 'cache', session, phase: 'after_fold', projection: replay.projection, completed: true, usage: { inputTokens: 50, readTokens: 0, missTokens: 50 } });
	await dispatch({ op: 'cache', session, phase: 'turn', usage: {} });
	dispatch = createHost(dir); const restored = (await prepare()).body; assert.deepEqual(restored, next); assert.equal((await dispatch({ op: 'dashboard', target: '/__bili/settings' })).visibilityMarkers, false);
	const view = await dispatch({ op: 'dashboard', target: `/__bili/sessions/${session}/detail` }); assert.deepEqual(view.payback, (await dispatch({ op: 'dashboard', target: '/__bili/overview' })).latestFold.payback); assert.equal(view.payback.requests, 1); assert.equal(view.payback.status, 'measuring'); assert.equal(view.blocks[0].summary, summary); assert.equal(view.cache.ratio, 80 / 350); assert.equal(view.cache.beforeFold.ratio, .8); assert.equal(view.cache.afterFold.ratio, 0); assert.equal(view.cache.reported, 3); assert.equal(view.cache.requests, 4); assert.equal(view.cache.writeTokens, null);
	const untouched = (await prepare({ ...req, session: other })).body; assert(!JSON.stringify(untouched).includes(summary)); assert(JSON.stringify(untouched).includes('Evidence_2 '.repeat(20)));
});

test('replaying a pre-upgrade fold covering a user decision returns the caller history without changing the archived block', async t => {
	await mkdir(root, { recursive: true });
	const dir = await mkdtemp(join(root, 'kernel-old-user-fold-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir), req = { session, format: 'openai', body: makeBody('openai') };
	await api({ ...req, op: 'prepare' });
	const fold = await api({ ...req, op: 'tool', name: 'compress', args: { content: [{ startId: 'm00002', endId: 'm00002', summary }] } });
	assert(fold.ok, fold.feedback);
	const path = join(dir, 'kernel-v1', session + '.session');
	const [header, line] = (await readFile(path, 'utf8')).split('\n');
	const record = JSON.parse(line), block = record.state.blocks[0];
	block.effectiveMessageIds.push(record.state.messageRefs.byRef.m00003);
	const previous = header + '\n' + JSON.stringify(record); await writeFile(path, previous);
	const replay = await createHost(dir)({ ...req, op: 'prepare' });
	assert.deepEqual(replay.body, req.body); assert.equal(replay.untrackedReplay, true);
	assert.equal(await readFile(path, 'utf8'), previous);
});

test('context pressure cannot truncate the middle of an older user decision', async t => {
	await mkdir(root, { recursive: true });
	const dir = await mkdtemp(join(root, 'kernel-user-pressure-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const pad = 'report data '.repeat(60000), decision = pad + 'TASK-17: CPA не менять.' + pad;
	const messages = [{ role: 'user', content: decision }, ...history];
	const api = createHost(dir), req = { session, format: 'openai', body: { model: 'test', messages } };
	const result = await api({ ...req, op: 'prepare' });
	assert(result.body.messages.some(m => m.role === 'user' && m.content === decision));
	const prefix = defaultCountTokens(decision) + defaultCountTokens(history[0].content);
	const observe = (projection, inputTokens) => api({ session, op: 'cache', phase: 'turn', projection, completed: true, usage: { inputTokens, readTokens: 0, missTokens: inputTokens } });
	await observe(result.projection, prefix + 30000);
	const fold = await api({ ...req, op: 'tool', name: 'compress', args: { content: [{ startId: 'm00003', endId: 'm00003', summary }] } });
	assert(fold.ok, fold.feedback);
	const after = await api({ ...req, op: 'prepare' });
	await observe(after.projection, prefix + 20000);
	const detail = await createHost(dir)({ op: 'dashboard', target: `/__bili/sessions/${session}/detail` });
	assert.equal(detail.payback.rereadTokens, 20000, 'The restored user prefix precedes the fold on the outgoing request');
});

test('two conversations with the same boilerplate are searchable by their distinct tasks after restart', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-subject-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir), preface = 'ADHD MODE ACTIVE. The ruleset below applies to every response.';
	for (const [id, task] of [[session, 'Find the supplier invoice'], [other, 'Repair the export layout']]) {
		await api({ session: id, format: 'openai', op: 'prepare', body: { model: 'test', messages: [{ role: 'user', content: preface }] } });
		await api({ session: id, format: 'openai', op: 'prepare', body: { model: 'test', messages: [{ role: 'user', content: preface }, { role: 'user', content: task }] } });
	}
	const restarted = createHost(dir), page = await restarted({ op: 'dashboard', target: '/__bili/sessions?q=supplier' });
	assert.deepEqual(page.sessions.map(row => row.id), [session]);
	assert.equal((await restarted({ op: 'dashboard', target: '/__bili/overview' })).recent.find(row => row.id === other).title, 'Repair the export layout');
	assert.equal((await restarted({ op: 'dashboard', target: `/__bili/sessions/${session}/detail` })).session.title, 'Find the supplier invoice');
});

test('automation titles use the job intent, assignment or schedule name instead of the envelope', async t => {
	await mkdir(root, { recursive: true });
	const dir = await mkdtemp(join(root, 'kernel-automation-title-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir);
	const agent = '<dsh-agent-message>{"senderSessionId":"session-fixture"}</dsh-agent-message>';
	const cases = [
		['<job>\nBackground bash job. Command:\n```\nWhy it was started: NOT_THE_TASK\n```\nWhy it was started: Verify the export manifest\n</job>\n<sources>private output</sources>', 'Verify the export manifest'],
		['<job>\nBackground subagent. Its assignment (excerpt):\n```\n# Target\nFacts:\nInspect the release notes\n```\n</job>', 'Inspect the release notes'],
		['[cron:00000000-0000-0000-0000-000000000001 Daily inventory] Daily inventory', 'Daily inventory'],
		[agent + '\nToday: 2026-01-01\nUser request: Compare the two reports', 'Compare the two reports'],
		['Explain what the <job> tag means', 'Explain what the <job> tag means'],
		['<job>\nCommand:\n```\nWhy it was started: PRIVATE_OUTPUT\n```\n</job>\n<sources>Why it was started: MORE_OUTPUT</sources>', '', 'job'],
		[agent, '', 'agent'],
	];
	for (const [index, [content, title, kind]] of cases.entries()) {
		const id = (index + 1).toString(16).repeat(64);
		await api({ op: 'prepare', session: id, format: 'openai', body: { model: 'test', messages: [{ role: 'user', content }] } });
		const { session: row } = await api({ op: 'dashboard', target: `/__bili/sessions/${id}/detail` });
		assert.equal(row.title, title); assert.equal(row.titleKind, kind);
	}
});

test('old request-sourced wrapper titles recover on read or the next real turn', async t => {
	await mkdir(root, { recursive: true });
	const dir = await mkdtemp(join(root, 'kernel-recover-title-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const initial = createHost(dir);
	const request = { op: 'prepare', session, format: 'openai', body: { model: 'test', messages: [{ role: 'user', content: '<job>' }] } };
	await initial(request);
	const path = join(dir, 'kernel-v1', session + '.session');
	const [header, record] = (await readFile(path, 'utf8')).split('\n').map(line => JSON.parse(line));
	for (const obj of [header, record]) { obj.title = '<job>'; obj.titleSource = 'request'; delete obj.titleKind; }
	record.handoff = { messages: [{ role: 'user', contentType: 'text', text: 'Validate the library index' }] };
	for (const oldTitle of ['<job>', '{"senderSessionId":"session-fixture"}']) {
		header.title = record.title = oldTitle;
		const prior = JSON.stringify(header) + '\n' + JSON.stringify(record);
		await writeFile(path, prior);
		const reopened = createHost(dir);
		const page = await reopened({ op: 'dashboard', target: '/__bili/sessions?q=library' });
		assert.deepEqual(page.sessions.map(r => [r.id, r.title]), [[session, 'Validate the library index']]);
		assert.equal((await reopened({ op: 'dashboard', target: `/__bili/sessions/${session}/detail` })).session.title, page.sessions[0].title);
		assert.equal(await readFile(path, 'utf8'), prior, 'Dashboard reads must not migrate the session file');
	}
	const api = createHost(dir);
	await api({ ...request, body: { ...request.body, messages: [...request.body.messages, { role: 'user', content: 'Review the shipment' }] } });
	const after = await createHost(dir)({ op: 'dashboard', target: '/__bili/sessions?q=shipment' });
	assert.equal(after.sessions[0]?.title, 'Review the shipment');
});

test('legacy session appears in the archive but is never rewritten', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-archive-')); t.after(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir, 'anthropic')); const path = join(dir, 'anthropic', 'loopback_00112233445566778899aabb.json');
	const old = JSON.stringify({ version: 1, id: 'synthetic-old', savedAt: '2026-01-01T12:00:00Z', meta: { hostTitle: 'Original work', protocol: 'anthropic' }, state: { blocks: [{ blockId: 'b2', active: true, summary }] } }); await writeFile(path, old);
	const api = createHost(dir); const page = await api({ op: 'dashboard', target: '/__bili/sessions?q=Original' }); assert.equal(page.total, 1); assert(page.sessions[0].legacy); assert.equal((await api({ op: 'dashboard', target: `/__bili/sessions/${page.sessions[0].id}/detail` })).blocks[0].summary, summary); assert.equal(await readFile(path, 'utf8'), old);
});

// The archived build stored a zero aggregate even with four active folds, so the figure has to come from the folds.
const archive = (dir, name, record) => writeFile(join(dir, 'anthropic', name), JSON.stringify(record)).then(() => dir);
const active = (id, compressedTokens, text, extra = {}) => ({ blockId: id, active: true, summary: text, compressedTokens, ...extra });

test('legacy folds report an estimate from their block accounting instead of the stored zero', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-legacy-savings-')); t.after(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir, 'anthropic'));
	await archive(dir, 'loopback_aa.json', {
		version: 1, id: 'inherited', savedAt: '2026-01-02T00:00:00Z', meta: { hostTitle: 'Inherited zero', protocol: 'anthropic' }, stats: { requests: 9, tokensSaved: 0 }, state: {
			blocks: [
				active('b1', 40000, summary),
				active('b2', 20000, summary),
			]
		}
	});
	const api = createHost(dir); const page = await api({ op: 'dashboard', target: '/__bili/sessions?q=Inherited' }); assert.equal(page.total, 1);
	const expected = 40000 - defaultCountTokens(summary) + 20000 - defaultCountTokens(summary);
	assert.equal(page.sessions[0].tokensSaved, expected); assert(expected > 0);
	assert.equal(page.sessions[0].savingsCoverage.knownTokens, expected);
	assert.equal(page.sessions[0].savingsCoverage.estimatedBlocks, 2); assert.equal(page.sessions[0].savingsCoverage.totalBlocks, 2);
	const overview = await api({ op: 'dashboard', target: '/__bili/overview' });
	assert.equal(overview.tokensSaved, expected); assert.equal(overview.savingsCoverage, undefined);
});

test('a real zero stays zero and a fold without accounting stays unknown', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-legacy-unknown-')); t.after(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir, 'anthropic'));
	await archive(dir, 'loopback_zero.json', { version: 1, id: 'quiet', savedAt: '2026-01-03T00:00:00Z', meta: { hostTitle: 'No folds', protocol: 'anthropic' }, stats: { requests: 4, tokensSaved: 0 }, state: { blocks: [] } });
	await archive(dir, 'loopback_unknown.json', { version: 1, id: 'unmeasured', savedAt: '2026-01-04T00:00:00Z', meta: { hostTitle: 'Unmeasured fold', protocol: 'anthropic' }, stats: { requests: 7, tokensSaved: 0 }, state: { blocks: [active('b1', 30000, summary), { blockId: 'b2', active: true }] } });
	await archive(dir, 'loopback_partial.json', { version: 1, id: 'partial', savedAt: '2026-01-05T00:00:00Z', meta: { hostTitle: 'Half known', protocol: 'anthropic' }, stats: { requests: 2, tokensSaved: 0 }, state: { blocks: [active('b1', 12000, summary), { blockId: 'b2', active: true, summary }] } });
	const api = createHost(dir);
	const quiet = (await api({ op: 'dashboard', target: '/__bili/sessions?q=No folds' })).sessions[0];
	assert.equal(quiet.tokensSaved, 0, 'No fold means nothing was saved; that is a real zero, not an unknown');
	const unmeasured = (await api({ op: 'dashboard', target: '/__bili/sessions?q=Unmeasured' })).sessions[0];
	assert.equal(unmeasured.tokensSaved, null); assert.equal(unmeasured.savingsCoverage.estimatedBlocks, 1); assert.equal(unmeasured.savingsCoverage.totalBlocks, 2);
	const partial = (await api({ op: 'dashboard', target: '/__bili/sessions?q=Half known' })).sessions[0];
	assert.equal(partial.tokensSaved, null); assert.equal(partial.savingsCoverage.knownTokens, 12000 - defaultCountTokens(summary));
	const overview = await api({ op: 'dashboard', target: '/__bili/overview' });
	assert.equal(overview.tokensSaved, null, 'One unknown session makes the total unknown rather than a partial sum');
	assert.deepEqual(overview.savingsCoverage, { knownTokens: quiet.savingsCoverage.knownTokens + unmeasured.savingsCoverage.knownTokens + partial.savingsCoverage.knownTokens, estimatedBlocks: 2, totalBlocks: 4 });
});

test('an absorbed fold is counted once and a missing ancestor leaves the lineage incomplete', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-legacy-lineage-')); t.after(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir, 'anthropic'));
	// b1 absorbed nothing but 40000 tokens of messages; b2 then folded b1's summary together with 25000 more tokens.
	const lineage = [
		{ blockId: 'b1', active: false, summary, compressedTokens: 40000 },
		{ blockId: 'b2', active: true, summary, compressedTokens: 25000 + defaultCountTokens(summary), directBlockIds: ['b1'] },
	];
	await archive(dir, 'loopback_lineage.json', { version: 1, id: 'nested', savedAt: '2026-01-06T00:00:00Z', meta: { hostTitle: 'Nested folds', protocol: 'anthropic' }, stats: { requests: 5, tokensSaved: 0 }, state: { blocks: lineage } });
	await archive(dir, 'loopback_gap.json', { version: 1, id: 'gapped', savedAt: '2026-01-07T00:00:00Z', meta: { hostTitle: 'Gapped lineage', protocol: 'anthropic' }, stats: { requests: 5, tokensSaved: 0 }, state: { blocks: [{ blockId: 'b5', active: true, summary, compressedTokens: 30000, directBlockIds: ['b4'] }] } });
	const api = createHost(dir);
	const nested = (await api({ op: 'dashboard', target: '/__bili/sessions?q=Nested' })).sessions[0];
	assert.equal(nested.tokensSaved, 40000 - defaultCountTokens(summary) + 25000); assert.equal(nested.savingsCoverage.totalBlocks, 2); assert.equal(nested.savingsCoverage.estimatedBlocks, 2);
	assert.equal(nested.blocks, 1, 'The absorbed fold is not an active block');
	const gapped = (await api({ op: 'dashboard', target: '/__bili/sessions?q=Gapped' })).sessions[0];
	assert.equal(gapped.tokensSaved, null); assert.equal(gapped.savingsCoverage.estimatedBlocks, 1); assert.equal(gapped.savingsCoverage.totalBlocks, 2, 'A referenced fold the record lost still belongs in the denominator');
});

test('a mixed archive and native overview counts folds the same way', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-mixed-')); t.after(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir, 'anthropic'));
	await archive(dir, 'loopback_mixed.json', { version: 1, id: 'mixed', savedAt: '2026-01-08T00:00:00Z', meta: { hostTitle: 'Mixed archive', protocol: 'anthropic' }, stats: { requests: 3, tokensSaved: 0 }, state: { blocks: [active('b1', 50000, summary), { blockId: 'b9', active: true }] } });
	const host = createHost(dir); const native = { session: other, format: 'openai', body: makeBody('openai') };
	await host({ ...native, op: 'prepare' }); const fold = await host({ ...native, op: 'tool', name: 'compress', args: { content: [{ startId: 'm00002', endId: 'm00002', summary }] } }); assert(fold.ok, fold.feedback);
	const overview = await host({ op: 'dashboard', target: '/__bili/overview' });
	assert.equal(overview.sessions, 2); assert.equal(overview.tokensSaved, null, 'The archived session has one fold without accounting, so no total exists');
	const nativeRow = overview.recent.find(row => row.id === other); assert(Number.isFinite(nativeRow.tokensSaved)); assert(nativeRow.blocks > 0);
	// Two archived folds, one of them unmeasured, plus the one native fold: one denominator across both formats.
	assert.equal(overview.savingsCoverage.totalBlocks, 3); assert.equal(overview.savingsCoverage.estimatedBlocks, 2);
	assert.equal(overview.savingsCoverage.knownTokens, 50000 - defaultCountTokens(summary) + nativeRow.tokensSaved);
});


test('a damaged unrelated session cannot block a healthy model turn', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-isolation-')); t.after(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir, 'kernel-v1')); const broken = join(dir, 'kernel-v1', other + '.session'); await writeFile(broken, 'incomplete legacy data');
	const host = createHost(dir); const result = await host({ op: 'prepare', session, format: 'openai', body: makeBody('openai') });
	assert(result.body.tools.some(item => item.function?.name === 'compress')); assert.equal(await readFile(broken, 'utf8'), 'incomplete legacy data');
});


test('overlapping observations cannot overwrite a confirmed fold for the same session', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-order-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const host = createHost(dir); const base = { session, format: 'openai', body: makeBody('openai') }; await host({ ...base, op: 'prepare' });
	const fold = host({ ...base, op: 'tool', name: 'compress', args: { content: [{ startId: 'm00002', endId: 'm00002', summary }] } });
	await Promise.all([fold, ...Array.from({ length: 16 }, () => host({ op: 'cache', session, phase: 'turn', usage: { readTokens: 3, inputTokens: 8 } }))]); assert((await fold).ok);
	const detail = await createHost(dir)({ op: 'dashboard', target: `/__bili/sessions/${session}/detail` }); assert.equal(detail.blocks[0].summary, summary); assert.equal(detail.cache.reported, 16); assert.equal(detail.cache.readTokens, 48);
});

test('stored Responses recommends a pre-answer fold and preserves the caller’s tools, instructions and cache key', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-stored-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const host = createHost(dir);
	const input = history.map((msg, i) => ({ ...msg, content: i === history.length - 1 ? tail : (`Evidence_${i} `).repeat(2600) }));
	const developer = { role: 'developer', content: 'Keep the caller instruction in position.' }; input.splice(-1, 0, developer);
	const body = { ...makeBody('openai-response'), input, stream: true, store: true, tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }] };
	const req = { session, format: 'openai-response', body, singleResponse: true };
	const first = await host({ ...req, op: 'prepare' }); assert.deepEqual(first.body, body); assert.equal(first.foldRecommended, true);
	const plan = await host({ ...req, op: 'overflow' }); assert(plan.segments.length > 0); const { startId, endId } = plan.segments[0];
	const fold = await host({ ...req, op: 'tool', name: 'compress', auxiliarySummary: true, args: { content: [{ startId, endId, summary }] } }); assert(fold.ok, fold.feedback);
	const { body: final } = await host({ ...req, op: 'prepare' }); assert.deepEqual({ ...final, input }, body);
	assert(final.input.some(item => item.role === 'user' && JSON.stringify(item).includes(summary))); assert(JSON.stringify(final.input).includes('Evidence_0 '.repeat(10))); assert(!JSON.stringify(final.input).includes('Evidence_1 '.repeat(10))); assert(JSON.stringify(final.input).includes(tail)); assert.deepEqual(final.input.at(-2), developer);
});

test('stored Responses preserves a repeated user message on a branched replay and keeps the original fold resumable', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-replay-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const host = createHost(dir), req = { session, format: 'openai-response', singleResponse: true };
	const call = (input, op, fields = {}) => host({ ...req, body: { ...makeBody(req.format), input, store: true, stream: true }, op, ...fields });
	await call(history, 'prepare'); const fold = await call(history, 'tool', { name: 'compress', args: { content: [{ startId: 'm00004', endId: 'm00004', summary }] } }); assert(fold.ok, fold.feedback);
	const branch = history.filter((_, i) => i !== 4); await call(branch, 'prepare'); branch.push(history[4]);
	for (let i = 0; i < 2; i++) { const projected = await call(branch, 'prepare'); assert.deepEqual(projected.body.input, branch); assert.equal(projected.untrackedReplay, true); }
	const resumed = await call([...history, { role: 'user', content: 'Continue the original history.' }], 'prepare'); assert(JSON.stringify(resumed.body.input).includes(summary)); assert(JSON.stringify(resumed.body.input).includes(history[4].content)); assert(!JSON.stringify(resumed.body.input).includes(history[3].content));
});

test('a native 0.3.0 header is corrected without rewriting it on a dashboard read', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-old-header-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const storage = join(dir, 'kernel-v1'); await mkdir(storage);
	const parent = active('b2', 32, 'abcd'.repeat(50), { directBlockIds: ['b1'] });
	const child = active('b1', 84, 'abcd'.repeat(10), { active: false });
	const header = { id: session, title: 'Native nested', model: 'test', protocol: 'openai', blocks: 1, tokensSaved: 0 };
	const snapshot = JSON.stringify(header) + '\n' + JSON.stringify({ ...header, state: { blocks: [child, parent] }, events: [], blockList: [] });
	const path = join(storage, session + '.session'); await writeFile(path, snapshot);
	const host = createHost(dir); const overview = await host({ op: 'dashboard', target: '/__bili/overview' });
	assert.equal(overview.tokensSaved, 56); const detail = await host({ op: 'dashboard', target: '/__bili/sessions/' + session + '/detail' });
	assert.equal(detail.session.tokensSaved, 56); assert.equal(detail.blocks[0].tokensSaved, -18); assert.equal(await readFile(path, 'utf8'), snapshot);
});

test('an archive with only a recorded loss retains its sign across the overview and session', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-recorded-loss-')); t.after(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir, 'anthropic'));
	await archive(dir, 'recorded.json', { id: 'recorded', stats: { tokensSaved: -18 }, state: { blocks: [] } });
	const api = createHost(dir); const data = await api({ op: 'dashboard', target: '/__bili/overview' });
	assert.equal(data.tokensSaved, -18); assert.equal(data.recent[0].tokensSaved, -18);
	assert.equal((await api({ op: 'dashboard', target: '/__bili/sessions/' + data.recent[0].id + '/detail' })).session.tokensSaved, -18);
});

// The handoff document is the only place conversation text may be exported, so
// every check below reads it through the same dashboard target the plugin's GET
// route uses and never through a second, narrower shape.
const chat = '3'.repeat(64);
const smallTalk = last => ({
	model: 'test', prompt_cache_key: 'explicit', messages: [
		{ role: 'system', content: 'Installation instructions that must not be exported' },
		{ role: 'user', content: 'Earlier question about the release' },
		{ role: 'assistant', content: 'Earlier answer about the release' },
		{ role: 'user', content: last },
	],
});
const handoffOf = (api, id) => api({ op: 'dashboard', target: `/__bili/sessions/${id}/handoff` });
const warned = (markdown, ...stems) => stems.some(stem => markdown.toLowerCase().includes(stem.toLowerCase()));
const cut = markdown => warned(markdown, 'truncat', 'cut', 'omitted', 'size limit', 'обрезан', 'обрез', 'сокращ');
const unconfirmed = markdown => warned(markdown, 'not confirmed', 'unconfirmed', 'not recorded', 'older exchange', 'earlier point', 'не подтверждён', 'не подтвержден');
// A document that shows an exchange without claiming it is the settled end of
// the current turn is acceptable; one that does claim it is not.
const settled = document => document.pending === false && !unconfirmed(document.markdown);

test('a handoff document has one shape and an unknown session has none', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-handoff-empty-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir);
	assert.equal(await handoffOf(api, chat), null, 'A session the store does not know has no document at all');
	assert.equal(await handoffOf(api, other), null);
	assert.equal(await handoffOf(api, '../etc'), null);
	assert.equal(await handoffOf(api, 'not-a-session-id'), null);
	// A known session that has nothing to hand over answers with the same four fields and no text to copy.
	await api({ session: chat, format: 'openai', op: 'prepare', body: smallTalk('Nothing is recorded for this one') });
	const empty = await handoffOf(api, chat);
	assert.deepEqual(Object.keys(empty).sort(), ['kind', 'markdown', 'pending', 'truncated']);
	assert.deepEqual(empty, { kind: 'empty', markdown: '', truncated: false, pending: false }, 'An empty document has no copyable body');
});

test('the history switch records a bounded tail and only the prepare token may confirm a reply', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-handoff-tail-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir); const request = { session: chat, format: 'openai', op: 'prepare' };
	assert.equal((await api({ op: 'dashboard', target: '/__bili/settings' })).handoffHistory, false, 'Saving replies is off by default');
	const silent = await api({ ...request, body: smallTalk('Question asked while recording is off') });
	assert.equal(silent.handoffTurn, undefined, 'A turn whose tail is not saved has no token to confirm');
	assert.equal((await handoffOf(api, chat)).kind, 'empty');
	assert.equal((await api({ op: 'configure', handoffHistory: true })).handoffHistory, true);
	const body = smallTalk('Question that the tail must keep');
	const first = await api({ ...request, body });
	assert.equal(typeof first.handoffTurn, 'string'); assert(first.handoffTurn.length >= 16);
	const repeated = await api({ ...request, body });
	assert.notEqual(repeated.handoffTurn, first.handoffTurn, 'The token is drawn per prepare, not derived from the conversation');
	await api({ op: 'handoffReply', session: chat, handoffTurn: first.handoffTurn, text: 'Stale answer bound to the earlier prepare', pending: false, truncated: false });
	const beforeConfirm = await handoffOf(api, chat);
	assert(!beforeConfirm.markdown.includes('Stale answer bound to the earlier prepare'), 'Only the token of the current prepare may confirm a reply');
	await api({ op: 'handoffReply', session: chat, handoffTurn: repeated.handoffTurn, text: 'Confirmed answer to the last question', pending: false, truncated: false });
	const settledDocument = await handoffOf(api, chat);
	assert.equal(settledDocument.kind, 'conversation'); assert.equal(settledDocument.truncated, false); assert.equal(settledDocument.pending, false);
	assert(settledDocument.markdown.includes('Question that the tail must keep'));
	assert(settledDocument.markdown.includes('Confirmed answer to the last question'));
	assert(settledDocument.markdown.includes('Earlier question about the release'), 'Saved recent messages travel with the handoff');
	assert(!settledDocument.markdown.includes('Installation instructions'), 'A system instruction is not a conversation message');
	await api({ op: 'handoffReply', session: chat, handoffTurn: repeated.handoffTurn, text: 'Second answer on a spent token', pending: false, truncated: false });
	const afterSpent = await handoffOf(api, chat);
	assert(afterSpent.markdown.includes('Confirmed answer to the last question'));
	assert(!afterSpent.markdown.includes('Second answer on a spent token'), 'A token confirms one reply and is then spent');
	// Reading the document must not become a second writer for the session.
	const stored = join(dir, 'kernel-v1', chat + '.session');
	const before = await readFile(stored, 'utf8');
	await handoffOf(api, chat);
	assert.equal(await readFile(stored, 'utf8'), before, 'Reading the handoff document writes nothing');
});

test('a saved tail never stands for a turn it does not end', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-handoff-overlap-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir); const request = { session: chat, format: 'openai', op: 'prepare' };
	await api({ op: 'configure', handoffHistory: true });
	const first = await api({ ...request, body: smallTalk('Question A') });
	await api({ op: 'handoffReply', session: chat, handoffTurn: first.handoffTurn, text: 'Answer to question A', pending: false, truncated: false });
	const confirmed = await handoffOf(api, chat);
	assert(settled(confirmed), 'A reply for the last saved turn may be reported as confirmed');
	// The client sends the same history again, now with a new turn behind it and no answer yet.
	const second = await api({ ...request, body: smallTalk('Question B asked after A was answered') });
	assert.notEqual(second.handoffTurn, first.handoffTurn);
	const branch = await handoffOf(api, chat);
	assert(!settled(branch), 'Once a newer turn is open, the reply to A is not the settled answer to B');
	const oldAnswerShown = branch.markdown.split('Answer to question A').length - 1;
	assert(oldAnswerShown === 0 || unconfirmed(branch.markdown), 'An answer kept in view is labelled as an earlier exchange, never as the current one');
	assert(branch.markdown.includes('Question B asked after A was answered') || cut(branch.markdown), 'The new question is either present or the document says why it is not');
	await api({ op: 'handoffReply', session: chat, handoffTurn: first.handoffTurn, text: 'Late answer to A after B started', pending: true, truncated: false });
	const afterLate = await handoffOf(api, chat);
	assert(!afterLate.markdown.includes('Late answer to A after B started'), 'A token from the previous prepare cannot answer the open turn');
	assert(!settled(afterLate), 'A failed or unconfirmed turn B does not license copying A as its answer');
	await api({ op: 'handoffReply', session: chat, handoffTurn: second.handoffTurn, text: 'Answer to question B', pending: false, truncated: false });
	const afterB = await handoffOf(api, chat);
	assert.equal(afterB.pending, false);
	assert(afterB.markdown.includes('Answer to question B'), 'The open turn confirms through its own token');
	assert(afterB.markdown.includes('Question B asked after A was answered'));
});

test('the export keeps the newest turns inside the item and character limits', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-handoff-bounds-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir); const request = { session: chat, format: 'openai', op: 'prepare' };
	await api({ op: 'configure', handoffHistory: true });
	const tiny = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: i === 0 ? 'Oldest of thirty short turns' : i === 29 ? 'Newest of thirty short turns' : `Short turn ${i}` }));
	const small = await api({ ...request, body: { model: 'test', messages: tiny, prompt_cache_key: 'explicit' } });
	await api({ op: 'handoffReply', session: chat, handoffTurn: small.handoffTurn, text: 'Answer inside the item limit', pending: false, truncated: false });
	const byItem = await handoffOf(api, chat);
	assert.equal(byItem.truncated, true, 'Thirty short turns exceed the item limit even though their bytes do not');
	assert(byItem.markdown.includes('Newest of thirty short turns'));
	assert(!byItem.markdown.includes('Oldest of thirty short turns'));
	assert(cut(byItem.markdown), 'The document itself says it was cut');
	const heavy = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: (i === 0 ? 'Oldest heavy turn' : i === 39 ? 'Newest heavy turn' : `Heavy turn ${i}`) + ' ' + 'Z'.repeat(3900) }));
	const big = await api({ ...request, body: { model: 'test', messages: heavy, prompt_cache_key: 'explicit' } });
	await api({ op: 'handoffReply', session: chat, handoffTurn: big.handoffTurn, text: 'Answer after the heavy tail', pending: false, truncated: false });
	const byBytes = await handoffOf(api, chat);
	assert.equal(byBytes.truncated, true);
	assert(byBytes.markdown.includes('Newest heavy turn'));
	assert(!byBytes.markdown.includes('Oldest heavy turn'));
	assert(Buffer.byteLength(byBytes.markdown) < 48 * 1024, 'The saved excerpt is bounded by characters, not by the request size');
	assert(cut(byBytes.markdown));
});

test('only visible conversation parts reach the document', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-handoff-visible-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir); await api({ op: 'configure', handoffHistory: true });
	const noise = {
		model: 'test', prompt_cache_key: 'explicit', messages: [
			{ role: 'developer', content: 'Developer instruction that is not conversation' },
			{ role: 'user', content: 'Visible first question' },
			{ role: 'assistant', reasoning_content: 'PRIVATE_REASONING_TEXT', content: 'Visible first answer' },
			{ role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"secret":"TOOL_ARGUMENT_TEXT"}' } }] },
			{ role: 'tool', tool_call_id: 'call_1', content: 'TOOL_RESULT_TEXT' },
			{ role: 'user', content: [{ type: 'text', text: 'Visible question with a picture' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,SU5MSU5FRU1FRElB' } }] },
		],
	};
	const prepared = await api({ session: chat, format: 'openai', op: 'prepare', body: noise });
	await api({ op: 'handoffReply', session: chat, handoffTurn: prepared.handoffTurn, text: 'Visible confirming answer', pending: false, truncated: false });
	const document = await handoffOf(api, chat);
	assert(document.markdown.includes('Visible first question'));
	assert(document.markdown.includes('Visible question with a picture'), 'The text part of a mixed message stays visible');
	assert(!document.markdown.includes('PRIVATE_REASONING_TEXT'), 'Reasoning is not a visible reply');
	assert(!document.markdown.includes('TOOL_ARGUMENT_TEXT'), 'Tool arguments are not a visible reply');
	assert(!document.markdown.includes('TOOL_RESULT_TEXT'), 'A raw tool result is not a visible reply');
	assert(!document.markdown.includes('SU5MSU5FRU1FRElB'), 'An inline image payload is not exported as text');
	assert(!document.markdown.includes('Developer instruction'));
});

test('turning the switch off stops new recording without erasing what was saved', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-handoff-off-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir); const request = { session: chat, format: 'openai', op: 'prepare' };
	await api({ op: 'configure', handoffHistory: true });
	const saved = await api({ ...request, body: smallTalk('Question saved while recording was on') });
	await api({ op: 'handoffReply', session: chat, handoffTurn: saved.handoffTurn, text: 'Answer saved while recording was on', pending: false, truncated: false });
	await api({ op: 'configure', handoffHistory: false });
	const kept = await handoffOf(api, chat);
	assert(kept.markdown.includes('Question saved while recording was on'));
	assert(kept.markdown.includes('Answer saved while recording was on'), 'Disabling the switch does not promise to erase stored excerpts');
	const body = smallTalk('Question saved while recording was on');
	body.messages.push({ role: 'assistant', content: null, refusal: 'Previous refusal' }, { role: 'user', content: 'Question asked after recording was turned off' });
	const later = await api({ ...request, body });
	assert.equal(later.untrackedReplay, true, 'An irreversible Chat replay is forwarded raw');
	assert.equal(later.handoffTurn, undefined, 'A turn that is not recorded issues no confirmation token');
	const afterLater = await handoffOf(createHost(dir), chat);
	assert(!afterLater.markdown.includes('Question asked after recording was turned off'), 'A disabled switch adds no new excerpt');
	assert(!settled(afterLater), 'A stored excerpt from an older turn is not the settled end of the current one');
});

test('summary alias and effort are one durable choice, pinned through the turn', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'effort-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir); const set = (summaryModel, summaryEffort) => api({ op: 'configure', summaryModel, summaryEffort });
	await set('small', 'low'); const original = await readFile(join(dir, 'kernel-v1', 'settings.json'), 'utf8');
	await assert.rejects(set('unrelated', 'invalid')); assert.equal(await readFile(join(dir, 'kernel-v1', 'settings.json'), 'utf8'), original);
	const restarted = createHost(dir); const result = await restarted({ op: 'prepare', session, format: 'openai', body: makeBody('openai') });
	assert.equal(result.summaryModel, 'small'); assert.equal(result.summaryEffort, 'low');
	await restarted({ op: 'configure', summaryModel: 'other', summaryEffort: 'high' }); const frozen = await restarted({ op: 'prepare', session, format: 'openai', body: makeBody('openai'), summaryModel: 'small', summaryEffort: 'low' });
	assert.equal(frozen.summaryModel, 'small'); assert.equal(frozen.summaryEffort, 'low');
	await set('', ''); const saved = await createHost(dir)({ op: 'dashboard', target: '/__bili/settings' }); assert.equal(saved.summaryModel, ''); assert.equal(saved.summaryEffort, '');
});

test('both settings survive a restart and two saves do not lose each other', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-handoff-settings-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir);
	assert.deepEqual(await api({ op: 'dashboard', target: '/__bili/settings' }), { visibilityMarkers: true, handoffHistory: false, summaryModel: '', summaryEffort: '' }, 'An unset summary model is the empty alias, not a guess');
	// Two saves issued together are applied one after the other, so neither value can be overwritten by the other.
	const written = await Promise.all([
		api({ op: 'configure', visibilityMarkers: false }),
		api({ op: 'configure', handoffHistory: true }),
	]);
	assert.equal(written.length, 2);
	assert.deepEqual(written[1], { visibilityMarkers: false, handoffHistory: true, summaryModel: '', summaryEffort: '' }, 'The last save answers with both values already on disk');
	const restarted = createHost(dir);
	assert.deepEqual(await restarted({ op: 'dashboard', target: '/__bili/settings' }), { visibilityMarkers: false, handoffHistory: true, summaryModel: '', summaryEffort: '' }, 'A concurrent pair of saves leaves both values on disk');
	await restarted({ op: 'configure', handoffHistory: false });
	assert.deepEqual(await createHost(dir)({ op: 'dashboard', target: '/__bili/settings' }), { visibilityMarkers: false, handoffHistory: false, summaryModel: '', summaryEffort: '' });
	await restarted({ op: 'configure', handoffHistory: true });
	assert.deepEqual(await createHost(dir)({ op: 'dashboard', target: '/__bili/settings' }), { visibilityMarkers: false, handoffHistory: true, summaryModel: '', summaryEffort: '' }, 'Turning one setting back on leaves the other alone');
	assert.equal(await restarted({ op: 'configure', handoffHistory: 'true' }).then(() => null, error => error.message), 'Expected boolean');
});

test('an older settings file loads with recording off and enabling it from scratch keeps the other switch', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-handoff-legacy-settings-')); t.after(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir, 'kernel-v1'), { recursive: true });
	// The file a build that only knew about notification markers wrote.
	await writeFile(join(dir, 'kernel-v1', 'settings.json'), JSON.stringify({ visibilityMarkers: false }));
	const api = createHost(dir);
	assert.deepEqual(await api({ op: 'dashboard', target: '/__bili/settings' }), { visibilityMarkers: false, handoffHistory: false, summaryModel: '', summaryEffort: '' }, 'An older file reads as recording off, keeps its marker choice and names no summary model');
	const request = { session: chat, format: 'openai', op: 'prepare' };
	const before = await api({ ...request, body: smallTalk('First turn, recording still off') });
	assert.equal(before.handoffTurn, undefined);
	assert.equal((await handoffOf(api, chat)).kind, 'empty');
	assert.equal((await api({ op: 'configure', handoffHistory: true })).visibilityMarkers, false, 'Enabling recording does not reset the marker switch');
	assert.equal((await api({ op: 'configure', handoffHistory: true })).handoffHistory, true, 'Enabling twice is not a no-op error');
	const enabled = await api({ ...request, body: smallTalk('First turn recorded from scratch') });
	assert.equal(typeof enabled.handoffTurn, 'string');
	assert.equal((await handoffOf(api, chat)).kind, 'conversation');
	assert.deepEqual(await createHost(dir)({ op: 'dashboard', target: '/__bili/settings' }), { visibilityMarkers: false, handoffHistory: true, summaryModel: '', summaryEffort: '' });
});

test('the saved excerpt is bounded inside the session record and grows no sidecar', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-handoff-record-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir); await api({ op: 'configure', handoffHistory: true });
	const marks = Array.from({ length: 25 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `MARK_${String(i).padStart(2, '0')} ` + 'y'.repeat(5000) }));
	const prepared = await api({ session: chat, format: 'openai', op: 'prepare', body: { model: 'test', prompt_cache_key: 'explicit', messages: [{ role: 'user', content: 'Opening question of the session' }, ...marks] } });
	await api({ op: 'handoffReply', session: chat, handoffTurn: prepared.handoffTurn, text: 'REPLY_MARK the confirmed answer', pending: false, truncated: false });
	const names = (await readdir(join(dir, 'kernel-v1'))).sort();
	assert.deepEqual(names, [chat + '.session', 'settings.json'], 'The excerpt lives in the session record, not in a sidecar');
	const raw = await readFile(join(dir, 'kernel-v1', chat + '.session'), 'utf8');
	const header = raw.slice(0, raw.indexOf('\n'));
	assert(!header.includes('REPLY_MARK'), 'The line the listing reads carries no reply text');
	const stored = JSON.parse(raw.slice(raw.indexOf('\n') + 1));
	const excerpt = JSON.stringify(stored.handoff);
	assert(!excerpt.includes('MARK_00'), 'The oldest turns of a long conversation are not kept');
	assert(excerpt.includes('MARK_24'), 'The newest turns survive the bound');
	assert((excerpt.match(/MARK_\d\d/g) ?? []).filter((v, i, all) => all.indexOf(v) === i).length <= 16, 'At most sixteen visible items are kept');
	assert(excerpt.length < 40 * 1024, 'The stored excerpt is bounded by characters, not by the request size');
	assert(excerpt.includes('REPLY_MARK'));
});

test('archived sessions contribute only the data they actually recorded', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-handoff-archive-')); t.after(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir, 'anthropic'));
	const blocksOnly = JSON.stringify({ version: 1, id: 'blocks-only', savedAt: '2026-02-01T00:00:00Z', meta: { hostTitle: 'Blocks only', protocol: 'anthropic' }, stats: { requests: 4 }, state: { blocks: [active('b1', 40000, summary)] } });
	await writeFile(join(dir, 'anthropic', 'blocks.json'), blocksOnly);
	const linked = { id: 'linked', meta: { hostTitle: 'Linked archive', protocol: 'anthropic' }, stats: { requests: 3 }, state: { blocks: [] }, messagesFolded: true, messages: [{ id: 'm1', role: 'user', contentType: 'text', text: 'Archived question from Friday' }], metadata: { handoffResponse: { request: 3, messages: [{ id: 'm8', role: 'assistant', contentType: 'reasoning', text: 'ARCHIVED_REASONING_TEXT' }, { id: 'm9', role: 'assistant', contentType: 'text', text: 'Archived confirmed answer' }] } } };
	const plainLinked = JSON.stringify(linked);
	await writeFile(join(dir, 'anthropic', 'linked.json'), plainLinked);
	await writeFile(join(dir, 'anthropic', 'payload.json'), JSON.stringify({ version: 1, payload: { ...linked, id: 'payload-linked', meta: { hostTitle: 'Payload archive' } } }));
	await writeFile(join(dir, 'anthropic', 'stale.json'), JSON.stringify({ version: 1, id: 'unlinked', meta: { hostTitle: 'Unlinked archive' }, stats: { requests: 5 }, state: { blocks: [] }, messagesFolded: true, messages: [{ id: 'm1', role: 'user', contentType: 'text', text: 'Unlinked question' }], metadata: { handoffResponse: { request: 4, messages: [{ id: 'm9', role: 'assistant', contentType: 'text', text: 'Answer from an earlier request' }] } } }));
	const api = createHost(dir);
	const rows = (await api({ op: 'dashboard', target: '/__bili/sessions?pageSize=100' })).sessions;
	const byTitle = title => rows.find(row => row.title === title);
	const blocks = await handoffOf(api, byTitle('Blocks only').id);
	assert.equal(blocks.kind, 'summaries');
	assert(blocks.markdown.includes(summary), 'A surviving block summary is exported');
	// A summaries-only document is incomplete by construction; that must be said in the text itself,
	// not left for the reader to infer from the kind field.
	assert(warned(blocks.markdown, 'missing', 'not included', 'no recent', 'without', 'only', 'отсутств', 'не вошл', 'только'), 'The document says the recent conversation is gone');
	assert.equal(blocks.markdown.includes('Unlinked question'), false);
	const linkedDocument = await handoffOf(api, byTitle('Linked archive').id);
	assert.equal(linkedDocument.kind, 'conversation');
	assert(linkedDocument.markdown.includes('Archived question from Friday'));
	assert(linkedDocument.markdown.includes('Archived confirmed answer'));
	assert(!linkedDocument.markdown.includes('ARCHIVED_REASONING_TEXT'), 'An archived reply exports its visible text only');
	assert.equal(linkedDocument.pending, false, 'A reply the archive binds to its own last request is confirmed data');
	assert((await handoffOf(api, byTitle('Payload archive').id)).markdown.includes('Archived confirmed answer'), 'Both the payload and the plain archive layout are read');
	const unlinked = await handoffOf(api, byTitle('Unlinked archive').id);
	assert(unlinked.markdown.includes('Unlinked question'));
	assert(!unlinked.markdown.includes('Answer from an earlier request'), 'A reply the archive binds to another request is not this conversation’s answer');
	assert.equal(await readFile(join(dir, 'anthropic', 'linked.json'), 'utf8'), plainLinked, 'Export is read-only');
	assert.equal(await readFile(join(dir, 'anthropic', 'blocks.json'), 'utf8'), blocksOnly, 'Export is read-only for a blocks-only archive');
});

test('a folded archive is exported as it was stored, without pruning it a second time', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-handoff-folded-')); t.after(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir, 'anthropic'));
	// Snapshot taken after folding: the block replaced m0, and the file already carries what the model saw.
	const snapshot = JSON.stringify({
		version: 1, id: 'folded-snapshot', savedAt: '2026-03-01T00:00:00Z', meta: { hostTitle: 'Folded snapshot', protocol: 'anthropic' },
		stats: { requests: 2 }, messagesFolded: true,
		messages: [
			{ id: 'm2', role: 'user', contentType: 'text', text: 'Question still visible in the snapshot' },
			{ id: 'm3', role: 'assistant', contentType: 'text', text: 'Answer still visible in the snapshot' },
		],
		state: { blocks: [{ blockId: 'b1', active: true, compressedTokens: 9000, summary, effectiveMessageIds: ['m0', 'm1'] }] },
	});
	await writeFile(join(dir, 'anthropic', 'folded.json'), snapshot);
	// Snapshot saved before folding: the block still covers messages that are present in the file.
	const unfolded = JSON.stringify({
		version: 1, id: 'unfolded-raw', savedAt: '2026-03-02T00:00:00Z', meta: { hostTitle: 'Unfolded raw', protocol: 'anthropic' },
		stats: { requests: 1 }, messages: [
			{ id: 'm0', role: 'user', contentType: 'text', text: 'Message a block replaced' },
			{ id: 'm1', role: 'user', contentType: 'text', text: 'Message the reader must still see' },
		],
		state: { blocks: [{ blockId: 'b1', active: true, compressedTokens: 9000, summary, effectiveMessageIds: ['m0'] }] },
	});
	await writeFile(join(dir, 'anthropic', 'unfolded.json'), unfolded);
	const api = createHost(dir);
	const rows = (await api({ op: 'dashboard', target: '/__bili/sessions?pageSize=100' })).sessions;
	const document = await handoffOf(api, rows.find(row => row.title === 'Folded snapshot').id);
	assert.equal(document.kind, 'conversation');
	assert(document.markdown.includes('Question still visible in the snapshot'));
	assert(document.markdown.includes('Answer still visible in the snapshot'));
	assert.equal(document.markdown.split(summary).length - 1, 1, 'A summary already in the snapshot is not repeated by a second prune pass');
	const raw = await handoffOf(api, rows.find(row => row.title === 'Unfolded raw').id);
	assert(raw.markdown.includes('Message the reader must still see'));
	assert(!raw.markdown.includes('Message a block replaced'), 'A message an active block replaced is not shown as a visible message');
	assert.equal(raw.markdown.split(summary).length - 1, 1);
	assert.equal(raw.pending, true, 'An archive with no bound reply cannot claim the turn is settled');
	assert(unconfirmed(raw.markdown), 'The document itself says the ending is not confirmed');
	assert.equal(await readFile(join(dir, 'anthropic', 'folded.json'), 'utf8'), snapshot, 'Export is read-only');
});

test('a restart keeps one bounded store and a replayed turn does not duplicate the excerpt', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-handoff-restart-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const first = createHost(dir); const request = { session: chat, format: 'openai', op: 'prepare' };
	await first({ op: 'configure', handoffHistory: true });
	const prepared = await first({ ...request, body: smallTalk('Question across a restart') });
	await first({ op: 'handoffReply', session: chat, handoffTurn: prepared.handoffTurn, text: 'Answer across a restart', pending: false, truncated: false });
	const files = async () => (await readdir(join(dir, 'kernel-v1'))).sort();
	const listed = await files();
	const restarted = createHost(dir);
	const document = await handoffOf(restarted, chat);
	assert.equal(document.kind, 'conversation');
	assert(document.markdown.includes('Question across a restart'));
	assert(document.markdown.includes('Answer across a restart'));
	assert.equal(document.pending, false, 'A saved confirmation is still a confirmation after a restart');
	// A stateless client resends the whole conversation. That is a new prepare with no answer yet, so the
	// earlier answer may be gone or may stay only as a labelled earlier exchange — never as the settled end.
	const replay = await restarted({ ...request, body: smallTalk('Question across a restart') });
	const replayed = await handoffOf(restarted, chat);
	const answerCount = replayed.markdown.split('Answer across a restart').length - 1;
	assert(answerCount === 0 || (answerCount === 1 && unconfirmed(replayed.markdown)), 'A replayed turn either drops the earlier answer or marks it as not the current one');
	assert.equal(replayed.markdown.split('Question across a restart').length - 1, 1, 'A replayed question is not appended twice');
	assert(!settled(replayed), 'An unanswered replay is not a settled handoff');
	// The new prepare issued its own token; confirming through it settles the replay.
	await restarted({ op: 'handoffReply', session: chat, handoffTurn: replay.handoffTurn, text: 'Answer to the replayed question', pending: false, truncated: false });
	const afterReplay = await handoffOf(restarted, chat);
	assert.equal(afterReplay.pending, false);
	assert(afterReplay.markdown.includes('Answer to the replayed question'));
	assert.equal(afterReplay.markdown.split('Answer to the replayed question').length - 1, 1);
	assert.deepEqual(await files(), listed, 'A turn adds no further file: the store stays one record per session');
	// The excerpt is not a second place the dashboard reads conversation text from.
	const overview = await restarted({ op: 'dashboard', target: '/__bili/overview' });
	const page = await restarted({ op: 'dashboard', target: '/__bili/sessions' });
	const detail = await restarted({ op: 'dashboard', target: `/__bili/sessions/${chat}/detail` });
	const settings = await restarted({ op: 'dashboard', target: '/__bili/settings' });
	for (const payload of [overview, page, detail, settings]) {
		assert(!JSON.stringify(payload).includes('Answer to the replayed question'), 'Only the handoff document carries the saved reply');
		assert(!JSON.stringify(payload).includes('Question across a restart'), 'No listing carries the captured tail');
	}
	assert.equal(Object.keys(settings).sort().join(','), 'handoffHistory,summaryEffort,summaryModel,visibilityMarkers', 'The settings view exposes controls, not conversation data');
});

// A chosen summary model is a separate route. The conversation model keeps its
// own wire body, its own tools and its own cache identity, and never sees the
// private tools, the injected guidance or the <acp> refs that belong to it.
const auxAsk = 'Huge latest ask. ' + 'filler words here '.repeat(36000);
const auxSummary = 'The earlier notes settled the durable file format and the callback contract for the worker.';
// An older assistant note is one standalone segment: under 0.0.216 a range may
// not span a user turn (the kernel truncates the fold there and the summary
// would answer a question before it appears), so a note only reaches the floor
// on its own if it is large enough by itself.
const auxHistory = () => [
	...Array.from({ length: 14 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `Note ${i} ` + 'old decided detail. '.repeat(280) })),
	{ role: 'user', content: auxAsk },
];
const auxBody = format => {
	const messages = auxHistory();
	if (format === 'openai-response') return { model: 'test', input: messages, instructions: 'Retain me', store: true, prompt_cache_key: 'explicit' };
	if (format === 'claude') return { model: 'test', messages, system: 'Retain me', tools: [{ name: 'client_tool', input_schema: { type: 'object' } }] };
	return { model: 'test', messages: [{ role: 'system', content: 'Retain me' }, ...messages], prompt_cache_key: 'explicit', tools: [{ type: 'function', function: { name: 'client_tool', parameters: { type: 'object' } } }] };
};

for (const format of ['openai', 'claude', 'openai-response']) test(`${format}: a dedicated summary model keeps private tools, refs and guidance off the working wire`, async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-dedicated-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir); await api({ op: 'configure', summaryModel: 'vendor/aux' });
	const body = auxBody(format); const req = { session: 'd1'.repeat(32), format, body };
	const first = await api({ ...req, op: 'prepare' });
	assert.equal(first.summaryModel, 'vendor/aux', 'The worker reports the alias the operator chose, not a physical model');
	assert.deepEqual(first.body, body, 'With no fold yet the caller receives its own body back unchanged');
	assert.equal(first.foldRecommended, true, 'Real core pressure with eligible ranges recommends a fold');
	const plan = await api({ ...req, op: 'overflow' });
	assert(plan.segments.length > 0); assert.equal(plan.segments[0].startId, 'm00002');
	assert(!plan.segments.some(segment => /m\d+ user:/.test(segment.content)));
	assert(!JSON.stringify(plan).includes(auxAsk), 'The recent user turn is never delegated to the summary model');
	const fold = await api({ ...req, op: 'tool', name: 'compress', args: { content: [{ startId: plan.segments[0].startId, endId: plan.segments[0].endId, summary: auxSummary }] } });
	assert.equal(fold.ok, true, fold.feedback);
	assert.match(fold.feedback, /^Compressed m\d+–m\d+ → \d+ block\(s\), ~[1-9]\d* tokens saved\.$/, 'The receipt carries the measured difference');
	assert.equal(fold.marker, '[ACP] ' + fold.feedback, 'The same text rides the marker switch');
	const next = (await api({ ...req, op: 'prepare' })).body; const wire = JSON.stringify(next);
	assert.equal((next.input ?? next.messages).find(m => JSON.stringify(m).includes(auxSummary))?.role, 'user', 'A model-written summary stays conversation data');
	assert(wire.includes(auxAsk)); assert(!wire.includes('Note 1 old decided detail')); assert(wire.includes('Note 2 old decided detail'));
	assert(!wire.includes('ACP context management') && !wire.includes('<acp'), 'Neither guidance nor refs reach the conversation model');
	const names = (next.tools ?? []).map(tool => tool.function?.name ?? tool.name);
	assert.deepEqual(names, format === 'openai-response' ? [] : ['client_tool'], 'No private tool reaches the conversation model');
	assert(wire.includes('Retain me'), 'The caller system text survives the projection');
	if (format !== 'claude') assert.equal(next.prompt_cache_key, 'explicit');
});

test('a recovery batch keeps each summary after its own user question', async t => {
	await mkdir(root, { recursive: true });
	const dir = await mkdtemp(join(root, 'kernel-causal-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir); await api({ op: 'configure', summaryModel: 'small' });
	const questions = ['What was decided for the first project?', 'What was decided for the second project?'];
	const summaries = ['The first project will keep its original deployment date and its independent acceptance check.', 'The second project defers deployment until its own compatibility review has finished.'];
	const messages = questions.flatMap((question, i) => [{ role: 'user', content: question }, { role: 'assistant', content: `Decision ${i}: `.repeat(300) }]);
	messages.push(...Array.from({ length: 14 }, (_, i) => ({ role: 'user', content: `Later question ${i}` })), { role: 'user', content: auxAsk });
	const req = { session: 'ae'.repeat(32), format: 'openai', body: { model: 'main', messages } };
	await api({ ...req, op: 'prepare' });
	const { segments } = await api({ ...req, op: 'overflow' });
	assert.deepEqual(segments.map(s => [s.startId, s.endId]), [['m00002', 'm00002'], ['m00004', 'm00004']]);
	const content = segments.map(({ startId, endId }, i) => ({ startId, endId, summary: summaries[i] }));
	const result = await api({ ...req, op: 'tool', name: 'compress', auxiliarySummary: true, args: { content } });
	assert.equal(result.ok, true, result.feedback);
	const replay = JSON.stringify((await api({ ...req, op: 'prepare' })).body.messages);
	const positions = [questions[0], summaries[0], questions[1], summaries[1]].map(s => replay.indexOf(s));
	assert(positions.every((pos, i) => pos >= 0 && (!i || pos > positions[i - 1])), 'Neither summary may answer a question before the question is sent');
	assert(!replay.includes('Decision 0: ') && !replay.includes('Decision 1: '));
});

test('an automatic fold must save context after rendering the summary header', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-rendered-gain-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir), session = '26'.repeat(32);
	const original = 'x'.repeat(5000), sameSize = 'x'.repeat(4996);
	const messages = [{ role: 'user', content: 'Keep my work.' }, { role: 'assistant', content: original }, ...Array.from({ length: 12 }, (_, i) => ({ role: 'user', content: `keep ${i}` })), { role: 'user', content: auxAsk }];
	const req = { session, format: 'openai', body: { model: 'main', messages } };
	assert.equal(defaultCountTokens(original) - defaultCountTokens(sameSize), 1);
	await api({ ...req, op: 'prepare' });
	const { segments: [{ startId, endId }] } = await api({ ...req, op: 'overflow' });
	const apply = summary => api({ ...req, op: 'tool', name: 'compress', auxiliarySummary: true, args: { content: [{ startId, endId, summary }] } });
	const rejected = await apply(sameSize);
	assert.equal(rejected.ok, false);
	assert.match(rejected.feedback, /did not reduce the measured context/);
	const detail = await api({ op: 'dashboard', target: `/__bili/sessions/${session}/detail` });
	assert.equal(detail.blocks.length, 0);
	const accepted = await apply(auxSummary);
	assert.equal(accepted.ok, true, accepted.feedback);
});

test('a caller-owned compress leaves no automatic plan even with a separate model', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-owned-compress-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir);
	const tool = name => ({ type: 'function', function: { name, parameters: { type: 'object' } } });
	const body = auxBody('openai');
	for (const [i, summaryModel, names] of [[1, '', ['compress']], [2, 'small', ['compress']], [3, 'small', ['compress', 'acp_status']]]) {
		const req = { session: ('2' + i).repeat(32), format: 'openai', summaryModel, body: { ...body, tools: names.map(tool) } };
		assert.notEqual((await api({ ...req, op: 'prepare' })).foldRecommended, true);
		for (const proactive of [false, true]) assert.deepEqual((await api({ ...req, op: 'overflow', proactive })).segments, []);
		await assert.rejects(api({ ...req, op: 'tool', name: 'compress', auxiliarySummary: true, args: { content: [{ startId: 'm00002', endId: 'm00008', summary: auxSummary }] } }), /Tool belongs to the calling client/);
	}
	const control = { session: '24'.repeat(32), format: 'openai', body: { ...body, tools: [tool('acp_status')] } };
	await api({ ...control, op: 'prepare' });
	assert((await api({ ...control, op: 'overflow' })).segments.length > 0);
});

for (const dedicated of [true, false]) test(`${dedicated ? 'dedicated' : 'automatic'} auxiliary folds must reduce context`, async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-gain-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir); const body = auxBody('openai'); const req = { session: 'd2'.repeat(32), format: 'openai', body };
	const summaryModel = dedicated ? 'vendor/aux' : '';
	await api({ op: 'configure', summaryModel });
	await api({ op: 'prepare', ...req });
	const plan = await api({ ...req, op: 'overflow' }); const { startId, endId } = plan.segments[0];
	// A summary that costs more tokens than the range it replaces must not become a fold.
	const args = { content: [{ startId, endId, summary: '決'.repeat(19900) }] };
	const heavy = await api({ ...req, op: 'tool', name: 'compress', auxiliarySummary: true, summaryModel, args });
	assert.equal(heavy.ok, false); assert.equal(heavy.marker, undefined);
	assert.match(heavy.feedback, /did not reduce the measured context/);
	assert.equal((await api({ op: 'dashboard', target: `/__bili/sessions/${req.session}/detail` })).blocks.length, 0, 'A refused fold leaves nothing behind');
	if (!dedicated) {
		const messages = [{ role: 'user', content: 'Save the decisions' }, { role: 'assistant', content: 'Earlier decision '.repeat(400) }, ...Array.from({ length: 12 }, (_, i) => ({ role: 'user', content: `keep ${i}` })), { role: 'user', content: auxAsk }];
		const manual = { ...req, session: '25'.repeat(32), body: { ...req.body, messages } };
		await api({ ...manual, op: 'prepare' });
		const { segments: [range] } = await api({ ...manual, op: 'overflow' });
		const result = await api({ ...manual, op: 'tool', name: 'compress', args: { content: [{ startId: range.startId, endId: range.endId, summary: args.content[0].summary }] } });
		assert.equal(result.ok, true, result.feedback);
		assert.match(result.feedback, /tokens added/);
	}
	const kept = await api({ ...req, op: 'tool', name: 'compress', auxiliarySummary: true, summaryModel, args: { content: [{ startId, endId, summary: auxSummary }] } });
	assert.equal(kept.ok, true, kept.feedback);
	const detail = await api({ op: 'dashboard', target: `/__bili/sessions/${req.session}/detail` });
	assert.equal(detail.blocks.length, 1); assert(detail.session.tokensSaved > 0);
	// A range the worker did not plan is refused even when it would be positive.
	const offPlan = await api({ ...req, op: 'tool', name: 'compress', auxiliarySummary: true, summaryModel, args: { content: [{ startId: 'm00013', endId: 'm00014', summary: auxSummary }] } });
	assert.equal(offPlan.ok, false);
});

for (const hasAlternative of [false, true]) test(`delegated folds skip unsafe tool turns ${hasAlternative ? 'and select a safe successor' : 'without requesting a summary'}`, async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-expanded-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir), session = '6'.repeat(64);
	const oldExchange = [
		{
			role: 'assistant', content: [
				{ type: 'thinking', thinking: 'PRIVATE_THINKING', signature: 'fixture-signature' },
				{ type: 'text', text: 'VISIBLE_DECISION '.repeat(475) },
				{ type: 'tool_use', id: 'toolu_fixture', name: 'lookup', input: { prefix: 'x'.repeat(8000) } },
			]
		},
		{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_fixture', content: 'TOOL_PAYLOAD '.repeat(12000) }] },
	];
	const tail = Array.from({ length: 30 }, (_, i) => hasAlternative
		? { role: i % 2 ? 'assistant' : 'user', content: `Safe note ${i}: ` + 'old decision '.repeat(1200) }
		: { role: 'user', content: `Question ${i}` });
	tail.push({ role: 'user', content: auxAsk });
	const messages = [{ role: 'user', content: 'start' }, ...oldExchange, ...tail];
	const req = { session, format: 'claude', body: { model: 'main', messages } };
	const detail = () => api({ op: 'dashboard', target: `/__bili/sessions/${session}/detail` });
	const apply = ranges => api({ ...req, op: 'tool', name: 'compress', auxiliarySummary: true, args: { content: ranges } });
	await api({ op: 'configure', summaryModel: 'small' });
	let segment;
	for (let retry = 0; retry < 2; retry++) {
		const prepared = await api({ ...req, op: 'prepare' });
		assert.equal(prepared.foldRecommended, true);
		assert.deepEqual(prepared.body, req.body);
		const before = await detail();
		for (const proactive of [false, true]) {
			const { segments } = await api({ ...req, op: 'overflow', proactive });
			assert.doesNotMatch(JSON.stringify(segments), /VISIBLE_DECISION|PRIVATE_THINKING|TOOL_PAYLOAD|toolu_fixture/);
			if (hasAlternative) assert.match(segments[0]?.content, /Safe note \d+:/);
			else assert.deepEqual(segments, []);
			if (proactive) [segment] = segments;
		}
		assert.deepEqual(await detail(), before, 'A dry run cannot write a block, event, or estimate');
	}
	const unsafe = await apply([{ startId: 'm00003', endId: 'm00003', summary: auxSummary }]);
	assert.equal(unsafe.ok, false, 'A stale unsafe proposal is still rejected at apply time');
	assert.equal((await detail()).blocks.length, 0);
	if (segment) {
		const { startId, endId } = segment;
		const fold = await apply([{ startId, endId, summary: auxSummary }]);
		assert.equal(fold.ok, true, fold.feedback);
		assert.equal((await detail()).blocks.length, 1);
		const { body } = await api({ ...req, op: 'prepare' });
		assert.deepEqual(body.messages[1], oldExchange[0]);
		const toolResult = body.messages.flatMap(m => m.content).find(block => block?.type === 'tool_result');
		assert.deepEqual(toolResult, oldExchange[1].content[0]);
		assert.match(JSON.stringify(body), /The earlier notes settled/);
		assert(!JSON.stringify(body).includes(segment.content.match(/Safe note \d+:/)[0]));
	}
});

test('an accepted range is not hidden behind eight rejected candidates', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-later-range-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir), session = '8a'.repeat(32);
	const messages = [{ role: 'user', content: 'Keep the earlier tool reports.' }];
	for (let i = 1; i <= 8; i++) {
		const id = `toolu_fixture_${i <= 2 ? 1 : i}`;
		const payload = 'large output '.repeat(10000);
		const reports = [
			{ cache_control: { type: 'ephemeral' }, is_error: false, content: [{ type: 'text', text: 'first\nsecond', cache_control: { type: 'ephemeral' } }, { type: 'text', text: payload }] },
			{ content: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second\n' + payload }] },
		];
		messages.push(
			{
				role: 'assistant', content: [
					{ type: 'thinking', thinking: `Private chain ${i}`, signature: 'fixture-signature' },
					{ type: 'text', text: `Not foldable ${i}: ` + 'old detail '.repeat(700) },
					{ type: 'tool_use', id, name: 'lookup', input: { key: i } },
				]
			},
			{ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, ...(reports[i - 1] ?? { content: `Report ${i} ` + payload }) }] },
		);
	}
	messages.push(
		{ role: 'assistant', content: 'Ninth safe note: ' + 'standalone decision '.repeat(2500) },
		{ role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_folded', name: 'lookup', input: { key: 'finished' } }] },
		{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_folded', content: [{ type: 'text', text: 'Completed evidence '.repeat(600) }] }] },
	);
	messages.push(...Array.from({ length: 10 }, (_, i) => ({ role: 'user', content: `Preserve turn ${i}` })));
	messages.push({ role: 'user', content: auxAsk });
	const req = { session, format: 'claude', body: { model: 'main', messages } };
	await api({ op: 'configure', summaryModel: 'small' });
	await api({ ...req, op: 'prepare' });
	const { segments } = await api({ ...req, op: 'overflow', proactive: true });
	assert.equal(segments.length, 1);
	assert.match(segments[0].content, /Ninth safe note:/);
	assert.match(segments[0].content, /Completed evidence /, 'A foldable text-only result remains eligible');
	assert.doesNotMatch(segments[0].content, /Not foldable|Private chain|large output/);
	const [{ startId, endId }] = segments;
	const fold = await api({ ...req, op: 'tool', name: 'compress', auxiliarySummary: true, args: { content: [{ startId, endId, summary: auxSummary }] } });
	assert.equal(fold.ok, true, fold.feedback);
	const prepared = (await api({ ...req, op: 'prepare' })).body.messages;
	const results = prepared.flatMap(message => message.content).filter(block => block?.type === 'tool_result');
	assert.deepEqual(results, messages.slice(1, 17).flatMap(message => message.content).filter(block => block?.type === 'tool_result'));
	assert.match(JSON.stringify(prepared), /The earlier notes settled/);
	assert.doesNotMatch(JSON.stringify(prepared), /toolu_folded|Completed evidence /);
});

for (const shortFallback of [false, true]) test(shortFallback ? 'an expensive rejected standalone leaves room for a cheap valid batch' : 'a short high-span candidate cannot exhaust the only useful preview budget', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-priority-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir), session = '9a'.repeat(32);
	const req = {
		session, format: 'claude', body: {
			model: 'main', messages: [
				{ role: 'user', content: 'Keep separate reports.' },
				...(shortFallback ? [
					{ role: 'assistant', content: 'A'.repeat(4990) },
					{ role: 'assistant', content: 'x'.repeat(129000) },
					{ role: 'assistant', content: 'B'.repeat(4990) },
					{ role: 'assistant', content: 'y'.repeat(129000) },
					{ role: 'assistant', content: [{ type: 'thinking', thinking: 'Private boundary' }, { type: 'text', text: 'ab' }] },
					...Array.from({ length: 2664 }, () => ({ role: 'assistant', content: 'ab' })),
				] : [
					...Array.from({ length: 2665 }, () => ({ role: 'assistant', content: 'a' })),
					{ role: 'assistant', content: 'x'.repeat(129000) },
					{ role: 'assistant', content: 'Safe independent note '.repeat(1000) },
				]),
				...Array.from({ length: shortFallback ? 328 : 331 }, (_, i) => ({ role: 'user', content: `Keep prompt ${i}` })),
				{ role: 'user', content: 'Keep the active turn '.repeat(4000) },
			]
		}
	};
	await api({ op: 'configure', summaryModel: 'small' });
	await api({ ...req, op: 'prepare' });
	const detail = () => api({ op: 'dashboard', target: `/__bili/sessions/${session}/detail` });
	const before = await detail();
	const plan = () => api({ ...req, op: 'overflow', proactive: false });
	const { segments } = await plan();
	assert.equal(segments.length, shortFallback ? 2 : 1);
	if (shortFallback) {
		assert.match(segments[0].content, /A{4990}/);
		assert.match(segments[1].content, /B{4990}/);
	} else assert.match(segments[0].content, /Safe independent note/);
	assert.deepEqual((await plan()).segments, segments);
	assert.deepEqual(await detail(), before);
	const ranges = segments.map(({ startId, endId }) => ({ startId, endId, summary: auxSummary }));
	const fold = await api({ ...req, op: 'tool', name: 'compress', auxiliarySummary: true, args: { content: ranges } });
	assert.equal(fold.ok, true, fold.feedback);
	assert.equal((await detail()).blocks.length, segments.length);
});

test('a rejected standalone probe cannot spend the reserved short-batch budget', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-reserved-batch-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir), session = '9f'.repeat(32);
	const messages = [{ role: 'user', content: 'Keep both reports and all user turns.' }];
	// One report fragment per record, below the per-range floor on its own: the
	// pair only folds as a batch. A range may not span a user turn under 0.0.216
	// (the kernel truncates the fold there, #3953), so the two fragments must be
	// separate ranges rather than one range straddling 397 user turns.
	for (const [i, char] of ['A', 'B'].entries()) {
		messages.push({ role: 'assistant', content: char.repeat(4990) });
		messages.push(...Array.from({ length: 397 }, (_, j) => ({ role: 'user', content: `Preserve ${i} prompt ${j}` })));
		messages.push({ role: 'assistant', content: String(i).repeat(129000) });
	}
	messages.push({ role: 'assistant', content: [{ type: 'thinking', thinking: 'Private boundary' }, { type: 'text', text: 'abcd' }] });
	messages.push(...Array.from({ length: 1398 }, () => ({ role: 'assistant', content: 'abcd' })));
	messages.push(...Array.from({ length: 2998 - messages.length }, (_, i) => ({ role: 'user', content: `Recent ${i}` })), { role: 'user', content: 'Keep the active turn '.repeat(4000) });
	const req = { session, format: 'claude', body: { model: 'main', messages } };
	await api({ op: 'configure', summaryModel: 'small' });
	await api({ ...req, op: 'prepare' });
	const detail = () => api({ op: 'dashboard', target: `/__bili/sessions/${session}/detail` });
	const before = await detail();
	const { segments, maxSummaryLength } = await api({ ...req, op: 'overflow', proactive: false });
	// Each fragment is below the per-range floor alone, so the batch qualifies on
	// its combined size; neither range carries a user turn.
	assert.equal(segments.length, 2);
	assert.match(segments[0].content, /A{4990}/);
	assert.match(segments[1].content, /B{4990}/);
	assert(segments.every(segment => !/ user:/.test(segment.content)), 'No segment carries a user turn');
	assert(segments[0].endId < segments[1].startId, 'Ranges are disjoint and in causal order');
	assert.deepEqual(await detail(), before);
	const ranges = segments.map(({ startId, endId }) => ({ startId, endId, summary: auxSummary }));
	const apply = ranges => api({ ...req, op: 'tool', name: 'compress', auxiliarySummary: true, args: { content: ranges } });
	assert.equal(await apply([{ ...ranges[0], summary: '😀'.repeat(maxSummaryLength / 2) + 'a' }, ...ranges.slice(1)]).then(r => r.ok), false);
	assert.equal((await detail()).blocks.length, 0, 'Worker must reject the entire batch from any caller');
	const fold = await apply(ranges);
	assert.equal(fold.ok, true, fold.feedback);
	assert.equal((await detail()).blocks.length, 2);
	const projected = (await api({ ...req, op: 'prepare' })).body.messages;
	const userTurns = history => history.filter(m => m.role === 'user').flatMap(m => typeof m.content === 'string' ? [m.content] : m.content.filter(p => p.type === 'text').map(p => p.text)).filter(text => text.startsWith('Preserve '));
	assert.deepEqual(userTurns(projected), userTurns(messages));
	assert.doesNotMatch(JSON.stringify(projected), /A{2495}|B{2495}/);
});

test('eight cheap short ranges cannot displace a qualifying recovery batch', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-batch-slots-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir), session = '9e'.repeat(32);
	const messages = [{ role: 'user', content: 'Keep both reports and all user turns.' }];
	const separate = i => messages.push({ role: 'user', content: `Boundary ${i}` }, { role: 'assistant', content: String(i).repeat(129000) }, { role: 'user', content: `Next ${i}` });
	// One fragment per report, below the per-range floor alone, so the batch only
	// qualifies on its combined size. A range may not span a user turn (#3953
	// truncates the fold there), so each report is one range rather than two
	// fragments merged across 63 user turns.
	for (const [i, char] of ['A', 'B'].entries()) {
		messages.push({ role: 'assistant', content: char.repeat(4990) });
		messages.push(...Array.from({ length: 63 }, (_, j) => ({ role: 'user', content: `Preserve ${i} prompt ${j}` })));
		separate(i);
	}
	const name = 'lookup'.padEnd(64, '_');
	for (let batch = 0; batch < 8; batch++) {
		const calls = Array.from({ length: 30 }, (_, i) => ({ id: `c${batch}_${i}`, type: 'function', function: { name, arguments: '{}' } }));
		messages.push({ role: 'assistant', content: null, tool_calls: calls });
		messages.push(...calls.map(call => ({ role: 'tool', tool_call_id: call.id, content: 'ok' })));
		separate(batch + 2);
	}
	messages[1].content = 'Build failed with E_BUILD_FAILED. '.padEnd(4990, 'A');
	messages.push(...Array.from({ length: 12 }, (_, i) => ({ role: 'user', content: `Recent ${i}` })));
	const req = { session, format: 'openai', body: { model: 'main', messages } };
	await api({ op: 'configure', summaryModel: 'small' });
	await api({ ...req, op: 'prepare' });
	const detail = () => api({ op: 'dashboard', target: `/__bili/sessions/${session}/detail` });
	const before = await detail();
	const plan = () => api({ ...req, op: 'overflow', proactive: false });
	const { segments, requiredRefs, sourceTokens } = await plan();
	// Each report is one range below the per-range floor alone; the pair reaches
	// the threshold together. No range spans a user turn.
	assert.equal(segments.length, 2);
	assert.match(segments[0].content, /A{4956}/);
	assert.match(segments[1].content, /B{4990}/);
	assert(segments.every(segment => !/ user:/.test(segment.content)), 'No segment carries a user turn');
	assert(segments[0].endId < segments[1].startId, 'Ranges are disjoint and in causal order');
	assert.deepEqual((await plan()).segments, segments);
	assert.deepEqual(requiredRefs[segments[0].startId], ['E_BUILD_FAILED']);
	const revision = api.revision(session);
	const check = summary => api({ op: 'validateSummaryPart', session, revision, summary, remainingTokens: sourceTokens, pendingParts: 1, requiredRefs: requiredRefs[segments[0].startId] });
	const evidence = 'Build failed with E_BUILD_FAILED. ';
	assert.match((await check(evidence.padEnd(49, 'x'))).feedback, /too short/);
	assert.match((await check(auxSummary + ' E_BUILD_FAILED2')).feedback, /omitted a concrete identifier/);
	const render = text => defaultCountTokens(SUMMARY_HEADER + '\n' + text);
	const minimumLater = render('x'.repeat(50));
	const equalUse = evidence + '決'.repeat(sourceTokens - render(evidence) - minimumLater);
	assert(defaultCountTokens(equalUse) < sourceTokens, 'The old text-only check would ask for the next part');
	assert.equal(render(equalUse) + minimumLater, sourceTokens);
	for (const part of [equalUse, equalUse + '決']) assert.match((await check(part)).feedback, /rendered summaries cannot reduce context/);
	const after = await detail();
	assert.equal(after.events.length, before.events.length + 4);
	assert.equal(after.events.at(-1).kind, 'rejected');
	assert.deepEqual(after.blocks, before.blocks);
	assert.deepEqual(after.payback, before.payback);
	assert.deepEqual((await createHost(dir)({ op: 'dashboard', target: `/__bili/sessions/${session}/detail` })).events, after.events);
	assert.equal((await check(evidence.padEnd(48, 'x') + '😀')).ok, true);
	assert.equal((await check(equalUse.slice(0, -1))).ok, true, 'One more unit of headroom allows the next part');
	assert.deepEqual(await detail(), after);
	const ranges = segments.map(({ startId, endId }, i) => ({ startId, endId, summary: i === 0 ? auxSummary + ' ' + evidence : auxSummary }));
	const fold = await api({ ...req, op: 'tool', name: 'compress', auxiliarySummary: true, args: { content: ranges } });
	assert.equal(fold.ok, true, fold.feedback);
	assert.equal((await detail()).blocks.length, 2);
	const projected = (await api({ ...req, op: 'prepare' })).body.messages;
	assert.deepEqual(projected.filter(m => typeof m.content === 'string' && m.content.startsWith('Preserve ')), messages.filter(m => typeof m.content === 'string' && m.content.startsWith('Preserve ')));
	assert.doesNotMatch(JSON.stringify(projected), /A{4956}|B{4990}/);
	const beforeLate = await detail();
	await assert.rejects(check('stale part'), /no longer owns this replay revision/);
	await api({ op: 'summaryAttempt', session, revision, model: 'stale-alias', outcome: 'failed' });
	assert.deepEqual(await detail(), beforeLate);
});

for (const standalone of [true, false]) test(standalone ? 'required recovery does not delegate a short range when a strong standalone range exists' : 'structural filtering leaves a qualifying batch even when its parts cannot fold alone', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-aggregate-range-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir), session = '8b'.repeat(32);
	const req = {
		session, format: 'openai', body: {
			model: 'main', messages: [
				{ role: 'user', content: 'Earlier task' },
				{ role: 'assistant', reasoning_content: 'Private thought', content: 'Unfoldable note '.repeat(400) },
				{ role: 'user', content: 'First report' },
				{ role: 'assistant', content: 'b'.repeat(129000) },
				{ role: 'user', content: 'Second report' },
				{ role: 'assistant', content: 'A'.repeat(4990) },
				{ role: 'user', content: 'Third report' },
				{ role: 'assistant', content: 'c'.repeat(129000) },
				{ role: 'user', content: 'Fourth report' },
				{ role: 'assistant', content: 'B'.repeat(standalone ? 20000 : 4990) },
				...Array.from({ length: 9 }, (_, i) => ({ role: 'user', content: `Preserve ${i}` })),
				{ role: 'user', content: auxAsk },
			]
		}
	};
	await api({ op: 'configure', summaryModel: 'small' });
	await api({ ...req, op: 'prepare' });
	const { segments } = await api({ ...req, op: 'overflow', proactive: false });
	if (standalone) {
		assert.equal(segments.length, 1);
		assert.match(segments[0].content, /B{20000}/);
	} else {
		assert.deepEqual((await api({ ...req, op: 'overflow', proactive: true })).segments, []);
		assert.equal(segments.length, 2);
		assert.match(segments[0].content, /A{4990}/);
		assert.match(segments[1].content, /B{4990}/);
	}
	const ranges = segments.map(({ startId, endId }) => ({ startId, endId, summary: auxSummary }));
	const fold = await api({ ...req, op: 'tool', name: 'compress', auxiliarySummary: true, args: { content: ranges } });
	assert.equal(fold.ok, true, fold.feedback);
	const detail = await api({ op: 'dashboard', target: `/__bili/sessions/${session}/detail` });
	assert.equal(detail.blocks.length, standalone ? 1 : 2);
});

test('required recovery spends the remaining budget on the largest affordable subset', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-affordable-subset-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir), session = '8c'.repeat(32);
	const messages = [{ role: 'user', content: 'Keep every report and all user turns.' }];
	for (const [i, char] of ['A', 'B', 'C'].entries()) {
		messages.push(...Array.from({ length: 500 }, () => ({ role: 'assistant', content: char.repeat(24) })));
		messages.push({ role: 'assistant', content: String(i).repeat(129000) });
	}
	messages.push(...Array.from({ length: 1200 }, (_, i) => ({ role: 'user', content: `Keep recent ${i}` })));
	messages.push({ role: 'user', content: 'Keep the active turn '.repeat(4000) });
	const req = { session, format: 'claude', body: { model: 'main', messages } };
	await api({ op: 'configure', summaryModel: 'small' });
	await api({ ...req, op: 'prepare' });
	const detail = () => api({ op: 'dashboard', target: `/__bili/sessions/${session}/detail` });
	const before = await detail();
	const plan = () => api({ ...req, op: 'overflow', proactive: false });
	const { segments } = await plan();
	// Three standalone ranges pass alone; only two fit the remaining budget.
	assert.equal(segments.length, 2);
	assert.match(segments[0].content, /A{24}/);
	assert.match(segments[1].content, /B{24}/);
	assert.doesNotMatch(segments[0].content, /C{24}|0{100}/);
	assert.deepEqual((await plan()).segments, segments, 'The plan is stable across repeated calls');
	assert.deepEqual(await detail(), before, 'Planning never writes a fold');
	const fold = await api({ ...req, op: 'tool', name: 'compress', auxiliarySummary: true, args: { content: segments.map(({ startId, endId }) => ({ startId, endId, summary: auxSummary })) } });
	assert.equal(fold.ok, true, fold.feedback);
	assert.equal((await detail()).blocks.length, 2);
});

test('a short fallback range split by a large message still joins the batch', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-short-pair-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir), session = '8d'.repeat(32);
	const messages = [
		{ role: 'user', content: 'Keep both reports.' },
		{ role: 'assistant', content: 'A'.repeat(3000) },
		{ role: 'assistant', content: 'x'.repeat(129000) },
		{ role: 'assistant', content: 'B'.repeat(3000) },
		...Array.from({ length: 12 }, (_, i) => ({ role: 'user', content: `Keep prompt ${i}` })),
		{ role: 'user', content: 'Keep the active turn '.repeat(4000) },
	];
	const req = { session, format: 'claude', body: { model: 'main', messages } };
	await api({ op: 'configure', summaryModel: 'small' });
	await api({ ...req, op: 'prepare' });
	const { segments } = await api({ ...req, op: 'overflow', proactive: false });
	assert.equal(segments.length, 2, 'Two ranges of 3000 chars reach the threshold together');
	assert.match(segments[0].content, /A{3000}/);
	assert.match(segments[1].content, /B{3000}/);
	assert.equal((await api({ ...req, op: 'overflow', proactive: true })).segments.length, 0, 'Neither range folds alone');
	const fold = await api({ ...req, op: 'tool', name: 'compress', auxiliarySummary: true, args: { content: segments.map(({ startId, endId }) => ({ startId, endId, summary: auxSummary })) } });
	assert.equal(fold.ok, true, fold.feedback);
	const projected = (await api({ ...req, op: 'prepare' })).body.messages;
	assert.doesNotMatch(JSON.stringify(projected), /A{3000}|B{3000}/);
	assert.match(JSON.stringify(projected), /Keep prompt 0/);
});

test('raw Chat handoff keeps historical refusals in source order without private data', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-refusal-history-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir), session = '9b'.repeat(32);
	const messages = [
		{ role: 'user', content: 'First request.' },
		{ role: 'assistant', content: null, refusal: 'First refusal.' },
		{ role: 'assistant', content: 'Second reply.', refusal: 'Second refusal.', reasoning_content: 'Hidden deliberation.' },
		{ role: 'assistant', content: '<think>\nHidden draft.\n</think>\n\nThird reply.' },
		{ role: 'assistant', content: null, tool_calls: [{ type: 'function', id: 'tool_private', function: { name: 'lookup', arguments: '{"argument":"private"}' } }] },
		{ role: 'tool', tool_call_id: 'tool_private', content: 'Private tool payload.' },
		{ role: 'user', content: 'Continue the work.' },
	];
	const req = { session, format: 'openai', body: { model: 'main', messages } };
	const target = `/__bili/sessions/${session}/handoff`;
	await api({ op: 'configure', handoffHistory: true });
	const prepared = await api({ ...req, op: 'prepare' });
	assert.equal(prepared.untrackedReplay, true);
	assert.deepEqual(prepared.body, req.body);
	const note = await createHost(dir)({ op: 'dashboard', target });
	let previous = -1;
	for (const text of ['First request.', 'First refusal.', 'Second reply.', 'Second refusal.', 'Third reply.', 'Continue the work.']) {
		const at = note.markdown.indexOf(text);
		assert(at > previous, `Missing or misplaced visible text: ${text}`);
		previous = at;
	}
	assert.doesNotMatch(note.markdown, /Hidden deliberation|Hidden draft|Private tool payload|tool_private/);
	await api({ op: 'configure', handoffHistory: false });
	const later = { ...req, body: { ...req.body, messages: [...messages, { role: 'assistant', refusal: 'Not recorded.' }] } };
	assert.equal((await api({ ...later, op: 'prepare' })).handoffTurn, undefined);
	assert.doesNotMatch((await createHost(dir)({ op: 'dashboard', target })).markdown, /Not recorded/);
});

test('Chat replays caller names and refusals without spending a compression request', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-chat-wire-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir), session = '9c'.repeat(32);
	const req = { session, format: 'openai', body: auxBody('openai') };
	await api({ op: 'configure', summaryModel: 'small' });
	assert.equal((await api({ ...req, op: 'prepare' })).foldRecommended, true);
	const { segments: [{ startId, endId }] } = await api({ ...req, op: 'overflow', proactive: true });
	const saved = await api({ ...req, op: 'tool', name: 'compress', auxiliarySummary: true, args: { content: [{ startId, endId, summary: auxSummary }] } });
	assert.equal(saved.ok, true, saved.feedback);
	const boundary = await api.boundary(session);
	for (const appended of [
		[{ role: 'user', name: 'first_speaker', content: 'Keep my name.' }, { role: 'user', name: 'second_speaker', content: 'Keep my name.' }],
		[{ role: 'assistant', content: null, refusal: 'A prior refusal' }, { role: 'user', content: 'Keep the earlier reply.' }],
		[{ role: 'assistant', content: 'Explanation', refusal: 'A partial refusal' }, { role: 'user', content: 'Keep both fields.' }],
		[{ role: 'assistant', content: 'First speaker' }, { role: 'assistant', content: 'Second speaker' }, { role: 'user', content: 'Keep the earlier replies distinct.' }],
	]) {
		const body = { ...req.body, messages: [...req.body.messages, ...appended] };
		const replay = await api({ ...req, body, op: 'prepare' });
		assert.equal(replay.untrackedReplay, true);
		assert.deepEqual(replay.body, body);
		assert.deepEqual(await api.boundary(session), boundary, 'Bypass does not advance the stored fold');
	}
	const { body } = await api({ ...req, op: 'prepare' });
	assert.match(JSON.stringify(body), /The earlier notes settled/);
});

test('an append after dropping below pressure does not recommend another fold', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-projected-pressure-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir), session = '9d'.repeat(32);
	const messages = Array.from({ length: 28 }, (_, i) => ({
		role: i % 2 ? 'assistant' : 'user',
		content: `Entry ${i}: ` + (i % 2 ? 'old decision capsule '.repeat(1600) : 'working user material '.repeat(450)),
	}));
	messages[1].content = 'First standalone decision '.repeat(4400);
	messages.push({ role: 'user', content: 'Current decision ' + 'stable text '.repeat(400) });
	const req = { session, format: 'openai', body: { model: 'main', messages } };
	await api({ op: 'configure', summaryModel: 'small' });
	const prepare = () => api({ ...req, op: 'prepare' });
	assert.equal((await prepare()).foldRecommended, true);
	const { segments: [{ startId, endId, content }] } = await api({ ...req, op: 'overflow', proactive: true });
	assert.match(content, /First standalone decision/);
	const saved = await api({ ...req, op: 'tool', name: 'compress', auxiliarySummary: true, args: { content: [{ startId, endId, summary: auxSummary }] } });
	assert.equal(saved.ok, true, saved.feedback);
	await prepare();
	const latest = { role: 'user', content: [{ type: 'text', text: 'Check the same inputs.' }] };
	messages.push({ role: 'assistant', content: 'Done' }, latest);
	const resumed = createHost(dir);
	const next = await resumed({ ...req, op: 'prepare' });
	assert.deepEqual(next.body.messages.at(-1), latest);
	const size = items => items.reduce((total, item) => total + defaultCountTokens(typeof item.content === 'string' ? item.content : item.content.map(part => part.text).join('')), 0);
	assert(size(messages) > 150000 && size(next.body.messages) < 150000);
	assert.equal(next.foldRecommended, false);
	assert.match(JSON.stringify(next.body), /The earlier notes settled/);
	assert.doesNotMatch(JSON.stringify(next.body), /First standalone decision/);
	assert((await resumed({ ...req, op: 'overflow', proactive: true })).segments.length > 0, 'Another fold is possible but not needed on this turn');
});

test('a fluent summary that loses a concrete error reference leaves the original messages available', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-grounding-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir); await api({ op: 'configure', summaryModel: 'small' });
	const body = auxBody('openai'); body.messages[2].content = 'The tool failed with E_PIPELINE_731. ' + body.messages[2].content;
	const req = { session, format: 'openai', body }; await api({ ...req, op: 'prepare' });
	const { segments: [range] } = await api({ ...req, op: 'overflow' });
	const apply = summary => api({ ...req, op: 'tool', name: 'compress', args: { content: [{ startId: range.startId, endId: range.endId, summary }] } });
	assert.equal((await apply(auxSummary)).ok, false);
	assert.equal((await apply(auxSummary + ' The tool failed with E_PIPELINE_7310.')).ok, false);
	assert.deepEqual((await api({ ...req, op: 'prepare' })).body, body);
	assert.equal((await apply(auxSummary + ' The tool failed with E_PIPELINE_731.')).ok, true);
});

test('a reused session ID never attaches an earlier branch summary to different history', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-reused-id-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir); await api({ op: 'configure', summaryModel: 'small' });
	const req = { session, format: 'openai', body: auxBody('openai') };
	await api({ ...req, op: 'prepare' });
	const { segments: [first] } = await api({ ...req, op: 'overflow' });
	const fold = await api({ ...req, op: 'tool', name: 'compress', args: { content: [{ startId: first.startId, endId: first.endId, summary: auxSummary }] } });
	assert(fold.ok, fold.feedback);
	const fork = { ...req.body, messages: [...req.body.messages.slice(0, 2), { role: 'user', content: 'An unrelated second task' }] };
	for (const worker of [api, createHost(dir)]) assert.deepEqual((await worker({ ...req, body: fork, op: 'prepare' })).body, fork);
	const continued = { ...req.body, messages: [...req.body.messages, { role: 'assistant', content: 'Acknowledged.' }, { role: 'user', content: 'Continue the original task.' }] };
	const reply = await api({ ...req, body: continued, op: 'prepare' });
	assert(JSON.stringify(reply.body.messages).includes(auxSummary), 'An unrelated branch must not erase the original fold');
});

test('a long active tool turn keeps the middle of the user request and early tool result under context pressure', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-current-turn-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir), pad = 'synthetic tool output '.repeat(12000);
	const question = 'Continue with the following constraints: ' + pad + 'DO_NOT_CLOSE_QUEUE' + pad;
	const receipt = pad + 'RESULT_CASE_793' + pad;
	const messages = [{ role: 'user', content: question }];
	for (let i = 0; i < 8; i++) messages.push(
		{ role: 'assistant', content: null, tool_calls: [{ id: 't' + i, type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
		{ role: 'tool', tool_call_id: 't' + i, content: i === 0 ? receipt : 'result ' + i },
	);
	const req = { format: 'openai', session, body: { model: 'test', messages } };
	const next = (await api({ ...req, op: 'prepare' })).body.messages;
	assert(next.some(m => m.role === 'user' && m.content.includes(question)));
	assert.equal(next.find(m => m.tool_call_id === 't0')?.content, receipt);
	assert.deepEqual((await api({ ...req, op: 'overflow' })).segments, []);
	const fold = await api({ ...req, op: 'tool', name: 'compress', args: { content: [{ startId: 'm00001', endId: 'm00003', summary }] } });
	assert.equal(fold.ok, false, 'No current-turn result may be folded into its own outstanding request');
});

for (const name of ['read', 'bash', 'lookup']) test(`keep ${name} output until the active turn is finished`, async t => {
	await mkdir(root, { recursive: true });
	const dir = await mkdtemp(join(root, 'kernel-active-result-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir);
	const receipt = 'row checked\n'.repeat(1000) + 'exit 23: incomplete report';
	const messages = [{ role: 'user', content: 'Read the report and check its final status.' }];
	for (let i = 0; i < 8; i++) {
		messages.push({ role: 'assistant', content: null, tool_calls: [{ id: `t${i}`, type: 'function', function: { name: i === 0 ? name : 'lookup', arguments: '{}' } }] });
		messages.push({ role: 'tool', tool_call_id: `t${i}`, content: i === 0 ? receipt : `status ${i}` });
	}
	const req = { format: 'openai', session, body: { model: 'test', messages } };
	const prepare = () => api({ ...req, op: 'prepare' });
	const foldPair = () => api({ ...req, op: 'tool', name: 'compress', args: { content: [{ startId: 'm00002', endId: 'm00003', summary: 'The report check finished with exit 23: incomplete report. The other checks returned separate statuses.' }] } });
	await prepare();
	assert.equal((await foldPair()).ok, false, 'The tool pair is still in the active turn');
	assert.equal((await prepare()).body.messages.find(m => m.tool_call_id === 't0')?.content, receipt);
	messages.push({ role: 'assistant', content: 'Reported exit 23.' }, { role: 'user', content: 'Report accepted. Start the next task.' });
	for (let i = 0; i < 20; i++) messages.push({ role: i % 2 ? 'user' : 'assistant', content: `Later turn ${i}: ${'independent notes. '.repeat(150)}` });
	await prepare();
	const older = await foldPair();
	assert.equal(older.ok, true, older.feedback);
	assert(!(await prepare()).body.messages.some(m => m.tool_call_id === 't0' && m.content === receipt));
});

test('delegated segments keep the recent turn, the system text, reasoning and open calls behind', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-segments-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const pad = text => text + ' ' + 'pad detail here. '.repeat(400);
	const messages = [
		{ role: 'system', content: pad('SYSTEM_SENTINEL installation notes') },
		{ role: 'user', content: pad('OLD_USER_ONE') },
		{ role: 'assistant', content: null, tool_calls: [{ id: 'call_pair', type: 'function', function: { name: 'lookup', arguments: '{"paired":true}' } }] },
		{ role: 'tool', tool_call_id: 'call_pair', content: pad('TOOL_RESULT_PAIRED') },
		{ role: 'user', content: pad('OLD_USER_THREE') },
		{ role: 'assistant', reasoning_content: pad('REASONING_SENTINEL private chain'), content: pad('OLD_ASSISTANT_TWO') },
		{ role: 'user', content: 'Keep both reports distinct.' },
		{ role: 'assistant', content: pad('OLD_ASSISTANT_FOUR') },
		{ role: 'user', content: pad('RECENT_USER_FIVE') },
		{ role: 'assistant', content: null, tool_calls: [{ id: 'call_open', type: 'function', function: { name: 'lookup', arguments: '{"open":true}' } }] },
		{ role: 'user', content: pad('LATEST_QUESTION') },
		{ role: 'assistant', content: pad('TRAILING_DRAFT_0') },
	];
	const api = createHost(dir); await api({ op: 'configure', summaryModel: 'vendor/aux' });
	const req = { session: 'b4'.repeat(32), format: 'openai', body: { model: 'test', messages } };
	const first = await api({ ...req, op: 'prepare' });
	assert.equal(first.foldRecommended, false, 'A recommendation needs core pressure, not just eligible ranges');
	const plan = await api({ ...req, op: 'overflow' });
	const text = plan.segments.map(segment => segment.content).join('\n');
	assert(plan.segments.length > 0);
	for (const withheld of ['SYSTEM_SENTINEL', 'REASONING_SENTINEL', 'LATEST_QUESTION', '"open"', 'TRAILING_DRAFT_']) {
		assert(!text.includes(withheld), `${withheld} never reaches the summary model`);
	}
	const exchange = plan.segments.find(segment => segment.content.includes('TOOL_RESULT_PAIRED'));
	assert(exchange && exchange.content.includes('"paired"'), 'A tool call and its result travel together');
	for (const segment of plan.segments) assert(/^m\d+ /.test(segment.content) && /^m\d+$/.test(segment.startId));
});

test('summary attempts are bounded per-session metrics, separate from the cache counters', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-summary-attempt-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const first = 'd3'.repeat(32), second = 'e3'.repeat(32);
	const api = createHost(dir);
	for (const id of [first, second]) await api({ op: 'prepare', session: id, format: 'openai', body: { model: 'test', messages: [{ role: 'user', content: 'A short opening turn' }] } });
	await api({ op: 'summaryAttempt', session: first, revision: api.revision(first), model: 'vendor/aux', outcome: 'failed' });
	await new Promise(resolve => setTimeout(resolve, 5));
	await api({ op: 'summaryAttempt', session: second, revision: api.revision(second), model: 'vendor/other', outcome: 'saved' });
	const overview = await createHost(dir)({ op: 'dashboard', target: '/__bili/overview' });
	assert.deepEqual(Object.keys(overview.lastSummary).sort(), ['at', 'model', 'outcome'], 'The newest attempt is reported with exactly its three fields');
	assert.equal(overview.lastSummary.model, 'vendor/other'); assert.equal(overview.lastSummary.outcome, 'saved');
	assert.equal(overview.cache.requests, 0, 'An auxiliary attempt is not a cache observation');
	assert.equal((await api({ op: 'dashboard', target: `/__bili/sessions/${first}/detail` })).session.lastSummary.outcome, 'failed', 'Each session keeps its own last attempt');
	assert.equal(await api({ op: 'summaryAttempt', session: first, revision: api.revision(first), model: 'vendor/aux', outcome: 'maybe' }).then(() => null, error => error.message), 'Invalid summary attempt');
	assert.equal((await api({ op: 'dashboard', target: '/__bili/overview' })).lastSummary.outcome, 'saved', 'A rejected attempt leaves the record alone');
	const detail = worker => worker({ op: 'dashboard', target: `/__bili/sessions/${first}/detail` });
	const earlier = await detail(api), revision = api.revision(first);
	await api({ op: 'summaryAttempt', session: first, revision, rejection: 'no_visible_text' });
	const recorded = await detail(createHost(dir));
	assert.deepEqual(recorded.session.lastSummary, earlier.session.lastSummary, 'A diagnostic without an alias cannot overwrite the previous alias outcome');
	assert.equal(recorded.events.length, earlier.events.length + 1);
	assert.match(recorded.events.at(-1).message, /No visible summary/);
	await api({ op: 'prepare', session: first, format: 'openai', body: { model: 'test', messages: [{ role: 'user', content: 'A new turn' }] } });
	const next = await detail(api);
	await api({ op: 'summaryAttempt', session: first, revision, model: 'vendor/stale', outcome: 'failed', rejection: 'over_limit' });
	assert.deepEqual(await detail(createHost(dir)), next, 'A stale diagnostic cannot append an event or change the alias outcome');
	await api({ op: 'summaryAttempt', session: first, revision: api.revision(first), model: 'vendor/current', outcome: 'failed', rejection: 'over_limit' });
	const current = await detail(createHost(dir));
	assert.equal(current.session.lastSummary.model, 'vendor/current');
	assert.equal(current.session.lastSummary.outcome, 'failed');
	assert.equal(current.events.length, next.events.length + 1);
	assert.match(current.events.at(-1).message, /length limit/);
});

test('three settings written together all persist and a rejected alias changes nothing', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-settings-together-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const api = createHost(dir);
	await Promise.all([
		api({ op: 'configure', summaryModel: 'vendor/aux' }),
		api({ op: 'configure', visibilityMarkers: false }),
		api({ op: 'configure', handoffHistory: true }),
	]);
	assert.deepEqual(await createHost(dir)({ op: 'dashboard', target: '/__bili/settings' }), { visibilityMarkers: false, handoffHistory: true, summaryModel: 'vendor/aux', summaryEffort: '' }, 'Concurrent writes touch one record and lose nothing');
	assert.equal(await api({ op: 'configure', summaryModel: 'bad\nname' }).then(() => null, error => error.message), 'Invalid summary model');
	assert.equal((await api({ op: 'dashboard', target: '/__bili/settings' })).summaryModel, 'vendor/aux', 'A rejected alias leaves the saved choice alone');
	await api({ op: 'configure', summaryModel: '' });
	assert.equal((await api({ op: 'dashboard', target: '/__bili/settings' })).summaryModel, '', 'An empty alias returns to the conversation model');
});

// A fold receipt is bili's own evidence: the id is local to one summary
// operation, so these tests never let two ids share a row or take each other's
// numbers, and never let a row claim a block the commit did not create.
const receiptId = byte => byte.repeat(16);
async function receiptDir(t, tag) {
	await mkdir(root, { recursive: true });
	const dir = await mkdtemp(join(root, `kernel-receipt-${tag}-`));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}
const detailOf = (api, id) => api({ op: 'dashboard', target: `/__bili/sessions/${id}/detail` });
const foldOf = (id, body, ref, receipt) => ({ session: id, format: 'openai', body, op: 'tool', name: 'compress', args: { content: [{ startId: ref, endId: ref, summary }] }, foldReceipt: receipt });

test('a saved operation keeps its own block, calls and estimate through a restart', async t => {
	const dir = await receiptDir(t, 'saved');
	const api = createHost(dir), body = makeBody('openai');
	await api({ op: 'prepare', session, format: 'openai', body });
	const calls = [{ inputTokens: 1200, outputTokens: 300 }, { inputTokens: 900 }, {}];
	const fold = await api(foldOf(session, body, 'm00002', { id: receiptId('a1'), calls }));
	assert.equal(fold.ok, true, fold.feedback);
	const first = await detailOf(api, session);
	assert.equal(first.foldReceipts.length, 1);
	const [row] = first.foldReceipts;
	assert.deepEqual(row.calls, calls, 'Reported numbers are kept as sent and a call that reported nothing stays an empty entry');
	assert.deepEqual(row.blockIds, first.blocks.map(block => block.id), 'The row names exactly the blocks this commit created');
	assert.equal(row.estimatedTokensSaved, first.blocks.reduce((n, block) => n + block.tokensSaved, 0));
	assert.equal(row.observedUses, null, 'A batch nobody has replayed yet has proven nothing, which is unknown and not zero');
	const revision = api.revision(session);
	const restarted = createHost(dir);
	assert.deepEqual((await detailOf(restarted, session)).foldReceipts, first.foldReceipts, 'The operation survives a restart unchanged');
	await restarted({ op: 'summaryAttempt', session, revision, model: 'vendor/aux', outcome: 'saved', foldReceipt: { id: receiptId('a1'), calls } });
	assert.deepEqual((await detailOf(restarted, session)).foldReceipts, first.foldReceipts, 'A later saved report neither duplicates nor moves the row the commit wrote');
	await restarted({ op: 'summaryAttempt', session, revision, model: 'vendor/aux', outcome: 'saved', foldReceipt: { id: receiptId('a2'), calls } });
	assert.equal((await detailOf(restarted, session)).foldReceipts.length, 1, 'Only the commit names blocks, so a saved report cannot invent a second saved row');
	assert.equal((await detailOf(restarted, session)).session.lastSummary.outcome, 'saved', 'The alias outcome is still recorded');
});

test('two operations that finish in the reverse order of their sends keep their own telemetry', async t => {
	const dir = await receiptDir(t, 'reversed');
	const api = createHost(dir), body = makeBody('openai');
	const firstSession = '5a'.repeat(32), secondSession = '5b'.repeat(32);
	await api({ op: 'prepare', session: firstSession, format: 'openai', body });
	await api({ op: 'prepare', session: secondSession, format: 'openai', body });
	const first = api(foldOf(firstSession, body, 'm00002', { id: receiptId('b1'), calls: [{ inputTokens: 11, outputTokens: 1 }] }));
	const second = await api(foldOf(secondSession, body, 'm00002', { id: receiptId('c1'), calls: [{ inputTokens: 22, outputTokens: 2 }] }));
	assert.equal((await first).ok, true, 'The operation sent first still commits after the one that answered first');
	assert.equal(second.ok, true, second.feedback);
	const [earlier, later] = await Promise.all([detailOf(api, firstSession), detailOf(api, secondSession)]);
	for (const [detail, id, tokens] of [[earlier, receiptId('b1'), [11, 1]], [later, receiptId('c1'), [22, 2]]]) {
		assert.equal(detail.foldReceipts.length, 1, 'One operation owns one row, however the callbacks interleave');
		const [row] = detail.foldReceipts;
		assert.equal(row.id, id);
		assert.deepEqual(row.calls, [{ inputTokens: tokens[0], outputTokens: tokens[1] }], 'A reversed answer keeps the numbers of its own operation');
		assert.deepEqual(row.blockIds, detail.blocks.map(block => block.id), 'Each row names only its own session’s block');
	}
});

test('a refused operation owns its row and never takes the blocks of the batch saved next', async t => {
	const dir = await receiptDir(t, 'refused');
	const api = createHost(dir), body = makeBody('openai');
	await api({ op: 'prepare', session, format: 'openai', body });
	const refused = await api(foldOf(session, body, 'm00999', { id: receiptId('d1'), calls: [{ inputTokens: 30, outputTokens: 4 }] }));
	assert.equal(refused.ok, false, 'An unknown ref still refuses the fold');
	const saved = await api(foldOf(session, body, 'm00002', { id: receiptId('d2'), calls: [{ inputTokens: 40 }] }));
	assert.equal(saved.ok, true, saved.feedback);
	const detail = await detailOf(api, session);
	assert.equal(detail.foldReceipts.length, 2, 'A refusal and a save are two operations, not one row rewritten');
	const [latest, earlier] = detail.foldReceipts;
	assert.deepEqual([latest.id, latest.outcome], [receiptId('d2'), 'saved'], 'The saved batch is the newest row');
	assert.deepEqual(latest.blockIds, detail.blocks.map(block => block.id));
	assert.equal(latest.estimatedTokensSaved, detail.blocks[0].tokensSaved);
	// A batch that saved nothing cannot appear in any request, so its zero uses
	// are proven; an estimate would be a figure no commit measured.
	assert.deepEqual([earlier.id, earlier.outcome, earlier.blockIds, earlier.estimatedTokensSaved, earlier.observedUses], [receiptId('d1'), 'not_saved', [], null, 0]);
	assert.deepEqual(earlier.calls, [{ inputTokens: 30, outputTokens: 4 }], 'The refusal keeps what its own calls reported');
	assert.deepEqual(detail.blocks.map(block => block.id), [latest.blockIds[0]], 'The refused operation added no block');
	const reverse = '5c'.repeat(32);
	await api({ op: 'prepare', session: reverse, format: 'openai', body });
	const kept = await api(foldOf(reverse, body, 'm00002', { id: receiptId('e1'), calls: [{ inputTokens: 50 }] }));
	assert.equal(kept.ok, true, kept.feedback);
	await api(foldOf(reverse, body, 'm00999', { id: receiptId('e2'), calls: [{ inputTokens: 60 }] }));
	const [refusedRow, savedRow] = (await detailOf(api, reverse)).foldReceipts;
	assert.deepEqual([savedRow.id, savedRow.outcome, savedRow.blockIds.length], [receiptId('e1'), 'saved', 1], 'A later refusal leaves the saved row exactly as the commit wrote it');
	assert.deepEqual([refusedRow.id, refusedRow.outcome, refusedRow.observedUses], [receiptId('e2'), 'not_saved', 0]);
});

test('a redelivered callback never duplicates the row it already wrote', async t => {
	const dir = await receiptDir(t, 'redelivered');
	const api = createHost(dir), body = makeBody('openai');
	await api({ op: 'prepare', session, format: 'openai', body });
	const revision = api.revision(session);
	const attempt = { op: 'summaryAttempt', session, revision, model: 'vendor/aux', outcome: 'failed', rejection: 'no_visible_text', foldReceipt: { id: receiptId('f1'), calls: [{ inputLowerBound: 9038, outputTokens: 961 }] } };
	await api(attempt);
	const first = await detailOf(api, session);
	assert.equal(first.foldReceipts.length, 1);
	assert.deepEqual(first.foldReceipts[0].calls, [{ outputTokens: 961, inputLowerBound: 9038 }], 'A partial Claude report keeps the lower bound it proved and invents no total');
	await createHost(dir)(attempt);
	assert.deepEqual((await detailOf(createHost(dir), session)).foldReceipts, first.foldReceipts, 'A relaunched worker redelivering the same attempt finds its row and leaves it alone');
});

test('no summary alias still records the refused operation without rewriting the last alias outcome', async t => {
	const dir = await receiptDir(t, 'no-alias');
	const api = createHost(dir), body = makeBody('openai');
	await api({ op: 'prepare', session, format: 'openai', body });
	const revision = api.revision(session);
	await api({ op: 'summaryAttempt', session, revision, model: 'vendor/aux', outcome: 'failed' });
	const before = (await detailOf(api, session)).session.lastSummary;
	assert.equal(before.model, 'vendor/aux');
	await api({ op: 'summaryAttempt', session, revision, rejection: 'no_visible_text', foldReceipt: { id: receiptId('a3'), calls: [{ inputTokens: 7, outputTokens: 1 }] } });
	const detail = await detailOf(api, session);
	assert.deepEqual(detail.session.lastSummary, before, 'The conversation model’s refusal is not an attempt of the saved alias');
	assert.deepEqual([detail.foldReceipts.length, detail.foldReceipts[0].outcome, detail.foldReceipts[0].observedUses], [1, 'not_saved', 0], 'The failed operation is still visible as its own row');
	assert.equal(detail.events.at(-1).kind, 'rejected');
});

test('unusable telemetry is dropped without refusing the fold and without storing raw fields', async t => {
	const dir = await receiptDir(t, 'sanitized');
	const api = createHost(dir), body = makeBody('openai');
	await api({ op: 'prepare', session, format: 'openai', body });
	const poison = 'private-sentinel-value';
	const calls = [
		{ inputTokens: 1000, outputTokens: 400, [poison]: poison },
		{ inputLowerBound: 600 },
		{},
		{ inputTokens: 5, inputLowerBound: 900 },
		{ inputTokens: -1, outputTokens: 2.5 },
		{ inputTokens: '700', outputTokens: Number.MAX_SAFE_INTEGER + 2 },
	];
	const fold = await api(foldOf(session, body, 'm00002', { id: receiptId('b3'), model: poison, usage: { [poison]: poison }, calls }));
	assert.equal(fold.ok, true, fold.feedback);
	const detail = await detailOf(api, session);
	assert.deepEqual(detail.foldReceipts[0].calls, [{ inputTokens: 1000, outputTokens: 400 }, { inputLowerBound: 600 }, {}, { inputTokens: 5 }, {}, {}], 'Only a nonnegative safe integer survives; a broken number becomes unknown, never zero, and a call that ran is still counted');
	assert.doesNotMatch(JSON.stringify(detail), new RegExp(poison), 'Nothing outside the canonical numbers reaches the record');
	const badReceipts = [
		['b4', { id: 'not-a-receipt-id', calls: [{ inputTokens: 1 }] }],
		['b5', { id: receiptId('b5'), calls: Array.from({ length: 17 }, () => ({ inputTokens: 1 })) }],
		['b6', { id: receiptId('b6'), calls: [{ inputTokens: 1 }, 7] }],
		['b7', { id: receiptId('b7'), calls: [] }],
		['b8', { id: receiptId('b8') }],
	];
	for (const [n, [id, bad]] of badReceipts.entries()) {
		const refusedTelemetry = await api(foldOf(session, body, `m0000${4 + n * 4}`, bad));
		assert.equal(refusedTelemetry.ok, true, `${id}: unusable telemetry never refuses a valid fold`);
	}
	assert.equal((await detailOf(api, session)).foldReceipts.length, 1, 'An id the record cannot tie to an operation is dropped instead of guessed');
	const many = await api(foldOf(session, body, 'm00024', { id: receiptId('b9'), calls: Array.from({ length: 16 }, () => ({})) }));
	assert.equal(many.ok, true, many.feedback);
	const last = (await detailOf(api, session)).foldReceipts[0];
	assert.equal(last.calls.length, 16, 'A full sixteen-call operation is the limit, not a reason to drop it');
});

test('confirmed uses count only requests the tracker saw and return to unknown when a new fold takes over', async t => {
	const dir = await receiptDir(t, 'uses');
	const api = createHost(dir), body = makeBody('openai');
	await api({ op: 'prepare', session, format: 'openai', body });
	await api(foldOf(session, body, 'm00002', { id: receiptId('c2'), calls: [{ inputTokens: 1, outputTokens: 1 }] }));
	const observed = () => detailOf(api, session).then(detail => detail.foldReceipts[0].observedUses);
	const projection = (await detailOf(api, session)).blocks.at(-1).id;
	await api({ op: 'cache', phase: 'turn', session, projection: 'base', completed: true, usage: { inputTokens: 9000, readTokens: 0, missTokens: 9000 } });
	assert.equal(await observed(), null, 'A request that did not carry the block proves nothing about it');
	const usage = readTokens => ({ op: 'cache', phase: 'turn', session, projection, completed: true, usage: { inputTokens: 9000, readTokens, missTokens: 9000 - readTokens } });
	await api(usage(1000));
	assert.equal(await observed(), 1, 'One outgoing request carrying the block is one confirmed use');
	await api(usage(8900));
	await api(usage(8900));
	assert.equal(await observed(), 3);
	const second = await api(foldOf(session, body, 'm00004', { id: receiptId('c3'), calls: [{ inputTokens: 2 }] }));
	assert.equal(second.ok, true, second.feedback);
	const detail = await detailOf(api, session);
	assert.deepEqual(detail.blocks.map(block => block.id), [detail.foldReceipts[1].blockIds[0], detail.foldReceipts[0].blockIds[0]], 'The earlier block stays active beside the new one');
	assert.equal(detail.foldReceipts[1].observedUses, null, 'Later requests are counted by the new tracker, so the old number returns to unknown instead of standing for the block’s whole life');
	assert.equal(detail.foldReceipts[0].observedUses, null);
});

test('a two-part batch is one operation with one row and both blocks', async t => {
	const dir = await receiptDir(t, 'batch');
	const api = createHost(dir), batch = '6d'.repeat(32);
	const messages = [
		{ role: 'user', content: 'Keep both reports.' },
		{ role: 'assistant', content: 'A'.repeat(3000) },
		{ role: 'assistant', content: 'x'.repeat(129000) },
		{ role: 'assistant', content: 'B'.repeat(3000) },
		...Array.from({ length: 12 }, (_, i) => ({ role: 'user', content: `Keep prompt ${i}` })),
		{ role: 'user', content: 'Keep the active turn '.repeat(4000) },
	];
	const req = { session: batch, format: 'claude', body: { model: 'main', messages } };
	await api({ op: 'configure', summaryModel: 'small' });
	await api({ ...req, op: 'prepare' });
	const { segments } = await api({ ...req, op: 'overflow', proactive: false });
	assert.equal(segments.length, 2, 'Two ranges reach the threshold together');
	const calls = [{ inputTokens: 500, outputTokens: 24 }, { inputTokens: 510, outputTokens: 25 }];
	const fold = await api({ ...req, op: 'tool', name: 'compress', auxiliarySummary: true, args: { content: segments.map(({ startId, endId }) => ({ startId, endId, summary })) }, foldReceipt: { id: receiptId('d3'), calls } });
	assert.equal(fold.ok, true, fold.feedback);
	const detail = await detailOf(api, batch);
	assert.equal(detail.foldReceipts.length, 1, 'A batch counts once, however many blocks it saved');
	const [row] = detail.foldReceipts;
	assert.deepEqual(row.blockIds, detail.blocks.map(block => block.id));
	assert.equal(row.blockIds.length, 2);
	assert.deepEqual(row.calls, calls, 'Both summary calls stay in the order they were sent');
	assert.equal(row.estimatedTokensSaved, detail.blocks.reduce((n, block) => n + block.tokensSaved, 0));
});

test('the receipt list is bounded and a record without receipts claims none', async t => {
	const dir = await receiptDir(t, 'bounded');
	const api = createHost(dir), body = makeBody('openai');
	await api({ op: 'prepare', session, format: 'openai', body });
	assert.equal((await detailOf(api, session)).foldReceipts, undefined, 'An operation that reported nothing gets no field at all');
	const revision = api.revision(session);
	const ids = [];
	for (let n = 0; n < 40; n++) {
		const id = String(n).padStart(4, '0').repeat(8);
		ids.push(id);
		await api({ op: 'summaryAttempt', session, revision, model: 'vendor/aux', outcome: 'failed', rejection: 'over_limit', foldReceipt: { id, calls: [{ inputTokens: n, outputTokens: 1 }] } });
	}
	const rows = (await detailOf(createHost(dir), session)).foldReceipts;
	assert.equal(rows.length, 32, 'A long history cannot grow the session detail without limit');
	assert.deepEqual(rows.map(row => row.id), ids.slice(-32).reverse(), 'The newest operation is first and the oldest surviving row is the 33rd');
	assert.equal(rows[0].calls[0].inputTokens, 39);
	const stored = JSON.parse((await readFile(join(dir, 'kernel-v1', session + '.session'), 'utf8')).split('\n').slice(-1)[0]);
	assert.equal(stored.foldReceipts.length, 32, 'The bound is applied to the durable record, not only to what the dashboard shows');
});

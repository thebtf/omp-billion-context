import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { defaultCountTokens } from 'acp-kernel';
import { createHost } from '../kernel/host.mjs';

const root = resolve(process.env.BILI_TEST_TMP ?? '.work/tmp');
const session = '1'.repeat(64), other = '2'.repeat(64);
const tail = 'Keep the last user instruction exactly.';
const summary = 'The earlier test messages settled the durable file format and the model callback contract.';
const history = Array.from({ length: 32 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: i === 31 ? tail : `Turn ${i} ` + (`Evidence_${i} `).repeat(310) }));
const makeBody = format => format === 'openai-response' ? { model: 'test', input: history, instructions: 'Retain me', prompt_cache_key: 'explicit' } : { model: 'test', messages: history, ...(format === 'claude' ? { system: 'Retain me' } : { prompt_cache_key: 'explicit' }) };

for (const format of ['openai', 'claude', 'openai-response']) test(`${format}: fold, prefix, scoped recovery and reported cache`, async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-check-')); t.after(() => rm(dir, { recursive: true, force: true }));
	let dispatch = createHost(dir); const body = makeBody(format); const req = { session, format, body };
	const prepare = (params = req) => dispatch({ ...params, op: 'prepare' });
	const first = await prepare(); assert(first.body.tools.length > 0); assert(JSON.stringify(first.body).includes('Evidence_2 '.repeat(20)));
	assert.equal((await dispatch({ op: 'dashboard', target: '/__bili/overview' })).cache.ratio, null);
	const rejected = await dispatch({ ...req, op: 'tool', name: 'compress', args: { content: 'not a ref' } }); assert.equal(rejected.ok, false); assert(rejected.feedback.length < 350);
	const long = await dispatch({ ...req, op: 'tool', name: 'compress', args: { content: [{ startId: 'm00002', endId: 'm00009', summary: 'x'.repeat(21150) }] } }); assert.equal(long.ok, false); assert.match(long.feedback, /21150.*20000/);
	await dispatch({ op: 'cache', session, phase: 'turn', usage: { inputTokens: 100, readTokens: 80 } });
	await dispatch({ op: 'cache', session, phase: 'auxiliary', usage: { inputTokens: 200, readTokens: 0 } });
	await dispatch({ op: 'configure', visibilityMarkers: false });
	const accepted = await dispatch({ ...req, op: 'tool', name: 'compress', args: { content: JSON.stringify({ startId: 'm00002', endId: 'm00009', summary }) } });
	assert.equal(accepted.ok, true, accepted.feedback); assert.equal(accepted.marker, undefined);
	const next = (await prepare()).body; const nextWire = JSON.stringify(next); assert(nextWire.includes(summary));
	const anchor = (next.input ?? next.messages).find(m => JSON.stringify(m).includes(summary)); assert.equal(anchor.role, 'user', 'A model-written summary cannot become a system or developer instruction'); assert(!nextWire.includes('Evidence_2 '.repeat(20))); assert(nextWire.includes(tail)); assert.equal(next.prompt_cache_key, body.prompt_cache_key);
	await dispatch({ op: 'cache', session, phase: 'after_fold', usage: { inputTokens: 50, readTokens: 0 } });
	await dispatch({ op: 'cache', session, phase: 'turn', usage: {} });
	dispatch = createHost(dir); const restored = (await prepare()).body; assert.deepEqual(restored, next); assert.equal((await dispatch({ op: 'dashboard', target: '/__bili/settings' })).visibilityMarkers, false);
	const view = await dispatch({ op: 'dashboard', target: `/__bili/sessions/${session}/detail` }); assert.equal(view.blocks[0].summary, summary); assert.equal(view.cache.ratio, 80 / 350); assert.equal(view.cache.beforeFold.ratio, .8); assert.equal(view.cache.afterFold.ratio, 0); assert.equal(view.cache.reported, 3); assert.equal(view.cache.requests, 4); assert.equal(view.cache.writeTokens, null);
	const untouched = (await prepare({ ...req, session: other })).body; assert(!JSON.stringify(untouched).includes(summary)); assert(JSON.stringify(untouched).includes('Evidence_2 '.repeat(20)));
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
	await host({ ...native, op: 'prepare' }); const fold = await host({ ...native, op: 'tool', name: 'compress', args: { content: [{ startId: 'm00002', endId: 'm00009', summary }] } }); assert(fold.ok, fold.feedback);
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
	const fold = host({ ...base, op: 'tool', name: 'compress', args: { content: [{ startId: 'm00002', endId: 'm00009', summary }] } });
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
	const fold = await host({ ...req, op: 'tool', name: 'compress', args: { content: [{ startId, endId, summary }] } }); assert(fold.ok, fold.feedback);
	const { body: final } = await host({ ...req, op: 'prepare' }); assert.deepEqual({ ...final, input }, body);
	assert(final.input.some(item => item.role === 'user' && JSON.stringify(item).includes(summary))); assert(JSON.stringify(final.input).includes('Evidence_0 '.repeat(10))); assert(!JSON.stringify(final.input).includes('Evidence_1 '.repeat(10))); assert(JSON.stringify(final.input).includes(tail)); assert.deepEqual(final.input.at(-2), developer);
});

test('stored Responses preserves a repeated user message on a branched replay and keeps the original fold resumable', async t => {
	await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'kernel-replay-')); t.after(() => rm(dir, { recursive: true, force: true }));
	const host = createHost(dir), req = { session, format: 'openai-response', singleResponse: true };
	const call = (input, op, fields = {}) => host({ ...req, body: { ...makeBody(req.format), input, store: true, stream: true }, op, ...fields });
	await call(history, 'prepare'); const fold = await call(history, 'tool', { name: 'compress', args: { content: [{ startId: 'm00003', endId: 'm00010', summary }] } }); assert(fold.ok, fold.feedback);
	const branch = history.filter((_, i) => i !== 4); await call(branch, 'prepare'); branch.push(history[4]);
	for (let i = 0; i < 2; i++) { const projected = await call(branch, 'prepare'); assert.deepEqual(projected.body.input, branch); assert.equal(projected.untrackedReplay, true); }
	const resumed = await call([...history, { role: 'user', content: 'Continue the original history.' }], 'prepare'); assert(JSON.stringify(resumed.body.input).includes(summary)); assert(!JSON.stringify(resumed.body.input).includes(history[4].content));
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

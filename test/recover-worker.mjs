import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createHost } from '../kernel/host.mjs';
import { witness } from './replay-fixture.mjs';
import { canary, query, summary, foldRange, history, toolBody } from './recover-fixture.mjs';

// Scoped checks for the two read tools. They drive the real worker entry point
// (createHost) with the same prepare/tool frames Go sends, so a passing case
// proves the tool answered from the decoded replay — not from a fixture copy.

const root = resolve(process.env.BILI_TEST_TMP ?? '.work/tmp');
const body = messages => ({ model: 'test', messages });

async function arena(t, name) {
	await mkdir(root, { recursive: true });
	const dir = await mkdtemp(join(root, name));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

// Mirrors Go: a prepare carries its own proof, later frames carry only the
// revision that prepare established.
function client(dir) {
	const host = createHost(dir), turns = new Map();
	async function call(request) {
		const { op, session, format } = request;
		if (op === 'prepare' && !Object.hasOwn(request, 'proof') && !Object.hasOwn(request, 'revision')) {
			const saved = await host({ op: 'boundary', session });
			const items = format === 'openai-response' ? request.body.input : request.body.messages;
			const count = Array.isArray(items) ? items.length : 1;
			const turn = randomBytes(16).toString('hex');
			const proof = { version: 1, count, prefix: witness(format, request.body, saved.count), full: witness(format, request.body, count), base: saved.revision, turn };
			const result = await host({ ...request, proof });
			if (result.untrackedReplay) turns.delete(session); else turns.set(session, turn);
			return result;
		}
		const request2 = op === 'tool' && !Object.hasOwn(request, 'revision') ? { ...request, revision: turns.get(session) } : request;
		return host(request2);
	}
	call.raw = host;
	call.revision = session => turns.get(session);
	call.proof = (format, requestBody, count) => ({ full: witness(format, requestBody, count), count });
	return call;
}

async function folded(t, name, messages = history()) {
	const dir = await arena(t, name);
	const api = client(dir), session = 'ab'.repeat(32);
	const prepared = await api({ op: 'prepare', session, format: 'openai', body: body(messages) });
	assert.equal(prepared.untrackedReplay, undefined, 'the fixture history is a trackable inline replay');
	const fold = await api({ op: 'tool', session, format: 'openai', body: body(messages), name: 'compress', args: { content: [{ ...foldRange, summary }] } });
	assert.equal(fold.ok, true, fold.feedback);
	const read = async (name_, args, extra = {}) => {
		const result = await api({ op: 'tool', session, format: 'openai', body: body(messages), name: name_, args, readProof: api.proof('openai', body(messages), messages.length), ...extra });
		return { ...result, json: result.ok ? JSON.parse(result.feedback) : null };
	};
	return { dir, api, session, messages, read };
}

test('a fact the summary dropped is found in the original and comes back byte for byte', async t => {
	const { read } = await folded(t, 'recover-search-');
	const found = await read('search_context', { query });
	assert.equal(found.ok, true, found.feedback);
	assert.equal(found.json.status, 'matches');
	assert.equal(found.json.matches.length, 1);
	const [row] = found.json.matches;
	assert.equal(row.blockId, 'b1');
	assert.equal(row.source, 'original', 'a snippet must come from the original, never from the summary');
	assert.equal(row.kind, 'tool-result');
	assert(row.ref.startsWith('m0'), 'the row names the folded message ref');
	assert(row.snippet.includes('vault key rotation'), row.snippet);
	assert(!found.feedback.includes(toolBody), 'a search row is a window, never the whole original');
	assert.match(found.json.source.revision, /^[0-9a-f]{32}$/);

	const detail = await read('decompress', { blockId: row.blockId, full: true });
	assert.equal(detail.ok, true, detail.feedback);
	assert.equal(detail.json.status, 'exact');
	const entry = detail.json.entries.find(e => e.ref === row.ref);
	assert.deepEqual(entry.text, toolBody, 'CRLF and astral characters survive the read unchanged');
	assert(entry.text.includes('決着') && entry.text.includes('🧪'));
	assert.equal(Buffer.byteLength(detail.feedback) <= 8192, true);
});

test('a mixed private read is deferred to the next verified append, including after restart', async t => {
	const { dir, api, session, messages } = await folded(t, 'recover-defer-');
	await api.raw({ op: 'deferRead', session, revision: api.revision(session) });
	const restarted = client(dir);
	const prepare = (id, items) => restarted({ op: 'prepare', session: id, format: 'openai', body: body(items) });
	const next = [...messages, { role: 'assistant', content: 'Client tool finished.' }];
	const remind = r => r.body.messages.at(-1)?.content?.includes('context read was deferred');
	assert(!remind(await prepare('b2'.repeat(32), next)));
	assert(remind(await prepare(session, next)));
	assert(remind(await prepare(session, next)), 'retry retains the same suffix');
	assert(!remind(await prepare(session, [...next, { role: 'user', content: 'A later request.' }])));
});

test('a block with no active child returns its own messages as exact, and one tier never invents a tier', async t => {
	const { read } = await folded(t, 'recover-tier-');
	const detail = await read('decompress', { blockId: 'b1' });
	assert.equal(detail.ok, true, detail.feedback);
	assert.equal(detail.json.status, 'exact');
	assert.equal(detail.json.nested, undefined);
	assert.equal(detail.json.entries.length, 3, 'the folded range holds tool-call, tool-result and assistant text');
	assert.deepEqual(detail.json.entries.map(e => e.kind), ['tool-call', 'tool-result', 'text']);
	assert.equal(detail.json.entries.find(e => e.kind === 'tool-result').text, toolBody);
	assert(detail.json.entries.every(e => e.complete === undefined));
});

test('a parent whose child is still folded answers one tier as partial, never as exact', async t => {
	const { dir, api, session } = await folded(t, 'recover-nested-');
	const record = JSON.parse((await readFile(join(dir, 'kernel-v1', session + '.session'), 'utf8')).split('\n')[1]);
	// Synthesize a tier-2 parent over b1 the way a distillation fold would:
	// same coverage, an extra active parent block. This is fixture state, not a
	// second code path in the worker.
	const child = record.state.blocks[0];
	const parent = { ...child, blockId: 'b2', tier: 2, directBlockIds: [child.blockId], directMessageIds: [], effectiveMessageIds: [...child.effectiveMessageIds], summary: 'Tier two condensation of the same ledger exchange.' };
	child.active = false;
	record.state.blocks = [child, parent];
	const { writeFile } = await import('node:fs/promises');
	const raw = await readFile(join(dir, 'kernel-v1', session + '.session'), 'utf8');
	await writeFile(join(dir, 'kernel-v1', session + '.session'), raw.slice(0, raw.indexOf('\n') + 1) + JSON.stringify(record));
	const messages = history();
	const call = args => api({ op: 'tool', session, format: 'openai', body: body(messages), name: 'decompress', args, readProof: api.proof('openai', body(messages), messages.length) });
	const oneTier = await call({ blockId: 'b2' });
	assert.equal(oneTier.ok, true, oneTier.feedback);
	const partial = JSON.parse(oneTier.feedback);
	assert.equal(partial.status, 'partial');
	assert.equal(partial.reason, 'nested_folded');
	assert.deepEqual(partial.nested.map(n => n.blockId), ['b1']);
	assert.equal(partial.entries.length, 0, 'the child stays folded, so its messages are not revealed');
	const full = JSON.parse((await call({ blockId: 'b2', full: true })).feedback);
	assert.equal(full.status, 'exact');
	assert.equal(full.entries.find(e => e.kind === 'tool-result').text, toolBody);
});

test('a stale revision, an unknown block and a rewritten history all refuse without content', async t => {
	const { api, session, messages, read } = await folded(t, 'recover-refuse-');
	for (const args of [{ blockId: 'b9' }, { blockId: 'not-a-block' }]) {
		const unknown = await read('decompress', args);
		assert.equal(unknown.ok, true, 'a refused read is still a well-formed tool result');
		assert.equal(unknown.json.status, 'unavailable');
		assert.equal(unknown.json.entries, undefined);
	}
	const missing = await read('decompress', { blockId: 'b9' });
	assert.equal(missing.json.reason, 'unknown_block');

	// A revision the record never issued is refused by the worker boundary
	// itself, before any read is attempted.
	await assert.rejects(
		api({ op: 'tool', session, format: 'openai', body: body(messages), name: 'search_context', args: { query }, readProof: api.proof('openai', body(messages), messages.length), revision: 'f'.repeat(32) }),
		/no longer owns this replay revision/,
	);

	// A rewritten history cannot borrow the saved digests: the proof is computed
	// over the body that is actually sent, so a changed message changes it.
	const rewritten = messages.map((m, i) => i === messages.length - 6 ? { ...m, content: 'A different padding line.' } : m);
	const foreign = await api({ op: 'tool', session, format: 'openai', body: body(rewritten), name: 'decompress', args: { blockId: 'b1' }, readProof: api.proof('openai', body(rewritten), rewritten.length) });
	assert.equal(foreign.ok, true);
	const refused = JSON.parse(foreign.feedback);
	assert.equal(refused.status, 'unavailable');
	assert.equal(refused.reason, 'stale_revision', 'a changed body is not the branch the record proved');
	assert(!foreign.feedback.includes('rotation finished'));

	const forProof = await api({ op: 'tool', session, format: 'openai', body: body(messages), name: 'decompress', args: { blockId: 'b1' }, readProof: { full: 'a'.repeat(64), count: messages.length } });
	assert.equal(JSON.parse(forProof.feedback).reason, 'stale_revision');
});

// The digest can only be produced by the side that hashed the body, so the
// remaining guard is the message identity the pass itself wrote down.
test('a body whose digests match but whose messages are not the saved pass is refused', async t => {
	const dir = await arena(t, 'recover-identity-');
	const api = client(dir), session = 'e7'.repeat(32), messages = history();
	await api({ op: 'prepare', session, format: 'openai', body: body(messages) });
	const saved = (await readFile(join(dir, 'kernel-v1', session + '.session'), 'utf8')).split('\n')[1];
	const record = JSON.parse(saved);
	const proof = api.proof('openai', body(messages), messages.length);
	// Swap two decoded messages of the same length: the ids no longer line up
	// with the pass, even though the caller can name the saved digests.
	const swapped = [...messages];
	[swapped[4], swapped[5]] = [swapped[5], swapped[4]];
	const forged = await api({ op: 'tool', session, format: 'openai', body: body(swapped), name: 'decompress', args: { blockId: 'b9' }, readProof: proof, revision: record.replay.revision });
	assert.equal(forged.ok, true);
	assert.equal(JSON.parse(forged.feedback).reason, 'unverified_history', 'the pass named different message ids');
});

test('an unsupported argument is refused by name without reading anything', async t => {
	const { read } = await folded(t, 'recover-args-');
	const toFile = await read('decompress', { blockId: 'b1', toFile: '/tmp/out.txt' });
	assert.equal(toFile.ok, true);
	assert.deepEqual(toFile.json, { status: 'unavailable', reason: 'unsupported_argument', arguments: ['toFile'] });
	assert(!toFile.feedback.includes(toolBody.slice(0, 20)), 'nothing of the original leaks through a refusal');

	// planAware is a real, advertised mode: it only reorders summary rows.
	const plan = await read('search_context', { query, planAware: true });
	assert.equal(plan.json.status, 'matches');
	assert.equal(plan.json.matches[0].source, 'original', 'plan-aware ranking never invents a row for a missing original');

	const badPlan = await read('search_context', { query, planAware: 'yes' });
	assert.equal(badPlan.json.reason, 'invalid_arguments');

	const badLimit = await read('search_context', { query, limit: 40 });
	assert.equal(badLimit.json.reason, 'invalid_arguments');
	const badFull = await read('decompress', { blockId: 'b1', full: 'yes' });
	assert.equal(badFull.json.reason, 'invalid_arguments');
});

test('a read is bounded to 8192 bytes and never returns a sliced JSON body', async t => {
	const big = history();
	big[3] = { ...big[3], content: big[3].content + '\r\n' + 'Row: synthetic ledger line\r\n'.repeat(700) + canary };
	const { read } = await folded(t, 'recover-budget-', big);
	const detail = await read('decompress', { blockId: 'b1', full: true });
	assert.equal(detail.ok, true, detail.feedback);
	assert(Buffer.byteLength(detail.feedback) <= 8192);
	const parsed = detail.json;
	assert.notEqual(parsed.status, 'exact', 'a cut answer cannot claim to be the exact original');
	assert.equal(parsed.truncated, true);
	assert.equal(parsed.blockId, 'b1');
	const text = parsed.entries?.[0]?.preview ?? parsed.entries?.[0]?.text ?? '';
	assert(text.length > 0);
	assert(detail.feedback.endsWith('}'), 'the truncated answer is still valid JSON');
	assert(!detail.feedback.includes('\uFFFD'));
});

test('the tools are offered on every eligible inline turn and dropped for a client tool of the same name', async t => {
	const dir = await arena(t, 'recover-schema-');
	const api = client(dir);
	const plain = await api({ op: 'prepare', session: 'c1'.repeat(32), format: 'openai', body: body(history()) });
	const names = plain.body.tools.map(tool => tool.function.name);
	assert.deepEqual(names, ['compress', 'acp_status', 'search_context', 'decompress']);

	// Same prefix with a fold already saved: the tool block does not move.
	const grown = [...history(), { role: 'user', content: 'One more instruction.' }];
	const after = await api({ op: 'prepare', session: 'c1'.repeat(32), format: 'openai', body: body(grown) });
	assert.deepEqual(after.body.tools.map(tool => tool.function.name), names, 'a fold does not change the advertised tools');

	const collide = { ...body(history()), tools: [{ type: 'function', function: { name: 'search_context', parameters: { type: 'object' } } }] };
	const filtered = await api({ op: 'prepare', session: 'c2'.repeat(32), format: 'openai', body: collide });
	assert.deepEqual(filtered.body.tools.map(tool => tool.function.name), ['search_context', 'compress', 'acp_status', 'decompress'], 'the client keeps its own tool; ours is not declared twice');
});

// A Claude tool result with two text parts is joined with a newline by the
// codec: the text is still visible original text, so search must find it, but
// it is not byte-identical, so decompress must never call it exact.
test('a structured multi-part tool result stays searchable but never exact', async t => {
	const dir = await arena(t, 'recover-claude-');
	const api = client(dir), session = 'c1'.repeat(32);
	const toolBody = 'SYNTHETIC_ROWS\r\n' + Array.from({ length: 140 }, (_, i) => `row ${i}: background ledger line, nothing here`).join('\r\n') + '\r\nCANARY_CLAUDE_9: vault rotation finished\r\n';
	const messages = [
		{ role: 'user', content: [{ type: 'text', text: 'GOAL' }] },
		{ role: 'assistant', content: [{ type: 'text', text: 'Reading.' }, { type: 'tool_use', id: 'call_1', name: 'lookup', input: { t: 1 } }] },
		{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: [{ type: 'text', text: toolBody }, { type: 'text', text: 'TRAILING' }] }] },
		{ role: 'assistant', content: [{ type: 'text', text: 'Read.' }] },
		...Array.from({ length: 9 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: [{ type: 'text', text: `Pad ${i}: ` + 'detail. '.repeat(400) }] })),
		{ role: 'user', content: [{ type: 'text', text: 'Question' }] },
	];
	const bodyOf = { model: 'test', max_tokens: 1024, messages };
	const prepared = await api({ op: 'prepare', session, format: 'claude', body: bodyOf });
	assert.equal(prepared.untrackedReplay, undefined, prepared.body && 'the Claude fixture is a trackable replay');
	assert.equal(prepared.body.tools.some(tool => tool.name === 'search_context'), true);
	const fold = await api({ op: 'tool', session, format: 'claude', body: bodyOf, name: 'compress', args: { content: [{ startId: 'm00003', endId: 'm00005', summary: 'The ledger exchange was read earlier; the transferred detail stayed in the record.' }] } });
	assert.equal(fold.ok, true, fold.feedback);
	const call = (name, args) => api({ op: 'tool', session, format: 'claude', body: bodyOf, name, args, readProof: api.proof('claude', bodyOf, messages.length) }).then(r => JSON.parse(r.feedback));

	const found = await call('search_context', { query: 'CANARY_CLAUDE_9' });
	assert.equal(found.status, 'matches', 'visible original text is searchable even when its bytes were joined');
	assert.equal(found.matches[0].source, 'original');
	const detail = await call('decompress', { blockId: 'b1', full: true });
	assert.equal(detail.status, 'partial', 'a joined multi-part result is not the bytes of the original');
	assert.equal(detail.reason, 'opaque_parts');
	const row = detail.entries.find(entry => entry.ref === found.matches[0].ref);
	assert.equal(row.complete, false);
	assert(row.text.includes('CANARY_CLAUDE_9') && row.text.includes('TRAILING'), 'the visible text is still returned');
});

test('a read is withheld when the original cannot be fully replayed', async t => {
	const dir = await arena(t, 'recover-withheld-');
	const api = client(dir);
	const claude = body => ({ model: 'test', messages: body });
	const thinking = { model: 'test', thinking: { type: 'enabled', budget_tokens: 1024 }, messages: [{ role: 'user', content: 'hi' }] };
	const thinkingTurn = await api({ op: 'prepare', session: 'c3'.repeat(32), format: 'claude', body: thinking });
	assert(!thinkingTurn.body.tools?.some(tool => tool.name === 'search_context'), 'thinking blocks cannot be replayed by the host');

	const responses = { model: 'test', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }, { type: 'reasoning', encrypted_content: 'gAAA', summary: [] }], store: false };
	const responsesTurn = await api({ op: 'prepare', session: 'c4'.repeat(32), format: 'openai-response', body: responses });
	assert(!responsesTurn.body.tools?.some(tool => tool.name === 'decompress'), 'an opaque reasoning item is not replayable');

	const dedicated = await api({ op: 'prepare', session: 'c5'.repeat(32), format: 'openai', summaryModel: 'small', body: body(history()) });
	assert(!dedicated.body.tools?.some(tool => tool.name === 'decompress'), 'a separate summarizer keeps the private surface as it was');
});

test('a block id from another session is unknown here', async t => {
	const { dir, read } = await folded(t, 'recover-cross-');
	const other = client(dir), otherMessages = history().map((m, i) => i === 3 ? { ...m, content: 'A different tool result.' } : m);
	const session = 'd9'.repeat(32);
	await other({ op: 'prepare', session, format: 'openai', body: body(otherMessages) });
	const foreign = await other({ op: 'tool', session, format: 'openai', body: body(otherMessages), name: 'decompress', args: { blockId: 'b1' }, readProof: other.proof('openai', body(otherMessages), otherMessages.length) });
	assert.equal(foreign.ok, true);
	assert.equal(JSON.parse(foreign.feedback).reason, 'unknown_block', 'a fresh session never inherits another session block');
	const mine = await read('decompress', { blockId: 'b1', full: true });
	assert.equal(mine.json.status, 'exact');
});

test('no search index or raw original is kept in the record', async t => {
	const { dir, session, read } = await folded(t, 'recover-nopersist-');
	const before = (await readFile(join(dir, 'kernel-v1', session + '.session'), 'utf8'));
	await read('search_context', { query });
	await read('decompress', { blockId: 'b1', full: true });
	const after = (await readFile(join(dir, 'kernel-v1', session + '.session'), 'utf8'));
	assert.equal(after, before, 'a read leaves the durable record byte for byte');
	assert(!after.includes(canary), 'the durable record never gains the original text');
});

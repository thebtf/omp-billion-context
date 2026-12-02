#!/usr/bin/env node
// Differential kernel stand for BILI-035.
//
//   node test/kernel-version.mjs
//
// Three installations take part, and no one of them may be another in disguise:
//
//   reference — acp-kernel 0.0.216 built independently from the pinned
//               standalone source (commit 459b5d23a5463f280e423ca6139c651b0b2a5430),
//               passed in BILI_REFERENCE_KERNEL. It is the behaviour conformed to.
//   candidate — the kernel this checkout resolves from node_modules. Same
//               version by design; the stand proves it is a build of that same
//               source rather than assuming it.
//   legacy    — the previous release's runtime: kernel/*.mjs and acp-kernel
//               0.0.101 exactly as v0.6.4 shipped them, passed in
//               BILI_LEGACY_RUNTIME. It reads and replays the archive, so
//               "rollback still works" is answered by the real old worker.
//
// Everything is synthetic and local: no model, network or user profile.

import assert, { AssertionError } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(here, '..');
const fixture = join(here, 'fixtures', 'kernel-035');
const archiveSession = '4'.repeat(64);
const scratch = resolve(process.env.BILI_TEST_TMP ?? join(root, '.work', 'tmp'), 'kernel-035');

class SetupError extends Error { }

const sha256 = data => createHash('sha256').update(data).digest('hex');

// ── provenance ───────────────────────────────────────────────────────────────

// Versions are constants: a path holding another version is a setup error, not
// a behavioural difference to report.
const EXPECTED = {
	reference: { name: 'acp-kernel', version: '0.0.216' },
	candidate: { name: 'acp-kernel', version: '0.0.216' },
	legacy: {
		name: 'acp-kernel',
		version: '0.0.101',
		'dist/index.js': '543a2728bce0d4791d2936db37b92a20d2659765aa23cf10195d4133250b8b40',
		'dist/wire/index.js': 'edd2bcad8f5ba14718b5832f316669adea911b4c7a369b57e50b1bc3f50dd9de',
	},
};

// The kernel source the pinned standalone carries, as one git object id.
const PINNED_SOURCE_TREE = 'cdcb66d44fedfad160dcfdbd3b54e2aed1833f13';

// Two builds of one source differ in chunk file names and source-map trailers;
// removing both leaves the code they share. Pinning one tarball digest would
// reject a legitimate rebuild.
const normalise = source => source
	.replace(/chunk-[A-Za-z0-9_-]+\.js/g, 'chunk-HASH.js')
	.replace(/^\/\/# sourceMappingURL=.*$/gm, '')
	.trim();

// Every worker file v0.6.4 shipped, by content digest. This is what makes the
// legacy arm the previous release and not today's worker pointed at an old kernel.
const LEGACY_WORKER = {
	'cache.mjs': 'bc59457cb3dda98b3d9977d76b34b873b31b5c6eae633d03d139a23386ec5aa4',
	'handoff.mjs': '5ac7717808f798a9a2ebaa556bca3f5632371a21daca35bcf8f833463c3172d9',
	'host.mjs': '6fa05d81c5ddc40ef70396ea35855ebcd8f5a20fa94722ed1759104bf173728b',
	'payback.mjs': '0692eb1b68d7a1f709f0308ff3e7cb925d0689084168b8bd37abcc2dbab30fda',
	'receipts.mjs': '72ae1b490cc260ebe4245f84b1f2a020e95a59bd31bf7f3a3b4a970519d2749b',
	'store.mjs': 'dfb6c7f07a9c47b749e72ec74daa9516846a8d29e0990e75008bdbdd461a5330',
	'summary.mjs': '62d66c94b46d365e26e8850661d9ce736b5513caa2de3b61de93175fedb8d0e8',
	'title.mjs': '4952c99a0db9d60c9fcacb995f90e55703068673b6a6fd12a7bc79a348e4b286',
	'worker.mjs': '0640960f2ceb48003ca98e865733ad1ff04efb19149352400a5f6bcf3375153c',
};

const ARCHIVE_SHA256 = '302fcfdbe6d16c85c71caf4d96e435884f7a50f4d70ff7fa646d7dc2d5a10dbf';
// The summary text the archived fold carries, and the source text it replaced.
const ARCHIVED_SUMMARY = 'Earlier turns read the release checklist';
const ARCHIVED_SOURCE = 'release checklist body.';

const realOrGiven = async dir => {
	try { return await realpath(dir); } catch { return resolve(dir); }
};

async function readKernel(dir, label) {
	const manifestPath = join(dir, 'package.json');
	if (!existsSync(manifestPath)) throw new SetupError(`${label}: no package.json in ${dir}`);
	const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
	for (const entry of ['dist/index.js', 'dist/wire/index.js']) {
		if (!existsSync(join(dir, entry))) throw new SetupError(`${label}: ${dir} has no ${entry}; point it at a built kernel root`);
	}
	const expected = EXPECTED[label];
	assert.equal(manifest.name, expected.name, `${label}: expected package ${expected.name}, got ${manifest.name}`);
	assert.equal(manifest.version, expected.version, `${label}: expected ${expected.name}@${expected.version}, got ${manifest.version}`);
	for (const [file, digest] of Object.entries(expected)) {
		if (!file.endsWith('.js')) continue;
		assert.equal(sha256(await readFile(join(dir, file))), digest, `${label}: ${file} is not the pinned build`);
	}
	const core = await import(pathToFileURL(join(dir, 'dist/index.js')).href);
	const wire = await import(pathToFileURL(join(dir, 'dist/wire/index.js')).href);
	for (const name of ['createCore', 'createInitialState', 'defaultConfig', 'defaultCountTokens']) {
		if (typeof core[name] !== 'function') throw new SetupError(`${label}: ${manifest.name}@${manifest.version} has no ${name}`);
	}
	// A build is only the pinned source if it can name that source.
	let source = null;
	if (existsSync(join(dir, 'dist', 'provenance.json'))) {
		source = JSON.parse(await readFile(join(dir, 'dist', 'provenance.json'), 'utf8')).sourceTree ?? null;
	}
	return { dir: await realOrGiven(dir), label, name: manifest.name, version: manifest.version, source, core, wire };
}

// The package declares `exports` with no `require` condition, so the candidate
// entry is resolved the way an ESM importer would.
const candidateDir = () => resolve(fileURLToPath(import.meta.resolve('acp-kernel', pathToFileURL(join(root, 'package.json')).href)), '..', '..');

// ── the conversation ─────────────────────────────────────────────────────────

const long = label => `${label}. ` + 'The deployment uses a fixed tokenizer profile and a stable message ledger, and every worker restart replays the same durable rows so the restart path stays reproducible. '.repeat(20);

// Tool exchanges mixed with text turns: the archive was written from exactly
// this conversation, so replaying it is what makes the archive checks meaningful.
const conversation = () => {
	const request = {
		model: 'gpt-5',
		messages: [{ role: 'user', content: 'Deploy the plugin to the staging host and keep the release checklist current.' }],
		tools: [{ type: 'function', function: { name: 'read', description: 'Read a file', parameters: { type: 'object' } } }],
	};
	for (const [id, file, label] of [['call_01', 'DELIVERY.md', 'release checklist'], ['call_02', 'docs/UPSTREAM.md', 'kernel contract'], ['call_03', 'VERSION', 'version file']]) {
		request.messages.push({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: file }) } }] });
		request.messages.push({ role: 'tool', tool_call_id: id, content: long(`${label} body`) });
		request.messages.push({ role: 'assistant', content: long(`Read the ${label} and recorded its decisions`) });
		if (id !== 'call_03') request.messages.push({ role: 'user', content: long('Continue with the next record') });
	}
	request.messages.push({ role: 'user', content: 'Ship it on Friday, keep this instruction verbatim.' });
	return request;
};

const witness = (request, count) => {
	const { messages, stream, ...controls } = request;
	return sha256(JSON.stringify(['openai', controls, messages.slice(0, count)]));
};

// A tracked turn needs a replay proof from the stored boundary, exactly as the
// Go side supplies it. Without one the worker answers as an untracked replay
// and never applies saved folds.
async function prepare(target, request, turn) {
	const saved = await target.host({ op: 'boundary', session: target.session });
	const proof = {
		version: 1, count: request.messages.length,
		prefix: witness(request, saved.count), full: witness(request, request.messages.length),
		base: saved.revision, turn: turn ?? sha256('kernel-version-turn').slice(0, 32),
	};
	return target.host({ op: 'prepare', session: target.session, format: 'openai', body: request, proof });
}

// An installed kernel root plus one worker directory, in a private copy so
// neither arm inherits module state from the other.
async function arm(label, kernelDir, workerDir, base, withArchive, session = archiveSession) {
	const dir = join(base, label);
	await mkdir(join(dir, 'node_modules'), { recursive: true });
	await cp(workerDir, join(dir, 'kernel'), { recursive: true });
	await cp(kernelDir, join(dir, 'node_modules', 'acp-kernel'), { recursive: true });
	if (withArchive) await cp(join(fixture, 'archive', 'kernel-v1'), join(dir, 'kernel-v1'), { recursive: true });
	const { createHost } = await import(pathToFileURL(join(dir, 'kernel', 'host.mjs')).href);
	return { dir, host: createHost(dir), session, path: join(dir, 'kernel-v1', session + '.session') };
}

const sessionBytes = target => readFile(target.path);
const sessionDigest = async target => sha256(await sessionBytes(target));
const recordOf = async target => JSON.parse((await readFile(target.path, 'utf8')).split('\n').slice(1).join('\n'));

// ── behaviour, expressed in refs ─────────────────────────────────────────────

// Refs (`m00002`) are the durable vocabulary the model cites. Raw message ids
// are deliberately not compared here: 0.0.216 changed how a tool piece's id is
// derived, and the card asks whether that changes what a user sees or an
// archive keeps. The archive checks below are where that would show.
async function drive(kernel) {
	const request = conversation();
	const config = { ...kernel.core.defaultConfig(200000), neverPreserveRecentTools: [] };
	const decoded = kernel.wire.openaiToCore(request);
	const core = kernel.core.createCore();
	const turn = core.processTurn({ messages: decoded.msgs, state: kernel.core.createInitialState(), config, tokenCount: 1, renderTags: 'text-only' });
	const refOf = id => turn.state.messageRefs.byRaw[id] ?? null;
	const users = new Set(decoded.msgs.filter(m => m.role === 'user').map(m => m.id));
	const folded = core.applyCompression({
		messages: decoded.msgs, state: structuredClone(turn.state), config,
		ranges: [{ startRef: 'm00002', endRef: 'm00004', summary: 'Earlier turns read the release checklist and recorded its decisions against the pinned archive digest so a worker restart stays reproducible.' }],
		protectedMessageIds: users,
	});
	const view = core.processTurn({ messages: decoded.msgs, state: structuredClone(folded.state), config, tokenCount: 1, renderTags: 'text-only' });
	const block = folded.state.blocks[0];
	// A rendered message carries the kernel's own `<acp …>ref</acp>` line; the
	// caller's text must still be underneath it.
	const source = new Map(decoded.msgs.map(m => [m.id, m.text]));
	const intact = message => {
		const original = source.get(message.id);
		return typeof original !== 'string' || (message.text ?? '').endsWith(original);
	};
	return {
		refs: decoded.msgs.map(m => refOf(m.id)),
		covered: block ? block.directMessageIds.map(refOf) : [],
		tail: view.messages.slice(-5).map(m => refOf(m.id)),
		tailIntact: view.messages.slice(-5).every(intact),
		created: folded.result.blocksCreated,
		error: folded.result.errors[0] ?? null,
		tier: block?.tier ?? null,
		coverage: block ? block.effectiveMessageIds.length : 0,
		active: folded.state.blocks.filter(b => b.active).length,
		summaryVisible: view.messages.some(m => String(m.id).startsWith('acp_summary')),
	};
}

async function refusal(kernel) {
	const request = conversation();
	const config = { ...kernel.core.defaultConfig(200000), neverPreserveRecentTools: [] };
	const decoded = kernel.wire.openaiToCore(request);
	const core = kernel.core.createCore();
	const state = core.processTurn({ messages: decoded.msgs, state: kernel.core.createInitialState(), config, tokenCount: 1, renderTags: 'text-only' }).state;
	const users = new Set(decoded.msgs.filter(m => m.role === 'user').map(m => m.id));
	const last = decoded.msgs.length;
	const tail = core.applyCompression({
		messages: decoded.msgs, state: structuredClone(state), config,
		ranges: [{ startRef: `m0000${last - 1}`, endRef: `m0000${last}`, summary: 'A range that reaches into the protected tail and must not be folded by either kernel at any point in this session.' }],
		protectedMessageIds: users,
	});
	const unknown = core.applyCompression({
		messages: decoded.msgs, state: structuredClone(state), config,
		ranges: [{ startRef: 'm09001', endRef: 'm09002', summary: 'A range over refs this session never issued, which no kernel may accept as a fold target.' }],
		protectedMessageIds: users,
	});
	return {
		tailCreated: tail.result.blocksCreated,
		unknownCreated: unknown.result.blocksCreated,
	};
}

// Two tier-1 folds merged into one tier-2 block, then the same block expanded
// through the public decompress. Tiers stay on: disabling them would make the
// distillation path unreachable and leave the check asserting nothing.
async function nesting(kernel) {
	const request = conversation();
	const base = kernel.core.defaultConfig(200000);
	const config = { ...base, neverPreserveRecentTools: [], preserveRecentMessages: 3, preserveRecentTokens: 0 };
	const decoded = kernel.wire.openaiToCore(request);
	const core = kernel.core.createCore();
	const users = new Set(decoded.msgs.filter(m => m.role === 'user').map(m => m.id));
	const folds = [];
	let state = core.processTurn({ messages: decoded.msgs, state: kernel.core.createInitialState(), config, tokenCount: 1, renderTags: 'text-only' }).state;
	for (const [start, end] of [['m00002', 'm00004'], ['m00006', 'm00008']]) {
		const step = core.applyCompression({
			messages: decoded.msgs, state, config,
			ranges: [{ startRef: start, endRef: end, summary: `Earlier turns read ${start} through ${end} and recorded each decision against the pinned archive digest for reproducible restarts and rollback.` }],
			protectedMessageIds: users,
		});
		folds.push(step.result.blocksCreated);
		state = step.state;
	}
	const sources = state.blocks.filter(b => b.active).map(b => b.blockId);
	const nested = core.applyCompression({
		messages: decoded.msgs, state: structuredClone(state), config,
		ranges: [{ startRef: sources[0], endRef: sources.at(-1), summary: 'Condensed the two earlier folds into one record of the deployment decisions and the restart path.' }],
		protectedMessageIds: new Set(),
	});
	const live = nested.state.blocks.find(b => b.active);
	// A distilled block spans from its first child to its last, so it covers the
	// children's messages plus anything unfolded between them. The invariant is
	// containment, not equality.
	const children = nested.state.blocks.filter(b => live?.directBlockIds.includes(b.blockId));
	const union = new Set(children.flatMap(b => b.effectiveMessageIds));
	const restored = live ? core.decompress(live.blockId, structuredClone(nested.state)) : undefined;
	return {
		sourceFolds: folds,
		sources,
		created: nested.result.blocksCreated,
		error: nested.result.errors[0] ?? null,
		tiers: nested.state.blocks.map(b => `${b.blockId}:${b.tier}:${b.active}`),
		children: live?.directBlockIds ?? [],
		childrenInactive: children.length > 0 && children.every(b => !b.active),
		coverage: live ? live.effectiveMessageIds.length : 0,
		coverageCoversChildren: live ? [...union].every(id => live.effectiveMessageIds.includes(id)) : false,
		restoredTier: restored ? restored.tier : null,
		restoredCoverage: restored ? restored.effectiveMessageIds.length : null,
	};
}

const detail = target => target.host({ op: 'dashboard', target: '/__bili/sessions/' + archiveSession + '/detail' });
const listing = target => target.host({ op: 'dashboard', target: '/__bili/sessions' });

// A fold is only really applied if the outbound body is still a valid Chat
// conversation: every tool call carries its id, and every id has exactly one
// result. Text alone can survive a fold that broke the exchange.
function toolPairing(body) {
	const calls = [];
	const results = [];
	for (const message of body.messages) {
		for (const call of message.tool_calls ?? []) calls.push(call.id);
		if (message.role === 'tool') results.push(message.tool_call_id);
	}
	const unpairedCalls = calls.filter(id => !results.includes(id));
	const orphanResults = results.filter(id => !calls.includes(id));
	return { calls, results, unpairedCalls, orphanResults, paired: unpairedCalls.length === 0 && orphanResults.length === 0 };
}

// The ids of the tool exchanges the conversation issued, in order.
const toolCallIds = request => request.messages.flatMap(m => (m.tool_calls ?? []).map(c => c.id));

// ── checks ───────────────────────────────────────────────────────────────────

const checks = [];
const check = (name, fn) => checks.push({ name, fn });
const same = (label, reference, candidate) => assert.deepEqual(candidate, reference, label);

check('the three installations are three different artifacts', async ({ reference, candidate, legacy }) => {
	assert.equal(new Set([reference.dir, candidate.dir, legacy.dir]).size, 3, 'two sides resolve to the same directory; a differential stand cannot compare an artifact to itself');
	assert.notEqual(legacy.version, reference.version, 'the legacy runtime is another copy of the new kernel, not the previous release');
});

check('the reference is the pinned standalone source and the candidate rebuilds it', async ({ reference, candidate }) => {
	assert.equal(reference.source, PINNED_SOURCE_TREE, `BILI_REFERENCE_KERNEL does not carry the pinned kernel source tree ${PINNED_SOURCE_TREE}`);
	for (const file of ['dist/index.js', 'dist/wire/index.js']) {
		const [a, b] = await Promise.all([readFile(join(reference.dir, file), 'utf8'), readFile(join(candidate.dir, file), 'utf8')]);
		assert.equal(normalise(b), normalise(a), `the candidate's ${file} is not a build of the pinned source`);
	}
});

check('the legacy arm runs the previous release worker, not this one', async ({ legacy }) => {
	for (const [file, digest] of Object.entries(LEGACY_WORKER)) {
		assert.equal(sha256(await readFile(join(legacy.worker, file))), digest, `kernel/${file} is not the file v0.6.4 shipped`);
	}
});

check('the archive fixture is the file the previous release wrote', async () => {
	const bytes = await readFile(join(fixture, 'archive', 'kernel-v1', archiveSession + '.session'));
	const digest = sha256(bytes);
	if (digest !== ARCHIVE_SHA256) {
		const crlf = bytes.includes(Buffer.from('\r\n'));
		throw new AssertionError({
			message: 'the archive fixture is not the pinned artifact; it must be produced by the v0.6.4 worker, never by the candidate'
				+ (crlf ? ' (the file contains CRLF: the checkout translated line endings, so test/fixtures/kernel-035/.gitattributes was not honoured)' : ''),
		});
	}
});

check('ranges, refs and fold coverage match', async ({ reference, candidate }) => {
	const [a, b] = await Promise.all([drive(reference), drive(candidate)]);
	// A fold that produced nothing would make the rest of this check vacuous.
	assert.equal(a.created, 1, 'the reference created no block, so the fixture is wrong');
	same('the sessions received different refs', a.refs, b.refs);
	same('the same range covered different messages', a.covered, b.covered);
	same('a different number of blocks was created', a.created, b.created);
	same('the same range was rejected differently', a.error, b.error);
	same('the fold lands on a different tier', a.tier, b.tier);
	same('the block covers a different number of messages', a.coverage, b.coverage);
	same('a different number of blocks stayed active', a.active, b.active);
});

check('the protected tail is never folded', async ({ reference, candidate }) => {
	const [a, b] = await Promise.all([drive(reference), drive(candidate)]);
	same('the protected tail differs', a.tail, b.tail);
	assert.ok(a.tailIntact, 'the reference lost a protected tail message, so the fixture is wrong');
	assert.ok(b.tailIntact, 'the candidate rewrote a protected tail message');
	same('the rendered summary differs', a.summaryVisible, b.summaryVisible);
});

check('a protected and an unknown range are refused by both', async ({ reference, candidate }) => {
	const [a, b] = await Promise.all([refusal(reference), refusal(candidate)]);
	// Stated as an absolute, not as "both agree": two kernels folding a
	// protected range in the same way would still be wrong.
	assert.equal(a.tailCreated, 0, 'the reference folded a protected range, so the fixture is wrong');
	assert.equal(b.tailCreated, 0, 'the candidate folded a protected range');
	assert.equal(a.unknownCreated, 0, 'the reference folded an unknown ref, so the fixture is wrong');
	assert.equal(b.unknownCreated, 0, 'the candidate folded an unknown ref');
});

check('nesting distils two blocks and refold expands the result', async ({ reference, candidate }) => {
	const [a, b] = await Promise.all([nesting(reference), nesting(candidate)]);
	// The reference states the behaviour; the candidate must reproduce it.
	assert.deepEqual(a.sourceFolds, [1, 1], 'the reference did not create both source folds, so the fixture is wrong');
	assert.equal(a.created, 1, 'the reference did not distil the two blocks, so the fixture is wrong');
	assert.equal(a.error, null, `the reference refused the distillation: ${a.error}`);
	assert.deepEqual([a.restoredTier, a.restoredCoverage], [2, a.coverage], 'the reference did not expand the distilled block to its own coverage, so the fixture is wrong');
	for (const field of ['sourceFolds', 'sources', 'created', 'error', 'tiers', 'children', 'childrenInactive', 'coverage', 'coverageCoversChildren', 'restoredTier', 'restoredCoverage']) {
		same(`nesting differs on ${field}`, a[field], b[field]);
	}
	// And the shape itself, so neither side can pass by doing nothing.
	assert.equal(b.created, 1, 'the candidate did not distil the two blocks');
	assert.equal(b.childrenInactive, true, 'the candidate left a distilled child active');
	assert.equal(b.coverageCoversChildren, true, 'the distilled block does not cover what its children covered');
});

check('the archive the previous release wrote is read exactly', async ({ candidate, base, worker }) => {
	const target = await arm('read', candidate.dir, worker, base, true);
	const before = await sessionBytes(target);
	const view = await detail(target);
	assert.equal(view.session.id, archiveSession);
	assert.equal(view.session.blocks, 1, 'the archived fold is gone');
	assert.deepEqual(view.blocks.map(b => b.id), ['b1'], 'the candidate renamed or invented the archived block');
	assert.equal(view.blocks[0].summary.includes(ARCHIVED_SUMMARY), true, 'the archived summary text is missing');
	assert.equal(view.session.tokensSaved, 1680, 'the archived saving was recomputed differently');
	assert.equal(view.session.lastEvent, 'compressed', 'the archived event is missing');
	assert.equal((await listing(target)).total, 1, 'the archive is no longer listed');
	assert.equal(sha256(await sessionBytes(target)), sha256(before), 'reading the archive rewrote it');
});

check('a restart over the archive answers the same way', async ({ candidate, base, worker }) => {
	const target = await arm('restart', candidate.dir, worker, base, true);
	const first = await detail(target);
	const again = (await import(pathToFileURL(join(target.dir, 'kernel', 'host.mjs')).href)).createHost(target.dir);
	const second = await again({ op: 'dashboard', target: '/__bili/sessions/' + archiveSession + '/detail' });
	assert.deepEqual(second.session, first.session, 'a second worker instance over the same archive answered differently');
	assert.deepEqual(second.blocks.map(b => b.id), first.blocks.map(b => b.id));
});

// An owned append must register the saved summary and drop the folded source,
// and the record it writes must still be readable and replayable by the release
// it came from. Restoring the original file before that rollback would prove
// nothing: the point is that today's write leaves a record yesterday's worker
// can use.
check('an owned append keeps the saved summary applied and the old release can still use the result', async ({ candidate, legacy, base, worker }) => {
	const target = await arm('append', candidate.dir, worker, base, true);
	const request = conversation();
	const appended = { ...request, messages: [...request.messages, { role: 'assistant', content: 'Acknowledged, shipping on Friday.' }] };

	// Repeating the same request is an owned turn: it rewrites the record, and
	// the check is that the rewrite keeps the fold rather than dropping it.
	const first = await prepare(target, request, sha256('append-1').slice(0, 32));
	assert.equal(first.untrackedReplay === true, false, 'the candidate refused the first owned turn');
	const firstOutbound = JSON.stringify(first.body);
	assert.ok(firstOutbound.includes(ARCHIVED_SUMMARY), 'repeating the request stopped sending the saved summary');
	assert.equal(firstOutbound.includes(ARCHIVED_SOURCE), false, 'repeating the request sent the folded source back to the model');
	const recorded = await recordOf(target);
	assert.equal(recorded.state.blocks.filter(b => b.active).length, 1, 'the repeated turn dropped the active fold from the record');

	const second = await prepare(target, appended, sha256('append-2').slice(0, 32));
	const outbound = JSON.stringify(second.body);
	assert.equal(second.untrackedReplay === true, false, 'the candidate refused the appended turn');
	assert.ok(outbound.includes(ARCHIVED_SUMMARY), 'the saved summary is no longer sent after the append');
	assert.equal(outbound.includes(ARCHIVED_SOURCE), false, 'the folded source text came back to the model after the append');

	// The surviving exchanges must keep their real wire identity: unchanged
	// tool_call_id values, and a result for every call.
	const pairing = toolPairing(second.body);
	assert.equal(pairing.paired, true, `the outbound body has unpaired tool calls ${JSON.stringify(pairing.unpairedCalls)} and orphan results ${JSON.stringify(pairing.orphanResults)}`);
	const survived = pairing.calls.filter(id => toolCallIds(appended).includes(id));
	assert.ok(survived.length >= 2, `the append left only ${survived.length} of the conversation's tool calls intact`);
	assert.deepEqual(pairing.calls, toolCallIds(appended).filter(id => pairing.calls.includes(id)), 'the outbound tool call ids were rewritten or reordered');

	const written = await recordOf(target);
	assert.equal(written.state.blocks.filter(b => b.active).length, 1, 'the append lost the active fold');
	assert.equal((written.state.lastPassIds ?? []).length, appended.messages.length, 'the append did not register the whole pass');

	// Hand the really-updated file to the previous release, unchanged.
	const rolled = await arm('rollback-after-append', legacy.dir, legacy.worker, base, false);
	await cp(join(target.dir, 'kernel-v1'), join(rolled.dir, 'kernel-v1'), { recursive: true });
	const view = await detail(rolled);
	assert.equal(view.session.blocks, 1, 'the previous release cannot read the record today wrote');
	assert.equal(view.blocks[0].summary.includes(ARCHIVED_SUMMARY), true);
	const replayed = await prepare(rolled, appended, sha256('append-rollback').slice(0, 32));
	assert.equal(replayed.untrackedReplay === true, false, 'the previous release refused to resume the appended record');
	const tail = appended.messages.at(-1).content;
	assert.ok(JSON.stringify(replayed.body).includes(tail), 'the previous release dropped the appended tail');
	assert.ok(JSON.stringify(replayed.body).includes(ARCHIVED_SUMMARY), 'the previous release did not render the saved summary');
});

// A tool call changed inside the prefix an existing fold already covers breaks
// the append-only relation the worker relies on. It must be treated as an
// untracked replay and must leave the archive byte-identical.
check('a substituted tool call in the folded prefix is untracked and writes nothing', async ({ candidate, base, worker }) => {
	const target = await arm('substituted', candidate.dir, worker, base, true);
	const before = await sessionDigest(target);
	const tampered = conversation();
	tampered.messages[1] = {
		role: 'assistant', content: null,
		tool_calls: [{ id: 'call_99', type: 'function', function: { name: 'read', arguments: '{"path":"OTHER.md"}' } }],
	};
	const result = await prepare(target, tampered);
	assert.equal(result.untrackedReplay, true, 'a substituted tool call in the folded prefix was accepted as a saved turn');
	assert.equal(await sessionDigest(target), before, 'a substituted tool call rewrote the archive');
});

// The regression this card exists to prevent: a fold the old release saved must
// still apply after the upgrade. The worker only inherits a saved fold from an
// append-only history, recognised by the message ids stored on the last pass.
check('a saved fold is still applied after the upgrade', async ({ candidate, base, worker }) => {
	const target = await arm('replay', candidate.dir, worker, base, true);
	const request = conversation();
	const result = await prepare(target, request);
	const reloaded = await recordOf(target);
	assert.equal(reloaded.state.blocks.filter(b => b.active).length, 1, 'the archived fold disappeared from the record');
	if (result.untrackedReplay === true) {
		// Name the cause, not just the symptom: the archive stored one id per
		// message on its last pass.
		const stored = reloaded.state.lastPassIds ?? [];
		const live = candidate.wire.openaiToCore(request).msgs.map(m => m.id);
		const first = stored.findIndex((id, i) => live[i] !== id);
		throw new AssertionError({
			message: 'the candidate refused to resume a fold the previous release saved, so the upgrade sends the folded history back to the model'
				+ (first >= 0 ? `; first differing message id at position ${first}: archived ${stored[first]}, re-derived ${live[first]}` : ''),
		});
	}
	const outbound = JSON.stringify(result.body);
	assert.ok(outbound.includes(ARCHIVED_SUMMARY), 'the candidate did not render the saved summary');
	assert.equal(outbound.includes(ARCHIVED_SOURCE), false, 'the candidate sent the folded source text back to the model');
	// The replay must remain a valid Chat conversation around the fold.
	const pairing = toolPairing(result.body);
	assert.equal(pairing.paired, true, `the replayed body has unpaired tool calls ${JSON.stringify(pairing.unpairedCalls)} and orphan results ${JSON.stringify(pairing.orphanResults)}`);
	assert.deepEqual(pairing.calls, toolCallIds(request).filter(id => pairing.calls.includes(id)), 'the replay rewrote the tool call ids');
});

// The upgrade saves folds for a history that has no tool pieces yet, so every
// message id matches the native decode. The first tool call appended after the
// upgrade is where 0.0.216 and 0.6.4 namespaces part: a later rollback must
// still recognise the append-only history and re-render the saved fold.
check('a fold saved before the first tool call survives the append and a rollback', async ({ candidate, legacy, base, worker }) => {
	const session = '6'.repeat(64);
	const body = 'The deployment uses a fixed tokenizer profile and a stable message ledger, and every worker restart replays the same durable rows so the restart path stays reproducible. ';
	const turn = label => `Write the ${label} record after reading it.`;
	const history = [{ role: 'user', content: 'Deploy the plugin to the staging host and keep the release checklist current.' }];
	for (const label of ['release checklist', 'kernel contract', 'version file', 'delivery notes', 'upstream doc', 'cache report']) {
		history.push({ role: 'assistant', content: `${label}. ` + body.repeat(40) });
		history.push({ role: 'user', content: turn(label) });
	}
	history.push({ role: 'assistant', content: 'summarized the deployment state. ' + body.repeat(40) });
	history.push({ role: 'user', content: 'Ship it on Friday, keep this instruction verbatim.' });
	const request = { model: 'gpt-5', messages: history, tools: [{ type: 'function', function: { name: 'read', description: 'Read a file', parameters: { type: 'object' } } }] };
	const summary = 'Earlier turns read the release checklist and the kernel contract, and recorded the deployment decisions so a worker restart stays reproducible.';

	// The old worker is the producer: it writes the fold for a text-only history.
	const source = await arm('text-only-legacy', legacy.dir, legacy.worker, base, false, session);
	const first = await prepare(source, request, sha256('text-only-1').slice(0, 32));
	assert.equal(first.untrackedReplay === true, false, 'the previous release refused its own text-only history');
	const produced = await recordOf(source);
	const refOf = id => produced.state.messageRefs.byRaw[id];
	const folded = await source.host({
		op: 'tool', name: 'compress', session, format: 'openai', body: request,
		revision: sha256('text-only-1').slice(0, 32),
		args: { content: [{ startId: refOf(produced.state.lastPassIds[1]), endId: refOf(produced.state.lastPassIds[1]), summary }] },
	});
	assert.equal(folded.ok, true, `the previous release could not save a fold over its own text-only history: ${folded.feedback}`);
	const legacyIds = (await recordOf(source)).state.lastPassIds;
	// The premise of the rollback boundary: before any tool piece, both releases
	// derive the same ids, so the stored pass is indistinguishable from a native one.
	const nativeIds = candidate.wire.openaiToCore(request).msgs.map(m => m.id);
	assert.deepEqual(legacyIds, nativeIds, 'the text-only history is not shared between the two id namespaces, so the check would not reproduce the boundary');

	// Upgrade: the first tool call and its result are appended, and the candidate
	// must keep the saved fold applied while registering the whole new pass.
	const upgraded = await arm('text-only-upgrade', candidate.dir, worker, base, false, session);
	await cp(join(source.dir, 'kernel-v1'), join(upgraded.dir, 'kernel-v1'), { recursive: true });
	const appended = {
		...request, tools: request.tools, messages: [...history,
		{ role: 'assistant', content: null, tool_calls: [{ id: 'call_01', type: 'function', function: { name: 'read', arguments: '{"path":"DELIVERY.md"}' } }] },
		{ role: 'tool', tool_call_id: 'call_01', content: 'release checklist body. ' + body.repeat(40) },
		{ role: 'user', content: 'Now use what you read.' },
		]
	};
	const forward = await prepare(upgraded, appended, sha256('text-only-2').slice(0, 32));
	assert.equal(forward.untrackedReplay === true, false, 'the candidate refused an append onto its own text-only fold');
	const forwardBody = JSON.stringify(forward.body);
	assert.ok(forwardBody.includes('Earlier turns read the release checklist'), 'the candidate stopped sending the saved summary after the append');
	assert.equal(forwardBody.includes('release checklist. ' + body.slice(0, 24)), false, 'the candidate sent the folded source back after the append');
	const written = await recordOf(upgraded);
	assert.equal((written.state.lastPassIds ?? []).length, appended.messages.length, 'the append did not register the whole pass');

	// Rollback over the file the candidate really wrote: the old worker must
	// recognise the appended history and render the fold it saved itself.
	const rolled = await arm('text-only-rollback', legacy.dir, legacy.worker, base, false, session);
	await cp(join(upgraded.dir, 'kernel-v1'), join(rolled.dir, 'kernel-v1'), { recursive: true });
	const back = await prepare(rolled, appended, sha256('text-only-3').slice(0, 32));
	assert.equal(back.untrackedReplay === true, false, 'the previous release refused the appended record, so a rollback sends the folded history back to the model');
	const rolledBody = JSON.stringify(back.body);
	assert.ok(rolledBody.includes('Earlier turns read the release checklist'), 'the previous release did not render the saved summary after the append');
	assert.equal(rolledBody.includes('release checklist. ' + body.slice(0, 24)), false, 'the previous release sent the folded source back after the append');
	assert.ok(rolledBody.includes('Now use what you read.'), 'the previous release dropped the appended tail');
	// The record states the namespace it now stores, so the next pass in this
	// build does not have to re-derive the legacy prefix from scratch.
	assert.equal(written.idNamespace, 'legacy', 'the appended pass did not record the id namespace it now stores');
});

for (const location of ['header', 'payload', 'both']) {
	check(`unknown format in ${location} preserves the archive and forwards the chat unchanged`, async ({ candidate, base, worker }) => {
		const target = await arm('unknown-' + location, candidate.dir, worker, base, true);
		const rows = (await readFile(target.path, 'utf8')).split('\n').map(line => JSON.parse(line));
		if (location !== 'payload') rows[0].schemaVersion = 2;
		if (location !== 'header') rows[1].format = 'kernel-v2';
		await writeFile(target.path, rows.map(row => JSON.stringify(row)).join('\n'));
		const marked = await sessionBytes(target);
		const view = await detail(target);
		assert.equal(view.session.id, archiveSession);
		assert.equal(view.session.blocks, 1);
		const request = conversation();
		const reply = await prepare(target, request);
		assert.equal(reply.untrackedReplay, true);
		assert.deepEqual(reply.body, request);
		await assert.rejects(target.host({ op: 'cache', session: archiveSession, phase: 'turn', usage: {} }), /Unsupported session record version/);
		assert.deepEqual(await sessionBytes(target), marked);
	});
}

// ── runner ───────────────────────────────────────────────────────────────────

async function main() {
	const referenceRoot = process.env.BILI_REFERENCE_KERNEL;
	const legacyRoot = process.env.BILI_LEGACY_RUNTIME;
	if (!referenceRoot) throw new SetupError('BILI_REFERENCE_KERNEL is not set; point it at the independently built kernel 0.0.216 root from the pinned standalone source');
	if (!legacyRoot) throw new SetupError('BILI_LEGACY_RUNTIME is not set; point it at the v0.6.4 runtime (kernel/*.mjs and node_modules/acp-kernel 0.0.101)');

	const reference = await readKernel(resolve(referenceRoot), 'reference');
	const legacyKernel = await readKernel(join(resolve(legacyRoot), 'node_modules', 'acp-kernel'), 'legacy');
	const candidate = await readKernel(candidateDir(), 'candidate');
	const legacy = { ...legacyKernel, worker: join(resolve(legacyRoot), 'kernel') };
	if (!existsSync(join(legacy.worker, 'worker.mjs'))) throw new SetupError(`BILI_LEGACY_RUNTIME has no kernel/worker.mjs in ${resolve(legacyRoot)}`);

	await mkdir(scratch, { recursive: true });
	const base = await mkdtemp(join(scratch, 'run-'));
	const context = { reference, candidate, legacy, base, worker: join(root, 'kernel') };
	const evidence = {
		reference: { version: reference.version, dir: reference.dir, source: reference.source },
		candidate: { version: candidate.version, dir: candidate.dir },
		legacy: { version: legacy.version, dir: legacy.dir, worker: legacy.worker },
		archive: { session: archiveSession, sha256: ARCHIVE_SHA256 },
		checks: [],
	};
	let failed = 0;
	try {
		for (const { name, fn } of checks) {
			try {
				await fn(context);
				evidence.checks.push({ name, ok: true });
				console.log('ok   ' + name);
			} catch (error) {
				failed++;
				evidence.checks.push({ name, ok: false, error: error.message });
				console.log('FAIL ' + name);
				console.log('     ' + String(error.message).split('\n').join('\n     '));
			}
		}
	} finally {
		if (!process.env.BILI_KERNEL_KEEP) await rm(base, { recursive: true, force: true, maxRetries: 4 });
	}
	evidence.ok = failed === 0;
	console.log('\n' + JSON.stringify(evidence, null, 2));
	console.log(`\n${checks.length - failed}/${checks.length} checks passed`);
	process.exitCode = failed === 0 ? 0 : 1;
}

main().catch(error => {
	console.error(`kernel-version: ${error instanceof SetupError ? 'setup' : 'error'}: ${error.message}`);
	process.exitCode = 2;
});

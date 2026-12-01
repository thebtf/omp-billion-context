// Negative checks for the parity stand (BILI-034). Each test proves that the
// stand fails on a trace it must not accept: a dropped received request, an
// empty selection, a missing pinned binary, an unknown case, a substituted
// reference. Nothing here downloads or installs anything.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import './parity-cli-negative.mjs';
import './parity-evidence-negative.mjs';
import { createServer } from 'node:http';
import { once } from 'node:events';

const assetsRoot = process.env.BILI_PARITY_ASSETS ? resolve(process.env.BILI_PARITY_ASSETS) : null;
const repo = fileURLToPath(new URL('..', import.meta.url));
const entry = join(repo, 'test', 'standalone-parity.mjs');
const scratch = resolve(process.env.BILI_TEST_TMP ?? '.work/tmp');

// The suite must work from a clean checkout: create its own scratch root before
// any temp directory or child process needs it.
await mkdir(scratch, { recursive: true });

function run(args, env = {}) {
	const result = spawnSync(process.execPath, [entry, ...args], {
		cwd: repo,
		encoding: 'utf8',
		timeout: 300000,
		windowsHide: true,
		env: { ...process.env, ...env },
	});
	return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

async function cloneManifest(mutate) {
	assert(assetsRoot, 'BILI_PARITY_ASSETS must point at the prepared asset directory');
	const manifest = JSON.parse(await readFile(join(assetsRoot, 'manifest.json'), 'utf8'));
	const dir = await mkdtemp(join(scratch, 'parity-negative-'));
	await mkdir(dir, { recursive: true });
	// The copy lives elsewhere, so every artifact path must become absolute or it
	// would resolve against the copy and look missing for the wrong reason.
	const absolute = path => (typeof path === 'string' && !/^[A-Za-z]:[\\/]|^\//.test(path) ? resolve(assetsRoot, path) : path);
	const next = { ...manifest };
	next.standalone = { ...manifest.standalone, root: absolute(manifest.standalone?.root), entry: absolute(manifest.standalone?.entry), tarball: absolute(manifest.standalone?.tarball) };
	next.cpa = { ...manifest.cpa, executable: absolute(manifest.cpa?.executable) };
	next.plugin = { ...manifest.plugin, library: absolute(manifest.plugin?.library) };
	mutate(next);
	await writeFile(join(dir, 'manifest.json'), JSON.stringify(next, null, 2));
	return { dir, manifest: next };
}

test('an unknown case fails instead of reporting a result', () => {
	const { status, stderr } = run(['--case', 'does-not-exist']);
	assert.notEqual(status, 0, 'an unknown case must not exit 0');
	assert.match(stderr, /Unknown case/);
});

test('a run without BILI_PARITY_ASSETS is a setup error, not a silent skip', () => {
	const { status, stderr } = run(['--case', 'reference'], { BILI_PARITY_ASSETS: '' });
	assert.equal(status, 2, 'a missing asset root must be reported as setup');
	assert.match(stderr, /BILI_PARITY_ASSETS/);
});

test('a directory without the pinned binary is a setup error', async () => {
	const { dir } = await cloneManifest(manifest => {
		manifest.cpa = { ...manifest.cpa, executable: resolve(assetsRoot, 'cpa/absent-cli-proxy-api.exe') };
	});
	try {
		const { status, stderr } = run(['--case', 'reference'], { BILI_PARITY_ASSETS: dir });
		assert.equal(status, 2, 'a missing executable must be reported as setup');
		assert.match(stderr, /missing artifact for cpa\.executable/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('a substituted reference is rejected by the tarball proof', async () => {
	const { dir } = await cloneManifest(manifest => {
		manifest.standalone = { ...manifest.standalone, entry };
	});
	try {
		const { status, stderr } = run(['--case', 'reference'], { BILI_PARITY_ASSETS: dir });
		assert.equal(status, 2, 'a kernel-only or substituted reference must be reported as setup');
		assert.match(stderr, /Executed standalone entry is not the pinned tarball member/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('missing and directory-valued artifact paths fail setup before reading a tarball', async () => {
	for (const [value, expected] of [[undefined, /Missing artifact path/], [assetsRoot, /Expected a file/]]) {
		const { dir } = await cloneManifest(m => { m.standalone.tarball = value; });
		try {
			const { status, stderr } = run(['--case', 'reference'], { BILI_PARITY_ASSETS: dir });
			assert.equal(status, 2); assert.match(stderr, expected);
		} finally { await rm(dir, { recursive: true, force: true }); }
	}
});

test('an unpinned version is rejected', async () => {
	const { dir } = await cloneManifest(manifest => {
		manifest.plugin = { ...manifest.plugin, version: '9.9.9' };
	});
	try {
		const { status, stderr } = run(['--case', 'reference'], { BILI_PARITY_ASSETS: dir });
		assert.equal(status, 2);
		assert.match(stderr, /Pinned plugin version/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

// The acceptance side: the receipt the stand writes must fail validation when a
// line of the received-request journal is removed, and must pass untouched. The
// original receipt is copied first and never modified in place.
test('a dropped received-request line makes the receipt invalid', async () => {
	assert(assetsRoot, 'BILI_PARITY_ASSETS is required');
	const out = await mkdtemp(join(scratch, 'parity-receipt-'));
	try {
		const produced = run(['--case', 'reference', '--out', out], { BILI_PARITY_ASSETS: assetsRoot, BILI_TEST_TMP: scratch });
		assert.equal(produced.status, 0, `the reference case must pass before its receipt is mutated:\n${produced.stdout}\n---stderr---\n${produced.stderr}`);
		const receiptPath = join(out, 'receipt-reference.json');

		const original = JSON.parse(await readFile(receiptPath, 'utf8'));
		const records = Array.isArray(original) ? original : [original];
		const lib = await import('./parity-lib.mjs');

		for (const receipt of records) {
			const baseline = lib.validateReceipt(receipt, { scenarios: receipt.scenarios, branches: ['standalone', 'plugin', 'cpa'] });
			assert.equal(baseline.ok, true, `the produced receipt must validate: ${baseline.problems.join('; ')}`);
			assert.deepEqual(receipt.hygiene, [], 'the produced receipt must carry no synthetic secret');

			const copy = structuredClone(receipt);
			const branch = copy.branches.find(item => item.branch === 'standalone');
			assert(branch, 'the copy must keep its standalone branch');
			const turn = branch.turns.find(item => item.turn === 'turn1');
			assert(turn.ingress.length > 0, 'the standalone turn1 must have received a request');
			const removed = turn.ingress.shift();
			assert(removed);
			turn.counts.received = turn.ingress.length;
			branch.counts.received = branch.turns.reduce((total, item) => total + item.ingress.length, 0);

			const mutated = lib.validateReceipt(copy, { scenarios: copy.scenarios, branches: ['standalone', 'plugin', 'cpa'] });
			assert.equal(mutated.ok, false, 'removing a received request must invalidate the receipt');

			const empty = structuredClone(receipt);
			for (const item of empty.branches) {
				item.turns = [];
				item.counts.received = 0;
			}
			const emptyResult = lib.validateReceipt(empty, { scenarios: empty.scenarios, branches: ['standalone', 'plugin', 'cpa'] });
			assert.equal(emptyResult.ok, false, 'an empty selection must not validate');

			const missing = structuredClone(receipt);
			missing.branches = missing.branches.filter(item => item.branch !== 'cpa');
			const missingResult = lib.validateReceipt(missing, { scenarios: missing.scenarios, branches: ['standalone', 'plugin', 'cpa'] });
			assert.equal(missingResult.ok, false, 'a skipped branch must not validate');
		}
	} finally {
		await rm(out, { recursive: true, force: true });
	}
});

// A receipt must describe what actually happened. These mutations cover an
// unproven fold, a private operation reaching a client that owns no such tool,
// and a private operation inside the short control that must carry none.
function syntheticReceipt(lib, mutate) {
	const line = phase => ({
		phase, model: 'target', stream: true, messages: 3, summaryCall: false,
		compressionOffered: false, foldOffered: false, receiptText: [], refs: [], promptSha256: 'x',
		facts: { append: phase === 'turn2', recipeMarkers: 0, fixtureDecision: true, recentPair15: true, recentTail: true, oldPrefix: true, savedSummary: false },
	});
	const receipt = {
		schema: lib.SCHEMA,
		case: 'synthetic',
		scenarios: ['long-tool-turn'],
		startedAt: new Date().toISOString(),
		assets: {},
		plans: {},
		branches: ['standalone', 'plugin', 'cpa'].map(name => ({
			branch: name,
			scenario: 'long-tool-turn',
			endpoint: { kind: name, port: 1, model: { alias: 'a', target: 'target' }, plugin: null, cpa: null, windowTokens: name === 'standalone' ? 40000 : null, executable: 'x', version: 'y' },
			counts: { received: 2, unlabeled: 0, offers: 0, summaries: 0, foldsProposed: 0 },
			ids: { messageRef: [], toolCall: [], blockRef: [], sessionRef: [] },
			turns: [
				{ scenario: 'long-tool-turn', turn: 'turn1', status: 200, finalStatus: 200, rounds: 1, leakedCalls: [], toolCallIds: [], ingress: [line('turn1')], counts: { received: 1, offers: 0, summaries: 0, foldsOffered: 0 } },
				{ scenario: 'long-tool-turn', turn: 'turn2', status: 200, finalStatus: 200, rounds: 1, leakedCalls: [], toolCallIds: [], ingress: [line('turn2')], counts: { received: 1, offers: 0, summaries: 0, foldsOffered: 0 } },
			],
		})),
	};
	mutate(receipt);
	return receipt;
}

test('a fold with no replay on the wire is refused', async () => {
	const lib = await import('./parity-lib.mjs');
	const honest = lib.compareBranches(syntheticReceipt(lib, () => { }));
	assert.equal(honest.some(entry => entry.status === 'fail'), false, 'an untouched synthetic receipt must not fail');

	const lying = lib.compareBranches(syntheticReceipt(lib, receipt => {
		receipt.branches[0].turns[0].ingress[0].receiptText = [{ text: '[Compressed m00001\u2013m00020 \u2192 1 block(s)]', toolCallId: null }];
	}));
	assert.equal(lying.some(entry => entry.status === 'fail' && entry.kind === 'replay'), true, 'an accepted fold with no folded resend must be refused');
});

test('a Chat turn requires the actual answer and a completed event stream, not just HTTP 200', async () => {
	const { runTurn } = await import('./parity-lib.mjs');
	const frame = payload => `data: ${JSON.stringify(payload)}\n\n`;
	const answer = frame({ choices: [{ delta: { content: 'Synthetic parity answer.' } }] });
	const stop = frame({ choices: [{ delta: {}, finish_reason: 'stop' }] });
	const done = 'data: [DONE]\n\n';
	let stream;
	const server = createServer((req, res) => { req.resume(); res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(stream); });
	server.listen(0, '127.0.0.1'); await once(server, 'listening');
	const request = () => runTurn({ endpoint: { url: `http://127.0.0.1:${server.address().port}`, model: { alias: 'fixture' } }, turn: { turn: 'turn1', messages: [] }, session: 'fixture' });
	try {
		for (const [body, reason] of [
			[frame({ error: { message: 'failure' } }), /error payload/], [answer + 'event: error\ndata: {}\n\n', /error event/],
			[answer + stop + 'data: [DONE]', /incomplete event/], [answer + stop + 'data: [DONE]\n', /incomplete event/],
			[answer + stop, /without \[DONE\]/], [answer + done, /did not finish/], [stop + done, /did not reach/],
			[answer + stop + done + done, /after \[DONE\]/], ['data: broken\n\n' + done, /malformed/],
		]) { stream = body; await assert.rejects(request, reason); }
		stream = (answer + stop + done).replaceAll('\n', '\r\n');
		assert.equal((await request()).finalContent, 'Synthetic parity answer.');
	} finally { await new Promise(resolve => server.close(resolve)); }
});

test('a private operation reaching the client fails the branch', async () => {
	const lib = await import('./parity-lib.mjs');
	const found = lib.compareBranches(syntheticReceipt(lib, receipt => {
		receipt.branches[1].turns[0].leakedCalls = [{ name: 'compress', id: 'call_leak_1' }];
	}));
	assert.equal(found.some(entry => entry.status === 'fail' && entry.kind === 'leak'), true, 'a private tool call at the client must fail');
});

test('the short control cannot carry a private operation', async () => {
	const lib = await import('./parity-lib.mjs');
	const receipt = syntheticReceipt(lib, value => {
		value.scenarios = ['short-append'];
		for (const branch of value.branches) {
			branch.scenario = 'short-append';
			for (const turn of branch.turns) turn.scenario = 'short-append';
		}
		value.branches[0].turns[0].ingress.push({
			phase: 'turn1', model: 'target', stream: true, messages: 3, summaryCall: false,
			compressionOffered: false, foldOffered: true, receiptText: [], refs: [], promptSha256: 'y', facts: { recipeMarkers: 0 },
		});
		value.branches[0].counts.received = 3;
		value.branches[0].turns[0].counts.received = 2;
	});
	const found = lib.compareBranches(receipt);
	assert.equal(found.some(entry => entry.status === 'fail' && entry.kind === 'private-op'), true, 'the short control must fail when a private operation appears');
});

// CLI contract checks for the parity stand (BILI-034). Each case runs the real
// entry point, so what is proven is the path a judge types, not a helper.
// A flag the caller writes must carry its own value: an explicit empty or
// missing value is refused before any disk or environment fallback, while a
// value that merely starts with a dash (a path may) is taken as written.
// No capability is required for the fallback cases; one end-to-end case runs
// only when BILI_PARITY_ASSETS is prepared.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const assetsRoot = process.env.BILI_PARITY_ASSETS ? resolve(process.env.BILI_PARITY_ASSETS) : null;
const repo = fileURLToPath(new URL('..', import.meta.url));
const entry = join(repo, 'test', 'standalone-parity.mjs');
const scratch = resolve(process.env.BILI_TEST_TMP ?? '.work/tmp');

await mkdir(scratch, { recursive: true });

function run(args, { cwd = repo, env = {} } = {}) {
	const result = spawnSync(process.execPath, [entry, ...args], {
		cwd,
		encoding: 'utf8',
		timeout: 300000,
		windowsHide: true,
		env: { ...process.env, ...env },
	});
	return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

// A directory that exists and is readable but is not an asset root: using it as
// the fallback produces a manifest error, which is how a fallback is detected.
async function notAnAssetRoot(label) {
	const dir = await mkdtemp(join(scratch, `parity-cli-${label}-`));
	return dir;
}

test('an explicit empty flag value is refused before the environment fallback', async () => {
	const fallback = await notAnAssetRoot('fallback');
	try {
		// The environment names a directory, so a stand that fell back would report
		// a manifest problem. The flag's own emptiness must win.
		const env = { BILI_PARITY_ASSETS: fallback, BILI_PARITY_OUT: fallback };
		for (const args of [['--case', 'reference', '--assets='], ['--case', 'reference', '--out='], ['--case=']]) {
			const { status, stdout, stderr } = run(args, { env });
			assert.equal(status, 1, `${args.join(' ')} must fail as a usage error, not as setup or a run`);
			assert.match(stderr, /needs a non-empty value/, `${args.join(' ')} must name the refused flag`);
			assert.doesNotMatch(stderr, /SETUP/, `${args.join(' ')} must not reach asset loading`);
			assert.doesNotMatch(stderr, /manifest/i, `${args.join(' ')} must not read the fallback directory`);
			assert.equal(stdout, '', `${args.join(' ')} must not report a result`);
		}
	} finally {
		await rm(fallback, { recursive: true, force: true });
	}
});

test('a missing flag value is refused instead of consuming the next flag', async () => {
	const fallback = await notAnAssetRoot('missing');
	try {
		const env = { BILI_PARITY_ASSETS: fallback };
		for (const args of [['--case', 'reference', '--assets'], ['--case', 'reference', '--out'], ['--case', 'reference', '--assets', '--out', 'x'], ['--case', 'reference', '--out', '--keep']]) {
			const { status, stdout, stderr } = run(args, { env });
			assert.equal(status, 1, `${args.join(' ')} must fail as a usage error`);
			assert.match(stderr, /needs a value/, `${args.join(' ')} must name the flag without a value`);
			assert.doesNotMatch(stderr, /SETUP/, `${args.join(' ')} must not reach asset loading`);
			assert.equal(stdout, '', `${args.join(' ')} must not report a result`);
		}
	} finally {
		await rm(fallback, { recursive: true, force: true });
	}
});

test('a value that starts with a dash is taken as written, not as an option', async () => {
	const missing = 'no-such-parity-assets';
	for (const value of [`-${missing}`, `--${missing}`, `parity-${missing}`]) {
		// The assets value is a directory that does not exist, so the run stops at
		// setup and names the path it resolved. Reaching that message proves the
		// dash-leading value was accepted as one value rather than split.
		const { status, stderr } = run(['--case', 'reference', `--assets=${value}`]);
		assert.equal(status, 2, `--assets=${value} must be a path, not an unknown argument`);
		assert.match(stderr, /points at a missing directory/);
		assert.ok(stderr.includes(value), `the resolved path must keep ${JSON.stringify(value)} whole:\n${stderr}`);

		// The separate form takes the same value when it is not one of this
		// stand's own flags.
		const separated = run(['--case', 'reference', '--assets', value]);
		assert.equal(separated.status, 2, `--assets ${value} must be a path, not an unknown argument`);
		assert.ok(separated.stderr.includes(value), `the separated value must keep ${JSON.stringify(value)} whole:\n${separated.stderr}`);
	}
});

test('an explicit empty value is refused even when the run would otherwise start', { skip: !assetsRoot && 'BILI_PARITY_ASSETS is not set' }, () => {
	const { status, stderr, stdout } = run(['--case', 'short-append', '--assets='], { env: { BILI_PARITY_ASSETS: assetsRoot } });
	assert.equal(status, 1, 'a prepared asset root must not rescue an explicitly empty flag');
	assert.match(stderr, /needs a non-empty value/);
	assert.equal(stdout, '');
});

// The user path: a short conversation through all three arms, with the receipt
// written to a relative directory whose name starts with a dash. The same run
// proves the captured client transcript: every turn of every arm carries what
// that arm actually posted, and turn2 carries the answer that arm really
// received on turn1 rather than a scenario template.
test('the short case writes its receipt to a dash-leading relative --out and records the real transcript', { skip: !assetsRoot && 'BILI_PARITY_ASSETS is not set' }, async () => {
	const cwd = await mkdtemp(join(scratch, 'parity-cli-out-'));
	try {
		const { status, stdout, stderr } = run(['--case', 'short-append', '--out=-dash-out'], {
			cwd,
			env: { BILI_PARITY_ASSETS: assetsRoot, BILI_TEST_TMP: cwd, BILI_PARITY_OUT: '' },
		});
		assert.equal(status, 0, `the short case must pass:\n${stdout}\n---stderr---\n${stderr}`);
		const receipt = JSON.parse(await readFile(join(cwd, '-dash-out', 'receipt-short-append.json'), 'utf8'));
		assert.equal(receipt.verification.ok, true, `the receipt must validate: ${receipt.verification.problems.join('; ')}`);
		assert.deepEqual(receipt.hygiene, [], 'the receipt must carry no synthetic secret');
		assert.equal(receipt.branches.length, 3, 'all three arms must be present');

		for (const branch of receipt.branches) {
			const [turn1, turn2] = ['turn1', 'turn2'].map(name => branch.turns.find(turn => turn.turn === name));
			assert(turn1 && turn2, `${branch.branch} must carry both turns`);
			for (const turn of [turn1, turn2]) {
				assert(Array.isArray(turn.clientMessages) && turn.clientMessages.length, `${branch.branch}/${turn.turn} must carry the posted messages`);
				assert(turn.clientMessages.some(message => message.role === 'user'), `${branch.branch}/${turn.turn} must carry the client's user message`);
			}
			// The append is the previous exchange as this arm answered it. A template
			// would carry the placeholder text instead.
			const carried = turn2.clientMessages.filter(message => message.role === 'assistant').map(message => message.content);
			assert(carried.includes(turn1.finalContent), `${branch.branch}: turn2 must carry the answer received on turn1`);
			assert(turn2.clientMessages.at(-1).role === 'user', `${branch.branch}: turn2 must end with the new user message`);
			assert.deepEqual(turn2.clientMessages.slice(0, -2), turn1.clientMessages, 'append must not rewrite the client prefix');
		}
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

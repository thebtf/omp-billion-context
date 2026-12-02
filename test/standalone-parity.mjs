#!/usr/bin/env node
// Three-way parity stand (BILI-034). Usage:
//   node test/standalone-parity.mjs --case reference [--assets DIR] [--out DIR] [--keep]
// The `reference` case proves the baseline; `kernel-version` checks an upgrade. Unknown case names
// fail, and every branch, turn and received request must be present. A flag
// the caller writes must carry its own value: `--assets` and `--out` with an
// empty or missing value are refused instead of falling back to the environment
// or the working directory, and a value that starts with `--` is accepted when
// it is written as `--flag=value`.

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
	ParityError, SetupError, SCENARIOS, buildReceipt, createReceiver, loadAssets, runTurn,
	scratchRoot, selectCase, stamp, startCpa, startStandalone, summariseBranch, validateReceipt, FACTS,
} from './parity-lib.mjs';

function parseArgs(argv) {
	const options = { case: 'reference', keep: false };
	const flags = new Set(['--case', '--assets', '--out', '--keep']);
	// A flag the caller wrote must carry its own value. An explicit empty or
	// missing value is refused here, so it can never fall back to the
	// environment or to the working directory. A value is taken verbatim:
	// in the `--flag=value` form it is delimited, so any non-empty value is
	// accepted, including one that starts with a dash as a path may; in the
	// `--flag value` form a following token that is itself one of this stand's
	// flags is a missing value, not a path.
	const assign = (flag, field, value) => {
		if (value === undefined) throw new ParityError(`${flag} needs a value`);
		if (value === '') throw new ParityError(`${flag} needs a non-empty value`);
		options[field] = value;
	};
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		const separated = () => {
			const value = argv[index + 1];
			if (value !== undefined && flags.has(value)) throw new ParityError(`${arg} needs a value`);
			index++;
			return value;
		};
		if (arg === '--case') assign('--case', 'case', separated());
		else if (arg.startsWith('--case=')) assign('--case', 'case', arg.slice(7));
		else if (arg === '--assets') assign('--assets', 'assets', separated());
		else if (arg.startsWith('--assets=')) assign('--assets', 'assets', arg.slice(9));
		else if (arg === '--out') assign('--out', 'out', separated());
		else if (arg.startsWith('--out=')) assign('--out', 'out', arg.slice(6));
		else if (arg === '--keep') options.keep = true;
		else throw new ParityError(`Unknown argument ${JSON.stringify(arg)}`);
	}
	return options;
}

// An environment variable set to an empty string is not a value: taking it
// verbatim would resolve a path to the working directory.
const envValue = name => {
	const value = process.env[name];
	return value ? value : undefined;
};

// The receipt must carry what each branch's client actually posted, including
// the answer it really received on turn1. A scenario template is not evidence,
// so a branch without a captured transcript fails instead of passing quietly.
function checkClientEvidence(branches) {
	const problems = [];
	for (const branch of branches) {
		const first = branch.turns.find(entry => entry.turn === 'turn1');
		for (const turn of branch.turns) {
			if (!Array.isArray(turn.clientMessages) || !turn.clientMessages.length) {
				problems.push(`${branch.branch}/${turn.turn}: the receipt carries no captured client messages`);
				continue;
			}
			if (!turn.clientMessages.some(message => message.role === 'user')) problems.push(`${branch.branch}/${turn.turn}: the captured transcript carries no user message`);
			if (turn.turn === 'turn2' && first && !turn.clientMessages.some(message => message.role === 'assistant' && message.content === first.finalContent)) {
				problems.push(`${branch.branch}/turn2: the captured transcript does not carry the answer this branch received on turn1`);
			}
		}
	}
	return problems;
}

const options = parseArgs(process.argv.slice(2));
if (options.case === 'kernel-version' || options.case === 'recover') {
	if (options.assets || options.out || options.keep) throw new ParityError(`${options.case} reads its artifact paths from the environment`);
	const cpa = envValue('BILI_TEST_CPA'), library = envValue('BILI_TEST_LIBRARY');
	if (!cpa || !library) throw new SetupError('BILI_TEST_CPA and BILI_TEST_LIBRARY must point to the local CPA and candidate native library');
	const url = name => fileURLToPath(new URL(name, import.meta.url));
	const checks = options.case === 'recover' ? [['--test', url('read-result.mjs'), url('replay-search.mjs'), url('recover-worker.mjs')]] : [[url('kernel-version.mjs')]];
	checks.push([url('smoke.mjs'), cpa, library]);
	for (const args of checks) {
		execFileSync(process.execPath, args, { stdio: 'inherit', windowsHide: true });
	}
	process.exit(0);
}
const startedAt = new Date().toISOString();
let exitCode = 0;
let scratch;

try {
	const chosen = selectCase(options.case);
	const assets = await loadAssets(options.assets);
	const root = await scratchRoot(envValue('BILI_TEST_TMP') ?? join(assets.root, '..', 'runs'));
	scratch = await mkdtemp(join(root, 'p-'));
	const receipts = [];
	const live = [];

	try {
		for (const scenarioName of chosen.scenarios) {
			const scenario = SCENARIOS[scenarioName];
			const plan = scenario.build();
			const windowTokens = scenario.windowTokens ?? 40000;
			const branches = [];

			for (const branchName of ['standalone', 'plugin', 'cpa']) {
				const branchScratch = join(scratch, `${scenarioName === 'short-append' ? 's' : 'l'}-${branchName[0]}`);
				await mkdir(branchScratch, { recursive: true });
				let endpoint, cpa;
				const receiver = await createReceiver({ branch: branchName, facts: FACTS, scenario: scenarioName });
				try {
					// Every branch ends at the same loopback Chat receiver. Two of the
					// three run an untouched CPA in front of it; only the plugin branch
					// loads the plugin into that CPA, and the reference branch puts the
					// published standalone in front of its own clean CPA.
					cpa = await startCpa({ assets, scratch: join(branchScratch, 'cpa'), receiverOrigin: receiver.origin, withPlugin: branchName === 'plugin' });
					live.push(cpa);
					endpoint = branchName === 'standalone'
						? await startStandalone({ assets, scratch: join(branchScratch, 'standalone'), cpaOrigin: cpa.url, windowTokens })
						: cpa;
					endpoint.executable = branchName === 'standalone' ? assets.standalone.entry : assets.cpa.executable;
					endpoint.version = branchName === 'standalone' ? assets.standalone.version : assets.cpa.version;
					endpoint.logPath = endpoint.logPath ?? join(branchScratch, 'xdg-state', 'billion-context', 'bili.log');
					if (endpoint !== cpa) live.push(endpoint);
					const turns = [];

					for (const turn of plan.turns) {
						const mark = receiver.ingress.length;
						receiver.beginTurn(turn.turn);
						// The append is the previous exchange as this branch actually
						// answered it, plus the one new user message. The template's
						// placeholder answer never leaves the runner.
						const messages = turn.turn === 'turn2'
							? [...plan.turns[0].messages, { role: 'assistant', content: turns[0].finalContent }, turn.messages.at(-1)]
							: turn.messages;

						const run = await runTurn({ endpoint, scenario, turn: { ...turn, messages }, session: `parity-${scenarioName}` });
						const slice = receiver.ingress.slice(mark);
						turns.push({
							scenario: scenarioName,
							endpointVersion: endpoint.version,
							clientMessages: messages,
							...run,
							ingress: slice.map(line => ({
								seq: line.seq, phase: line.phase, model: line.model, stream: line.stream, messages: line.messages,
								requestBytes: line.requestBytes, promptChars: line.promptChars, promptSha256: line.promptSha256, systemChars: line.systemChars,
								tools: line.tools, facts: line.facts, refs: line.refs, pairRefs: line.pairRefs, toolCallIds: line.toolCallIds,
								compressionOffered: line.compressionOffered, foldOffered: line.foldOffered ?? false, foldRange: line.foldRange ?? null, targetParts: line.targetParts ?? null,
								receiptText: line.receiptText ?? [],
							})),
							counts: {
								received: slice.length,
								offers: slice.filter(line => line.compressionOffered).length,
								foldsOffered: slice.filter(line => line.foldOffered).length,
							},
						});
					}
					branches.push(summariseBranch({ branch: branchName, scenario: scenarioName, endpoint: { ...endpoint, cpa: { kind: cpa.kind, port: cpa.port, plugin: cpa.plugin } }, turns, startedAt }));
				} finally {
					if (endpoint && endpoint !== cpa) await endpoint.close().catch(() => { });
					await cpa?.close?.().catch(() => { });
					await receiver.close();
				}
			}
			const receipt = buildReceipt({ case: options.case, assets, branches, startedAt, finishedAt: new Date().toISOString() });
			const verification = validateReceipt(receipt, { scenarios: [scenarioName], branches: ['standalone', 'plugin', 'cpa'], turns: plan.turns.map(turn => turn.turn) });
			receipt.verification = verification;
			receipts.push(receipt);
		}
	} finally {
		for (const endpoint of live) await endpoint.close().catch(() => { });
	}

	const outDir = options.out ?? envValue('BILI_PARITY_OUT') ?? join(root, 'receipts');
	await mkdir(outDir, { recursive: true });
	const written = [];
	for (const receipt of receipts) {
		const path = join(outDir, `receipt-${receipt.case}-${receipt.scenarios.join('+')}-${stamp()}.json`);
		await writeFile(path, JSON.stringify(receipt, null, 2));
		written.push({ path, receipt });
	}
	const receiptPath = join(outDir, `receipt-${options.case}.json`);
	await writeFile(receiptPath, JSON.stringify(receipts.length === 1 ? receipts[0] : receipts, null, 2));

	const problems = [];
	for (const { receipt } of written) {
		if (!receipt.verification.ok) problems.push(...receipt.verification.problems.map(problem => `${receipt.scenarios.join('+')}: ${problem}`));
		for (const problem of receipt.hygiene ?? []) problems.push(`${receipt.scenarios.join('+')}/hygiene: ${problem}`);
		problems.push(...checkClientEvidence(receipt.branches).map(problem => `${receipt.scenarios.join('+')}/client: ${problem}`));
		for (const discrepancy of receipt.discrepancies) {
			if (discrepancy.status === 'fail') problems.push(`${receipt.scenarios.join('+')}/${discrepancy.kind}: ${discrepancy.detail}`);
		}
	}
	const summary = written.map(({ receipt }) => ({
		case: receipt.case,
		scenarios: receipt.scenarios,
		branches: receipt.branches.map(branch => ({
			branch: branch.branch,
			scenario: branch.scenario,
			received: branch.counts.received,
			offers: branch.counts.offers,
			auxiliaryAttribution: 'not measured separately in inline mode',
			folds: branch.counts.foldsOffered,
			requestBytes: branch.turns.map(turn => turn.ingress.map(request => request.requestBytes)),
			plugin: branch.endpoint.plugin?.version ?? null,
			window: branch.endpoint.windowTokens,
			turns: branch.turns.map(turn => {
				const own = branch.turns.find(entry => entry.turn === 'turn1');
				const carries = turn.turn !== 'turn2' || !own ? null
					: (turn.clientMessages ?? []).some(message => message.role === 'assistant' && message.content === own.finalContent);
				return {
					turn: turn.turn,
					status: turn.finalStatus,
					rounds: turn.rounds,
					fold: turn.counts.foldsOffered,
					leaked: turn.leakedCalls?.length ?? 0,
					answer: turn.finalContent,
					postedMessages: turn.clientMessages?.length ?? 0,
					carriesPriorAnswer: carries,
				};
			}),
		})),
		discrepancies: receipt.discrepancies.map(entry => ({ scenario: entry.scenario, kind: entry.kind, status: entry.status, detail: entry.detail })),
	}));
	console.log(JSON.stringify({ receipt: receiptPath, summary, problems }, null, 2));
	if (problems.length) {
		exitCode = 1;
		for (const problem of problems) console.error(`FAIL ${problem}`);
	}
} catch (error) {
	exitCode = error instanceof SetupError ? 2 : 1;
	console.error(`${error instanceof SetupError ? 'SETUP' : 'PARITY'} ${error.message}`);
	if (process.env.BILI_PARITY_TRACE) console.error(error.stack);
} finally {
	if (scratch && !options.keep) await rm(scratch, { recursive: true, force: true, maxRetries: 4 });
}

process.exitCode = exitCode;

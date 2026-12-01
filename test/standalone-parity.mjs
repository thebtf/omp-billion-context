#!/usr/bin/env node
// Three-way parity stand (BILI-034). Usage:
//   node test/standalone-parity.mjs --case reference [--assets DIR] [--out DIR]
// The judge's contract: `--case reference` proves the baseline, any other name
// fails, and every branch, turn and received request must be present.

import { mkdir, writeFile } from 'node:fs/promises';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
	ParityError, SetupError, SCENARIOS, buildReceipt, createReceiver, loadAssets, runTurn,
	scratchRoot, selectCase, stamp, startCpa, startStandalone, summariseBranch, validateReceipt, FACTS,
} from './parity-lib.mjs';

function parseArgs(argv) {
	const options = { case: 'reference', keep: false };
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === '--case') options.case = argv[++index];
		else if (arg.startsWith('--case=')) options.case = arg.slice(7);
		else if (arg === '--assets') options.assets = argv[++index];
		else if (arg.startsWith('--assets=')) options.assets = arg.slice(9);
		else if (arg === '--out') options.out = argv[++index];
		else if (arg.startsWith('--out=')) options.out = arg.slice(6);
		else if (arg === '--keep') options.keep = true;
		else throw new ParityError(`Unknown argument ${JSON.stringify(arg)}`);
	}
	if (!options.case) throw new ParityError('--case needs a value');
	return options;
}

const options = parseArgs(process.argv.slice(2));
const startedAt = new Date().toISOString();
let exitCode = 0;
let scratch;

try {
	const chosen = selectCase(options.case);
	const assets = await loadAssets(options.assets);
	const root = await scratchRoot(process.env.BILI_TEST_TMP ?? join(assets.root, '..', 'runs'));
	scratch = await (await import('node:fs/promises')).mkdtemp(join(root, 'p-'));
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
						const messages = turn.turn === 'turn2' ? [...plan.turns[0].messages, { role: 'assistant', content: turns[0].finalContent }, turn.messages.at(-1)] : turn.messages;
						const run = await runTurn({ endpoint, scenario, turn: { ...turn, messages }, session: `parity-${scenarioName}` });
						const slice = receiver.ingress.slice(mark);
						turns.push({
							scenario: scenarioName,
							endpointVersion: endpoint.version,
							...run,
							ingress: slice.map(line => ({
								seq: line.seq, phase: line.phase, model: line.model, stream: line.stream, messages: line.messages,
								requestBytes: line.requestBytes, promptChars: line.promptChars, promptSha256: line.promptSha256, systemChars: line.systemChars,
								tools: line.tools, facts: line.facts, refs: line.refs,
								compressionOffered: line.compressionOffered, foldOffered: line.foldOffered ?? false, foldRange: line.foldRange ?? null,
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
			const receipt = buildReceipt({ case: options.case, assets, branches, startedAt, finishedAt: new Date().toISOString(), plans: { [scenarioName]: { turns: plan.turns.map(turn => ({ turn: turn.turn, messages: turn.messages })) } } });
			const verification = validateReceipt(receipt, { scenarios: [scenarioName], branches: ['standalone', 'plugin', 'cpa'], turns: plan.turns.map(turn => turn.turn) });
			receipt.verification = verification;
			receipts.push(receipt);
		}
	} finally {
		for (const endpoint of live) await endpoint.close().catch(() => { });
	}

	const outDir = options.out ?? process.env.BILI_PARITY_OUT ?? join(root, 'receipts');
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
			turns: branch.turns.map(turn => ({ turn: turn.turn, status: turn.finalStatus, rounds: turn.rounds, fold: turn.counts.foldsOffered, leaked: turn.leakedCalls?.length ?? 0 })),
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

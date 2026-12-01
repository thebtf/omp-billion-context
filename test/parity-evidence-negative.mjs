// Regression checks for the parity oracle's evidence rules (BILI-034).
// Each test builds a synthetic receipt and asserts one specific claim: a fold
// is proven by the folded content being absent, not by a ref count; the fact
// and both recent pairs must be on the same working send of turn2; the endpoint
// is measured on the range it actually covered; and an identifier scan reports
// only what the receiver really saw. Loaded by standalone-parity-negative.mjs.

import assert from 'node:assert/strict';
import { test } from 'node:test';

const lib = () => import('./parity-lib.mjs');

const SCENARIO = 'long-tool-turn';

// A receipt shaped like the stand's output. Every line is a received request at
// the synthetic upstream; `pairs` is the set of closed pairs whose own text is
// still present, so a test can describe exactly what survived a send.
function line({ turn, seq, append = false, receipt = [], pairs = [], fact = true, pair15 = true, tail = true, offered = false, range = null, pairRefs = null }) {
	return {
		seq,
		phase: turn,
		model: 'target',
		stream: true,
		messages: pairs.length * 2 + 1,
		promptChars: 1000,
		systemChars: 0,
		tools: offered ? ['compress'] : [],
		facts: {
			fixtureDecision: fact,
			recentPair15: pair15,
			recentTail: tail,
			oldPrefix: pairs.includes(1),
			savedSummary: receipt.length > 0 && pairs.length === 0,
			nudge: true,
			recipeMarkers: 0,
			append,
			presentPairs: pairs, commentaryPairs: pairs, resultPairs: pairs,
			pairCount: pairs.length,
			rejection: null,
		},
		refs: pairs.map(index => `m${String(index * 3 + 1).padStart(5, '0')}`),
		pairRefs,
		toolCallIds: pairs.map(index => `call_pair_${String(index).padStart(2, '0')}`),
		compressionOffered: offered,
		foldOffered: offered,
		foldRange: range,
		targetParts: range && pairRefs ? { commentary: Object.keys(pairRefs).filter(k => pairRefs[k].some(ref => ref >= range[0] && ref <= range[1])).map(Number), results: Object.keys(pairRefs).filter(k => pairRefs[k].some(ref => ref >= range[0] && ref <= range[1])).map(Number) } : null,
		receiptText: receipt,
	};
}

const FOLD_RECEIPT = '[Compressed m00002\u2013m00023 \u2192 1 block(s), ~7632 tokens saved.] folded at 2026-12-02 00:45:54';

// Pair 1's assistant message carries m00002 and pair 8's carries m00023 in the
// real stand (refs are 3i-1), so the synthetic map uses that same span.
function eightPairRefs() {
	const map = {};
	for (let index = 1; index <= 8; index++) map[String(index).padStart(2, '0')] = [`m${String(index * 3 - 1).padStart(5, '0')}`];
	return map;
}

function receiptWith(turn1Ingress, turn2Ingress, { branches = ['standalone', 'plugin', 'cpa'] } = {}) {
	return {
		schema: 'bili-parity-receipt/1',
		case: 'synthetic',
		scenarios: [SCENARIO],
		startedAt: new Date().toISOString(),
		assets: {},
		plans: {},
		branches: branches.map(name => ({
			branch: name,
			scenario: SCENARIO,
			endpoint: { kind: name, port: 1, model: { alias: 'alias', target: 'target' }, plugin: null, cpa: null, windowTokens: 24000, executable: 'x', version: 'y' },
			counts: {
				received: turn1Ingress.length + turn2Ingress.length,
				unlabeled: 0,
				offers: 1,
				foldsOffered: turn1Ingress.filter(entry => entry.foldOffered).length,
				foldsProposed: turn1Ingress.filter(entry => entry.foldOffered).length,
			},
			ids: { messageRef: [], blockRef: [], toolCall: { fixture: [], foldRound: [], foreign: [] } },
			turns: [
				{ scenario: SCENARIO, turn: 'turn1', status: 200, finalStatus: 200, finalContent: 'answer', rounds: 1, leakedCalls: [], toolCallIds: [], counts: {}, ingress: turn1Ingress },
				{ scenario: SCENARIO, turn: 'turn2', status: 200, finalStatus: 200, finalContent: 'answer', rounds: 1, leakedCalls: [], toolCallIds: [], counts: {}, ingress: turn2Ingress },
			],
		})),
	};
}

// A healthy long-turn branch: the client sends the full history, the endpoint
// proposes a fold over pairs 1..8, accepts it, and re-sends with those pairs
// gone by content while the fact and both recent pairs stay.
function healthyTurn1() {
	return [
		line({ turn: 'turn1', seq: 1, offered: true, range: ['m00002', 'm00023'], pairRefs: eightPairRefs(), pairs: [1, 2, 3, 4, 5, 6, 7, 8] }),
		line({ turn: 'turn1', seq: 2, receipt: [FOLD_RECEIPT], pairs: [], fact: true, pair15: true, tail: true }),
	];
}
function healthyTurn2() {
	return [line({ turn: 'turn2', seq: 3, append: true, pairs: [], fact: true, pair15: true, tail: true })];
}

const failures = found => found.filter(entry => entry.status === 'fail');
const kinds = found => [...new Set(failures(found).map(entry => entry.kind))];

test('a healthy synthetic long-turn fold produces no failure', async () => {
	const { compareBranches } = await lib();
	const found = compareBranches(receiptWith(healthyTurn1(), healthyTurn2()));
	assert.deepEqual(kinds(found), [], `a correct trace must not fail: ${failures(found).map(entry => entry.detail).join(' | ')}`);
});

// The CodeRabbit finding this file exists for: a ref that outlived the message
// it addressed is not proof the fold happened, and losing one unrelated ref is
// not proof either. Only absence of the folded pairs' own content counts.
test('a fold is not proven by a shrinking ref list when the folded content survives', async () => {
	const { compareBranches } = await lib();
	const turn1 = [
		line({ turn: 'turn1', seq: 1, offered: true, range: ['m00002', 'm00023'], pairRefs: eightPairRefs(), pairs: [1, 2, 3, 4, 5, 6, 7, 8, 9] }),
		// The endpoint wrote a receipt and dropped two refs, but every folded pair
		// still carries its own commentary and result text.
		line({ turn: 'turn1', seq: 2, receipt: [FOLD_RECEIPT], pairs: [1, 2, 3, 4, 5, 6, 7, 8] }),
	];
	const found = compareBranches(receiptWith(turn1, healthyTurn2()));
	assert.ok(kinds(found).includes('fold-range'), `a fold whose targets survived must fail: ${kinds(found)}`);
	const detail = failures(found).find(entry => entry.kind === 'fold-range');
	assert.match(detail.detail, /pairs 1, 2, 3, 4, 5, 6, 7, 8 still carry their content/);
});

test('a fold that loses one unrelated ref is not accepted as a fold of the whole range', async () => {
	const { compareBranches } = await lib();
	const turn1 = [
		line({ turn: 'turn1', seq: 1, offered: true, range: ['m00002', 'm00023'], pairRefs: eightPairRefs(), pairs: [1, 2, 3, 4, 5, 6, 7, 8] }),
		// Receipt written, but only pair 1's content is actually gone.
		line({ turn: 'turn1', seq: 2, receipt: [FOLD_RECEIPT], pairs: [2, 3, 4, 5, 6, 7, 8] }),
	];
	const found = compareBranches(receiptWith(turn1, healthyTurn2()));
	assert.ok(kinds(found).includes('fold-range'), `a partially folded range must fail: ${kinds(found)}`);
});

// The post-fold send of turn2 may itself lose everything. A first uncompressed
// send that was intact must not excuse it.
test('a post-fold send of turn2 that drops the fact and both recent pairs fails', async () => {
	const { compareBranches } = await lib();
	const turn2 = [
		// The client's own send: intact and carrying the newest append.
		line({ turn: 'turn2', seq: 3, append: true, pairs: [1, 2, 3, 4, 5, 6, 7, 8], fact: true, pair15: true, tail: true }),
		// The endpoint's post-fold send: it lost the fact and both recent pairs.
		line({ turn: 'turn2', seq: 4, receipt: [FOLD_RECEIPT], pairs: [], fact: false, pair15: false, tail: false }),
	];
	const found = compareBranches(receiptWith(healthyTurn1(), turn2));
	const kindsFound = kinds(found);
	assert.ok(kindsFound.includes('fact'), `the lost fact must be reported: ${kindsFound}`);
	assert.ok(kindsFound.includes('pressure'), `the two lost recent pairs must be reported: ${kindsFound}`);
	assert.ok(kindsFound.includes('fold-retain'), `the fold that destroyed retained content must be reported: ${kindsFound}`);
});

test('a range ending on a call includes its commentary but not the following result', async () => {
	const { compareBranches } = await lib();
	const trace = healthyTurn1();
	trace[0].targetParts.results = [1, 2, 3, 4, 5, 6, 7];
	trace[1].facts.resultPairs = [8]; trace[1].facts.presentPairs = [8];
	assert.deepEqual(kinds(compareBranches(receiptWith(trace, healthyTurn2()))), []);
	trace[1].facts.resultPairs = [2, 8];
	assert.ok(kinds(compareBranches(receiptWith(trace, healthyTurn2()))).includes('fold-range'));
});

test('the newest question is required even when every older fact survives', async () => {
	const { compareBranches } = await lib();
	const stale = line({ turn: 'turn2', seq: 3, append: false });
	for (const ingress of [[stale], [...healthyTurn2(), { ...stale, seq: 4, receiptText: [FOLD_RECEIPT] }]]) {
		assert.ok(kinds(compareBranches(receiptWith(healthyTurn1(), ingress))).includes('append'));
	}
});

test('either surviving half is evidence that an old tool pair did not disappear', async () => {
	const { createReceiver, FACTS, pairCommentaryMarker, pairResultMarker } = await lib();
	const receiver = await createReceiver({ branch: 'standalone', scenario: SCENARIO, facts: FACTS });
	try {
		receiver.beginTurn('turn2');
		const messages = [
			{ role: 'assistant', content: pairCommentaryMarker(11) + ': commentary retained' },
			{ role: 'tool', tool_call_id: 'call_pair_02', content: pairResultMarker(2) + ': result retained' },
		];
		const response = await fetch(receiver.origin + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'fixture', messages }) });
		await response.arrayBuffer(); assert.equal(response.status, 200);
		const evidence = receiver.ingress[0].facts;
		assert.deepEqual(evidence.commentaryPairs, [11]); assert.deepEqual(evidence.resultPairs, [2]);
		assert.deepEqual(evidence.presentPairs, [2, 11]);
	} finally { await receiver.close(); }
});

test('the post-fold send losing only the retained fact fails', async () => {
	const { compareBranches } = await lib();
	const turn2 = [
		line({ turn: 'turn2', seq: 3, append: true, pairs: [1, 2, 3, 4, 5, 6, 7, 8] }),
		line({ turn: 'turn2', seq: 4, receipt: [FOLD_RECEIPT], pairs: [], fact: false, pair15: true, tail: true }),
	];
	const found = compareBranches(receiptWith(healthyTurn1(), turn2));
	assert.ok(kinds(found).includes('fold-retain'), `a post-fold send without the fact must fail: ${kinds(found)}`);
});

test('the post-fold send losing only one recent pair fails', async () => {
	const { compareBranches } = await lib();
	const turn2 = [
		line({ turn: 'turn2', seq: 3, append: true, pairs: [1, 2, 3, 4, 5, 6, 7, 8] }),
		line({ turn: 'turn2', seq: 4, receipt: [FOLD_RECEIPT], pairs: [], fact: true, pair15: false, tail: true }),
	];
	const found = compareBranches(receiptWith(healthyTurn1(), turn2));
	assert.ok(kinds(found).includes('pressure'), `losing recent pair 15 must fail: ${kinds(found)}`);
	assert.ok(kinds(found).includes('fold-retain'), `the fold must report the loss: ${kinds(found)}`);
});

// An auxiliary call the endpoint makes for itself carries neither the client's
// append nor a fold receipt, so it may not be used as the send under test.
test('an auxiliary arrival does not stand in for the endpoint working send', async () => {
	const { compareBranches } = await lib();
	const turn2 = [
		line({ turn: 'turn2', seq: 3, append: true, pairs: [1, 2, 3, 4, 5, 6, 7, 8], fact: true, pair15: true, tail: true }),
		line({ turn: 'turn2', seq: 4, receipt: [FOLD_RECEIPT], pairs: [], fact: false, pair15: false, tail: false }),
		// A title or summary call, which the client never sent and which carries
		// no append and no fold receipt; it happens to look healthy.
		line({ turn: 'turn2', seq: 5, append: false, pairs: [], fact: true, pair15: true, tail: true }),
	];
	const found = compareBranches(receiptWith(healthyTurn1(), turn2));
	assert.ok(kinds(found).includes('fact'), `the auxiliary call must not hide the lost fact: ${kinds(found)}`);
});

// The endpoint is measured on the range it actually advertised and covered,
// not on the eight pairs the probe proposed.
test('a range the endpoint trimmed is measured on its own coverage', async () => {
	const { compareBranches } = await lib();
	const refs = {};
	for (let index = 1; index <= 8; index++) refs[String(index).padStart(2, '0')] = [`m${String(index * 3 + 1).padStart(5, '0')}`];
	const turn1 = [
		// The endpoint only offered pairs 1..4 as foldable.
		line({ turn: 'turn1', seq: 1, offered: true, range: ['m00002', 'm00013'], pairRefs: refs, pairs: [1, 2, 3, 4, 5, 6, 7, 8] }),
		line({ turn: 'turn1', seq: 2, receipt: [FOLD_RECEIPT], pairs: [5, 6, 7, 8], fact: true, pair15: true, tail: true }),
	];
	const turn2 = [line({ turn: 'turn2', seq: 3, append: true, pairs: [5, 6, 7, 8], fact: true, pair15: true, tail: true })];
	const found = compareBranches(receiptWith(turn1, turn2));
	assert.equal(failures(found).some(entry => entry.kind === 'fold-range'), false, 'pairs outside the offered range must not be counted as survivors');
	const commit = found.find(entry => entry.kind === 'complete' || entry.kind === 'replay-next');
	assert.ok(commit, 'the measured fold must be reported');
});

// Fixture identifiers repeat by construction and must not be read as leakage;
// a genuinely foreign id must be.
test('the fixture\'s repeated prefix ids are not reported as private identifiers', async () => {
	const { auditHygiene, collectIds } = await lib();
	const ingress = healthyTurn1().concat(healthyTurn2());
	const ids = collectIds(ingress);
	assert.equal(ids.toolCall.foreign.length, 0, `fixture ids must not be foreign: ${ids.toolCall.foreign.join(', ')}`);
	assert.equal(ids.toolCall.fixture.length, 8, `the eight pair ids must be recorded as fixture ids: ${ids.toolCall.fixture.join(', ')}`);
	assert.deepEqual(auditHygiene(receiptWith(healthyTurn1(), healthyTurn2())), [], 'a correct trace must be hygienic');
});

test('a foreign private identifier reaching the receiver fails hygiene', async () => {
	const { auditHygiene, collectIds } = await lib();
	const receipt = receiptWith(healthyTurn1(), healthyTurn2());
	receipt.branches[0].turns[1].ingress[0].toolCallIds = ['call_pair_01', 'call_acp_retire_77'];
	receipt.branches[0].ids = collectIds([...healthyTurn1(), ...healthyTurn2(), { toolCallIds: ['call_acp_retire_77'] }]);
	const problems = auditHygiene(receipt);
	assert.ok(problems.some(problem => /call_acp_retire_77/.test(problem)), `a foreign id must be reported: ${problems.join(' | ')}`);
});

test('the identifier scan reads only the text the receiver actually saw', async () => {
	const { collectIds } = await lib();
	const empty = collectIds([]);
	assert.deepEqual(empty.messageRef, [], 'no traffic means no message refs');
	assert.deepEqual(empty.toolCall.foreign, [], 'no traffic means no foreign ids');
	const withReceipt = collectIds([{ refs: ['m00007'], toolCallIds: ['call_pair_03'], receiptText: [{ text: '[Compressed m00002\u2013m00009 \u2192 1 block(s)]' }] }]);
	assert.ok(withReceipt.messageRef.includes('m00007'), 'a received ref must be collected');
	assert.ok(withReceipt.messageRef.includes('m00002'), 'a ref inside a received receipt must be collected');
	assert.deepEqual(withReceipt.toolCall.fixture, ['call_pair_03'], 'a received fixture call must be classified as such');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { docCacheInfo } from 'acp-kernel';
import { searchReplay } from '../kernel/replay-search.mjs';

const original = (blockId, ref, text) => ({ blockId, ref, text, source: 'original', role: 'tool' });

test('search returns an attributable original even when a saved summary omits the fact', () => {
	const before = docCacheInfo();
	const a = original('b1', 'm00003', '行1\r\nTicket ZN-841; decision: hold release.');
	const b = { blockId: 'b2', ref: 'b2', text: 'The second block summarized ZN-841.', source: 'summary' };
	const r = searchReplay([a, b], 'zN-841');
	assert.equal(r.status, 'matches');
	assert.deepEqual(r.matches.map(x => [x.blockId, x.ref, x.source]).sort(), [['b1', 'm00003', 'original'], ['b2', 'b2', 'summary']]);
	assert(r.matches.find(x => x.ref === 'm00003').snippet.includes('hold release'));
	assert.equal(searchReplay([b], 'hold release.').matches.some(x => x.ref === a.ref), false);
	assert.deepEqual(docCacheInfo(), before, 'The shared kernel cache must not retain source features');
});

test('plan-aware search only reorders lexical summary hits in the current task', () => {
	const docs = ['token token token token auth', 'token lifecycle scheduler', 'token rate limiter', 'limiter only'].map((text, i) => ({ text, source: 'summary', blockId: 'b' + i, ref: 'b' + i }));
	const plan = [
		{ role: 'assistant', contentType: 'tool-call', toolName: 'update_plan', text: 'auth auth auth' },
		{ role: 'assistant', contentType: 'tool-call', toolName: 'update_plan', text: 'implement limiter' },
		{ role: 'tool', contentType: 'tool-result', text: 'auth auth auth' },
		{ role: 'user', contentType: 'text', text: 'ship limiter' },
	];
	const normal = searchReplay(docs, 'token', 1);
	assert.equal(normal.matches[0].blockId, 'b0');
	assert.equal(searchReplay(docs, 'token', 1, true, plan).matches[0].blockId, 'b2');
	assert.deepEqual(searchReplay(docs, 'token', 1, true, []), normal);
	assert.deepEqual(searchReplay(docs, 'token', 4, true, plan), searchReplay(docs, 'token', 4));
	assert.equal(searchReplay(docs, 'absent', 1, true, plan).status, 'no_match');
	const old = [...plan, ...Array(40).fill({ role: 'tool', contentType: 'tool-result', text: 'limiter' })];
	assert.deepEqual(searchReplay(docs, 'token', 1, true, old), normal);
});

test('plan selects among summary slots left by stronger original hits', () => {
	const docs = [original('b1', 'm00001', 'token token token'), ...['token token auth', 'token limiter'].map((text, i) => ({ source: 'summary', ref: `b${i + 2}`, blockId: `b${i + 2}`, text }))];
	const plan = [{ role: 'user', contentType: 'text', text: 'limiter' }];
	const ordinary = searchReplay(docs, 'token', 2).matches.map(m => m.blockId);
	assert(ordinary.includes('b1') && ordinary.includes('b2'));
	assert.deepEqual(searchReplay(docs, 'token', 2, true, plan).matches.map(m => m.blockId), ordinary.map(id => id === 'b2' ? 'b3' : id));
});

test('missing coverage is not a negative answer, and bounded output never mixes refs', () => {
	const docs = [original('b1', 'm00009', 'Prefix <marker>'), original('b2', 'm00009', 'Other <marker>')];
	assert.deepEqual(searchReplay(docs, 'not-found'), { status: 'no_match', matches: [] });
	assert.equal(searchReplay([], 'xyz', 5, false).status, 'unavailable');
	assert.equal(searchReplay(docs, 'not-found', 5, false).status, 'partial');
	const r = searchReplay(docs, '<marker>', 1); assert.equal(r.status, 'matches'); assert(r.truncated); assert.equal(r.matches.length, 1);
	const both = searchReplay(docs, '<marker>').matches;
	assert.equal(both.find(x => x.blockId === 'b1').snippet, docs[0].text);
	assert.equal(both.find(x => x.blockId === 'b2').snippet, docs[1].text);
	assert.equal(searchReplay([original('b1', 'm00003', 'x'.repeat(2 * 1024 * 1024) + 'beyond')], 'beyond').status, 'partial');
});

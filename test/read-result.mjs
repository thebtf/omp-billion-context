import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFeedback } from '../kernel/read-result.mjs';

test('a complete result at the byte limit stays exact and preserves CRLF and structured content', () => {
	const result = { status: 'exact', blockId: 'b12', entries: [{ ref: 'm00007', role: 'tool', content: [{ text: '决定\r\n🧪' }, { text: '' }] }] };
	result.entries[0].content[1].text = 'x'.repeat(8192 - Buffer.byteLength(JSON.stringify(result)));
	const { ok, feedback } = readFeedback(result);
	assert.equal(ok, true);
	assert.equal(Buffer.byteLength(feedback), 8192);
	assert.deepEqual(JSON.parse(feedback), result);
	result.entries[0].content[1].text += 'x';
	const cut = readFeedback(result).feedback;
	assert(Buffer.byteLength(cut) <= 8192);
	assert.deepEqual(JSON.parse(cut), { status: 'partial', truncated: true, blockId: 'b12', entries: [{ truncated: true, ref: 'm00007', role: 'tool' }] });
});

test('one-tier truncation retains the child locator with or without direct entries', () => {
	for (const entries of [[], [{ ref: 'm00003', text: 'direct'.repeat(3000) }]]) {
		const nested = [{ blockId: 'b1', summary: '子の要約'.repeat(4000) }];
		const { feedback } = readFeedback({ status: 'partial', entries, nested });
		assert(Buffer.byteLength(feedback) <= 8192);
		const result = JSON.parse(feedback);
		assert.equal(result.nested[0].blockId, 'b1');
		assert(result.nested[0].preview && nested[0].summary.startsWith(result.nested[0].preview));
		assert.equal(result.entries.length, entries.length);
	}
});

test('truncation retains ordered source refs and only a valid prefix of the first omitted text', () => {
	const text = '\\"\r\n\u0001🧪𐀀'.repeat(6000);
	for (const field of ['entries', 'matches']) {
		const one = { blockId: 'b4', ref: 'm00008', text: 'literal\r\n' };
		const rows = [one, { ref: 'm00009', text }, { ref: 'm00010', text: 'not reached' }];
		const source = { protocol: 'openai', revision: '3'.repeat(32) };
		const { feedback } = readFeedback({ status: field === 'entries' ? 'exact' : 'matches', blockId: 'b4', source, [field]: rows });
		assert(Buffer.byteLength(feedback) <= 8192);
		const result = JSON.parse(feedback);
		assert.equal(result.status, 'partial'); assert.equal(result.truncated, true);
		assert.deepEqual(result.source, source);
		assert.deepEqual(result[field][0], one);
		assert.equal(result[field].length, 2);
		const last = result[field][1];
		assert.equal(last.ref, 'm00009'); assert.equal(last.truncated, true);
		assert(last.preview.length && last.preview.isWellFormed() && text.startsWith(last.preview));
	}
});

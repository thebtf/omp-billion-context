import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { startPayback, observePayback, paybackProjection, paybackView } from '../kernel/payback.mjs';

const source = readFileSync(0, 'utf8').replaceAll('\r\n', '\n').trim();
assert.equal(createHash('sha256').update(source).digest('hex'), '5321132284b9898961d542e31bf54ab29e6496e616f5a9a478c0922d1a36001b', 'Expected v0.1.217 kernel/src/cache-report.ts on stdin');
const standalone = await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(source)).toString('base64'));
const initial = { at: 1, input: 40000, cached: 39000 };
const fold = { at: 2, tokensCompressed: 10000, summaryTokens: 1000, firstFoldStartTokens: 0 };
for (const coldReads of [[20000], [20000, 18000, 19000, 22000, 21500]]) {
	const record = { paybackInput: initial.input }, samples = [initial];
	startPayback(record, [{ active: true, blockId: 'b1', compressedTokens: fold.tokensCompressed, summary: 's'.repeat(4000) }], false);
	const projection = paybackProjection(record, [{ id: 'acp_summary_b1' }]);
	for (let n = 1; n <= 64; n++) {
		const sample = { at: n + 2, input: 31000, cached: coldReads[n - 1] ?? 30000 };
		samples.push(sample);
		observePayback(record, projection, { inputTokens: sample.input, readTokens: sample.cached });
		const expected = standalone.buildCacheReport(samples, [fold]).folds[0];
		const actual = paybackView(record);
		assert.equal(actual.requests, expected.requestsAfter);
		assert.equal(actual.rereadTokens, expected.T);
		assert.equal(actual.breakEvenRequests, Math.ceil(expected.breakevenTurns));
		if (actual.status !== 'measuring') assert.equal(actual.status === 'paid', expected.paidBack);
	}
}
console.log('128 post-fold samples agree with standalone v0.1.217 on re-read, break-even, request counts and settled payback.');

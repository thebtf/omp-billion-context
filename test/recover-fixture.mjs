// Synthetic ledger fixture for the inline recovery smoke scenario. Nothing here
// is real: the canary exists only so a test can prove that a fact living in a
// folded tool result is still reachable, and that neither the summary nor the
// durable session file keeps it.
//
// Shape of the conversation (refs are assigned in message order, so the tool
// exchange is m00003..m00005):
//   0 user       prompt             m00001 (immutable, never folded)
//   1 assistant  text               m00002
//   2 assistant  tool_calls         m00003 ┐
//   3 tool       tool result        m00004 ├ the fold range
//   4 assistant  text               m00005 ┘
//   5..14        padding
//   15 user      question           m00016 (recent, preserved)

export const prompt = 'RECOVERY_PROBE: recover the synthetic ledger detail for the release report.';
export const question = 'What does the synthetic ledger export say about the key rotation?';
export const query = 'vault key rotation finished at 04:12 UTC';
export const summary = 'Earlier synthetic turns opened the ledger fixture and recorded the release checklist; the transferred detail stayed in the original record.';
export const lookupCallId = 'call_recover_ledger';
export const searchCallId = 'call_recover_search';
export const missCallId = 'call_recover_miss';
export const readCallId = 'call_recover_read';
export const compressCallId = 'call_recover_fold';
export const foldRange = { startId: 'm00003', endId: 'm00005' };

export const canary = 'CANARY_ROTATION_7F3A: the synthetic vault key rotation finished at 04:12 UTC.';
// The body marker exists only inside the folded tool result, so a test can tell
// "the original is gone" from "the caller's question is preserved": the
// question itself speaks about the ledger export and must survive every round.
export const bodyMarker = 'SYNTHETIC_LEDGER_ROWS_BEGIN';
// Absent from the fixture on purpose: a negative search must be answered as a
// distinct "no match", not as a silent empty success. Every word here must be
// absent from both the summary and the originals, since the scorer is term-OR.
export const absentQuery = 'quarantine tarantula';

// The kernel refuses a range whose compressible content is under 5000
// characters, and one read result must stay under the 8192-byte tail budget.
// 92 rows of 67 ASCII characters plus the sentinel lines clear the first bound
// while the JSON-escaped body stays well under the second. The CRLF and the
// astral/CJK tail prove the exact path keeps bytes.
const rows = Array.from({ length: 92 }, (_, index) => `row ${String(index).padStart(3, '0')}: synthetic ledger entry, no fact in this line`).join('\r\n');
export const toolBody = `${bodyMarker}\r\n${rows}\r\n${canary}\r\n決着: 台帳の確認は完了しました 🧪\r\n`;

// A caller-owned tool the fixture declares on every turn, so the tool block is
// observed as a stable list rather than a list that grows when a fold appears.
export const clientTool = { type: 'function', function: { name: 'lookup_ledger', description: 'Synthetic ledger lookup', parameters: { type: 'object', properties: { table: { type: 'string' } } } } };

export function history() {
	return [
		{ role: 'user', content: prompt },
		{ role: 'assistant', content: 'Opening the synthetic ledger fixture for the release report.', tool_calls: [{ id: lookupCallId, type: 'function', function: { name: 'lookup_ledger', arguments: JSON.stringify({ table: 'synthetic-ledger' }) } }] },
		{ role: 'tool', tool_call_id: lookupCallId, content: toolBody },
		{ role: 'assistant', content: 'The ledger fixture was read; the transferred detail stays in the record.' },
		...Array.from({ length: 10 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: `Pad ${index}: ` + 'background detail. '.repeat(320) })),
		{ role: 'user', content: question },
	];
}

// Every private reply arrives as a native Chat tool result, so the probe reads
// the pair by call id instead of looking for a pseudo user message.
export function toolResult(body, id) {
	const messages = Array.isArray(body?.messages) ? body.messages : [];
	return messages.find(message => message?.role === 'tool' && message.tool_call_id === id);
}

function read(body, id) {
	const reply = toolResult(body, id);
	if (!reply) return null;
	try { return JSON.parse(reply.content); } catch { return { invalid: true }; }
}

const call = (id, name, args) => ({ id, name, arguments: args });

// The probe answers only from bytes it actually read back, and it records every
// private reply so the test asserts the contract from the provider's side
// rather than from the plugin's own report.
export function createProbe() {
	const seen = { compress: 0, search: null, miss: null, read: null, blockId: null, canaryCounts: [] };
	return {
		seen,
		next(body) {
			const text = JSON.stringify(body?.messages ?? []);
			if (!text.includes(prompt)) return null;
			seen.canaryCounts.push(text.split(canary).length - 1);
			const detail = read(body, readCallId);
			if (detail) {
				seen.read = detail;
				const entries = Array.isArray(detail.entries) ? detail.entries : [];
				const exact = detail.status === 'exact' && entries.some(entry => entry?.text === toolBody && entry.complete === undefined);
				return { kind: 'answer', content: exact ? 'RECOVERED: exact-ledger-match' : 'RECOVERED: missing-fact' };
			}
			const miss = read(body, missCallId);
			if (miss) {
				seen.miss = miss;
				if (miss.status !== 'no_match' || (miss.matches ?? []).length) return { kind: 'answer', content: 'MISS: unexpected-status' };
				return call(readCallId, 'decompress', { blockId: seen.blockId, full: true });
			}
			const found = read(body, searchCallId);
			if (found) {
				seen.search = found;
				const row = Array.isArray(found.matches) ? found.matches[0] : undefined;
				if (found.status !== 'matches' || !row) return { kind: 'answer', content: 'RECOVERED: missing-match' };
				seen.blockId = row.blockId;
				return call(missCallId, 'search_context', { query: absentQuery });
			}
			if (text.includes(summary)) return call(searchCallId, 'search_context', { query, planAware: true });
			seen.compress++;
			return call(compressCallId, 'compress', { content: [{ startId: foldRange.startId, endId: foldRange.endId, summary }] });
		},
	};
}

// A caller that never folded anything may still name a block it guessed.
export function createCrossScopeProbe() {
	const seen = { read: null, canaryCounts: [] };
	return {
		seen,
		next(body) {
			const text = JSON.stringify(body?.messages ?? []);
			if (!text.includes(prompt)) return null;
			seen.canaryCounts.push(text.split(canary).length - 1);
			const detail = read(body, readCallId);
			if (detail) {
				seen.read = detail;
				return { kind: 'answer', content: 'CROSS_SCOPE: done' };
			}
			return call(readCallId, 'decompress', { blockId: 'b1', full: true });
		},
	};
}

// A block whose original cannot fit one 8192-byte read still returns a
// structured prefix with its flags intact, never a silently sliced answer.
export function oversizedHistory() {
	const huge = `${bodyMarker}\r\n` + Array.from({ length: 260 }, (_, index) => `row ${String(index).padStart(3, '0')}: ${canary}`).join('\r\n');
	return {
		huge,
		messages: [
			{ role: 'user', content: prompt },
			{ role: 'assistant', content: 'Opening the oversized synthetic ledger fixture.', tool_calls: [{ id: lookupCallId, type: 'function', function: { name: 'lookup_ledger', arguments: JSON.stringify({ table: 'oversized' }) } }] },
			{ role: 'tool', tool_call_id: lookupCallId, content: huge },
			{ role: 'assistant', content: 'The oversized fixture was read.' },
			...Array.from({ length: 10 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: `Pad ${index}: ` + 'background detail. '.repeat(320) })),
			{ role: 'user', content: question },
		],
	};
}

export function createOversizedProbe() {
	const seen = { compress: 0, read: null, blockId: null };
	return {
		seen,
		next(body) {
			const detail = read(body, readCallId);
			if (detail) {
				seen.read = detail;
				return { kind: 'answer', content: detail.status === 'partial' && detail.truncated === true ? 'OVERSIZED: partial' : 'OVERSIZED: unexpected' };
			}
			const found = read(body, searchCallId);
			if (found) {
				seen.blockId = found.matches?.[0]?.blockId ?? 'b1';
				return call(readCallId, 'decompress', { blockId: seen.blockId, full: true });
			}
			if (JSON.stringify(body?.messages ?? []).includes(summary)) return call(searchCallId, 'search_context', { query });
			seen.compress++;
			return call(compressCallId, 'compress', { content: [{ startId: foldRange.startId, endId: foldRange.endId, summary }] });
		},
	};
}

// A key the tool does not serve is refused by name, before any read runs, and
// the refusal never repeats the value the caller passed.
export function createUnsupportedArgProbe() {
	const seen = { read: null, raised: 0 };
	return {
		seen,
		next(body) {
			const detail = read(body, readCallId);
			if (detail) {
				seen.read = detail;
				return { kind: 'answer', content: 'UNSUPPORTED: done' };
			}
			seen.raised++;
			return call(readCallId, 'decompress', { blockId: 'b1', toFile: 'C:/synthetic/secret.txt' });
		},
	};
}

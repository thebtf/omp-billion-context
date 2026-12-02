import { registerSearchAlgorithm, searchBlocks } from 'acp-kernel';

const algorithm = 'bili-private-replay-literal';
const maxDocuments = 2048;
const maxChars = 2 * 1024 * 1024;

// The kernel's built-in substring scorer memoizes whole input strings in a
// process-wide cache. Only this stateless scorer is shared across CPA callers.
registerSearchAlgorithm({
	name: algorithm, description: 'Literal search of the current verified replay', score(docs, query) {
		const terms = [...new Set(query.toLowerCase().trim().split(/\s+/u))];
		return docs.map(doc => {
			const text = doc.text.toLowerCase();
			let score = 0;
			for (const term of terms) {
				let from = 0;
				for (let count = 0; count < 64; count++) {
					const hit = text.indexOf(term, from);
					if (hit < 0) break;
					score++; from = hit + term.length;
				}
			}
			return { ref: doc.ref, score };
		});
	}
});

function safeEnd(text, end) {
	if (end > 0 && end < text.length && text.charCodeAt(end) >= 0xdc00 && text.charCodeAt(end) <= 0xdfff) return end - 1;
	return end;
}

const planTools = new Set(['todowrite', 'todo_list', 'update_plan', 'taskcreate', 'taskupdate']);
const stopwords = new Set('the and for with this that from have has had was were are will would should could can may into onto over under about after before between each all any some not but then than when while where which who what how why because being done todo todos task tasks status pending in progress in_progress completed cancelled update updates step steps item items list plan'.split(' '));
const termsOf = text => text.toLowerCase().match(/\p{Script=Han}|[\p{L}\p{N}]{3,}/gu) ?? [];

function planTerms(messages) {
	const latest = new Map();
	for (const m of messages.slice(-40)) {
		if (typeof m.text !== 'string' || !m.text) continue;
		if (m.role === 'user' && m.contentType === 'text') latest.set('user', m.text);
		if (m.role === 'assistant' && m.contentType === 'tool-call' && planTools.has(m.toolName?.toLowerCase())) latest.set(m.toolName.toLowerCase(), m.text);
	}
	const weights = new Map();
	for (const [kind, text] of latest) {
		for (const term of termsOf(text.slice(0, 4000))) {
			if (!stopwords.has(term)) weights.set(term, (weights.get(term) ?? 0) + (kind === 'user' ? 1 : 2));
		}
	}
	return weights;
}

function prioritizeSummaries(hits, docs, limit, terms) {
	const summaries = hits.filter(h => h.kind === 'block');
	const slots = hits.slice(0, limit).filter(hit => hit.kind === 'block').length;
	if (!terms.size || !slots || slots === summaries.length) return hits;
	const score = h => termsOf(docs[Number(h.ref)].text).reduce((n, term) => n + (terms.get(term) ?? 0), 0);
	const ranked = summaries.map(hit => ({ hit, score: score(hit) })).sort((a, b) => b.score - a.score);
	let next = 0;
	return hits.map(hit => hit.kind === 'block' ? ranked[next++].hit : hit);
}

export function searchReplay(documents, query, limit = 5, complete = true, planMessages) {
	if (typeof query !== 'string' || !query.trim() || query.length > 256 || !Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw new RangeError('Invalid context search');
	const docs = [], sources = [];
	let remaining = maxChars, visited = 0;
	for (const item of documents) {
		if (visited++ >= maxDocuments || remaining <= 0) { complete = false; break; }
		if (!item || typeof item.text !== 'string' || !item.blockId || !item.ref || !['original', 'summary'].includes(item.source)) { complete = false; continue; }
		const end = safeEnd(item.text, Math.min(item.text.length, remaining));
		const text = item.text.slice(0, end);
		if (end < item.text.length) complete = false;
		remaining -= end;
		docs.push({ kind: item.source === 'summary' ? 'block' : 'message', ref: String(sources.length), text, title: '', blockId: item.blockId, role: item.role });
		sources.push(item);
	}
	const terms = planMessages ? planTerms(planMessages) : null;
	const lexical = searchBlocks(docs, query, { algorithm, limit: terms?.size ? docs.length : limit + 1, previewLength: 160 });
	const hits = terms?.size ? prioritizeSummaries(lexical, docs, limit, terms) : lexical;
	const matches = hits.slice(0, limit).map(hit => {
		const { blockId, ref, source } = sources[Number(hit.ref)];
		return { blockId, ref, source, snippet: hit.preview };
	});
	const status = !complete ? (docs.length ? 'partial' : 'unavailable') : matches.length ? 'matches' : 'no_match';
	return { status, matches, ...(!complete || hits.length > limit ? { truncated: true } : {}) };
}

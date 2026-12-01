// Judges docs/CAPABILITIES.md against the pinned inventory.
//
// The inventory in test/fixtures/capabilities/inventory.json is derived from the pinned
// sources by scripts/capabilities-inventory.mjs. It is the independent side: the table is
// read as data and compared against it, never the other way round. A row deleted from the
// table leaves a family nobody covers and fails; a row invented in the table names a
// family the sources do not declare and fails.
//
// Run: node --test test/standalone-capabilities.mjs
// No network, no CPA binary, no plugin library.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import './standalone-modes.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const matrixPath = process.env.BILI_CAPABILITIES_MATRIX
	? resolve(process.env.BILI_CAPABILITIES_MATRIX)
	: join(root, 'docs/CAPABILITIES.md');
const fixturePath = join(root, 'test/fixtures/capabilities/inventory.json');

const STATUSES = new Set(['matched', 'not-implemented', 'not-verified', 'no-public-api', 'outside-plugin-role']);
const OPEN_STATUSES = new Set(['not-implemented', 'not-verified']);
const PLACEHOLDER = /(^|\|)\s*(прочее|позже|etc\.?|TBD|todo|\?+)\s*(\||$)/i;

// Families a routing row may name. `abi` is the only inventory family that is not a
// route: it is accounted for by the ABI section instead.
const ROUTE_FAMILIES = new Set([
	'chat', 'dialog', 'compact', 'count-tokens', 'gemini-generate', 'gemini-stream', 'gemini-count',
	'upgrade', 'private-lane', 'tunnel', 'connect', 'plugin-wire', 'plugin-admission',
	'plugin-capability', 'plugin-management', 'raw-chat-suffix', 'zed-envelope', 'commandcode-envelope', 'declared-endpoint',
	'cpa-chat', 'cpa-anthropic', 'cpa-responses', 'cpa-responses-upgrade', 'cpa-compact',
	'cpa-count-tokens', 'cpa-completions', 'cpa-gemini', 'cpa-gemini-interactions', 'cpa-decisions',
	'cpa-codex-responses', 'cpa-media', 'cpa-models', 'cpa-realtime', 'cpa-host-ui', 'cpa-tunnel',
]);

// The families that must never be silently dropped. A Gemini or upgrade or compact row
// going missing is the exact failure this card exists to prevent.
const MANDATORY = ['gemini-generate', 'gemini-stream', 'gemini-count', 'count-tokens', 'compact', 'upgrade', 'dialog', 'chat'];

const cells = line => line.split('|').slice(1, -1).map(cell => cell.trim());

function parseMatrix(text) {
	const rows = [];
	let section = '';
	for (const line of text.split('\n')) {
		if (line.startsWith('## ')) section = line.slice(3).trim();
		if (!line.startsWith('|')) continue;
		const parts = cells(line);
		if (section !== 'Routes') continue;
		if (parts.every(part => /^:?-{2,}:?$/.test(part))) continue;
		if (parts[0] === '#') continue;
		rows.push({ section, parts, raw: line });
	}
	const routes = [];
	for (const row of rows) {
		if (row.section !== 'Routes') continue;
		const [index, mode, family, wire, upstream, plugin, cpa, status, owner, evidence] = row.parts;

		routes.push({
			index,
			mode,
			families: [...(family ?? '').matchAll(/`([^`]+)`/g)].map(match => match[1]),
			wire,
			upstream,
			plugin,
			cpa,
			status,
			owner,
			evidence,
			raw: row.raw,
		});
	}
	return { routes, rows };
}

const LOCATOR = /^((?:upstream|cpa-814|cpa-8111)\/)?([\w./-]+\.(?:ts|go)):(\d+)$/;

function locatorsOf(cell) {
	if (!cell || /^n\/a(?:\s|$)/.test(cell)) return [];
	return [...cell.matchAll(/`([^`]+)`/g)]
		.flatMap(match => match[1].split(','))
		.map(part => part.trim());
}

function checkMatrix(text, inventory) {
	const { routes } = parseMatrix(text);
	const problems = [];
	const declared = new Map();
	for (const entry of inventory.declarations) {
		if (!declared.has(entry.family)) declared.set(entry.family, []);
		declared.get(entry.family).push(entry);
	}
	const declaredLocators = new Map();
	for (const entry of inventory.declarations) {
		let key = entry.source === 'upstream' ? `upstream/${entry.locator}` : entry.locator;
		const cpa = entry.source.match(/^cpa-(?:route|abi)-(cpa-\d+)$/);
		if (cpa) key = `${cpa[1]}/${entry.locator}`;
		if (entry.source === 'upstream-mode' || entry.source === 'upstream-export') continue;
		if (!declaredLocators.has(key)) declaredLocators.set(key, new Set());
		declaredLocators.get(key).add(entry.family);
	}

	if (routes.length === 0) problems.push('the matrix has no route rows');

	const covered = new Set();
	for (const route of routes) {
		if (!route.mode || !route.wire || !route.owner || !route.evidence) problems.push(`row ${route.index}: incomplete route row`);
		for (const [column, cell, domain] of [['Standalone', route.upstream, /^upstream\//], ['Plugin', route.plugin, /^(?!upstream\/|cpa-)/], ['CPA', route.cpa, /^cpa-(814|8111)\//]]) {
			if (/^n\/a(?:\s|$)/.test(cell ?? '')) continue;
			const locators = locatorsOf(cell);
			if (!locators.length || locators.some(key => !LOCATOR.test(key) || !domain.test(key))) problems.push(`row ${route.index}: missing or incorrect ${column} locator`);
		}
		if (!STATUSES.has(route.status)) problems.push(`row ${route.index} "${route.mode}": unknown status ${route.status}`);
		if (route.families.length === 0) problems.push(`row ${route.index} "${route.mode}": names no family`);

		for (const family of route.families) {
			covered.add(family);
			if (!ROUTE_FAMILIES.has(family)) problems.push(`row ${route.index} "${route.mode}": family ${family} is not a routing family`);
			if (!declared.has(family)) problems.push(`row ${route.index} "${route.mode}": family ${family} is not declared by the pinned sources`);
		}

		const cited = [
			...locatorsOf(route.upstream),
			...locatorsOf(route.plugin),
			...locatorsOf(route.cpa),
		];
		for (const locator of cited) {
			if (!declaredLocators.has(locator)) {
				problems.push(`row ${route.index} "${route.mode}": locator ${locator} is not a pinned declaration`);
				continue;
			}
			// A line that exists is not enough: it must belong to a family this row names,
			// otherwise a row could cite any unrelated declaration and still pass.
			const families = declaredLocators.get(locator);
			if (![...families].some(family => route.families.includes(family))) {
				problems.push(`row ${route.index} "${route.mode}": locator ${locator} belongs to family ${[...families].join(', ')}, which the row does not name`);
			}
		}

		if (route.status === 'matched') problems.push(`row ${route.index}: matched without a receiver-receipt proving this entire route on the pinned versions`);
		if (OPEN_STATUSES.has(route.status) && !/^BILI-\d+$/.test(route.owner)) {
			problems.push(`row ${route.index} "${route.mode}": ${route.status} without an owning card`);
		}
		if (route.status === 'outside-plugin-role' && route.evidence.trim() === '') {
			problems.push(`row ${route.index} "${route.mode}": outside-plugin-role without a reason`);
		}
	}

	for (const entry of inventory.declarations.filter(d => d.source === 'upstream' && d.wire)) {
		if (!routes.some(row => row.families.includes(entry.family) && row.wire.includes(entry.wire) && locatorsOf(row.upstream).includes(`upstream/${entry.locator}`))) problems.push(`uncovered ingress selector ${entry.wire}`);
	}
	for (const family of MANDATORY) {
		if (!covered.has(family)) problems.push(`family ${family} is declared by the sources but no row covers it`);
	}
	for (const [family, entries] of declared) {
		if (family === 'abi' || entries.every(entry => entry.source === 'upstream-mode' || entry.source === 'upstream-export')) continue;
		if (!ROUTE_FAMILIES.has(family)) { problems.push(`unclassified source family ${family}`); continue; }
		if (!covered.has(family)) problems.push(`family ${family} (${entries[0].locator}) is declared by the sources but no row covers it`);
	}

	if (routes.some(row => PLACEHOLDER.test(row.raw))) problems.push('the matrix carries a placeholder row');

	return problems;
}

function checkAbi(text, inventory) {
	const problems = [];
	const declared = new Set(
		inventory.declarations
			.filter(entry => entry.family === 'abi')
			.map(entry => (entry.declaration.match(/"([^"]+)"/) ?? [])[1])
			.filter(Boolean),
	);
	const perVersion = { 'cpa-814': new Set(), 'cpa-8111': new Set() };
	for (const entry of inventory.declarations) {
		if (entry.family !== 'abi') continue;
		const label = entry.source.endsWith('cpa-814') ? 'cpa-814' : entry.source.endsWith('cpa-8111') ? 'cpa-8111' : null;
		const method = (entry.declaration.match(/"([^"]+)"/) ?? [])[1];
		if (label && method) perVersion[label].add(method);
	}
	const abiSection = text.split(/^## /m).find(section => section.startsWith('ABI operations'));
	if (!abiSection) return ['the matrix has no ABI section'];

	const named = new Set();
	for (const line of abiSection.split('\n')) {
		if (!line.startsWith('|') || line.startsWith('| Operation')) continue;
		const [operation, declaredCell, used] = cells(line);
		if (!operation || operation === '---' || !declaredCell) continue;
		for (const match of operation.matchAll(/`([^`]+)`/g)) {
			for (const name of match[1].split(',').map(part => part.trim())) {
				named.add(name);
				if (!declared.has(name)) {
					problems.push(`ABI table names ${name}, which the pinned ABI does not declare`);
					continue;
				}
				const in814 = perVersion['cpa-814'].has(name);
				const in8111 = perVersion['cpa-8111'].has(name);
				const expected = in814 && in8111 ? 'v8.1.4 + v8.1.11' : in814 ? 'v8.1.4 only' : 'v8.1.11 only';
				if (declaredCell !== expected) problems.push(`ABI row ${name}: expected ${expected}; found ${declaredCell}`);

			}
		}
	}

	const missing = [...declared].filter(method => !named.has(method));
	if (missing.length) problems.push(`ABI methods not accounted for: ${missing.sort().join(', ')}`);

	const counterRow = abiSection.split('\n').find(line => line.includes('`executor.count_tokens`'));
	if (!counterRow || !counterRow.includes('no')) problems.push('the ABI section does not record that executor.count_tokens is unused');

	return problems;
}

const inventory = JSON.parse(await readFile(fixturePath, 'utf8'));
const matrix = (await readFile(matrixPath, 'utf8')).replace(/\r\n?/g, '\n');

function validateSnapshot(inventory) {
	assert.ok(inventory.declarations.length > 100, 'inventory looks truncated');
	assert.match(inventory.pin.upstream.ref, /^[0-9a-f]{40}$/);
	assert.match(inventory.pin.plugin.ref, /^[0-9a-f]{40}$/);
	assert.match(inventory.pin.cpa.refs['cpa-814'], /^v8\.1\.\d+$/);
	assert.match(inventory.pin.cpa.refs['cpa-8111'], /^v8\.1\.\d+$/);
	assert.match(inventory.declarationsDigest, /^[0-9a-f]{64}$/);
	for (const side of ['upstream', 'plugin']) {
		const digests = Object.values(inventory.digest[side]);
		assert.ok(digests.length > 0, `no ${side} digests`);
		for (const digest of digests) assert.match(digest, /^[0-9a-f]{64}$/);
	}
	for (const label of Object.keys(inventory.pin.cpa.refs)) {
		const digests = Object.values(inventory.digest.cpa[label]);
		assert.ok(digests.length, `no ${label} digests`);
		for (const digest of digests) assert.match(digest, /^[0-9a-f]{64}$/);
	}
}

test('inventory snapshot has its source hashes', () => validateSnapshot(inventory));

test('the fixture is not hand-edited: its digest matches its declarations', async () => {
	const { digestOf, PIN } = await import('../scripts/capabilities-inventory.mjs');
	assert.equal(inventory.declarationsDigest, digestOf(inventory.declarations));
	assert.equal(inventory.pin.upstream.version, '0.1.218');
	assert.equal(inventory.pin.plugin.version, '0.6.4');
	assert.deepEqual(inventory.pin, PIN);
});

test('the fixture still matches the pinned sources, when they are on disk', async t => {
	const sources = process.env.BILI_CAPABILITIES_SOURCES
		? resolve(process.env.BILI_CAPABILITIES_SOURCES)
		: join(root, '.work/tmp/pinned');
	const probe = join(sources, 'upstream/src/server/handle.ts');
	try {
		await readFile(probe);
	} catch {
		if (process.env.BILI_CAPABILITIES_SOURCES) assert.fail('Explicit pinned-source directory lacks upstream/src/server/handle.ts');
		t.skip('pinned sources are not in this checkout; the committed fixture is the source of record');
		return;
	}
	const { derive } = await import('../scripts/capabilities-inventory.mjs');
	const derived = await derive({
		upstreamDir: join(sources, 'upstream'),
		cpaDirs: { 'cpa-814': join(sources, 'cpa-814'), 'cpa-8111': join(sources, 'cpa-8111') },
		pluginDir: join(sources, 'plugin'),
	});
	assert.deepEqual(derived.declarations, inventory.declarations);
	assert.deepEqual(derived.digest, inventory.digest);
});

test('matrix accounts for every declared family and locator', () => {
	assert.deepEqual(checkMatrix(matrix, inventory), []);
});

test('matrix ABI section accounts for every declared method', () => {
	assert.deepEqual(checkAbi(matrix, inventory), []);
});

test('mandatory families are all present in the shipped table', () => {
	const { routes } = parseMatrix(matrix);
	const covered = new Set(routes.flatMap(route => route.families));
	for (const family of MANDATORY) assert.ok(covered.has(family), `${family} missing from the table`);
});

// --- mutations: the same rules must reject a damaged copy ------------------------------

const dropRow = (text, predicate) => {
	const lines = text.split('\n');
	const index = lines.findIndex(line => line.startsWith('|') && predicate(cells(line)));
	assert.ok(index >= 0, 'mutation target row not found');
	return lines.filter((_, position) => position !== index).join('\n');
};

test('negative: one row cannot borrow the locator of another family', () => {
	const damaged = matrix.replace('`upstream/src/server.ts:431`', '`upstream/src/mitm.ts:129`');
	assert.notEqual(damaged, matrix, 'mutation did not apply');
	assert.ok(checkMatrix(damaged, inventory).some(problem => problem.includes('belongs to family')));
});

test('negative: deleting the Gemini generate row is rejected', () => {
	const damaged = dropRow(matrix, parts => parts[1]?.includes('generateContent'));
	const problems = checkMatrix(damaged, inventory);
	assert.ok(problems.some(problem => problem.includes('gemini-generate')), `expected a gemini-generate problem, got ${problems.join('; ')}`);
});

test('a canonical route does not cover a different standalone ingress using the same decoder', () => {
	for (const selector of ['/llm_raw_chat', '/completions', 'commandcode', 'modelEndpointPatterns']) {
		const damaged = dropRow(matrix, parts => Number(parts[0]) >= 24 && parts[3]?.includes(selector));
		assert.ok(checkMatrix(damaged, inventory).includes(`uncovered ingress selector ${selector}`));
	}
});

test('negative: deleting the streamGenerateContent row is rejected', () => {
	const damaged = dropRow(matrix, parts => parts[1]?.includes('streamGenerateContent'));
	assert.ok(checkMatrix(damaged, inventory).some(problem => problem.includes('gemini-stream')));
});

test('negative: deleting the count_tokens row is rejected', () => {
	const damaged = dropRow(matrix, parts => parts[1]?.includes('count_tokens'));
	assert.ok(checkMatrix(damaged, inventory).some(problem => problem.includes('count-tokens')));
});

test('negative: deleting the compact row is rejected', () => {
	const damaged = dropRow(matrix, parts => parts[1]?.includes('compact'));
	assert.ok(checkMatrix(damaged, inventory).some(problem => problem.includes('compact')));
});

test('negative: deleting the upgrade row is rejected', () => {
	const damaged = dropRow(matrix, parts => parts[1]?.includes('WebSocket upgrade'));
	assert.ok(checkMatrix(damaged, inventory).some(problem => problem.includes('upgrade')));
});

// Deleting every row that carries a family is the real removal test for chat: rows 2 and
// 12 share the same classifier line, so one of them alone is not the mode's only cover.
test('negative: deleting every row that serves chat is rejected', () => {
	const damaged = matrix
		.split('\n')
		.filter(line => !(line.startsWith('|') && line.includes('`chat`')))
		.join('\n');
	assert.notEqual(damaged, matrix, 'mutation did not apply');
	assert.ok(checkMatrix(damaged, inventory).some(problem => problem.includes('family chat')));
});

test('negative: a matched row without a receiver receipt is rejected', () => {
	const damaged = matrix.replace(/^(\| 1 \|[^\n]+?)\| not-verified \| BILI-045 \|[^\n]+/m, '$1| matched | — | only a local test |');
	assert.notEqual(damaged, matrix, 'mutation did not apply');
	assert.ok(checkMatrix(damaged, inventory).some(problem => problem.includes('matched without a receiver-receipt')));
});

test('negative: an open row without an owning card is rejected', () => {
	const damaged = matrix.replace('| not-implemented | BILI-046 |', '| not-implemented | — |');
	assert.notEqual(damaged, matrix, 'mutation did not apply');
	assert.ok(checkMatrix(damaged, inventory).some(problem => problem.includes('without an owning card')));
});

test('negative: an invented family is rejected', () => {
	const damaged = matrix.replace('`gemini-count`, `cpa-gemini`', '`gemini-count`, `gemini-invented`');
	assert.notEqual(damaged, matrix, 'mutation did not apply');
	assert.ok(checkMatrix(damaged, inventory).some(problem => problem.includes('gemini-invented')));
});

test('negative: a locator that is not a pinned declaration is rejected', () => {
	const damaged = matrix.replace('`upstream/src/server.ts:431`', '`upstream/src/server.ts:9001`');
	assert.notEqual(damaged, matrix, 'mutation did not apply');
	assert.ok(checkMatrix(damaged, inventory).some(problem => problem.includes('is not a pinned declaration')));
});

test('negative: a sixth status is rejected', () => {
	const damaged = matrix.replace('| not-verified | BILI-045 |', '| probably-fine | BILI-045 |');
	assert.notEqual(damaged, matrix, 'mutation did not apply');
	assert.ok(checkMatrix(damaged, inventory).some(problem => problem.includes('unknown status')));
});

test('negative: a placeholder row is rejected', () => {
	const damaged = matrix.replace(
		'| 23 | CONNECT / MITM |',
		'| 23 | прочее | `connect` | n/a | n/a | n/a | outside-plugin-role | — | placeholder |\n| 24 | CONNECT / MITM |',
	);
	assert.notEqual(damaged, matrix, 'mutation did not apply');
	assert.ok(checkMatrix(damaged, inventory).some(problem => problem.includes('placeholder')));
});

test('negative: dropping an ABI method is rejected', () => {
	const damaged = matrix.replace('`executor.count_tokens` | v8.1.4 + v8.1.11 |', '`executor.count_tokens_removed` | v8.1.4 + v8.1.11 |');
	assert.notEqual(damaged, matrix, 'mutation did not apply');
	const problems = checkAbi(damaged, inventory);
	assert.ok(problems.some(problem => problem.includes('count_tokens_removed')));
	assert.ok(problems.some(problem => problem.includes('not accounted for')));
});

test('negative: attributing an 8.1.11-only method to 8.1.4 is rejected', () => {
	const damaged = matrix.replace('`host.context.wait`, `host.context.done` | v8.1.11 only |', '`host.context.wait`, `host.context.done` | v8.1.4 + v8.1.11 |');
	assert.notEqual(damaged, matrix, 'mutation did not apply');
	assert.ok(checkAbi(damaged, inventory).some(problem => problem.includes('expected v8.1.11 only')));
});

test('negative: attributing a shared method to 8.1.11 only is rejected', () => {
	const damaged = matrix.replace('`executor.count_tokens` | v8.1.4 + v8.1.11 |', '`executor.count_tokens` | v8.1.11 only |');
	assert.notEqual(damaged, matrix, 'mutation did not apply');
	assert.ok(checkAbi(damaged, inventory).some(problem => problem.includes('expected v8.1.4 + v8.1.11')));
});

test('negative: a fixture with no pinned digests is rejected', () => {
	const damaged = { ...inventory, digest: { ...inventory.digest, upstream: {} } };
	assert.throws(() => validateSnapshot(damaged), /no upstream digests/);
});


test('blank status, mistyped locator and swapped provenance cannot borrow validity from an adjacent Chat row', () => {
	const chat = matrix.split('\n').find(line => line.startsWith('| 2 |'));
	for (const [replacement, problem] of [[chat.replace('not-verified', ''), 'unknown status'], [chat.replace('upstream/src', 'upsteam/src'), 'incorrect Standalone'], [chat.replace('upstream/src/server/handle.ts:554', 'route_reason.go:348'), 'incorrect Standalone']]) {
		assert.ok(checkMatrix(matrix.replace(chat, replacement), inventory).some(value => value.includes(problem)));
	}
});

test('a link or partial Chat record cannot attest whole-route parity', () => {
	const line = matrix.split('\n').find(s => s.startsWith('| 1 |'));
	for (const link of ['./COMPRESSION-MODES.md', '../test/fixtures/capabilities/chat-example.json']) {
		const changed = line.replace(/\| not-verified .+$/, `| matched | — | receiver-receipt: [evidence](${link}) |`);
		assert.notEqual(changed, line, 'the mutation must actually change the claimed status');
		assert.ok(checkMatrix(matrix.replace(line, changed), inventory).some(p => p.includes('matched without')));
	}
});

test('a one-version ABI claim cannot use an unrecognized version label', () => {
	assert.ok(checkAbi(matrix.replace('v8.1.11 only | no — optional', 'v8.1.4 | no — optional'), inventory).some(p => p.includes('expected v8.1.11 only')));
});

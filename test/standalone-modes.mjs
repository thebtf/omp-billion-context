// Judges docs/COMPRESSION-MODES.md against the pinned inventory.
//
// The inventory in test/fixtures/capabilities/inventory.json is derived from the pinned
// standalone source by scripts/capabilities-inventory.mjs. It is the independent side: the
// table is read as data and compared against it, never the other way round. A row deleted
// from the table leaves a mode nobody covers and fails; a row invented in the table names a
// mode the source does not declare and fails. A default claimed in the table must be the
// default the fixture pins, with the line that states it.
//
// Run: node --test test/standalone-modes.mjs
// No network, no CPA binary, no plugin library.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const docPath = process.env.BILI_MODES_DOC ? resolve(process.env.BILI_MODES_DOC) : join(root, 'docs/COMPRESSION-MODES.md');
const fixturePath = join(root, 'test/fixtures/capabilities/inventory.json');

const STATUSES = new Set(['matched', 'not-implemented', 'not-verified', 'no-public-api', 'outside-plugin-role']);
const OPEN_STATUSES = new Set(['not-implemented', 'not-verified']);
const DEFAULTS = new Set(['on', 'off', 'not stated']);

const cells = line => line.split('|').slice(1, -1).map(cell => cell.trim());
const code = cell => [...cell.matchAll(/`([^`]+)`/g)].map(match => match[1]);

function section(text, name) {
	const parts = text.split(/^## /m);
	const found = parts.find(part => part.startsWith(name));
	if (!found) return null;
	return found.slice(name.length);
}

function parseModes(text) {
	const body = section(text, 'Modes');
	if (body === null) return null;
	const rows = [];
	for (const line of body.split('\n')) {
		if (!line.startsWith('|')) continue;
		const parts = cells(line);
		if (parts.length < 6) continue;
		if (parts.every(part => /^:?-{2,}:?$/.test(part))) continue;
		if (parts[0] === 'Mode') continue;
		const [modeCell, switchCell, defaultCell, plugin, status, owner] = parts;
		const [mode] = code(modeCell);
		if (!mode) continue;
		rows.push({ mode, modeCell, switch: code(switchCell)[0] ?? null, default: defaultCell.replace(/\*/g, '').trim(), plugin, status, owner, raw: line });
	}
	return rows;
}

function parseExports(text) {
	const body = section(text, 'Package export boundary');
	if (body === null) return null;
	const rows = [];
	for (const line of body.split('\n')) {
		if (!line.startsWith('|')) continue;
		const parts = cells(line);
		if (parts.length < 3) continue;
		if (parts.every(part => /^:?-{2,}:?$/.test(part))) continue;
		if (parts[0] === 'Export') continue;
		const names = code(parts[0]);
		for (const name of names) rows.push({ name, target: code(parts[1])[0], raw: line });
	}
	return rows;
}

function indexOf(inventory) {
	const modes = new Map();
	const exports = new Map();
	for (const entry of inventory.declarations) {
		if (entry.source === 'upstream-mode') modes.set(entry.mode, entry);
		if (entry.source === 'upstream-export') exports.set(entry.export, entry);
	}
	return { modes, exports };
}

function checkModes(text, inventory) {
	const rows = parseModes(text);
	if (rows === null) return ['the document has no Modes section'];
	const { modes } = indexOf(inventory);
	const problems = [];
	if (rows.length === 0) problems.push('the Modes table has no rows');

	const covered = new Set();
	for (const row of rows) {
		if (!STATUSES.has(row.status)) problems.push(`mode ${row.mode}: unknown status ${row.status}`);
		const declared = modes.get(row.mode);
		if (!declared) {
			problems.push(`mode ${row.mode}: the pinned source does not declare this mode`);
			continue;
		}
		if (covered.has(row.mode)) problems.push(`mode ${row.mode}: covered by more than one row`);
		covered.add(row.mode);

		if ((row.switch ?? null) !== (declared.switch ?? null)) {
			problems.push(`mode ${row.mode}: switch ${row.switch ?? '—'} but the source registers ${declared.switch ?? 'no switch'}`);
		}

		const expectedDefault = declared.default === 'unspecified' ? 'not stated' : declared.default;
		if (row.default !== expectedDefault) {
			problems.push(`mode ${row.mode}: default "${row.default}" but the pinned source states "${expectedDefault}"`);
		}
		// A default is a claim about a specific line. Without that line the row may not
		// claim one, so a mode added without evidence keeps the honest "not stated".
		if (expectedDefault !== 'not stated' && !declared.defaultEvidence) {
			problems.push(`mode ${row.mode}: default ${expectedDefault} has no pinned line behind it`);
		}

		if (OPEN_STATUSES.has(row.status) && !/^BILI-\d+$/.test(row.owner)) {
			problems.push(`mode ${row.mode}: ${row.status} without an owning card`);
		}
		if (row.status === 'outside-plugin-role' && row.plugin.trim() === '') {
			problems.push(`mode ${row.mode}: outside-plugin-role without a reason`);
		}
		if (row.status === 'matched') {
			problems.push(`mode ${row.mode}: matched without a receiver-receipt`);
		}
	}

	for (const mode of modes.keys()) {
		if (!covered.has(mode)) problems.push(`mode ${mode} is declared by the pinned source but no row covers it`);
	}
	return problems;
}

function checkExports(text, inventory) {
	const rows = parseExports(text);
	if (rows === null) return ['the document has no package export section'];
	const { exports } = indexOf(inventory);
	const problems = [];
	const named = new Set(rows.map(row => row.name));
	for (const row of rows) {
		const expected = exports.get(row.name)?.target?.replace(/^\.\//, '');
		if (expected && row.target !== expected) problems.push(`export ${row.name}: expected target ${expected}; found ${row.target}`);
	}
	for (const name of exports.keys()) {
		if (!named.has(name)) problems.push(`package export ${name} is declared by the pinned package but the table omits it`);
	}
	for (const name of named) {
		if (!exports.has(name)) problems.push(`package export ${name} is in the table but the pinned package does not declare it`);
	}
	return problems;
}

// A locator in the document must be one of the lines that makes its mode real. A real
// line belonging to a different mode is not enough — that is how a row borrows evidence.
function checkLocators(text, inventory) {
	const rows = parseModes(text);
	if (rows === null) return ['the document has no Modes section'];
	const { modes } = indexOf(inventory);
	const problems = [];
	const locator = /^src\/[\w./-]+\.(?:ts|json):(\d+)$/;
	for (const row of rows) {
		const declared = modes.get(row.mode);
		if (!declared) continue;
		for (const cited of code(row.modeCell).filter(part => locator.test(part))) {
			const found = inventory.declarations.find(entry => entry.locator === cited);
			const allowed = new Set([declared.locator, declared.defaultEvidence, ...(declared.anchors ?? [])]);
			if (!allowed.has(cited)) {
				problems.push(
					found
						? `mode ${row.mode}: locator ${cited} belongs to ${found.mode ?? found.family}, not to this mode`
						: `mode ${row.mode}: locator ${cited} is not a pinned declaration`,
				);
			}
		}
	}
	return problems;
}

const inventory = JSON.parse(await readFile(fixturePath, 'utf8'));
const doc = (await readFile(docPath, 'utf8')).replace(/\r\n?/g, '\n');

test('the fixture declares the compression modes and the package exports', () => {
	const modes = inventory.declarations.filter(entry => entry.source === 'upstream-mode');
	const exports_ = inventory.declarations.filter(entry => entry.source === 'upstream-export');
	assert.ok(modes.length >= 20, `only ${modes.length} modes declared`);
	assert.equal(exports_.length, 9, 'the published package has nine entry points');
	for (const entry of modes) {
		assert.equal(entry.family, 'compression-mode');
		assert.ok(entry.mode, 'a mode declaration must name its mode');
		assert.ok(entry.default === 'on' || entry.default === 'off' || entry.default === 'unspecified', `mode ${entry.mode} has no valid default`);
		if (entry.default !== 'unspecified') assert.match(entry.defaultEvidence ?? '', /^src\/[\w./-]+\.ts:\d+$/, `mode ${entry.mode} claims a default with no locator`);
	}
	for (const entry of exports_) {
		assert.equal(entry.family, 'package-export');
		assert.ok(entry.export, 'a package export declaration must name the entry point');
	}
});

test('the table accounts for every declared mode and export', () => {
	assert.deepEqual(checkModes(doc, inventory), []);
	assert.deepEqual(checkExports(doc, inventory), []);
	assert.deepEqual(checkLocators(doc, inventory), []);
});

test('source digests ignore checkout line endings without ignoring content changes', async () => {
	const { sourceDigest } = await import('../scripts/capabilities-inventory.mjs');
	const snippet = 'package main\nconst x = 3\n';
	assert.equal(sourceDigest(snippet.replaceAll('\n', '\r\n')), createHash('sha256').update(snippet).digest('hex'));
	assert.notEqual(sourceDigest(snippet), sourceDigest(snippet.replace('3', '4')));
});

// --- mutations: the same rules must reject a damaged copy ------------------------------

const dropRow = (text, predicate) => {
	const lines = text.split('\n');
	const index = lines.findIndex(line => line.startsWith('|') && predicate(cells(line)));
	assert.ok(index >= 0, 'mutation target row not found');
	return lines.filter((_, position) => position !== index).join('\n');
};

test('negative: deleting the separate-summarizer row is rejected', () => {
	const damaged = dropRow(doc, parts => parts[0]?.startsWith('`separate-summarizer`'));
	assert.ok(checkModes(damaged, inventory).some(problem => problem.includes('separate-summarizer')));
});

test('negative: deleting the inline-fold row is rejected', () => {
	const damaged = dropRow(doc, parts => parts[0]?.startsWith('`inline-fold`'));
	assert.ok(checkModes(damaged, inventory).some(problem => problem.includes('inline-fold')));
});

test('negative: deleting the overflow-recover row is rejected', () => {
	const damaged = dropRow(doc, parts => parts[0]?.startsWith('`overflow-recover`'));
	assert.ok(checkModes(damaged, inventory).some(problem => problem.includes('overflow-recover')));
});

test('negative: deleting the handoff rows is rejected', () => {
	const damaged = doc.split('\n').filter(line => !(line.startsWith('|') && line.includes('`handoff-'))).join('\n');
	assert.notEqual(damaged, doc, 'mutation did not apply');
	const problems = checkModes(damaged, inventory);
	assert.ok(problems.some(problem => problem.includes('handoff-reply')));
	assert.ok(problems.some(problem => problem.includes('handoff-export')));
});

test('negative: deleting the image-restore row is rejected', () => {
	const damaged = dropRow(doc, parts => parts[0]?.startsWith('`image-restore`'));
	assert.ok(checkModes(damaged, inventory).some(problem => problem.includes('image-restore')));
});

test('negative: deleting the closed-reasoning row is rejected', () => {
	const damaged = dropRow(doc, parts => parts[0]?.startsWith('`closed-turn-reasoning-drop`'));
	assert.ok(checkModes(damaged, inventory).some(problem => problem.includes('closed-turn-reasoning-drop')));
});

test('negative: deleting the emergency-truncate row is rejected', () => {
	const damaged = dropRow(doc, parts => parts[0]?.startsWith('`emergency-truncate`'));
	assert.ok(checkModes(damaged, inventory).some(problem => problem.includes('emergency-truncate')));
});

test('negative: an invented mode is rejected', () => {
	const damaged = doc.replace('| `ccr-store` —', '| `ccr-invented` —');
	assert.notEqual(damaged, doc, 'mutation did not apply');
	assert.ok(checkModes(damaged, inventory).some(problem => problem.includes('does not declare this mode')));
});

test('negative: a flipped default is rejected', () => {
	const damaged = doc.replace(
		'| `closed-turn-reasoning-drop` — drop oversized closed reasoning | `compress.reasoning.drop` | **on** |',
		'| `closed-turn-reasoning-drop` — drop oversized closed reasoning | `compress.reasoning.drop` | off |',
	);
	assert.notEqual(damaged, doc, 'mutation did not apply');
	assert.ok(checkModes(damaged, inventory).some(problem => problem.includes('default')));
});

test('negative: claiming a default for a mode the source leaves unstated is rejected', () => {
	const damaged = doc.replace('| `image-restore` — original image retrieval | — | not stated |', '| `image-restore` — original image retrieval | — | on |');
	assert.notEqual(damaged, doc, 'mutation did not apply');
	assert.ok(checkModes(damaged, inventory).some(problem => problem.includes('image-restore')));
});

test('negative: a wrong switch name is rejected', () => {
	const damaged = doc.replace('| `compress.outputSteering` |', '| `compress.steering` |');
	assert.notEqual(damaged, doc, 'mutation did not apply');
	assert.ok(checkModes(damaged, inventory).some(problem => problem.includes('switch')));
});

test('negative: a mode declared without a switch cannot claim one', () => {
	const damaged = doc.replace('| `overflow-recover` — fold after a real rejection | — |', '| `overflow-recover` — fold after a real rejection | `compress.overflow` |');
	assert.notEqual(damaged, doc, 'mutation did not apply');
	assert.ok(checkModes(damaged, inventory).some(problem => problem.includes('overflow-recover')));
});

test('negative: an open row without an owning card is rejected', () => {
	const damaged = doc.replace('| not-implemented | BILI-038 |', '| not-implemented | — |');
	assert.notEqual(damaged, doc, 'mutation did not apply');
	assert.ok(checkModes(damaged, inventory).some(problem => problem.includes('without an owning card')));
});

test('negative: a matched row without a receiver receipt is rejected', () => {
	const damaged = doc.replace('| not-verified | BILI-045 |', '| matched | — |');
	assert.notEqual(damaged, doc, 'mutation did not apply');
	assert.ok(checkModes(damaged, inventory).some(problem => problem.includes('matched without a receiver-receipt')));
});

test('negative: an outside-plugin-role row without a reason is rejected', () => {
	const damaged = doc.replace(
		'| `self-restart` — restart after an update | `autoRestartOnUpdate` | off | CPA owns the process; the plugin never restarts itself | outside-plugin-role | — |',
		'| `self-restart` — restart after an update | `autoRestartOnUpdate` | off | | outside-plugin-role | — |',
	);
	assert.notEqual(damaged, doc, 'mutation did not apply');
	assert.ok(checkModes(damaged, inventory).some(problem => problem.includes('outside-plugin-role without a reason')));
});

test('negative: the search tool cannot take the planAware switch', () => {
	const damaged = doc.replace(
		'| `search-context` — provenance search over folded history | `compress.injectTool` | on |',
		'| `search-context` — provenance search over folded history | `compress.search.planAware` | off |',
	);
	assert.notEqual(damaged, doc, 'mutation did not apply');
	const problems = checkModes(damaged, inventory);
	assert.ok(problems.some(problem => problem.includes('search-context') && problem.includes('switch')));
	assert.ok(problems.some(problem => problem.includes('search-context') && problem.includes('default')));
});

// Image retrieval is missing for the same reason the other folded-history tools are:
// the plugin serves no such tool. Moving it out of that category is only honest with a
// reason, and it is never an ownerless gap.
test('negative: image retrieval is a gap with an owner, not an excuse', () => {
	const damaged = doc.replace(
		'| no rescaler and no `acp_read_original_image` | not-implemented | BILI-038 |',
		'| no rescaler and no `acp_read_original_image` | not-implemented | — |',
	);
	assert.notEqual(damaged, doc, 'mutation did not apply');
	assert.ok(checkModes(damaged, inventory).some(problem => problem.includes('image-restore') && problem.includes('without an owning card')));

	const excused = doc.replace(
		'| no rescaler and no `acp_read_original_image` | not-implemented | BILI-038 |',
		'| | outside-plugin-role | — |',
	);
	assert.notEqual(excused, doc, 'mutation did not apply');
	assert.ok(checkModes(excused, inventory).some(problem => problem.includes('image-restore') && problem.includes('without a reason')));
});

test('negative: a sixth status is rejected', () => {
	const damaged = doc.replace('| not-implemented | BILI-049 |', '| probably-fine | BILI-049 |');
	assert.notEqual(damaged, doc, 'mutation did not apply');
	assert.ok(checkModes(damaged, inventory).some(problem => problem.includes('unknown status')));
});

test('negative: one mode cannot borrow the locator of another', () => {
	const damaged = doc.replace('| `ccr-store` — large result replaced by a reference |', '| `ccr-store` `src/config.ts:561` — large result replaced by a reference |');
	assert.notEqual(damaged, doc, 'mutation did not apply');
	assert.ok(checkLocators(damaged, inventory).some(problem => problem.includes('not to this mode')));
});

test('negative: a locator that is not a pinned declaration is rejected', () => {
	const damaged = doc.replace('| `ccr-store` — large result replaced by a reference |', '| `ccr-store` `src/config.ts:9001` — large result replaced by a reference |');
	assert.notEqual(damaged, doc, 'mutation did not apply');
	assert.ok(checkLocators(damaged, inventory).some(problem => problem.includes('not a pinned declaration')));
});

test('negative: dropping a package export from the table is rejected', () => {
	const damaged = doc.split('\n').filter(line => !(line.startsWith('|') && line.includes('`./client`'))).join('\n');
	assert.notEqual(damaged, doc, 'mutation did not apply');
	assert.ok(checkExports(damaged, inventory).some(problem => problem.includes('./client')));
});

test('negative: an export the package does not publish is rejected', () => {
	const damaged = doc.replace('| `./client` |', '| `./client`, `./invented` |');
	assert.notEqual(damaged, doc, 'mutation did not apply');
	assert.ok(checkExports(damaged, inventory).some(problem => problem.includes('./invented')));
});


test('retaining an export name does not excuse a swapped target', () => {
	const changed = doc.replace('`./client` | `dist/agent/dsh-native-client.js`', '`./client` | `dist/agent/opencode-native.js`');
	assert.ok(checkExports(changed, inventory).some(p => p.includes('expected target dist/agent/dsh-native-client.js')));
});

test('the literal words receiver-receipt are not a comparative verification', () => {
	const changed = doc.replace(/(\| `compress-tool`[^\n]*?)\| not-verified \| BILI-045 \|/, '$1 no receiver-receipt | matched | — |');
	assert.ok(checkModes(changed, inventory).some(p => p.includes('matched without')));
});

test('a mode may cite its own separately pinned default', () => {
	const entry = inventory.declarations.find(e => e.mode === 'nudge-decided-by-model');
	const changed = doc.replace('`nudge-decided-by-model` —', '`nudge-decided-by-model` `' + entry.defaultEvidence + '` —');
	assert.notEqual(changed, doc); assert.deepEqual(checkLocators(changed, inventory), []);
});

import { displayName } from './title.mjs';
import { sessionHandoff } from './handoff.mjs';
import { paybackView } from './payback.mjs';
import { cacheView, observeCache, validPassthrough } from './cache.mjs';
import { recordFoldReceipt, foldReceiptView, syncFoldUses } from './receipts.mjs';
import { defaultCountTokens } from 'acp-kernel';
import { createHash, randomUUID } from 'node:crypto';
import { open, lstat, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

const keyPattern = /^[a-f0-9]{64}$/;
const maximumBytes = 64 * 1024 * 1024;
const signed = value => Number.isFinite(value) ? value : null;
const number = value => Number.isFinite(value) && value >= 0 ? value : null;
const text = value => typeof value === 'string' ? value : '';
const blockId = block => text(block?.blockId ?? block?.id);
const keyOf = block => { const id = blockId(block); return id ? 'id:' + id : null; };

export function blockSavings(block) {
	if (typeof block?.summary !== 'string') return null;
	const absorbed = number(block.compressedTokens);
	return absorbed === null ? null : absorbed - defaultCountTokens(block.summary);
}

// Parent inputs include absorbed summaries, not their original tokens. Add each reachable fold's delta once.
export function foldSavings(blocks) {
	const list = Array.isArray(blocks) ? blocks : [];
	const byKey = new Map();
	for (const block of list) {
		const key = keyOf(block);
		if (key && !byKey.has(key)) byKey.set(key, block);
	}
	const coverage = { knownTokens: 0, estimatedBlocks: 0, totalBlocks: 0 };
	const seen = new Set();
	const pending = list.filter(block => block && block.active !== false);
	let complete = true;
	while (pending.length) {
		const block = pending.pop();
		const key = keyOf(block);
		if (key) { if (seen.has(key)) continue; seen.add(key); }
		coverage.totalBlocks++;
		const saved = blockSavings(block);
		if (saved === null) complete = false;
		else { coverage.knownTokens += saved; coverage.estimatedBlocks++; }
		for (const absorbed of Array.isArray(block.directBlockIds) ? block.directBlockIds : []) {
			const refKey = 'id:' + text(absorbed);
			if (seen.has(refKey)) continue;
			const child = byKey.get(refKey);
			if (child) pending.push(child);
			else { seen.add(refKey); coverage.totalBlocks++; complete = false; }
		}
	}
	return { coverage, complete: complete && coverage.estimatedBlocks === coverage.totalBlocks };
}

const date = value => value != null && value !== '' && Number.isFinite(new Date(value).valueOf()) ? new Date(value).toISOString() : null;
const outcomes = ['saved', 'failed', 'skipped'];
// The alias an operator picked, not the deployment that answered it: only the
// requested id is recorded, so the dashboard never claims a physical backend.
const validAlias = value => typeof value === 'string' && Buffer.byteLength(value) <= 256 && value.trim() === value && !/\p{Cc}/u.test(value);

// This build writes no schema marker. Its absence therefore means the format
// written here; any other value is another build's format, and a record in it
// must never be replaced by state derived without understanding it.
const knownSchema = value => {
	if (value === null || typeof value !== 'object') return false;
	for (const [key, known] of [['schemaVersion', 1], ['recordVersion', 1], ['format', 'kernel-v1']]) {
		if (value[key] !== undefined && value[key] !== known) return false;
	}
	return true;
};

const validEffort = value => ['', 'low', 'medium', 'high', 'xhigh'].includes(value);

function summaryView(value) {
	if (!value || !validAlias(value.model) || !value.model || !outcomes.includes(value.outcome)) return null;
	const at = date(value.at);
	return at ? { model: value.model, outcome: value.outcome, at } : null;
}

export function updateSavings(record) {
	const blocks = record.state.blocks;
	const { coverage, complete } = foldSavings(blocks);
	record.tokensSaved = complete ? coverage.knownTokens : null;
	record.savingsCoverage = coverage;
	record.blockList = blocks.filter(b => b && b.active !== false).map(b => ({ id: blockId(b), summary: text(b.summary), tokensSaved: blockSavings(b) }));
	record.blocks = record.blockList.length;
}

async function directory(path, create) {
	if (create) await mkdir(path, { recursive: true, mode: 0o700 });
	const info = await lstat(path);
	if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('Unsafe session directory');
}

async function readFile(path, headerOnly = false) {
	const stat = await lstat(path);
	if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maximumBytes) throw new Error('Unsupported session file');
	const file = await open(path, 'r');
	try {
		if (!headerOnly) return await file.readFile('utf8');
		const buffer = Buffer.alloc(Math.min(8192, stat.size));
		const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
		const end = buffer.subarray(0, bytesRead).indexOf(10);
		if (end < 0) throw new Error('Incomplete session record');
		return buffer.toString('utf8', 0, end);
	} finally { await file.close(); }
}

async function save(path, data) {
	if (Buffer.byteLength(data) > maximumBytes) throw new Error('Session exceeds its storage limit');
	const pending = path + '.' + randomUUID() + '.tmp';
	const file = await open(pending, 'wx', 0o600);
	try {
		try { await file.writeFile(data); await file.sync(); } finally { await file.close(); }
		await rename(pending, path);
	} finally { await rm(pending, { force: true }); }
}

function row(record) {
	return { id: record.id, ...displayName(record), model: text(record.model).slice(0, 256), protocol: text(record.protocol).slice(0, 64), updatedAt: date(record.updatedAt), lastFoldAt: record.lastFoldAt ?? null, lastEvent: record.events?.at(-1)?.kind ?? null, blocks: number(record.blocks), tokensSaved: signed(record.tokensSaved), savingsCoverage: record.savingsCoverage, ...(record.lastSummary ? { lastSummary: summaryView(record.lastSummary) } : {}) };
}

function legacyView(source) {
	const record = source?.payload ?? source;
	if (!record || typeof record.id !== 'string' || !Array.isArray(record.state?.blocks)) return null;
	const meta = record.meta ?? {};
	const projected = { state: record.state };
	updateSavings(projected);
	// With no fold records, retain any aggregate the archive actually reported.
	if (!projected.savingsCoverage.totalBlocks) {
		projected.tokensSaved = signed(record.stats?.tokensSaved) ?? signed(source?.stats?.tokensSaved) ?? 0;
		projected.savingsCoverage.knownTokens = projected.tokensSaved;
	}
	const id = 'legacy-' + createHash('sha256').update(record.id).digest('hex');
	const session = row({ ...projected, id, title: record.title, hostTitle: meta.hostTitle || record.metadata?.title || meta.title, messages: record.messages, model: meta.model, protocol: meta.protocol ?? record.protocol, updatedAt: record.savedAt ?? source.savedAt });
	return { session: { ...session, legacy: true }, blocks: projected.blockList, events: [] };
}

export function createStore(root) {
	const dir = join(root, 'kernel-v1');
	const rows = new Map();
	const archives = new Map();
	const caches = new Map();
	const passthrough = new Map();
	const readOnlyRecords = new WeakSet();
	let loaded;
	let indexed;
	let visibility = true;
	let consent = null;
	let summaryModel = '';
	let summaryEffort = '';
	let configWrites = Promise.resolve();

	async function scanLegacy(parent, depth = 0) {
		for (const entry of await readdir(parent, { withFileTypes: true })) {
			const path = join(parent, entry.name);
			if (entry.isSymbolicLink() || path === dir) continue;
			if (depth < 2 && entry.isDirectory()) { await scanLegacy(path, depth + 1); continue; }
			if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.endsWith('.content-store.json')) continue;
			try {
				const view = legacyView(JSON.parse(await readFile(path)));
				if (view) { rows.set(view.session.id, view.session); archives.set(view.session.id, archives.has(view.session.id) && archives.get(view.session.id) !== path ? null : path); }
			} catch (error) { if (!['ENOENT'].includes(error.code) && !(error instanceof SyntaxError) && error.message !== 'Unsupported session file') throw error; }
		}
	}
	async function load() {
		await directory(root, true); await directory(dir, true);
		try {
			const config = JSON.parse(await readFile(join(dir, 'settings.json')));
			if (typeof config.visibilityMarkers !== 'boolean') throw new Error('Invalid notification settings');
			visibility = config.visibilityMarkers;
			consent = typeof config.handoffConsent === 'string' ? config.handoffConsent : null;
			if (config.summaryModel !== undefined && !validAlias(config.summaryModel)) throw new Error('Invalid summary model setting');
			summaryModel = config.summaryModel ?? '';
			if (config.summaryEffort !== undefined && (!validEffort(config.summaryEffort) || (!summaryModel && config.summaryEffort))) throw new Error('Invalid summary effort setting');
			summaryEffort = config.summaryEffort ?? '';
		} catch (error) { if (error.code !== 'ENOENT') throw error; }
	}
	async function buildIndex() {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			if (entry.isFile() && entry.name.endsWith('.cache')) {
				const id = entry.name.slice(0, -6);
				if (keyPattern.test(id) && !passthrough.has(id)) await readPassthrough(id);
				continue;
			}
			const id = entry.name.replace(/\.session$/, '');
			if (!entry.isFile() || entry.name !== id + '.session' || !keyPattern.test(id)) continue;
			const meta = JSON.parse(await readFile(join(dir, entry.name), true));
			if (meta.id !== id) throw new Error('Session identity mismatch');
			if (rows.has(id)) continue;
			let { cacheStats, boundary: _boundary, ...summary } = meta;
			const indexedTitle = displayName(summary);
			if ((!summary.savingsCoverage && summary.blocks > 0) || (!indexedTitle.title && (!summary.titleSource || summary.title))) {
				const record = await get(id);
				if (!record || rows.has(id)) continue;
				summary = row(record);
				cacheStats = record.cacheStats;
			} else {
				Object.assign(summary, indexedTitle);
			}
			rows.set(id, summary);
			if (cacheStats) caches.set(id, cacheStats);
		}
		await scanLegacy(root);
	}
	function ready() { return loaded ??= load().catch(error => { loaded = undefined; throw error; }); }
	async function get(id) {
		if (!keyPattern.test(id)) throw new Error('Invalid session ID');
		await ready();
		let data;
		try { data = await readFile(join(dir, id + '.session')); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
		const split = data.indexOf('\n');
		if (split < 0) throw new Error('Incomplete session record');
		const header = JSON.parse(data.slice(0, split));
		const record = JSON.parse(data.slice(split + 1));
		if (header.id !== id || record.id !== id) throw new Error('Session identity mismatch');
		if (!knownSchema(header) || !knownSchema(record)) readOnlyRecords.add(record);
		if (!record.savingsCoverage && Array.isArray(record.state?.blocks)) updateSavings(record);
		return record;
	}
	// Untracked replays may report usage but must never modify a saved branch or handoff.
	async function readPassthrough(id) {
		if (passthrough.get(id)) return passthrough.get(id);
		try {
			const stats = JSON.parse(await readFile(join(dir, id + '.cache')));
			if (!passthrough.get(id)) passthrough.set(id, validPassthrough(stats) ? stats : null);
		} catch (error) {
			if (error.code !== 'ENOENT' && !passthrough.get(id)) passthrough.set(id, null);
		}
		return passthrough.get(id);
	}
	async function recordPassthrough(id, usage, phase) {
		if (!keyPattern.test(id)) throw new Error('Invalid session ID');
		await ready();
		await assertWritable(id);
		const previous = await readPassthrough(id);
		if (previous === null) throw new Error('Cannot replace unreadable cache measurements');
		const record = { cacheStats: structuredClone(previous) };
		observeCache(record, phase === 'auxiliary' ? phase : 'passthrough', usage);
		await save(join(dir, id + '.cache'), JSON.stringify(record.cacheStats));
		passthrough.set(id, record.cacheStats);
	}
	async function boundary(id) {
		await ready();
		try {
			const meta = JSON.parse(await readFile(join(dir, id + '.session'), true));
			if (meta.id !== id) throw new Error('Session identity mismatch');
			return meta.boundary ?? { count: 0, revision: '' };
		} catch (error) { if (error.code === 'ENOENT') return { count: 0, revision: '' }; throw error; }
	}
	// The read paths decide what a caller sees; this decides what may be
	// destroyed. Writing derives fresh state from a record the caller could not
	// understand, so an existing record in another build's format — or one this
	// build cannot even parse — is refused here rather than replaced. The check
	// sits at the write itself, not at the request that reached it, so no
	// operation (turn, cache observation, handoff, settings) can grow a bypass.
	async function assertWritable(id) {
		let header;
		try { header = JSON.parse(await readFile(join(dir, id + '.session'), true)); }
		catch (error) { if (error.code === 'ENOENT') return; throw error; }
		if (header?.id !== id) throw new Error('Session identity mismatch');
		if (!knownSchema(header)) throw new Error('Unsupported session record version');
	}
	async function put(record) {
		if (!keyPattern.test(record.id)) throw new Error('Invalid session ID');
		await ready();
		if (readOnlyRecords.has(record) || !knownSchema(record)) throw new Error('Unsupported session record version');
		await assertWritable(record.id);
		if (!record.savingsCoverage) updateSavings(record);
		// The confirmed-use count rides the same durable write as the request that
		// proved it, so a crash cannot leave the receipt ahead of its evidence.
		syncFoldUses(record);
		const meta = row(record);
		const header = JSON.stringify({ ...meta, cacheStats: record.cacheStats, boundary: record.replay?.version === 1 ? { count: record.blocks ? record.replay.count : 0, revision: record.replay.revision } : undefined }) + '\n';
		let data = header + JSON.stringify(record);
		if (record.foldReceipts?.length && data.length > maximumBytes / 3 && Buffer.byteLength(data) > maximumBytes) {
			// Optional diagnostics must not make an otherwise writable conversation exceed the storage limit.
			delete record.foldReceipts;
			if (record.payback) delete record.payback.receiptId;
			data = header + JSON.stringify(record);
		}
		await save(join(dir, record.id + '.session'), data);
		rows.set(record.id, meta);
		if (record.cacheStats) caches.set(record.id, record.cacheStats);
	}
	async function settings() { await ready(); return { visibilityMarkers: visibility, handoffHistory: Boolean(consent), summaryModel, summaryEffort }; }
	function configure(name, value, effort) {
		if (effort !== undefined && (name !== 'summaryModel' || !validEffort(effort) || (!value && effort))) throw new Error('Invalid summary effort');
		if (name === 'summaryModel') {
			if (!validAlias(value)) throw new Error('Invalid summary model');
		} else if (!['visibilityMarkers', 'handoffHistory'].includes(name) || typeof value !== 'boolean') throw new Error('Expected boolean');
		const pending = configWrites.then(async () => {
			await ready();
			const next = name === 'visibilityMarkers' ? value : visibility;
			const generation = name === 'handoffHistory' ? (value ? consent ?? randomUUID() : null) : consent;
			const model = name === 'summaryModel' ? value : summaryModel;
			const level = name === 'summaryModel' && effort !== undefined ? effort : model === summaryModel ? summaryEffort : '';
			await save(join(dir, 'settings.json'), JSON.stringify({ visibilityMarkers: next, handoffConsent: generation, summaryModel: model, summaryEffort: level }));
			visibility = next; consent = generation; summaryModel = model; summaryEffort = level; return settings();
		});
		configWrites = pending.catch(() => { }); return pending;
	}
	async function summaryAttempt(record, model, outcome, receipt, at) {
		const stamp = new Date().toISOString();
		const entry = summaryView({ model, outcome, at: stamp });
		if (!entry) throw new Error('Invalid summary attempt');
		// A saved operation owns its rows already: the commit that applied the
		// blocks wrote them in the same durable step. This report adds only what
		// the commit could not know, so it can never duplicate or move a row.
		if (receipt && outcome !== 'saved') recordFoldReceipt(record, receipt, { outcome: 'not_saved', at: typeof at === 'string' ? at : stamp });
		record.lastSummary = entry;
		await put(record);
		return {};
	}
	async function dashboard(target) {
		await ready();
		const url = new URL(target, 'http://local.invalid');
		if (url.pathname === '/__bili/settings') return settings();
		// Serving a model turn must never depend on scanning unrelated archives.
		await (indexed ??= buildIndex().catch(error => { indexed = undefined; throw error }));
		const detail = /^\/__bili\/sessions\/((?:legacy-)?[a-f0-9]{64})\/(detail|handoff)$/.exec(url.pathname);
		if (detail) {
			const id = detail[1]; if (!rows.has(id)) return null;
			if (archives.has(id)) {
				const path = archives.get(id);
				if (!path) return null;
				const source = JSON.parse(await readFile(path));
				const view = legacyView(source);
				if (view?.session.id !== id) return null;
				return detail[2] === 'handoff' ? sessionHandoff(source.payload ?? source, true) : view;
			}
			const record = await get(id);
			if (!record) return null;
			if (detail[2] === 'handoff') return sessionHandoff(record);
			// An older record has no operations at all, so the field is omitted
			// rather than sent as an empty claim of measured receipts.
			const receipts = foldReceiptView(record);
			return { session: row(record), payback: paybackView(record), cache: cacheView([record.cacheStats], [passthrough.get(id)]), blocks: record.blockList ?? [], events: record.events ?? [], ...(receipts.length ? { foldReceipts: receipts } : {}) };
		}
		const list = [...rows.values()].sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || a.id.localeCompare(b.id));
		if (url.pathname === '/__bili/overview') {
			const total = key => list.some(item => item[key] == null) ? null : list.reduce((n, item) => n + item[key], 0);
			const latest = list.filter(s => s.lastFoldAt && !s.legacy).sort((a, b) => b.lastFoldAt.localeCompare(a.lastFoldAt))[0];
			const recentFold = latest ? await get(latest.id) : null;
			const latestFold = recentFold ? { session: latest, payback: paybackView(recentFold), block: recentFold.blockList.at(-1) ?? null, events: recentFold.events.slice(-3).reverse() } : null;
			const tokensSaved = total('tokensSaved');
			const lastSummary = list.reduce((latest, item) => item.lastSummary && (!latest || item.lastSummary.at > latest.at) ? item.lastSummary : latest, null);
			return { summaryModel, summaryEffort, lastSummary, latestFold, cache: cacheView([...caches.values()], [...passthrough.values()]), sessions: list.length, blocks: total('blocks'), tokensSaved, ...(tokensSaved === null ? { savingsCoverage: knownPart(list) } : {}), recent: list.slice(0, 12), visibilityMarkers: visibility };
		}
		if (url.pathname !== '/__bili/sessions') return null;
		const needle = (url.searchParams.get('q') ?? '').slice(0, 200).toLowerCase();
		const matches = list.filter(r => [r.title, r.model, r.protocol, r.id].some(v => v.toLowerCase().includes(needle)));
		const page = Math.max(1, Number.parseInt(url.searchParams.get('page'), 10) || 1);
		const size = Math.min(100, Math.max(1, Number.parseInt(url.searchParams.get('pageSize'), 10) || 25));
		return { sessions: matches.slice((page - 1) * size, page * size), total: matches.length };
	}
	// The total is unknown as soon as one session is unknown; this says which part of it the store can stand behind. A
	// session that reported its own fold count contributes it, so every denominator counts fold operations the same
	// way. A session written before that count existed can only vouch for a figure it actually stored.
	function knownPart(list) {
		const coverage = { knownTokens: 0, estimatedBlocks: 0, totalBlocks: 0 };
		for (const item of list) {
			if (item.savingsCoverage) {
				coverage.knownTokens += item.savingsCoverage.knownTokens;
				coverage.estimatedBlocks += item.savingsCoverage.estimatedBlocks;
				coverage.totalBlocks += item.savingsCoverage.totalBlocks;
				continue;
			}
			const blocks = item.blocks ?? 0;
			const saved = signed(item.tokensSaved);
			coverage.totalBlocks += blocks;
			if (saved === null) continue;
			coverage.knownTokens += saved;
			coverage.estimatedBlocks += blocks;
		}
		return coverage;
	}
	return { get, put, isReadOnly: record => readOnlyRecords.has(record), boundary, recordPassthrough, dashboard, configure, settings, summaryAttempt, get handoffConsent() { return consent; } };
}

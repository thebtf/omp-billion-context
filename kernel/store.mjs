import { cacheView } from './cache.mjs';
import { defaultCountTokens } from 'acp-kernel';
import { createHash, randomUUID } from 'node:crypto';
import { open, lstat, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

const keyPattern = /^[a-f0-9]{64}$/;
const maximumBytes = 64 * 1024 * 1024;
const number = value => Number.isFinite(value) && value >= 0 ? value : null;
const text = value => typeof value === 'string' ? value : '';
const blockId = block => text(block?.blockId ?? block?.id);
const keyOf = block => { const id = blockId(block); return id ? 'id:' + id : null; };

// A fold records the size of everything it absorbed but never the saving it produced, so the saving of one fold is
// the kernel's own formula applied to it: absorbed minus the summary that replaced it. The result is signed because a
// summary larger than what it replaced is a real loss, and a fold whose absorbed size or summary is absent from the
// record has no honest answer at all and stays unknown rather than counting as zero.
export function blockSavings(block) {
	if (typeof block?.summary !== 'string') return null;
	const absorbed = number(block.compressedTokens);
	return absorbed === null ? null : absorbed - defaultCountTokens(block.summary);
}

// A parent's absorbed size counts an absorbed fold only as that fold's summary, so the savings of a lineage are its
// folds' savings added together. Adding them is not double counting: the child contributes what it replaced with a
// summary and the parent contributes everything else it absorbed, so together they equal the content neither shows.
// The walk starts at the active folds and follows directBlockIds, because an absorbed fold is usually left inactive.
// A reference the record no longer carries is counted as a fold of unknown saving, so the denominator never claims a
// coverage the record does not support.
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

// A stored native total is summed from the same lineage as an archived one, so its coverage is too: the denominator is
// the folds the record holds, never the active ones alone, which would understate a fold that absorbed another.
export function nativeCoverage(blocks, tokensSaved) {
	const coverage = foldSavings(blocks).coverage;
	return { knownTokens: number(tokensSaved) ?? coverage.knownTokens, estimatedBlocks: coverage.totalBlocks, totalBlocks: coverage.totalBlocks };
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
	return { id: record.id, title: text(record.title).slice(0, 400), model: text(record.model).slice(0, 256), protocol: text(record.protocol).slice(0, 64), updatedAt: date(record.updatedAt), lastFoldAt: record.lastFoldAt ?? null, lastEvent: record.events?.at(-1)?.kind ?? null, blocks: number(record.blocks), tokensSaved: number(record.tokensSaved) };
}

function legacyView(source) {
	const record = source?.payload ?? source;
	if (!record || typeof record.id !== 'string' || !Array.isArray(record.state?.blocks)) return null;
	const meta = record.meta ?? {};
	const active = record.state.blocks.filter(block => block && block.active !== false);
	const blocks = active.map(block => ({ id: blockId(block), summary: text(block.summary), tokensSaved: blockSavings(block) }));
	const savings = foldSavings(record.state.blocks);
	// The build that wrote this archive stored a zero aggregate even when it had folded, so that figure is only usable
	// when the record holds no fold to recompute from. A genuine zero therefore survives: no fold, nothing saved.
	const recorded = savings.coverage.totalBlocks ? null : number(record.stats?.tokensSaved) ?? number(source?.stats?.tokensSaved) ?? 0;
	const tokensSaved = savings.complete ? (savings.coverage.totalBlocks ? savings.coverage.knownTokens : recorded) : null;
	const id = 'legacy-' + createHash('sha256').update(record.id).digest('hex');
	const session = row({ id, title: meta.hostTitle || record.metadata?.title || meta.title || record.messages?.find(m => m?.role === 'user')?.text, model: meta.model, protocol: meta.protocol ?? record.protocol, updatedAt: record.savedAt ?? source.savedAt, blocks: active.length });
	// Set past the row guard: a lineage can genuinely lose tokens, and that loss is the honest figure to show.
	session.tokensSaved = tokensSaved;
	// Always attached so a total over mixed sessions counts fold operations throughout, not active folds for some.
	session.savingsCoverage = savings.coverage;
	return { session: { ...session, legacy: true }, blocks, events: [] };
}

export function createStore(root) {
	const dir = join(root, 'kernel-v1');
	const rows = new Map();
	const archives = new Map();
	const caches = new Map();
	let loaded;
	let indexed;
	let visibility = true;
	let configWrites = Promise.resolve();

	async function scanLegacy(parent, depth = 0) {
		for (const entry of await readdir(parent, { withFileTypes: true })) {
			const path = join(parent, entry.name);
			if (entry.isSymbolicLink() || path === dir) continue;
			if (depth < 2 && entry.isDirectory()) { await scanLegacy(path, depth + 1); continue; }
			if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.endsWith('.content-store.json')) continue;
			try {
				const view = legacyView(JSON.parse(await readFile(path)));
				if (view) { rows.set(view.session.id, view.session); archives.set(view.session.id, path); }
			} catch (error) { if (!['ENOENT'].includes(error.code) && !(error instanceof SyntaxError) && error.message !== 'Unsupported session file') throw error; }
		}
	}
	async function load() {
		await directory(root, true); await directory(dir, true);
		try {
			const config = JSON.parse(await readFile(join(dir, 'settings.json')));
			if (typeof config.visibilityMarkers !== 'boolean') throw new Error('Invalid notification settings');
			visibility = config.visibilityMarkers;
		} catch (error) { if (error.code !== 'ENOENT') throw error; }
	}
	async function buildIndex() {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const id = entry.name.replace(/\.session$/, '');
			if (!entry.isFile() || entry.name !== id + '.session' || !keyPattern.test(id)) continue;
			const meta = JSON.parse(await readFile(join(dir, entry.name), true));
			if (meta.id !== id) throw new Error('Session identity mismatch');
			const { cacheStats, ...summary } = meta;
			if (rows.has(id)) continue;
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
		const record = JSON.parse(data.slice(data.indexOf('\n') + 1));
		if (record.id !== id) throw new Error('Session identity mismatch');
		return record;
	}
	async function put(record) {
		if (!keyPattern.test(record.id)) throw new Error('Invalid session ID');
		await ready();
		const meta = row(record);
		// Archival and native sessions are counted with one denominator, so a mixed overview adds up.
		meta.savingsCoverage = nativeCoverage(record.state?.blocks, meta.tokensSaved);
		await save(join(dir, record.id + '.session'), JSON.stringify({ ...meta, cacheStats: record.cacheStats }) + '\n' + JSON.stringify(record));
		rows.set(record.id, meta);
		if (record.cacheStats) caches.set(record.id, record.cacheStats);
	}
	async function settings() { await ready(); return { visibilityMarkers: visibility }; }
	function configure(value) {
		if (typeof value !== 'boolean') throw new Error('Expected boolean');
		const pending = configWrites.then(async () => {
			await ready(); await save(join(dir, 'settings.json'), JSON.stringify({ visibilityMarkers: value }));
			visibility = value; return { visibilityMarkers: value };
		});
		configWrites = pending.catch(() => { }); return pending;
	}
	async function dashboard(target) {
		await ready();
		const url = new URL(target, 'http://local.invalid');
		if (url.pathname === '/__bili/settings') return settings();
		// Serving a model turn must never depend on scanning unrelated archives.
		await (indexed ??= buildIndex().catch(error => { indexed = undefined; throw error }));
		const detail = /^\/__bili\/sessions\/((?:legacy-)?[a-f0-9]{64})\/detail$/.exec(url.pathname);
		if (detail) {
			const id = detail[1]; if (!rows.has(id)) return null;
			if (archives.has(id)) return legacyView(JSON.parse(await readFile(archives.get(id))));
			const record = await get(id);
			return { session: row(record), cache: cacheView([record.cacheStats]), blocks: record.blockList ?? [], events: record.events ?? [] };
		}
		const list = [...rows.values()].sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || a.id.localeCompare(b.id));
		if (url.pathname === '/__bili/overview') {
			const total = key => list.some(item => item[key] == null) ? null : list.reduce((n, item) => n + item[key], 0);
			const latest = list.filter(s => s.lastFoldAt && !s.legacy).sort((a, b) => b.lastFoldAt.localeCompare(a.lastFoldAt))[0];
			const recentFold = latest ? await get(latest.id) : null;
			const latestFold = recentFold ? { session: latest, block: recentFold.blockList.at(-1) ?? null, events: recentFold.events.slice(-3).reverse() } : null;
			const tokensSaved = total('tokensSaved');
			return { latestFold, cache: cacheView(caches.values()), sessions: list.length, blocks: total('blocks'), tokensSaved, ...(tokensSaved === null ? { savingsCoverage: knownPart(list) } : {}), recent: list.slice(0, 12), visibilityMarkers: visibility };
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
			const saved = number(item.tokensSaved);
			coverage.totalBlocks += blocks;
			if (saved === null) continue;
			coverage.knownTokens += saved;
			coverage.estimatedBlocks += blocks;
		}
		return coverage;
	}
	return { get, put, dashboard, configure, settings };
}

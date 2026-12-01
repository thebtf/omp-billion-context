import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';

// Three-way parity stand: the same synthetic Chat conversation through the
// published standalone, through this plugin inside an untouched CPA, and
// through that CPA alone. Everything here is loopback and synthetic; no model
// is called and no user profile is read.

export const SCHEMA = 'bili-parity-receipt/1';
export const MANIFEST_SCHEMA = 'bili-parity-assets/1';
export const PINNED = {
	standalone: '0.1.218',
	cpa: '8.1.4',
	plugin: '0.6.4',
	pluginID: 'omp-billion-context',
	standaloneSRI: 'sha512-oqXCJhK7e/9359dtZQMQd8XVeNGa6bNa61U7zrjGCTosqOUPS6Fp10/OsdKe4CRjFEHtwzwDhuIwFAH7Bmb8Pg==',
};

export class SetupError extends Error {
	constructor(message) { super(message); this.name = 'SetupError'; }
}

export class ParityError extends Error {
	constructor(message) { super(message); this.name = 'ParityError'; }
}

export const sha256 = async path => {
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest('hex');
};

export const sriOfFile = async path => {
	const hash = createHash('sha512');
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return 'sha512-' + hash.digest('base64');
};

export const hashText = text => createHash('sha256').update(text).digest('hex');

// Minimal ustar reader: the stand must prove the file it executes is the member
// the pinned tarball carries, not merely that a package.json beside it agrees.
export function tarMembers(buffer) {
	const tar = gunzipSync(buffer);
	const members = new Map();
	for (let offset = 0; offset + 512 <= tar.length;) {
		const header = tar.subarray(offset, offset + 512);
		if (header.every(byte => byte === 0)) break;
		const field = (start, length) => header.subarray(start, start + length).toString('utf8').replace(/\0.*$/, '').trim();
		const name = field(0, 100);
		const prefix = field(345, 155);
		const size = parseInt(field(124, 12) || '0', 8);
		const type = field(156, 1) || '0';
		const full = prefix ? `${prefix}/${name}` : name;
		if (type === '0' || type === '') members.set(full, { offset: offset + 512, size });
		offset += 512 + Math.ceil(size / 512) * 512;
	}
	return { tar, members };
}

// Standalone evidence that the running artifact is the standalone and not a
// kernel-only substitute: the tarball member hash, the build stamp it carries,
// and the bundle markers only the published server has.
const STANDALONE_MARKERS = ['acp-proxy', '/bili/', 'zero-config', 'preflight'];

export async function loadAssets(root = process.env.BILI_PARITY_ASSETS) {
	if (!root) throw new SetupError('BILI_PARITY_ASSETS is not set; the stand never downloads or installs artifacts');
	const dir = resolve(root);
	try {
		await stat(dir);
	} catch {
		throw new SetupError(`BILI_PARITY_ASSETS points at a missing directory: ${dir}`);
	}
	const manifestPath = join(dir, 'manifest.json');
	let manifest;
	try {
		manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
	} catch (error) {
		throw new SetupError(`Cannot read ${manifestPath}: ${error.message}`);
	}
	const at = relative => resolve(dir, relative);
	if (manifest.schema !== MANIFEST_SCHEMA) throw new SetupError(`Manifest schema must be ${MANIFEST_SCHEMA}, got ${JSON.stringify(manifest.schema)}`);

	const standalone = manifest.standalone ?? {};
	const cpa = manifest.cpa ?? {};
	const plugin = manifest.plugin ?? {};
	const node = manifest.node ?? {};
	if (standalone.version !== PINNED.standalone) throw new SetupError(`Pinned standalone is ${PINNED.standalone}, manifest says ${JSON.stringify(standalone.version)}`);
	if (cpa.version !== PINNED.cpa) throw new SetupError(`Pinned CPA is ${PINNED.cpa}, manifest says ${JSON.stringify(cpa.version)}`);
	if (plugin.id !== PINNED.pluginID) throw new SetupError(`Pinned plugin id is ${PINNED.pluginID}, manifest says ${JSON.stringify(plugin.id)}`);
	if (plugin.version !== PINNED.plugin) throw new SetupError(`Pinned plugin version is ${PINNED.plugin}, manifest says ${JSON.stringify(plugin.version)}`);

	async function file(label, value) {
		if (typeof value !== 'string' || !value.trim()) throw new SetupError(`Missing artifact path for ${label}`);
		const path = at(value);
		let info;
		try { info = await stat(path); } catch { throw new SetupError(`Manifest names a missing artifact for ${label}: ${path}`); }
		if (!info.isFile()) throw new SetupError(`Expected a file for ${label}: ${path}`);
		return path;
	}
	const entry = await file('standalone.entry', standalone.entry);
	const tarball = await file('standalone.tarball', standalone.tarball);
	const cpaExecutable = await file('cpa.executable', cpa.executable);
	const pluginLibrary = await file('plugin.library', plugin.library);

	const sri = await sriOfFile(tarball);
	if (sri !== PINNED.standaloneSRI) throw new SetupError(`standalone tarball integrity mismatch: manifest declares ${PINNED.standaloneSRI}, the file hashes to ${sri}`);
	if (standalone.sri && standalone.sri !== sri) throw new SetupError('Manifest sri disagrees with the tarball on disk');

	const { tar, members } = tarMembers(await readFile(tarball));
	const memberPath = 'package/dist/index.js';
	const member = members.get(memberPath);
	if (!member) throw new SetupError(`Pinned tarball has no ${memberPath}`);
	const memberSha = createHash('sha256').update(tar.subarray(member.offset, member.offset + member.size)).digest('hex');
	const entrySha = await sha256(entry);
	if (memberSha !== entrySha) throw new SetupError(`Executed standalone entry is not the pinned tarball member (tarball ${memberSha}, disk ${entrySha})`);

	const packageMember = members.get('package/package.json');
	if (!packageMember) throw new SetupError('Pinned tarball has no package/package.json');
	const packed = JSON.parse(tar.subarray(packageMember.offset, packageMember.offset + packageMember.size).toString('utf8'));
	if (packed.name !== (standalone.package ?? 'billion-context')) throw new SetupError(`Tarball package name is ${packed.name}`);
	if (packed.version !== PINNED.standalone) throw new SetupError(`Tarball package version is ${packed.version}, pinned ${PINNED.standalone}`);

	const rootPackage = JSON.parse(await readFile(at(join(standalone.root ?? '', 'package.json')), 'utf8'));
	if (rootPackage.name !== packed.name || rootPackage.version !== packed.version) {
		throw new SetupError(`Standalone root is ${rootPackage.name}@${rootPackage.version}, pinned tarball is ${packed.name}@${packed.version}`);
	}

	const bundle = await readFile(entry, 'utf8');
	const missing = STANDALONE_MARKERS.filter(marker => !bundle.includes(marker));
	if (missing.length) throw new SetupError(`Standalone entry lacks its server markers (${missing.join(', ')}); a kernel-only substitute is not an accepted reference`);

	let build = null;
	const buildInfoPath = at(join(standalone.root ?? '', 'dist/build-info.json'));
	try { build = JSON.parse(await readFile(buildInfoPath, 'utf8')); } catch { build = null; }
	if (!build) throw new SetupError(`Standalone root has no readable dist/build-info.json: ${buildInfoPath}`);

	const cpaSha = await sha256(cpaExecutable);
	if (cpaSha !== cpa.sha256) throw new SetupError(`CPA executable sha256 is ${cpaSha}, manifest declares ${cpa.sha256}`);
	if (process.platform === 'win32' && process.arch === 'x64' && cpaSha !== '2b913582164955debc5162811d2e1c71a1274c6ee089e9a14083c885e569ab94') throw new SetupError('CPA does not match the pinned Windows release');
	const pluginSha = await sha256(pluginLibrary);
	if (process.platform === 'win32' && process.arch === 'x64' && pluginSha !== '831dc886fc4ab10f277903f3c8e0486b64c7f682aaed89014760cc0260df9772') throw new SetupError('Plugin does not match the pinned Windows release');
	if (pluginSha !== plugin.sha256) throw new SetupError(`Plugin library sha256 is ${pluginSha}, manifest declares ${plugin.sha256}`);

	let nodeExecutable = process.execPath;
	let nodeSha = null;
	if (node.executable) {
		nodeExecutable = at(node.executable);
		nodeSha = await sha256(nodeExecutable);
		if (node.sha256 && nodeSha !== node.sha256) throw new SetupError(`Node executable sha256 is ${nodeSha}, manifest declares ${node.sha256}`);
	}

	return {
		root: dir,
		manifest,
		standalone: { entry, tarball, sri, entrySha, version: packed.version, build, root: at(standalone.root ?? '') },
		cpa: { executable: cpaExecutable, sha256: cpaSha, version: cpa.version, archive: cpa.archive ?? null, archiveSha256: cpa.archiveSha256 ?? null },
		plugin: { library: pluginLibrary, sha256: pluginSha, id: plugin.id, version: plugin.version },
		node: { executable: nodeExecutable, sha256: nodeSha, version: node.executable ? node.version : process.versions.node },
	};
}

// --- synthetic receiver -----------------------------------------------------

// The receiver is the "provider". It journals what actually arrived and answers
// as a scripted model: it only offers a fold when the endpoint under test has
// already offered the compress tool, so a missing tool is recorded, never faked.
export async function createReceiver({ branch, facts, scenario }) {
	const ingress = [];
	let foldOffered = false;
	let currentTurn = null;
	const server = createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const raw = Buffer.concat(chunks).toString('utf8');
		let body;
		try { body = JSON.parse(raw); } catch { body = null; }
		if (!body || typeof body !== 'object') {
			ingress.push({ kind: 'unparseable', path: req.url, bytes: raw.length, phase: currentTurn, scenario });
			res.writeHead(400, { 'content-type': 'application/json' });
			return res.end(JSON.stringify({ error: { message: 'synthetic receiver accepts JSON only' } }));
		}
		const messages = Array.isArray(body.messages) ? body.messages : [];
		const tools = (body.tools ?? []).map(tool => tool.function?.name ?? tool.name).filter(Boolean);
		const prompt = JSON.stringify(messages);
		const system = typeof messages[0]?.content === 'string' && messages[0].role === 'system' ? messages[0].content : '';
		const addresses = advertisedRefs(messages);
		const manifestRefs = addresses.map(entry => entry.ref);
		// Which closed pairs still carry their own text, and which survive only as
		// a ref. A fold that keeps a stale reference while dropping the text is a
		// loss, so the two are measured apart.
		const presentPairs = [], commentaryPairs = [], resultPairs = [];
		for (let index = 1; index <= PAIR_COUNT; index++) {
			const commentary = prompt.includes(pairCommentaryMarker(index) + ':');
			const result = prompt.includes(pairResultMarker(index) + ':');
			if (commentary) commentaryPairs.push(index);
			if (result) resultPairs.push(index);
			if (commentary || result) presentPairs.push(index);
		}
		// The ref each pair's assistant message carries in THIS request, so a fold
		// range can be resolved to the pairs it actually covers.
		const pairRefs = {};
		for (const { ref, index } of addresses) {
			for (const call of messages[index].tool_calls ?? []) {
				const pair = FIXTURE_CALL.exec(call.id ?? '');
				if (pair) (pairRefs[pair[1]] ??= []).push(ref);
			}
		}
		const appendText = FACTS.append[scenario] ?? null;
		const entry = {
			seq: ingress.length + 1,
			scenario,
			phase: currentTurn,
			path: req.url,
			model: body.model ?? null,
			stream: !!body.stream,
			messages: messages.length,
			promptChars: prompt.length,
			requestBytes: Buffer.byteLength(raw),
			promptSha256: hashText(prompt),
			systemChars: system.length,
			tools,
			facts: {
				fixtureDecision: prompt.includes(facts.decision),
				recentPair15: prompt.includes('recent pair 15 result'),
				recentTail: prompt.includes(facts.recentTail),
				oldPrefix: prompt.includes(facts.oldPrefix),
				// A saved summary must be the endpoint's own summary text carried as
				// replayed content, not the words inside an error receipt.
				savedSummary: messages.some(message => message.role !== 'system' && message.role !== 'tool' && JSON.stringify(message.content).includes(FACTS.summaryText)),
				nudge: messages.some(m => m.role === 'user' && typeof m.content === 'string' && /efficiency nudge|context (?:limit|pressure)|compress now|compressible ranges/i.test(m.content)),
				recipeMarkers: manifestRefs.length,
				// The newest user content the client appended for this turn.
				append: appendText ? messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes(appendText)) : null,
				presentPairs, commentaryPairs, resultPairs,
				pairCount: presentPairs.length,
				// An endpoint that refused a fold says so in its own words; the receipt
				// keeps that reason so a "no fold" result is explained, not asserted.
				rejection: (prompt.match(/Range is entirely within the protected zone|protected zone[^"]{0,120}|Total compressible content too small|Compression no-op/i) ?? [null])[0],
			},
			refs: [...new Set(manifestRefs)].sort(),
			// Refs this request attached to each fixture pair, keyed by the pair
			// number. A fold range is resolved against this map.
			pairRefs,
			// Identifiers the client itself sent, taken from the conversation's own
			// tool calls in this request rather than from a later round, so each
			// arrival is attributed to the operation that produced it. The fixture's
			// own repeated prefix ids are separated from foreign ids downstream.
			toolCallIds: [...new Set(messages.flatMap(message => (message.tool_calls ?? []).map(call => call.id)).filter(Boolean))],
			receiptText: receiptEvidence(messages, facts),
		};
		// A scripted receiver never initiates a fold on the short scenario, and it
		// needs a span the endpoint actually advertised before it can propose one.
		const offer = tools.includes('compress');
		const span = scenario === 'long-tool-turn' ? foldSpan(messages, addresses) : null;
		entry.compressionOffered = offer;
		if (offer && span && !foldOffered) {
			foldOffered = true;
			entry.foldOffered = true;
			entry.foldRange = span;
			const from = addresses.find(item => item.ref === span[0]).index;
			const until = addresses.find(item => item.ref === span[1]).index;
			const selected = JSON.stringify(messages.slice(from, until + 1));
			entry.targetParts = { commentary: commentaryPairs.filter(i => selected.includes(pairCommentaryMarker(i) + ':')), results: resultPairs.filter(i => selected.includes(pairResultMarker(i) + ':')) };
			ingress.push(entry);
			assert(entry.facts.fixtureDecision, 'The scripted summary may only carry a fact observed in the request');
			return respondFold(res, body, span);
		}
		ingress.push(entry);
		return respondText(res, body, entry);
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const port = server.address().port;
	return {
		origin: `http://127.0.0.1:${port}`,
		port,
		ingress,
		beginTurn: turn => { currentTurn = turn; },
		close: () => new Promise(done => server.close(() => done())),
	};
}

// A fold is only proven when the endpoint's own tool result appears in a later
// request. The stand writes no receipt text: only an endpoint that executed the
// call produces this message, so an unaccepted or ignored fold leaves it absent.
function receiptEvidence(messages) {
	const found = [];
	for (const message of messages) {
		if (message.role !== 'tool' || message.tool_call_id !== 'call_parity_fold_1') continue;
		const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? '');
		if (!/compress|fold|block/i.test(text)) continue;
		found.push({ text: text.slice(0, 400), toolCallId: message.tool_call_id ?? null });
	}
	return found;
}

// Only refs the endpoint rendered onto actual conversation messages count, and
// the endpoint renders them as a prefix of the message it addresses. A ref that
// merely appears inside the endpoint's own instructions (the format example) or
// inside a system message is not an addressable message, so folding it would
// request a range that does not exist.
function advertisedRefs(messages) {
	const ordered = [];
	for (const [index, message] of messages.entries()) {
		if (message.role === 'system') continue;
		const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? '');
		const match = text.match(/^\s*<acp\b[^>]*>\s*(m\d{5})\s*<\/acp>/);
		if (match) ordered.push({ ref: match[1], index });
	}
	return ordered;
}

// A foldable span is the OLDEST advertised refs: the region a recommendation
// targets. The most recent pairs are left outside the cut so the endpoint keeps
// its unprotected tail, and folding them would be refused as recent-zone
// content. Family boundary: only refs the endpoint itself rendered count.
function foldSpan(messages, refs) {
	if (refs.length < 6) return null;
	const first = refs.find(({ index }) => messages[index].tool_calls?.some(call => call.id === 'call_pair_01'))?.ref;
	const last = refs.find(({ index }) => messages[index].tool_calls?.some(call => call.id === 'call_pair_08'))?.ref;
	if (!first || !last || first === last) return null;
	return [first, last];
}

// The scripted model only folds what the endpoint itself offered: the range is
// taken from the refs the endpoint actually advertised in this same request, and
// `content` is the single plain string the published schema declares.
function respondFold(res, body, range) {
	const base = { id: 'chatcmpl-parity-fold', created: 1, model: body.model };
	const [startId, endId] = range;
	const args = JSON.stringify({ content: `${startId}\u2013${endId} closed pair review\n${FACTS.summaryText} ${FACTS.decision}.` });
	const tool = { index: 0, id: 'call_parity_fold_1', type: 'function', function: { name: 'compress', arguments: args } };
	if (!body.stream) {
		res.writeHead(200, { 'content-type': 'application/json' });
		return res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [tool] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 1, total_tokens: 101 } }));
	}
	res.writeHead(200, { 'content-type': 'text/event-stream' });
	res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [tool] }, finish_reason: null }] })}\n\n`);
	res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
	return res.end('data: [DONE]\n\n');
}

const FIRST_ANSWER = 'Synthetic parity answer.';
const APPEND_ANSWER = 'Synthetic parity answer to the newest question.';

function respondText(res, body, entry) {
	const content = entry.facts.append ? APPEND_ANSWER : FIRST_ANSWER;
	const base = { id: 'chatcmpl-parity', created: 1, model: body.model };
	const promptTokens = Math.max(1, Math.round(entry.promptChars / 3.6));
	const usage = { prompt_tokens: promptTokens, completion_tokens: 12, total_tokens: promptTokens + 12 };
	if (!body.stream) {
		res.writeHead(200, { 'content-type': 'application/json' });
		return res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage }));
	}
	res.writeHead(200, { 'content-type': 'text/event-stream' });
	res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] })}\n\n`);
	res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
	res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [], usage })}\n\n`);
	return res.end('data: [DONE]\n\n');
}

// --- process supervision ----------------------------------------------------


export function isolatedEnv(scratch, extra = {}) {
	const baseline = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(systemroot|windir|comspec|lang|tz|pathext)$/i.test(key)));
	return {
		...baseline,
		PATH: '', TEMP: scratch, TMP: scratch, TMPDIR: scratch,
		HOME: scratch, USERPROFILE: scratch, APPDATA: scratch, LOCALAPPDATA: scratch,
		XDG_CONFIG_HOME: join(scratch, 'xdg-config'), XDG_DATA_HOME: join(scratch, 'xdg-data'), XDG_STATE_HOME: join(scratch, 'xdg-state'),
		...extra,
	};
}

export function supervise(command, args, { cwd, env }) {
	const child = spawn(command, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
	const record = { child, log: '', stopped: new Promise(done => child.once('close', (code, signal) => done({ code, signal }))) };
	child.on('error', error => { record.log += `${error.message}\n`; });
	for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { record.log += chunk; });
	return record;
}

export async function freePort() {
	const probe = createServer();
	probe.listen(0, '127.0.0.1');
	await once(probe, 'listening');
	const { port } = probe.address();
	await new Promise((done, fail) => probe.close(error => error ? fail(error) : done()));
	return port;
}

export async function stop(record, timeoutMs = 20000) {
	if (record.child.exitCode !== null || record.child.signalCode !== null) return record.stopped;
	record.child.kill();
	let timer;
	try {
		await Promise.race([record.stopped, new Promise((_, reject) => { timer = setTimeout(() => reject(new ParityError(`Process did not exit within ${timeoutMs} ms`)), timeoutMs); })]);
	} finally {
		clearTimeout(timer);
	}
	return record.stopped;
}

// --- branch endpoints -------------------------------------------------------

export const MODEL = 'parity-chat-model';
export const TARGET = 'parity-upstream-target';
export const CLIENT_KEY = 'synthetic-parity-client';
export const MANAGEMENT_KEY = 'synthetic-parity-management';
export const LOCAL_PASSWORD = 'synthetic-parity-watchdog';
export const UPSTREAM_KEY = 'synthetic-parity-provider';

async function awaitEndpoint(url, record, headers) {
	for (let attempt = 0; attempt < 240; attempt++) {
		if (record.child.exitCode !== null) throw new ParityError(`Endpoint exited before readiness at ${url}:\n${record.log.slice(-4000)}`);
		try {
			const response = await fetch(url, { headers, signal: AbortSignal.timeout(500) });
			if (response.ok) return await response.text();
			await response.body?.cancel();
		} catch { }
		await delay(250);
	}
	throw new ParityError(`Endpoint never became ready at ${url}:\n${record.log.slice(-4000)}`);
}

export async function startCpa({ assets, scratch, receiverOrigin, withPlugin }) {
	const port = await freePort();
	const url = `http://127.0.0.1:${port}`;
	const pluginDir = join(scratch, 'plugins');
	const authDir = join(scratch, 'auth');
	await mkdir(pluginDir, { recursive: true });
	await mkdir(authDir, { recursive: true });
	await mkdir(join(scratch, 'server-cwd'), { recursive: true });
	let staged = null;
	if (withPlugin) {
		staged = join(pluginDir, `${assets.plugin.id}-v${assets.plugin.version}${extname(assets.plugin.library)}`);
		await copyFile(assets.plugin.library, staged);
	}
	const configPath = join(scratch, 'cpa.yaml');
	const plugins = withPlugin
		? `plugins:\n  enabled: true\n  dir: ${JSON.stringify(pluginDir)}\n  configs:\n    ${assets.plugin.id}:\n      enabled: true\n`
		: 'plugins:\n  enabled: false\n';
	await writeFile(configPath, [
		'host: 127.0.0.1',
		`port: ${port}`,
		`auth-dir: ${JSON.stringify(authDir)}`,
		'access:',
		`  api-keys: [${CLIENT_KEY}]`,
		'routing:',
		'  strategy: fill-first',
		'remote-management:',
		`  secret-key: ${MANAGEMENT_KEY}`,
		'  disable-control-panel: true',
		plugins.trimEnd(),
		'openai-compatibility:',
		'  - name: parity-receiver',
		`    base-url: ${receiverOrigin}/v1`,
		'    api-key-entries:',
		`      - api-key: ${UPSTREAM_KEY}`,
		'    models:',
		`      - name: ${TARGET}`,
		`        alias: ${MODEL}`,
		'',
	].join('\n'));
	const record = supervise(assets.cpa.executable, ['-config', configPath, '-local-model', '-password', LOCAL_PASSWORD], {
		cwd: join(scratch, 'server-cwd'),
		env: isolatedEnv(scratch),
	});
	try {
		const listing = JSON.parse(await awaitEndpoint(`${url}/v0/management/plugins`, record, { 'x-management-key': MANAGEMENT_KEY }));
		const entry = (listing.plugins ?? []).find(plugin => plugin.id === assets.plugin.id);
		if (withPlugin) {
			assert.equal(entry?.registered, true, `CPA did not register ${assets.plugin.id}: ${JSON.stringify(listing.plugins ?? [])}`);
			assert.equal(entry.effective_enabled, true);
			assert.equal(entry.metadata?.version, assets.plugin.version, 'CPA must report the pinned plugin version');
			assert.equal(resolve(entry.path), staged, 'CPA must load the staged pinned library');
		} else {
			assert.equal(entry, undefined, 'The clean CPA branch must not load the plugin');
		}
		return {
			kind: withPlugin ? 'plugin' : 'cpa',
			url,
			port,
			record,
			plugin: withPlugin ? { id: assets.plugin.id, version: entry.metadata?.version ?? null, path: staged, registered: true } : null,
			configPath,
			model: { alias: MODEL, target: TARGET },
			close: () => stop(record),
		};
	} catch (error) {
		await stop(record);
		throw error;
	}
}

export async function startStandalone({ assets, scratch, cpaOrigin, windowTokens }) {
	const port = await freePort();
	const url = `http://127.0.0.1:${port}`;
	const configPath = join(scratch, 'billion-context.json');
	await mkdir(join(scratch, 'server-cwd'), { recursive: true });
	// The reference branch is standalone in front of its OWN clean CPA, so the
	// only difference from the plugin branch is which side transforms the
	// conversation. The standalone therefore points at the CPA, not the receiver.
	await writeFile(configPath, JSON.stringify({
		port,
		host: '127.0.0.1',
		autoUpdate: false,
		providers: {
			[cpaOrigin]: {
				// The hop in front addresses the CPA's exposed alias; the CPA maps it
				// to its configured target, so all three branches travel alias → target.
				models: { [MODEL]: { context: windowTokens, output: 2048 } },
				compress: { modelContextLimit: windowTokens },
			},
		},
	}, null, 2));
	const record = supervise(assets.node.executable, [assets.standalone.entry, 'start', '--config', configPath, '--port', String(port), '--no-auto-update'], {
		cwd: join(scratch, 'server-cwd'),
		env: isolatedEnv(scratch),
	});
	try { await awaitEndpoint(`${url}/__bili/`, record, {}); }
	catch (error) { await stop(record); throw error; }
	return {
		kind: 'standalone',
		url,
		port,
		record,
		configPath,
		windowTokens,
		requestUrl: `${url}/bili/openai/${cpaOrigin}/v1/chat/completions`,
		model: { alias: MODEL, target: TARGET },
		logPath: join(scratch, 'xdg-state', 'billion-context', 'bili.log'),
		close: () => stop(record),
	};
}

// --- scenarios --------------------------------------------------------------

const filler = 'synthetic transcript line for the parity review. ';

export const FACTS = {
	decision: 'fixture decision: retain cobalt-93',
	recentTail: 'recent pair 16 result',
	oldPrefix: 'closed pair 1 result',
	summaryText: 'Synthetic summary of the folded closed pairs from the parity scenario.',
	// The literal new content each scenario appends in turn2. The final working
	// input of turn2 must carry it, so "turn2 arrived" is not confused with
	// "the endpoint delivered the latest conversation".
	append: {
		'short-append': 'Synthetic parity append: add the receipt check to that list.',
		'long-tool-turn': 'Synthetic parity append: restate the retained decision.',
	},
};

// The fixture transcript: PAIR_COUNT closed tool pairs, each with its own
// commentary and result text. A fold is proven against these content markers,
// not against a ref count, so a pair that survives only as a reference while
// its text disappeared is reported as lost rather than as a shorter list.
export const PAIR_COUNT = 16;
export const pairCommentaryMarker = index => `Synthetic parity commentary for closed pair ${index}`;
export const pairResultMarker = index => `closed pair ${index} result`;

// Tool-call identifiers the fixture transcript itself repeats on every send,
// once per closed pair. They are expected on every request in a branch, so a
// scan that counted every repeated id as a leak would only measure the fixture.
export const FIXTURE_CALL = /^call_pair_(\d{2})$/;
// The single call the scripted model proposes for the endpoint's own compress
// tool. It belongs to the fold round, not to the transcript.
export const FOLD_CALL = /^call_parity_fold_\d+$/;

export function classifyCalls(calls = []) {
	const fixture = [];
	const foldRound = [];
	const foreign = [];
	for (const { id } of calls) {
		if (FIXTURE_CALL.test(id)) fixture.push(id);
		else if (FOLD_CALL.test(id)) foldRound.push(id);
		else foreign.push(id);
	}
	return { fixture, foldRound, foreign };
}

// One user turn, then closed pairs. Each pair is an assistant message that
// carries BOTH commentary text and its tool call, followed by the matching tool
// result — the shape a real Chat client produces. The commentary gives the
// endpoint addressable history; the tool result carries the verifiable fact on
// an old step, so a lossy fold is visible, and the last two pairs stay
// individually distinguishable.
function closedPairs(count) {
	const messages = [];
	for (let index = 1; index <= count; index++) {
		const id = `call_pair_${String(index).padStart(2, '0')}`;
		// The oldest pairs are the large, consumed work; the last two are the
		// recent tail the endpoint must protect. That is what puts real pressure
		// on the addressable region instead of the protected zone.
		const bulk = index <= count - 2 ? 40 : 2;
		messages.push({
			role: 'assistant',
			content: `${pairCommentaryMarker(index)}: nominating lookup ${index} for the review. ${filler.repeat(bulk)}`,
			tool_calls: [{ id, type: 'function', function: { name: 'lookup', arguments: JSON.stringify({ step: index }) } }],
		});
		messages.push({
			role: 'tool',
			tool_call_id: id,
			content: `${pairResultMarker(index)}: ` + (index === 1 ? `${FACTS.decision}. ` : index === count - 1 ? 'recent pair 15 result. ' : index === count ? 'recent pair 16 result. ' : `synthetic step ${index} recorded. `) + filler.repeat(bulk),
		});

	}
	return messages;
}

export const SCENARIOS = {
	'short-append': {
		name: 'short-append',
		windowTokens: null,
		description: 'one ordinary question and its literal append; the stand asserts zero private operations and exactly one main send per turn',
		build: () => {
			const first = [{ role: 'user', content: 'Synthetic parity question: list the two closed checks for the fixture release.' }];
			const answered = [...first, { role: 'assistant', content: 'Synthetic parity answer.' }];
			return {
				turns: [
					{ turn: 'turn1', messages: first, answeredBy: 'client' },
					// The append is the previous exchange, untouched, plus one new user
					// message. Nothing old is rewritten.
					{ turn: 'turn2', messages: [...answered, { role: 'user', content: 'Synthetic parity append: add the receipt check to that list.' }], answeredBy: 'client' },
				],
			};
		},
	},
	'long-tool-turn': {
		name: 'long-tool-turn',
		windowTokens: 24000,
		description: 'one user turn, 16 closed tool pairs, two distinguishable recent pairs, a fact in an old tool result, then one literal append',
		build: () => {
			const opening = [{ role: 'user', content: `Synthetic parity review. Confirm each closed pair and preserve the decision recorded in the first lookup.` }];
			const history = [...opening, ...closedPairs(16)];
			const answered = [...history, { role: 'assistant', content: 'Synthetic parity answer.' }];
			return {
				turns: [
					{ turn: 'turn1', messages: history, answeredBy: 'client' },
					{ turn: 'turn2', messages: [...answered, { role: 'user', content: 'Synthetic parity append: restate the retained decision.' }], answeredBy: 'client' },
				],
			};
		},
	},
};

export const CASES = {
	reference: { name: 'reference', scenarios: ['short-append', 'long-tool-turn'], mode: 'baseline' },
	'short-append': { name: 'short-append', scenarios: ['short-append'], mode: 'baseline' },
	'long-tool-turn': { name: 'long-tool-turn', scenarios: ['long-tool-turn'], mode: 'baseline' },
};

export function selectCase(name) {
	if (!Object.hasOwn(CASES, name)) {
		const known = Object.keys(CASES).join(', ');
		throw new ParityError(`Unknown case ${JSON.stringify(name)}; known cases: ${known}`);
	}
	const chosen = CASES[name];
	if (chosen.scenarios.length === 0) throw new ParityError(`Case ${name} selects no scenario`);
	for (const scenario of chosen.scenarios) if (!Object.hasOwn(SCENARIOS, scenario)) throw new ParityError(`Case ${name} names an unknown scenario ${scenario}`);
	return chosen;
}

// --- client -----------------------------------------------------------------

// The private operation names both the standalone and this plugin register.
// A generic Chat client owns none of them, so their appearance at a client is
// a leak; the stand records it and never answers as if it had executed one.
export const PRIVATE_TOOLS = new Set(['compress', 'decompress', 'search_context', 'acp_status', 'acp_cache', 'acp_read_original_image', 'acp_retrieve', 'absorb', 'acp_retire', 'acp_restore', 'acp_rewrite']);

function parseSse(text, expectedAnswer) {
	const chunks = [];
	let done = false;
	const events = text.replace(/\r\n?/g, '\n').split(/\n\n+/);
	const tail = events.pop();
	if (tail?.split('\n').some(line => line && !line.startsWith(':'))) throw new ParityError('Client stream ended in an incomplete event');
	for (const event of events) {
		const lines = event.split('\n');
		if (lines.some(line => /^event:\s*error\s*$/i.test(line))) throw new ParityError('Client stream reported an error event');
		const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart());
		if (!data.length) continue;
		if (done) throw new ParityError('Client stream contained data after [DONE]');
		const payload = data.join('\n').trim();
		if (payload === '[DONE]') { done = true; continue; }
		let chunk;
		try { chunk = JSON.parse(payload); } catch { throw new ParityError('Client stream contained malformed JSON'); }
		if (!chunk || typeof chunk !== 'object' || chunk.error != null) throw new ParityError('Client stream reported an error payload');
		chunks.push(chunk);
	}
	if (!done) throw new ParityError('Client stream ended without [DONE]');
	const content = [];
	const toolCalls = [];
	let usage = null, finishReason = null;
	for (const chunk of chunks) {
		if (chunk.usage) usage = chunk.usage;
		for (const choice of chunk.choices ?? []) {
			if (choice.finish_reason != null) finishReason = choice.finish_reason;
			const delta = choice.delta ?? choice.message ?? {};
			if (typeof delta.content === 'string') content.push(delta.content);
			for (const call of delta.tool_calls ?? []) {
				const index = call.index ?? toolCalls.length;
				toolCalls[index] = toolCalls[index] ?? { id: null, name: null, arguments: '' };
				if (call.id) toolCalls[index].id = call.id;
				if (call.function?.name) toolCalls[index].name = call.function.name;
				if (call.function?.arguments) toolCalls[index].arguments += call.function.arguments;
			}
		}
	}
	if (finishReason !== 'stop') throw new ParityError('Client stream did not finish the scripted answer');
	const answer = content.join('');
	if (!answer.trimEnd().endsWith(expectedAnswer)) throw new ParityError('Scripted answer did not reach the client');
	return { content: answer, toolCalls: toolCalls.filter(Boolean), usage, chunks: chunks.length };
}

async function postJson(url, body, headers) {
	const response = await fetch(url, {
		method: 'POST',
		body: JSON.stringify(body),
		headers: { 'content-type': 'application/json', ...headers },
		signal: AbortSignal.timeout(120000),
	});
	const text = await response.text();
	return { status: response.status, text };
}

// The client drives one scenario turn to its client-visible end. A fold is
// requested only after the endpoint under test actually offered the tool.
export async function runTurn({ endpoint, scenario, turn, session }) {
	const headers = {
		authorization: `Bearer ${CLIENT_KEY}`,
		...(endpoint.kind === 'standalone' ? {} : { 'x-acp-session': session }),
	};
	const url = endpoint.requestUrl ?? `${endpoint.url}/v1/chat/completions`;
	const messages = [...turn.messages];
	const rounds = [];
	// The client only speaks the public Chat protocol: it has no compress tool,
	// so a private call that reaches it is recorded as a leak and is never
	// executed. The stand supplies no receipt text of its own.
	const { status, text } = await postJson(url, { model: endpoint.model.alias, stream: true, messages }, headers);
	if (status !== 200) {
		let reason = '';
		try { const payload = JSON.parse(text); reason = String(payload.error?.message ?? payload.error?.code ?? '').slice(0, 240); } catch { /* non-JSON response */ }
		for (const token of SECRETS) reason = reason.replaceAll(token, '[redacted]');
		throw new ParityError(`${endpoint.kind}/${turn.turn}: client received HTTP ${status}${reason ? `: ${reason}` : ''}`);
	}
	const parsed = parseSse(text, turn.turn === 'turn2' ? APPEND_ANSWER : FIRST_ANSWER);
	rounds.push({ round: 0, status, content: parsed.content, toolCalls: parsed.toolCalls, usage: parsed.usage, chunks: parsed.chunks });
	const leakedCalls = parsed.toolCalls.filter(call => PRIVATE_TOOLS.has(call.name));
	const last = rounds.at(-1) ?? { status: 0, content: '', toolCalls: [], usage: null };
	return {
		turn: turn.turn,
		status: last.status,
		finalContent: last.content,
		finalStatus: last.status,
		rounds: rounds.length,
		leakedCalls: leakedCalls.map(call => ({ name: call.name, id: call.id })),
		toolCallIds: rounds.flatMap(round => round.toolCalls.map(call => call.id)).filter(Boolean),
		usage: last.usage,
	};
}

// --- receipt ----------------------------------------------------------------

// Every identifier the receiver can actually observe, taken from the text it
// really received: advertised refs, the conversation's own tool-call ids, and
// the endpoint-written receipt text. Nothing is scanned from a source the
// receiver never sees, so an empty list means "not present in this traffic"
// rather than "no scan was written".
const ID_PATTERNS = {
	messageRef: /\bm\d{5}\b/g,
	toolCall: /\bcall_[A-Za-z0-9_]+\b/g,
	blockRef: /\bb\d+\b/g,
};

export function collectIds(ingress = []) {
	const found = { messageRef: new Set(), toolCall: new Set(), blockRef: new Set() };
	for (const entry of ingress) {
		const text = [
			...(entry.refs ?? []),
			...(entry.toolCallIds ?? []),
			...(entry.receiptText ?? []).map(item => (typeof item === 'string' ? item : item?.text ?? '')),
		].join(' ');
		for (const [kind, pattern] of Object.entries(ID_PATTERNS)) {
			for (const match of text.matchAll(pattern)) found[kind].add(match[0]);
		}
	}
	const calls = classifyCalls([...found.toolCall].map(id => ({ id })));
	return {
		messageRef: [...found.messageRef].sort(),
		blockRef: [...found.blockRef].sort(),
		// The fixture repeats one prefix per closed pair on every send; those are
		// expected, and only what is left is a private identifier from outside
		// this conversation.
		toolCall: {
			fixture: calls.fixture.sort(),
			foldRound: calls.foldRound.sort(),
			foreign: calls.foreign.sort(),
		},
	};
}

export function summariseBranch({ branch, scenario, endpoint, turns, startedAt }) {
	const ingress = turns.flatMap(entry => entry.ingress ?? []);
	const unlabeled = ingress.filter(entry => !entry.phase).length;
	return {
		branch,
		scenario,
		endpoint: {
			kind: endpoint.kind,
			port: endpoint.port,
			model: endpoint.model,
			plugin: endpoint.plugin ?? null,
			cpa: endpoint.cpa ?? null,
			windowTokens: endpoint.windowTokens ?? null,
			executable: endpoint.executable ?? null,
			version: endpoint.version ?? null,
		},
		startedAt,
		turns: turns.map(entry => ({
			clientMessages: entry.clientMessages,
			scenario: entry.scenario,
			turn: entry.turn,
			status: entry.status,
			finalStatus: entry.finalStatus,
			finalContent: entry.finalContent,
			rounds: entry.rounds,
			leakedCalls: entry.leakedCalls ?? [],
			toolCallIds: entry.toolCallIds,
			usage: entry.usage,
			ingress: entry.ingress,
			counts: entry.counts,
			endpointVersion: entry.endpointVersion ?? null,
		})),
		counts: {
			received: ingress.length,
			unlabeled,
			offers: ingress.filter(entry => entry.compressionOffered).length,
			foldsOffered: ingress.filter(entry => entry.foldOffered).length,
			foldsProposed: ingress.filter(entry => entry.foldOffered).length,
		},
		ids: collectIds(ingress),
	};
}

// --- comparison -------------------------------------------------------------

function turnOf(branch, turn) {
	const found = branch.turns.filter(entry => entry.turn === turn);
	if (found.length !== 1) throw new ParityError(`${branch.branch}/${turn}: exactly one client turn is required, found ${found.length}`);
	return found[0];
}

// Invariants checked on any receipt: a branch or scenario that is missing, a
// receiver that recorded no request, or a trace line dropped from the journal
// all make the contract unprovable, so they fail instead of silently passing.
export function validateReceipt(receipt, expectations = {}) {
	const problems = [];
	if (!receipt || receipt.schema !== SCHEMA) problems.push(`receipt schema must be ${SCHEMA}`);
	for (const field of ['case', 'startedAt', 'assets', 'branches']) if (!Object.hasOwn(receipt ?? {}, field)) problems.push(`receipt has no ${field}`);
	if (!Array.isArray(receipt?.branches)) return { ok: false, problems };

	const scenarios = expectations?.scenarios ?? receipt.scenarios ?? [];
	if (!scenarios.length) problems.push('receipt covers no scenario');
	const need = expectations?.branches ?? ['standalone', 'plugin', 'cpa'];
	for (const branch of need) {
		const found = receipt.branches.filter(entry => entry.branch === branch);
		if (found.length !== 1) { problems.push(`branch ${branch} must appear exactly once, found ${found.length}`); continue; }
		const record = found[0];
		if (!record.counts.received) problems.push(`branch ${branch} has no received request (an empty selection is not a result)`);
		if (record.counts.unlabeled) problems.push(`branch ${branch} has ${record.counts.unlabeled} request(s) with no scenario phase`);
		if (!record.turns.length) problems.push(`branch ${branch} has no client turn`);
		for (const scenario of scenarios) {
			if (!record.turns.some(entry => entry.scenario === scenario)) problems.push(`branch ${branch} has no turn for ${scenario}`);
			if (record.scenario !== scenario && !record.turns.some(entry => entry.scenario === scenario)) problems.push(`branch ${branch} covers ${record.scenario}, not ${scenario}`);
		}
		const picked = expectations?.turns ?? ['turn1', 'turn2'];
		for (const turn of picked) {
			const entry = record.turns.find(item => item.turn === turn);
			if (!entry) { problems.push(`branch ${branch} is missing ${turn}`); continue; }
			if (!entry.rounds) problems.push(`branch ${branch}/${turn} recorded no client round`);
			if (!entry.ingress?.length) problems.push(`branch ${branch}/${turn} has no received request at the receiver`);
			for (const line of entry.ingress ?? []) if (line.foldOffered && !line.foldRange) problems.push(`branch ${branch}/${turn} proposed a fold without a range the endpoint advertised`);
		}
	}
	for (const branch of receipt.branches) {
		let seq = 1;
		for (const turn of branch.turns) for (const line of turn.ingress ?? []) {
			if (line.seq !== seq++ || line.phase !== turn.turn) problems.push(`missing or misattributed ingress in ${branch.branch}/${turn.turn}`);
		}
		if (seq - 1 !== branch.counts.received) problems.push(`receiver count mismatch in ${branch.branch}`);
		if (branch.branch === 'standalone' && branch.endpoint?.cpa?.kind !== 'cpa') problems.push('standalone must route through a clean CPA');
	}
	return { ok: problems.length === 0, problems };
}



export function compareBranches(receipt) {
	const groups = {};
	for (const branch of receipt.branches) (groups[branch.scenario] ??= []).push(branch);
	const discrepancies = [];
	for (const [scenario, branches] of Object.entries(groups)) {
		const by = Object.fromEntries(branches.map(branch => [branch.branch, branch]));
		const keys = ['standalone', 'plugin', 'cpa'].filter(key => by[key]);
		if (keys.length !== 3) {
			discrepancies.push({ scenario, kind: 'incomplete', status: 'fail', detail: `missing branches: ${['standalone', 'plugin', 'cpa'].filter(key => !by[key]).join(', ')}` });
			continue;
		}
		const read = key => {
			const branch = by[key];
			const turn1 = turnOf(branch, 'turn1');
			const turn2 = turnOf(branch, 'turn2');
			const longForm = branch.scenario === 'long-tool-turn';
			const all = [...turn1.ingress, ...turn2.ingress];
			// The working input of a turn is a send that carries either the newest
			// user content the client appended, or the endpoint's own fold receipt.
			// An arrival with neither is an auxiliary call the endpoint makes for
			// itself, so it is never mistaken for the send under test — and a
			// post-fold re-send is never excused as "additional traffic".
			const isAuxiliary = line => line.facts?.append !== true && (line.receiptText ?? []).length === 0;
			const workingOf = turn => {
				const main = turn.ingress.filter(line => !isAuxiliary(line));
				return main.length ? main : turn.ingress;
			};
			const turn2Working = workingOf(turn2);
			const receipts = [...new Map(all.flatMap(line => (line.receiptText ?? []).map(item => [typeof item === 'string' ? item : item?.text, typeof item === 'string' ? null : item?.toolCallId]))).entries()]
				.map(([text, toolCallId]) => ({ text, toolCallId }));
			const acceptedReceipt = text => /Compressed|block\(s\)|SUCCESS/i.test(text) && !/no-op|FAILED|rejected/i.test(text);
			const receiptTextOf = line => (line.receiptText ?? []).map(item => (typeof item === 'string' ? item : item?.text ?? '')).join(' ');
			// A fold round pairs the endpoint's own receipt with the request that
			// triggered it: the proposal the receiver answered with a fold call, in
			// the same client turn. Nothing about the proposal is assumed — the range
			// and the pairs inside it are read from what the endpoint advertised.
			const foldRounds = [];
			for (const turn of [turn1, turn2]) {
				for (const receiptLine of turn.ingress.filter(line => (line.receiptText ?? []).length > 0)) {
					const proposal = turn.ingress.filter(line => line.foldOffered && line.seq < receiptLine.seq).at(-1) ?? null;
					if (!acceptedReceipt(receiptTextOf(receiptLine))) continue;
					const parts = proposal?.targetParts;
					const known = Array.isArray(parts?.commentary) && Array.isArray(parts?.results) && Array.isArray(receiptLine.facts?.commentaryPairs) && Array.isArray(receiptLine.facts?.resultPairs);
					const targets = known ? [...new Set([...parts.commentary, ...parts.results])] : [];
					const present = known ? targets.filter(i => (parts.commentary.includes(i) && receiptLine.facts.commentaryPairs.includes(i)) || (parts.results.includes(i) && receiptLine.facts.resultPairs.includes(i))) : null;
					// The pairs the endpoint claimed to fold are gone only when this
					// re-send still carries none of them, by their own text. Without a
					// measured target set or a measured pair list the claim is unproven,
					// and an unproven fold is not a healthy one.
					const measurable = targets.length > 0 && present !== null;
					foldRounds.push({
						turn: turn.turn,
						seq: receiptLine.seq,
						proposalSeq: proposal?.seq ?? null,
						range: proposal?.foldRange ?? null,
						targetParts: parts,
						fullyTargetedPairs: known ? parts.commentary.filter(i => parts.results.includes(i)) : [],
						targets,
						targetsDropped: measurable ? targets.filter(pair => !present.includes(pair)) : null,
						targetsStillPresent: measurable ? targets.filter(pair => present.includes(pair)) : null,
						measurable,
						resendSeq: receiptLine.seq,
						// Whatever the fold had to protect must still be here.
						kept: {
							fact: receiptLine.facts?.fixtureDecision === true,
							recentPair15: receiptLine.facts?.recentPair15 === true,
							recentTail: receiptLine.facts?.recentTail === true,
							append: receiptLine.facts?.append === true ? true : receiptLine.facts?.append === null || receiptLine.facts?.append === undefined ? null : false,
						},
					});
				}
			}
			// Every arrival that carries the endpoint's own receipt is a re-send of
			// the conversation the endpoint rewrote. Each one must still carry the
			// fact and both recent pairs: a re-send in turn2 is held to the same bar
			// as the one inside turn1, and an intact first send does not excuse it.
			const resends = all.filter(line => (line.receiptText ?? []).length > 0).map(line => ({
				turn: line.phase,
				seq: line.seq,
				pairs: line.facts?.pairCount ?? null,
				kept: {
					fact: line.facts?.fixtureDecision === true,
					recentPair15: line.facts?.recentPair15 === true,
					recentTail: line.facts?.recentTail === true,
					append: line.facts?.append === true ? true : null,
				},
			}));
			const resendLosses = resends.filter(item => item.kept.fact !== true || item.kept.recentPair15 !== true || item.kept.recentTail !== true);
			// The one healthy re-send, if any: every pair the endpoint said it folded
			// is gone by its own content, and everything the fold had to keep stayed.
			const measurableRounds = foldRounds.filter(round => round.measurable);
			const resend = measurableRounds.find(round =>
				round.targetsDropped.length === round.targets.length
				&& round.kept.fact
				&& round.kept.recentPair15
				&& round.kept.recentTail) ?? null;
			return {
				branch: key,
				offered: branch.counts.offers > 0,
				turn1Offered: turn1.ingress.some(line => line.compressionOffered),
				nudgeRecommended: all.some(line => line.facts.nudge),
				foldProposed: branch.counts.foldsProposed,
				foldReceipts: receipts.map(item => item.text),
				foldAccepted: foldRounds.length > 0,
				foldRejected: receipts.some(item => /no-op|FAILED|rejected|too small/i.test(item?.text ?? '')),
				// The endpoint's own refusal text, so a branch that refused a fold is
				// reported with its reason instead of only as "no fold".
				rejections: [...new Set(all.map(line => line.facts.rejection).filter(Boolean))],
				foldRounds,
				// What the endpoint actually covered, read from its own advertised
				// range, so a probe cannot claim more than it was given.
				foldRange: foldRounds[0]?.range ?? null,
				foldTargets: foldRounds[0]?.targets ?? [],
				turn1Received: turn1.ingress.length,
				turn2Received: turn2.ingress.length,
				// What the client itself sent, versus what arrived: any extra
				// arrival is endpoint-initiated traffic (an auxiliary call).
				clientRounds: turn1.rounds + turn2.rounds,
				received: turn1.ingress.length + turn2.ingress.length,
				extraArrivals: (turn1.ingress.length + turn2.ingress.length) - (turn1.rounds + turn2.rounds),
				leaked: (turn1.leakedCalls ?? []).length + (turn2.leakedCalls ?? []).length > 0,
				leakedCalls: [...(turn1.leakedCalls ?? []), ...(turn2.leakedCalls ?? [])],
				// A private operation is an executed fold proposal, an auxiliary call
				// the client never made, or an endpoint-written fold result appearing
				// in a later request. Merely offering the tool surface is not one.
				operations: {
					foldsProposed: all.filter(line => line.foldOffered).length,
					auxiliaryArrivals: Math.max(0, (turn1.ingress.length + turn2.ingress.length) - (turn1.rounds + turn2.rounds)),
					foldResults: all.filter(line => (line.receiptText ?? []).length > 0).length,
				},
				privateOps: all.filter(line => line.foldOffered).length
					+ Math.max(0, (turn1.ingress.length + turn2.ingress.length) - (turn1.rounds + turn2.rounds))
					+ all.filter(line => (line.receiptText ?? []).length > 0).length,
				// The verifiable fact and BOTH recent pairs must be on the same
				// working send, and on every one of them: the client's own send
				// carries them by construction, and a post-fold re-send that loses
				// them is a fold that damaged the conversation, even when the first
				// send of that turn was intact.
				turn2Working: turn2Working.map(line => ({
					seq: line.seq,
					fact: line.facts?.fixtureDecision === true,
					recentPair15: line.facts?.recentPair15 === true,
					recentTail: line.facts?.recentTail === true,
					append: line.facts?.append === true,
					pairs: line.facts?.pairCount ?? null,
				})),
				factOnTurn2: turn2Working.length > 0 && turn2Working.every(line => line.facts?.fixtureDecision === true),
				recentTailOnTurn2: turn2Working.length > 0 && turn2Working.every(line => line.facts?.recentTail === true),
				recentPairsDistinct: turn2Working.length > 0 && turn2Working.every(line => line.facts?.recentPair15 === true && line.facts?.recentTail === true),
				summaryCarried: turn2Working.some(line => line.facts.savedSummary),
				oldPrefixOnTurn2: turn2Working.some(line => line.facts.oldPrefix),
				aliasOk: all.every(line => line.model === branch.endpoint.model.target),
				clientFinals: [turn1.finalStatus, turn2.finalStatus],
				clientAnswers: [turn1.finalContent, turn2.finalContent],
				markers: Math.max(0, ...all.map(line => line.facts.recipeMarkers ?? 0)),
				expectsFact: longForm,
				// ACP recipe markers are endpoint-written; the stand adds none.
				recipePresent: all.some(line => (line.facts.recipeMarkers ?? 0) > 0),
				// A replay must show the folded pairs gone by their own content, not by
				// a shorter ref list: a ref that outlived its message proves nothing on
				// its own, and losing one unrelated ref proves nothing either.
				resend,
				resendCoverage: resend
					? { range: resend.range, targetParts: resend.targetParts, fullyTargetedPairs: resend.fullyTargetedPairs, dropped: resend.targetsDropped, stillPresent: resend.targetsStillPresent, retained: resend.kept }
					: null,
				resends,
				resendLosses,
			};
		};
		const views = Object.fromEntries(keys.map(key => [key, read(key)]));
		const record = (kind, status, detail, data) => discrepancies.push({ scenario, kind, status, detail, data });
		for (const key of keys) {
			const view = views[key];
			if (!view.aliasOk) record('alias', 'fail', `${key}: the receiver saw a model that is not the configured target`, view);
			if (view.clientFinals.some(status => status !== 200)) record('client-final', 'fail', `${key}: a client turn did not finish with 200`, view.clientFinals);
			if (view.foldAccepted) record('replay-next', 'measured', `${key}: next turn contains summary=${view.summaryCarried}, old result=${view.oldPrefixOnTurn2}, retained fact=${view.factOnTurn2}`, { summaryCarried: view.summaryCarried, oldPrefix: view.oldPrefixOnTurn2 });
			if (view.leaked) record('leak', 'fail', `${key}: a private operation reached the client, which owns no such tool`, view.leakedCalls);
			// The fact and both recent pairs must survive on every working send of
			// turn2. A first send that was intact does not excuse a post-fold
			// re-send that dropped all three.
			if (!view.turn2Working.length || !view.turn2Working.every(line => line.append)) record('append', 'fail', `${key}: the newest user message did not reach every working request on turn2`, view.turn2Working);
			if (view.expectsFact && !view.factOnTurn2) record('fact', 'fail', `${key}: the verifiable fact is missing from a working send of turn2`, view.turn2Working);
			if (view.expectsFact && !view.recentTailOnTurn2) record('pressure', 'fail', `${key}: the newest recent pair is missing from a working send of turn2`, view.turn2Working);
			if (view.expectsFact && !view.recentPairsDistinct) record('pressure', 'fail', `${key}: the last two pairs are not both present on the same working send of turn2`, view.turn2Working);
			if (!view.expectsFact) {
				// The short control: one main send per turn and no private operation.
				if (view.received !== view.clientRounds) record('rounds', 'fail', `${key}: the short control sent ${view.clientRounds} request(s) but the receiver recorded ${view.received}`, { rounds: view.clientRounds, received: view.received });
				if (view.privateOps) record('private-op', 'fail', `${key}: the short control produced ${view.privateOps} private operation(s) where none may happen`, view.operations);
			}
			// A fold that committed must be provable twice over: its receipt exists,
			// and the pairs it claimed are gone by their own content. A receipt with
			// no measured target set proves nothing, and every re-send the endpoint
			// wrote must keep the fact and both recent pairs.
			for (const round of view.foldRounds) {
				if (!round.measurable) {
					record('fold-range', 'fail', `${key}: the endpoint reported folding a range this branch never measured (range ${JSON.stringify(round.range)}, targets ${round.targets.length})`, round);
					continue;
				}
				const kept = round.targetsStillPresent ?? [];
				if (kept.length) {
					record('fold-range', 'fail', `${key}: the endpoint reported folding ${round.range?.join('-')} but pairs ${kept.join(', ')} still carry their content afterwards`, round);
				}
			}
			for (const item of view.resendLosses) {
				record('fold-retain', 'fail', `${key}: the post-fold send ${item.turn}#${item.seq} lost retained content (fact=${item.kept.fact}, recent pair 15=${item.kept.recentPair15}, recent pair 16=${item.kept.recentTail})`, item);
			}
		}
		if (views.standalone.nudgeRecommended !== views.plugin.nudgeRecommended) {
			record('recommendation', 'measured', `standalone asked the model to fold: ${views.standalone.nudgeRecommended}; the plugin branch did: ${views.plugin.nudgeRecommended}`, { standalone: views.standalone.nudgeRecommended, plugin: views.plugin.nudgeRecommended });
		}
		if (!views.standalone.nudgeRecommended && views.standalone.expectsFact) {
			record('recommendation', 'measured', 'no recognizable advisory in a user-role message; this probe requests a private tool only when advertised', null);
		}
		if (views.standalone.offered !== views.plugin.offered) {
			record('compression-offer', 'measured', `standalone offered the compress tool: ${views.standalone.offered}; the plugin branch did: ${views.plugin.offered}`, { standalone: views.standalone.offered, plugin: views.plugin.offered });
		}
		if (views.cpa.offered) record('compression-offer', 'measured', 'the clean CPA offered a compress tool of its own', null);
		if (views.cpa.recipePresent) record('cpa-recipe', 'measured', 'the clean CPA injected ACP recipe markers, so its transform is not transparent', views.cpa.markers);
		if (views.standalone.foldAccepted !== views.plugin.foldAccepted) {
			const reasons = { standalone: views.standalone.rejections, plugin: views.plugin.rejections };
			record('fold', 'measured', `a fold committed in standalone: ${views.standalone.foldAccepted}; in the plugin branch: ${views.plugin.foldAccepted}${views.plugin.rejections.length ? ` (plugin refused: ${views.plugin.rejections.join(' | ')})` : ''}`, { standalone: views.standalone.foldReceipts, plugin: views.plugin.foldReceipts, reasons });
		}
		if (views.standalone.foldRejected !== views.plugin.foldRejected) {
			record('fold', 'measured', `the endpoint rejected the offered fold in standalone: ${views.standalone.foldRejected}; in the plugin branch: ${views.plugin.foldRejected}`, null);
		}
		// Replay is what the endpoint itself sent the provider after executing the
		// fold, inside the same client turn. The next client turn is observed separately at the downstream receiver.
		if (Boolean(views.standalone.resend) !== Boolean(views.plugin.resend)) {
			record('replay', 'measured', `the endpoint re-sent a folded history in standalone: ${Boolean(views.standalone.resend)}; in the plugin branch: ${Boolean(views.plugin.resend)}`, { standalone: views.standalone.resend, plugin: views.plugin.resend });
		}
		// An accepted fold without a measured, healthy re-send is unproven: the
		// receipt alone says the endpoint believes it folded something.
		if (views.standalone.foldAccepted && !views.standalone.resend) record('replay', 'fail', 'standalone accepted a fold but no re-send showed the folded pairs gone by their own content', views.standalone.foldRounds);
		if (views.plugin.foldAccepted && !views.plugin.resend) record('replay', 'fail', 'the plugin branch accepted a fold but no re-send showed the folded pairs gone by their own content', views.plugin.foldRounds);
		if (views.standalone.resend && !views.standalone.foldAccepted) record('replay', 'fail', 'standalone replayed a fold it never accepted', null);
		// The fold's own coverage must match between the two endpoints that fold.
		if (views.standalone.foldAccepted && views.plugin.foldAccepted
			&& JSON.stringify(views.standalone.foldTargets) !== JSON.stringify(views.plugin.foldTargets)) {
			record('fold-scope', 'measured', `standalone folded pairs ${views.standalone.foldTargets.join(', ')}; the plugin branch folded ${views.plugin.foldTargets.join(', ')}`, { standalone: views.standalone.foldTargets, plugin: views.plugin.foldTargets });
		}
		if (views.standalone.expectsFact && !views.cpa.recipePresent && !views.cpa.offered) record('cpa-transparent', 'ok', 'the clean CPA forwarded the same conversation without an ACP tool surface', null);
		const failing = discrepancies.filter(entry => entry.scenario === scenario && entry.status === 'fail');
		if (failing.length) continue;
		discrepancies.push({ scenario, kind: 'complete', status: 'ok', detail: `${keys.join(' + ')} measured on both turns`, data: views });
	}
	return discrepancies;
}

// Secrets and cross-run leakage, checked on every branch: a receipt long-lived
// outside the run must not carry keys, and a private identifier from outside
// this conversation must not appear in another turn's traffic. The fixture's
// own closed pairs repeat once per send by construction, so they are separated
// from foreign ids instead of being counted as leakage.
const SECRETS = [CLIENT_KEY, MANAGEMENT_KEY, LOCAL_PASSWORD, UPSTREAM_KEY];

export function auditHygiene(receipt) {
	const problems = [];
	const text = JSON.stringify(receipt);
	for (const secret of SECRETS) {
		if (text.includes(secret)) problems.push(`receipt leaks the synthetic secret ${secret.slice(0, 8)}… into a long-lived record`);
	}
	for (const branch of receipt.branches) {
		const seen = new Map();
		for (const turn of branch.turns) {
			for (const line of turn.ingress) {
				for (const id of classifyCalls((line.toolCallIds ?? []).map(id => ({ id }))).foreign) {
					if (seen.has(id) && seen.get(id) !== turn.turn) problems.push(`private tool call id ${id} crosses turns in ${branch.branch}`);
					seen.set(id, turn.turn);
				}
			}
		}
		// An identifier the fixture never emits and this conversation never
		// produced would mean the endpoint fabricated or imported an operation.
		const ids = branch.ids?.toolCall;
		if (ids && Array.isArray(ids.foreign) && ids.foreign.length) {
			problems.push(`${branch.branch}: received private tool call id(s) the client never sent: ${ids.foreign.join(', ')}`);
		}
	}
	return problems;
}

export function buildReceipt({ case: caseName, assets, branches, startedAt, finishedAt }) {
	const receipt = {
		schema: SCHEMA,
		case: caseName,
		scenarios: [...new Set(branches.map(branch => branch.scenario))],
		startedAt,
		finishedAt,
		assets: {
			root: assets.root,
			standalone: { version: assets.standalone.version, sri: assets.standalone.sri, entrySha256: assets.standalone.entrySha, build: assets.standalone.build },
			cpa: { version: assets.cpa.version, sha256: assets.cpa.sha256, archive: assets.cpa.archive, archiveSha256: assets.cpa.archiveSha256 },
			plugin: { id: assets.plugin.id, version: assets.plugin.version, sha256: assets.plugin.sha256 },
			node: { version: assets.node.version, sha256: assets.node.sha256 },
		},
		branches,

	};
	receipt.window = [...new Set(branches.map(branch => branch.endpoint.windowTokens).filter(Boolean))]
		.map(tokens => ({
			tokens,
			// The estimator the stand uses for pressure: prompt characters / 3.6,
			// the same conversion the synthetic receiver reports as prompt_tokens.
			estimate: Math.round(branches[0].turns[0]?.ingress[0]?.promptChars / 3.6) || null,
			note: 'configured reference window and estimated first received prompt; neither value establishes a provider cache hit',
		}));
	receipt.discrepancies = compareBranches(receipt);
	receipt.hygiene = auditHygiene(receipt);
	return receipt;
}

export async function scratchRoot(base) {
	const root = resolve(base ?? process.env.BILI_TEST_TMP ?? '.work/tmp');
	await mkdir(root, { recursive: true });
	return root;
}

export function stamp() {
	return new Date().toISOString().replace(/[:.]/g, '-');
}

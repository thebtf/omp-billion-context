import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, extname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Script } from 'node:vm';
import { bodyMarker, canary, clientTool, createCrossScopeProbe, createOversizedProbe, createProbe, createUnsupportedArgProbe, history as recoverHistory, missCallId, oversizedHistory, prompt as recoverPrompt, question as recoverQuestion, readCallId, searchCallId, summary as recoverSummary, toolBody as recoverToolBody } from './recover-fixture.mjs';

const args = process.argv.slice(2);
assert(args.length === 2 || args.length === 3, 'Usage: node test/smoke.mjs <cpa-executable> <plugin-library> [replacement-library]');
const [cpaPath, pluginPath] = args.slice(0, 2).map(path => resolve(path));
const replacementPath = args[2] ?? process.env.BILI_TEST_REPLACEMENT_LIBRARY;
const replacementLibrary = replacementPath ? resolve(replacementPath) : undefined;
const pluginVersion = (await readFile(new URL('../VERSION', import.meta.url), 'utf8')).trim();
const [major, minor, patch] = pluginVersion.match(/^([0-9]+)\.([0-9]+)\.([0-9]+)/).slice(1).map(Number);
const fixtureVersion = offset => `${major}.${minor}.${patch + offset}`;
const tmp = resolve(process.env.BILI_TEST_TMP ?? '.work/tmp');
await mkdir(tmp, { recursive: true });
const scratch = await mkdtemp(join(tmp, 'integration-'));
const children = [];
const requests = [];
const clientKey = 'synthetic-cpa-client';
const managementKey = 'synthetic-management';
const localPassword = 'synthetic-cpa-watchdog';
const upstreamKey = 'synthetic-cpa-provider';
const model = 'existing-cpa-model';
const target = 'gpt-5.4';
const foldMarker = 'SHOULD_BE_FOLDED_';
const foldSummary = 'The earlier test turns discussed workspace setup, model routing and synthetic results. The remaining turns verify that the new context keeps its recent messages.';
const preflightModel = 'claude-sonnet-4-5';
const preflightSummary = 'VISIBLE_PREFLIGHT: Earlier turns selected the synthetic batch size and verified the fixture.';
const hiddenReasoning = 'SYNTHETIC_REASONING_MUST_NOT_BE_USED_AS_A_SUMMARY';
let summaryMode, refusalStatus, swapExcerpts = false;
let requestedFold = false;
let repair;
let streamTail;
let preambleProbe = false;
let dedicatedOverflow = false, declineSummary = false, batchSummaryMode = '';
let probe;
const summaryAlias = 'synthetic-summary-alias', summaryTarget = 'synthetic-fast-target';
const decision = 'Release on Friday only after both required checks pass.';
const summaryReceipt = 'SUMMARY_FROM_B: ' + decision + ' The later task is still open.';
const modelTitle = 'Friday release checks';
const nativeModel = 'native-messages-fixture';
let cacheProbe;
const auxiliary = [];
let holdReceipt;
const summaryProvider = createServer(async (req, res) => {
	const chunks = []; for await (const chunk of req) chunks.push(chunk);
	const body = JSON.parse(Buffer.concat(chunks)); auxiliary.push(body);
	const segment = body.messages?.[1]?.content ?? '';
	const firstReceipt = segment.includes('receipt-first-session'), secondReceipt = segment.includes('receipt-second-session');
	if (firstReceipt && holdReceipt) await holdReceipt.promise;
	const promptTokens = firstReceipt ? 389 : secondReceipt ? 725 : 500;
	const outputTokens = firstReceipt ? 38 : secondReceipt ? 1 : 24;
	const titleLine = body.messages?.[0]?.content?.includes('Session title:') ? `Session title: ${modelTitle}\n` : '';
	const text = batchSummaryMode === 'too-short' ? 'x'.repeat(49) : batchSummaryMode === 'no-room' ? '決'.repeat(2495) : JSON.stringify(body.messages).includes(decision) ? summaryReceipt : 'The older synthetic work is complete. The latest user request must still be checked separately.';
	res.writeHead(declineSummary ? 429 : 200, { 'content-type': 'application/json' });
	return res.end(JSON.stringify(declineSummary ? { error: { code: 'rate_limit_error', message: 'Synthetic refusal' } } : {
		id: 'synthetic-summary', object: 'chat.completion', model: body.model,
		choices: [{ index: 0, message: { role: 'assistant', content: secondReceipt ? 'x' : titleLine + text }, finish_reason: 'stop' }],
		usage: { prompt_tokens: promptTokens, completion_tokens: outputTokens, total_tokens: promptTokens + outputTokens },
	}));
});

// A native Messages receiver keeps the replayed checkpoint observable on the provider side.
const nativeRequests = [];
const nativeMessages = createServer(async (req, res) => {
	try {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks));
		nativeRequests.push({ path: req.url, auth: req.headers['x-api-key'] ?? req.headers.authorization, body });
		const message = { id: 'msg_native_fixture', type: 'message', role: 'assistant', model: body.model };
		if (!body.stream) {
			res.writeHead(200, { 'content-type': 'application/json' });
			const isReceiptSummary = JSON.stringify(body.system ?? '').includes('You write one bounded summary') && JSON.stringify(body.messages).includes('partial-receipt-case');
			const usage = isReceiptSummary ? { input_tokens: 9038, output_tokens: 961 } : { input_tokens: 5, output_tokens: 1 };
			return res.end(JSON.stringify({ ...message, content: [{ type: 'text', text: isReceiptSummary ? summaryReceipt : 'native-ok' }], stop_reason: 'end_turn', stop_sequence: null, usage }));
		}
		res.writeHead(200, { 'content-type': 'text/event-stream' });
		const frame = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
		frame('message_start', { type: 'message_start', message: { ...message, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } } });
		frame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
		frame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'native-ok' } });
		frame('content_block_stop', { type: 'content_block_stop', index: 0 });
		frame('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
		return res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
	} catch {
		res.writeHead(500).end();
	}
});

const excerptPrompt = 'Select excerpts for independent ranges.\n';
function excerptInputs(body) {
	const text = body.messages?.find(message => message.role === 'user')?.content;
	return typeof text === 'string' && text.startsWith(excerptPrompt) ? JSON.parse(text.slice(excerptPrompt.length)) : null;
}

function syntheticSelection(body) {
	const selection = excerptInputs(body);
	return selection ? JSON.stringify({ keep: (swapExcerpts ? [...selection].reverse() : selection).map(parts => [parts[0].id]) }) : null;
}

const upstream = createServer(async (req, res) => {
	try {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks));
		requests.push({ path: req.url, auth: req.headers.authorization, engineToken: req.headers['x-omp-bili-access'], body });
		if (probe) {
			const step = probe.next(body);
			if (step) {
				if (step.kind === 'answer') {
					res.writeHead(200, { 'content-type': 'application/json' });
					return res.end(JSON.stringify({ id: 'chatcmpl-recover', object: 'chat.completion', created: 1, model: body.model, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: step.content } }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }));
				}
				const tool = { id: step.id, type: 'function', function: { name: step.name, arguments: JSON.stringify(step.arguments) } };
				res.writeHead(200, { 'content-type': 'application/json' });
				return res.end(JSON.stringify({ id: 'chatcmpl-recover', object: 'chat.completion', created: 1, model: body.model, choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [tool] } }], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } }));
			}
		}
		if (cacheProbe) {
			const usage = { prompt_tokens: 100, completion_tokens: 1, total_tokens: 101, ...cacheProbe };
			const envelope = { id: 'chatcmpl-cache-fixture', created: 1, model: body.model };
			if (body.stream) {
				res.writeHead(200, { 'content-type': 'text/event-stream' });
				for (const part of [{ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] }, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }, { choices: [], usage }]) res.write('data: ' + JSON.stringify({ ...envelope, object: 'chat.completion.chunk', ...part }) + '\n\n');
				return res.end('data: [DONE]\n\n');
			}
			res.writeHead(200, { 'content-type': 'application/json' });
			return res.end(JSON.stringify({ ...envelope, object: 'chat.completion', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }], usage }));
		}
		if (refusalStatus) {
			const status = refusalStatus;
			res.writeHead(status, { 'content-type': 'application/json' });
			return res.end(JSON.stringify({ error: { code: status === 429 ? 'rate_limit_error' : 'gateway_error', message: 'Unavailable for this synthetic request' } }));
		}
		if (dedicatedOverflow && !JSON.stringify(body.messages).includes('SUMMARY_FROM_B')) {
			res.writeHead(400, { 'content-type': 'application/json' });
			return res.end(JSON.stringify({ error: { code: 'context_length_exceeded', message: 'The synthetic context window is full' } }));
		}
		const base = { id: 'chatcmpl-smoke', created: 1, model: body.model };
		if (body.stream && JSON.stringify(body.messages).includes('TWO_NATIVE_CHOICES')) {
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			const choices = ['lookup_alpha', 'lookup_beta'].map((name, index) => ({ index, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'c' + index, type: 'function', function: { name, arguments: JSON.stringify({ index }) } }] }, finish_reason: null }));
			res.write('data: ' + JSON.stringify({ ...base, object: 'chat.completion.chunk', choices }) + '\n\n');
			return res.end('data: ' + JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: choices.map(c => ({ index: c.index, delta: {}, finish_reason: 'tool_calls' })) }) + '\n\ndata: [DONE]\n\n');
		}
		if (repair && !body.stream && body.tools?.length) {
			const attempt = ++repair.calls;
			if (attempt <= 2) {
				const summary = attempt === 1 && repair.kind === 'length' ? 'x'.repeat(21150) : foldSummary;
				const content = attempt === 1 && repair.kind === 'format' ? 'invalid range header' : JSON.stringify({ startId: 'm00002', endId: 'm00002', summary });
				const tool = { id: `call_repair_${attempt}`, type: 'function', function: { name: 'compress', arguments: JSON.stringify({ content }) } };
				res.writeHead(200, { 'content-type': 'application/json' });
				return res.end(JSON.stringify({ ...base, object: 'chat.completion', usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 80 }, completion_tokens: 1, total_tokens: 101 }, choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [tool] }, finish_reason: 'tool_calls' }] }));
			}
		}
		if (summaryMode && body.tools?.length && JSON.stringify(body.messages).length > 750000) {
			res.writeHead(400, { 'content-type': 'application/json' });
			return res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'prompt is too long: synthetic history exceeds the model limit' } }));
		}
		if (body.stream) {
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			if (summaryMode && !body.tools?.length) {
				const chunks = [{ role: 'assistant', reasoning_content: hiddenReasoning }];
				if (summaryMode === 'visible') chunks.push({ content: syntheticSelection(body) ?? preflightSummary });
				chunks.push({});
				for (const [i, delta] of chunks.entries()) {
					const choice = { index: 0, delta, finish_reason: i === chunks.length - 1 ? 'stop' : null };
					res.write('data: ' + JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [choice] }) + '\n\n');
				}
				return res.end('data: [DONE]\n\n');
			}
			if (preambleProbe || (!requestedFold && JSON.stringify(body.messages).includes(foldMarker))) {
				preambleProbe = false;
				requestedFold = true;
				const argumentsJSON = JSON.stringify({ content: [{ startId: 'm00002', endId: 'm00002', summary: foldSummary }] });
				const tool = { index: 0, id: 'call_smoke', type: 'function', function: { name: 'compress', arguments: argumentsJSON } };
				const response = { ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [tool] }, finish_reason: null }] };
				const completed = { ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] };
				const preamble = { ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'Preparing the fold. ' }, finish_reason: null }] };
				return res.end(`data: ${JSON.stringify(preamble)}\n\ndata: ${JSON.stringify(response)}\n\ndata: ${JSON.stringify(completed)}\n\ndata: [DONE]\n\n`);
			}
			res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'smoke-ok' }, finish_reason: null }] })}\n\n`);
			if (streamTail) await streamTail;
			res.end(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
		} else {
			res.writeHead(200, { 'content-type': 'application/json' });
			if (summaryMode && !body.tools?.length) {
				const content = summaryMode === 'json' ? syntheticSelection(body) ?? preflightSummary : summaryMode === 'nonpositive' ? '決'.repeat(1250) : null;
				return res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content, reasoning_content: hiddenReasoning }, finish_reason: 'stop' }] }));
			}
			res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'smoke-ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, prompt_tokens_details: { cached_tokens: 2 }, completion_tokens: 1, total_tokens: 6 } }));
		}
	} catch {
		res.writeHead(500).end();
	}
});

async function listen(server) {
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return server.address().port;
}

async function freePort() {
	const socket = createServer();
	const port = await listen(socket);
	await new Promise((done, fail) => socket.close(error => error ? fail(error) : done()));
	return port;
}

function start(executable, args, vars) {
	const baseline = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(ACP_|BILI_|OMP_BILI_|NODE_OPTIONS$|PATH$|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$)/i.test(key)));
	const env = { ...baseline, PATH: '', TEMP: scratch, TMP: scratch, TMPDIR: scratch, HOME: scratch, USERPROFILE: scratch, APPDATA: scratch, LOCALAPPDATA: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: scratch, XDG_STATE_HOME: scratch, ...vars };
	const child = spawn(executable, args, { cwd: join(scratch, 'server-cwd'), env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
	const record = { child, log: '', stopped: new Promise(done => child.once('close', (code, signal) => done({ code, signal }))) };
	child.on('error', error => { record.log += `${error}\n`; });
	for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { record.log += chunk; });
	children.push(record);
	return record;
}

async function runtimeSnapshot(directory, prefix = '') {
	const files = [];
	const entries = await readdir(directory, { withFileTypes: true });
	for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
		const path = join(directory, entry.name);
		const name = prefix + entry.name;
		assert(entry.isDirectory() || entry.isFile(), `Unexpected installed runtime entry ${name}`);
		if (entry.isDirectory()) {
			files.push({ name: `${name}/` });
			files.push(...await runtimeSnapshot(path, `${name}/`));
		} else {
			const info = await stat(path);
			const digest = createHash('sha256');
			for await (const chunk of createReadStream(path)) digest.update(chunk);
			files.push({ name, ino: info.ino, dev: info.dev, mtime: info.mtimeMs, size: info.size, mode: info.mode, sha256: digest.digest('hex') });
		}
	}
	return files;
}

async function instanceDirs(dataRoot) {
	try {
		return (await readdir(join(dataRoot, 'instances'))).sort();
	} catch (error) {
		if (error.code === 'ENOENT') return [];
		throw error;
	}
}

async function startHeartbeat(record, url) {
	const controller = new AbortController();
	const heartbeat = { controller, done: undefined, error: undefined };
	record.heartbeat = heartbeat;
	async function pulse() {
		assert(record.child.exitCode === null && record.child.signalCode === null, `CPA exited during keep-alive:\n${record.log}`);
		const response = await fetch(`${url}/keep-alive`, {
			headers: { 'X-Local-Password': localPassword },
			signal: AbortSignal.any([controller.signal, AbortSignal.timeout(2000)]),
		});
		assert.equal(response.status, 200, `Keep-alive rejected synthetic credentials: ${await response.text()}`);
	}
	for (let attempt = 0; ; attempt++) {
		try {
			await pulse();
			break;
		} catch (error) {
			if (error.cause?.code !== 'ECONNREFUSED' || attempt >= 119) throw error;
			await delay(250, undefined, { signal: controller.signal });
		}
	}
	heartbeat.done = (async () => {
		try {
			while (!controller.signal.aborted) {
				await delay(2000, undefined, { signal: controller.signal });
				await pulse();
			}
		} catch (error) {
			if (!controller.signal.aborted) heartbeat.error = error;
		}
	})();
}

async function stopHeartbeat(record) {
	record.heartbeat?.controller.abort();
	await record.heartbeat?.done;
}

async function waitForExit(record, milliseconds) {
	let timeout;
	try {
		return await Promise.race([
			record.stopped,
			new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error(`CPA shutdown timed out:\n${record.log}`)), milliseconds); }),
		]);
	} finally {
		clearTimeout(timeout);
	}
}

async function stopCPA(record, dataRoot) {
	await stopHeartbeat(record);
	if (record.heartbeat.error) throw record.heartbeat.error;
	assert(record.child.exitCode === null && record.child.signalCode === null, `CPA exited before graceful shutdown:\n${record.log}`);
	const outcome = await waitForExit(record, 45000);
	assert.deepEqual(outcome, { code: 0, signal: null }, `CPA must exit successfully after watchdog shutdown:\n${record.log}`);
	for (let attempt = 0; attempt < 100; attempt++) {
		if ((await instanceDirs(dataRoot)).length === 0) return;
		await delay(50);
	}
	assert.deepEqual(await instanceDirs(dataRoot), [], 'CPA shutdown must remove its private engine instance');
}

async function ready(url, record, headers) {
	for (let i = 0; i < 120; i++) {
		if (record.child.exitCode !== null) break;
		try {
			const response = await fetch(url, { headers, signal: AbortSignal.timeout(500) });
			if (response.ok) return response.json();
		} catch { }
		await delay(250);
	}
	throw new Error(`Startup failed at ${url}:\n${record.log}`);
}

try {
	const upstreamUrl = `http://127.0.0.1:${await listen(upstream)}`;
	const summaryUrl = `http://127.0.0.1:${await listen(summaryProvider)}`;
	const nativeUrl = `http://127.0.0.1:${await listen(nativeMessages)}`;
	const pluginDir = join(scratch, 'custom-native-store');
	const dataRoot = join(pluginDir, 'omp-billion-context');
	const cpaPort = await freePort();
	const cpaUrl = `http://127.0.0.1:${cpaPort}`;
	const cpaConfig = join(scratch, 'cpa.yaml');
	await mkdir(pluginDir);
	await mkdir(join(scratch, 'server-cwd'));
	let activeLibrary = join(pluginDir, `omp-billion-context-v${pluginVersion}${extname(pluginPath)}`);
	await copyFile(pluginPath, activeLibrary);
	if (replacementLibrary) {
		const digest = async path => {
			const hash = createHash('sha256');
			for await (const chunk of createReadStream(path)) hash.update(chunk);
			return hash.digest('hex');
		};
		assert.notEqual(await digest(pluginPath), await digest(replacementLibrary), 'Replacement must be a distinct native image built from the same source');
	}
	await writeFile(cpaConfig, `host: 127.0.0.1\nport: ${cpaPort}\nauth-dir: ${JSON.stringify(join(scratch, 'auth'))}\naccess:\n  api-keys: [${clientKey}, synthetic-other-client]\nrouting:\n  strategy: fill-first\nremote-management:\n  secret-key: ${managementKey}\n  disable-control-panel: true\nplugins:\n  enabled: true\n  dir: ${JSON.stringify(pluginDir)}\n  configs:\n    omp-billion-context:\n      enabled: true\napi-keys:\n  claude:\n    - name: native-messages-test\n      base-url: ${nativeUrl}\n      request-retry: 0\n      keys:\n        - api-key: synthetic-native-only\n      models:\n        - name: claude-sonnet-4-6\n          alias: ${nativeModel}\nopenai-compatibility:\n  - name: fake\n    base-url: ${upstreamUrl}/v1\n    api-key-entries:\n      - api-key: ${upstreamKey}\n      - api-key: synthetic-cpa-backup\n    models:\n      - name: ${target}\n        alias: ${model}\n        thinking: {levels: [low, medium, high, xhigh]}\n      - name: ${preflightModel}\n  - name: summary-fixture\n    base-url: ${summaryUrl}/v1\n    api-key-entries:\n      - api-key: synthetic-summary-provider\n    models:\n      - name: ${summaryTarget}\n        alias: ${summaryAlias}\n        thinking: {levels: [low, medium, high, xhigh]}\n`);
	const cpa = start(cpaPath, ['-config', cpaConfig, '-local-model', '-password', localPassword], {});
	await startHeartbeat(cpa, cpaUrl);
	const managementHeaders = { 'x-management-key': managementKey };
	const listing = await ready(`${cpaUrl}/v0/management/plugins`, cpa, managementHeaders);
	const entry = listing.plugins.find(plugin => plugin.id === 'omp-billion-context');
	assert.equal(entry?.registered, true, JSON.stringify(listing));
	assert.equal(entry.effective_enabled, true);
	assert.equal(entry.id, 'omp-billion-context');
	assert.equal(resolve(entry.path), activeLibrary, 'CPA must select the canonical versioned library path');
	assert.equal(basename(entry.path), `omp-billion-context-v${pluginVersion}${extname(pluginPath)}`);
	assert.equal(entry.metadata?.version, pluginVersion, 'Native metadata must match the canonical release version');
	const menu = entry.menus.find(item => item.menu === 'Billion Context');
	assert.equal(menu?.path, '/v0/resource/plugins/omp-billion-context/webui');
	const shell = await fetch(cpaUrl + menu.path, { signal: AbortSignal.timeout(3000) });
	assert.equal(shell.status, 200);
	console.log(JSON.stringify({ library: basename(entry.path), pluginID: entry.id, metadataVersion: entry.metadata.version, registered: entry.registered, effectiveEnabled: entry.effective_enabled, menu: menu.path, uiStatus: shell.status }));
	assert.match(shell.headers.get('content-type'), /^text\/html\b/);
	const shellHTML = await shell.text();
	assert.match(shellHTML, /CPA management key/);
	const script = shellHTML.match(/<script>([\s\S]+?)<\/script>/);
	assert(script, 'The shipped WebUI shell must include its login script');
	new Script(script[1], { filename: 'bili-webui.html' });
	assert(!shellHTML.includes(managementKey));
	assert(!shellHTML.includes('X-Omp-Bili-Access'));

	const bridge = (targets, init) => fetch(`${cpaUrl}/v0/management/plugins/omp-billion-context/webui-data?${targets}`, {
		signal: AbortSignal.timeout(35000), redirect: 'error', ...init,
	});
	const bridgeTarget = target => new URLSearchParams({ target });
	const readWebUI = (target, init) => bridge(bridgeTarget(target), { ...init, headers: managementHeaders });
	for (const headers of [{}, { authorization: `Bearer ${clientKey}` }]) {
		const rejected = await bridge(bridgeTarget('/__bili/overview'), { headers });
		assert.equal(rejected.status, 401);
		await rejected.text();
	}
	for (const target of ['https://outside.invalid/__bili/overview', '//outside.invalid/__bili/overview', '/v1/models',
		'/__bili/overview/extra', '/__bili/../__bili/overview', '/__bili/%6fverview', '/__bili/sessions/a%2Fb/detail',
		'/__bili/sessions/a\\b/detail', '/__bili/config', '/__bili/pricing', '/__bili/resign', '/__bili/upstream', '/__bili/logs', '/__bili/packs',
		'/__bili/packs/templates', '/__bili/packs/user/custom', '/__bili/update/state', '/__bili/update/install', '/__bili/changelog']) {
		const rejected = await readWebUI(target);
		assert.equal(rejected.status, 400, target);
		await rejected.text();
	}
	for (const targets of [new URLSearchParams(), new URLSearchParams([['target', '/__bili/overview'], ['target', '/__bili/sessions']])]) {
		const rejected = await bridge(targets, { headers: managementHeaders });
		assert.equal(rejected.status, 400);
		await rejected.text();
	}
	const telemetryWait = 5000;
	const telemetryPoll = async (accept, failure) => {
		// One deadline for the whole wait, the response body included: the bridge's 35-second
		// timeout cannot stretch the five seconds, and a snapshot whose body arrives after the
		// deadline is never accepted. The timer is ref'd, so a stuck poll cannot leave an
		// unref'd timeout and a hanging await behind.
		const expires = performance.now() + telemetryWait;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), telemetryWait);
		const deadline = new Promise(resolve => controller.signal.addEventListener('abort', () => resolve(undefined), { once: true }));
		try {
			while (true) {
				const response = await readWebUI('/telemetry', { signal: controller.signal }); assert.equal(response.status, 200);
				const snapshot = await Promise.race([response.json(), deadline]);
				if (snapshot === undefined || controller.signal.aborted || performance.now() >= expires) break;
				const found = accept(snapshot);
				if (found !== undefined) return found;
				await delay(20, undefined, { signal: controller.signal });
			}
		} catch (error) {
			if (error?.name !== 'AbortError' && error?.name !== 'TimeoutError') throw error;
		} finally {
			clearTimeout(timer);
		}
		throw Error(failure);
	};
	// The mark waits for the plugin to be idle first: a turn whose client answer already
	// arrived can still be unpublished, and it would otherwise take the seq the checked
	// turn is about to earn.
	const telemetryMark = () => telemetryPoll(
		snapshot => snapshot.active ? undefined : { generation: snapshot.generation, finished: snapshot.finished },
		'Telemetry never published the previous turn before the checked request');
	const lastObservedTurn = async mark => {
		const turn = await telemetryPoll(snapshot => {
			assert.equal(snapshot.generation, mark.generation, 'The checked turn must finish in the same plugin run that started before it');
			return snapshot.recent.find(row => row.seq > mark.finished);
		}, 'Telemetry never published the checked turn');
		assert.equal(turn.seq, mark.finished + 1, `The checked turn must be the next finished one: another turn landed at seq ${turn.seq} after ${mark.finished}`);
		return turn;
	};
	const write = await bridge(bridgeTarget('/__bili/config'), { method: 'POST', headers: managementHeaders });
	assert([404, 405].includes(write.status), `Management bridge accepted or misrouted POST (HTTP ${write.status})`);
	await write.text();
	const engineDirs = () => instanceDirs(dataRoot);
	assert.deepEqual(await engineDirs(), [], 'Reading the shell and making denied requests must not start bili');
	await assert.rejects(stat(join(dataRoot, 'runtime')), { code: 'ENOENT' });

	const saveSummary = (summaryModel, summaryEffort) => bridge(bridgeTarget('/__bili/settings'), { method: 'PUT', headers: { ...managementHeaders, 'content-type': 'application/json' }, body: JSON.stringify({ summaryModel, summaryEffort }) });
	const catalog = await readWebUI('/__bili/summary-models'); assert.equal(catalog.status, 200);
	const models = await catalog.json(); assert.deepEqual(Object.keys(models), ['models']); assert(models.models.includes(model) && models.models.includes(summaryAlias), JSON.stringify(models));
	assert.deepEqual(models.models, [...new Set(models.models)].sort());
	assert.equal((await bridge(bridgeTarget('/__bili/summary-models'), { headers: { authorization: `Bearer ${clientKey}` } })).status, 401);
	assert.equal((await saveSummary('bad\nname')).status, 400);
	const savedMarkers = async () => {
		const response = await readWebUI('/__bili/settings');
		assert.equal(response.status, 200, await response.clone().text());
		return (await response.json()).visibilityMarkers;
	};
	const setMarkers = async (visibilityMarkers, headers = managementHeaders) => bridge(bridgeTarget('/__bili/settings'), {
		method: 'PUT', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ visibilityMarkers }),
	});
	assert.equal((await setMarkers(false, {})).status, 401);
	assert.equal(await savedMarkers(), true);
	assert.equal((await setMarkers(false)).status, 200);
	assert.equal(await savedMarkers(), false);
	const initialOverview = await readWebUI('/__bili/overview');
	assert.equal(initialOverview.status, 200, await initialOverview.clone().text());
	assert.equal((await initialOverview.json()).sessions, 0);
	const runtimeParent = join(dataRoot, 'runtime');
	const installed = (await readdir(runtimeParent, { withFileTypes: true })).filter(entry => entry.isDirectory());
	assert.equal(installed.length, 1, 'Cold startup must publish one complete runtime');
	const runtimeRoot = join(runtimeParent, installed[0].name);
	const completion = JSON.parse(await readFile(join(runtimeRoot, 'version.json'), 'utf8'));
	assert.equal(completion.node_version, '24.22.3');
	const kernelPackage = JSON.parse(await readFile(join(runtimeRoot, 'node_modules/acp-kernel/package.json'), 'utf8'));
	assert.equal(kernelPackage.name, 'acp-kernel');
	assert.equal(kernelPackage.version, '0.0.216', 'The native candidate must load the kernel from standalone 0.1.218');
	assert.equal(completion.kernel_version, kernelPackage.version);
	for (const name of Object.keys(completion.required)) {
		if (!name.startsWith('kernel/') && !name.startsWith('node_modules/acp-kernel/')) continue;
		const expected = await readFile(new URL('../' + name, import.meta.url));
		const actual = await readFile(join(runtimeRoot, name));
		assert(actual.equals(expected), `CPA extracted a different kernel package or worker: ${name}`);
	}
	const originalRuntime = await runtimeSnapshot(runtimeParent);
	assert(originalRuntime.some(file => /\/version\.json$/.test(file.name)));
	assert(originalRuntime.some(file => /\/node(?:\.exe)?$/.test(file.name)));
	assert(originalRuntime.some(file => file.name.endsWith('/kernel/worker.mjs')));
	assert(originalRuntime.some(file => file.name.endsWith('/node_modules/acp-kernel/package.json')));
	assert(!originalRuntime.some(file => file.name.includes('/node_modules/billion-context/')));
	console.log('CPA discovered the Billion Context menu and opened the native bili overview before any model traffic');

	const messages = [{ role: 'user', content: 'Synthetic conversation' }];
	function call(path, body, headers = {}) {
		return fetch(`${cpaUrl}/v1/${path}`, {
			method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(35000),
			headers: { 'content-type': 'application/json', authorization: `Bearer ${clientKey}`, 'x-acp-session': 'smoke-session', ...headers },
		});
	}
	const unauthorized = await fetch(`${cpaUrl}/v1/chat/completions`, { method: 'POST', headers: { authorization: 'Bearer invalid-fixture-key' } });
	assert.equal(unauthorized.status, 401);
	await unauthorized.text();
	assert.equal(requests.length, 0, 'Rejected traffic must not reach the provider');
	const installationCache = async () => (await (await readWebUI('/__bili/overview')).json()).cpaCache?.windows;
	const emptyWindow = (await installationCache())['6h'];
	assert.equal(emptyWindow.observed, 0);
	assert.equal(emptyWindow.hitTokens, null);
	cacheProbe = { prompt_tokens_details: { cached_tokens: 80 } };
	try {
		const bypass = await call('chat/completions', { model, n: 2, messages });
		assert.equal(bypass.status, 200, await bypass.text());
	} finally { cacheProbe = undefined; }
	assert.equal(requests.length, 1);
	assert.equal(requests[0].body.tools?.length ?? 0, 0);
	await eventually(async () => (await installationCache())['6h'].observed === 1, 'CPA usage for the bypassed request did not reach the dashboard');
	const windows = await installationCache();
	for (const period of ['6h', '24h']) {
		const w = windows[period];
		assert.deepEqual([w.observed, w.measured, w.hitTokens, w.missTokens], [1, 1, '80', '20']);
	}
	assert.equal((await (await readWebUI('/__bili/overview')).json()).cache.exact.observedCalls, 0);
	console.log('CPA bypass: one provider call, 80 cache reads and 20 misses; bili session counters unchanged');

	// A client that sends no usable session header is still compressed: the
	// plugin identifies the conversation by its opening turn and keeps it scoped
	// per caller, model and protocol, so refusing here would leave such a client
	// uncompressed for good.
	const anonymous = await call('chat/completions', { model, max_tokens: 1000, messages }, { 'x-acp-session': '' });
	const anonymousBody = await anonymous.text();
	assert.equal(anonymous.status, 200, anonymousBody);
	assert.equal(requests.at(-1).body.model, target);
	assert(requests.at(-1).body.tools?.some(tool => ['acp_status', 'compress', 'acp_compress'].includes(tool.function?.name ?? tool.name)),
		'An unidentified conversation must still reach bili, which carries its own tools');
	const account = requests.at(-1).auth;
	assert([upstreamKey, 'synthetic-cpa-backup'].some(key => account === `Bearer ${key}`));

	const multi = await call('chat/completions', { model, n: 2, stream: true, messages: [{ role: 'user', content: 'TWO_NATIVE_CHOICES' }] });
	const choicesWire = await multi.text(); assert.equal(multi.status, 200, choicesWire);
	assert.match(choicesWire, /lookup_alpha/); assert.match(choicesWire, /lookup_beta/);
	assert.equal(requests.at(-1).body.tools?.length ?? 0, 0, 'Multiple choices must bypass the ACP executor entirely');

	for (const [path, input] of [['chat/completions', { messages }], ['responses', { input: messages }]]) {
		for (const stream of [false, true]) {
			let release;
			if (stream) streamTail = new Promise(done => { release = done; });
			try {
				const result = await call(path, { model, ...input, stream });
				assert.equal(result.status, 200);
				if (stream) {
					assert.match(result.headers.get('content-type'), /text\/event-stream/);
					const reader = result.body.getReader();
					const decoder = new TextDecoder();
					let prefix = '';
					while (!prefix.includes('smoke-ok')) {
						const chunk = await reader.read();
						assert(!chunk.done, 'Provider is still waiting to finish. The first text must already arrive.');
						prefix += decoder.decode(chunk.value, { stream: true });
					}
					release();
					while (!(await reader.read()).done) { }
				} else {
					assert.match(await result.text(), /smoke-ok/);
				}
			} finally {
				release?.();
				streamTail = undefined;
			}
			const received = requests.at(-1);
			assert.equal(received.path, '/v1/chat/completions');
			assert.equal(received.body.model, target);
			assert.equal(received.auth, account);
			console.log(`${path}, ${stream ? 'streaming' : 'JSON'}: CPA selected the configured provider model and account`);
		}
	}
	assert(requests.some(({ body }) => body.tools?.some(tool => ['acp_status', 'compress', 'acp_compress'].includes(tool.function?.name ?? tool.name))), 'The real billion-context process should inject context management tools');

	// DSH reaches CPA over the Anthropic endpoint. Without this path the plugin
	// never sees the request and the provider rejects an oversized history.
	// call() already sends X-Acp-Session, so no second identifier is added:
	// two different values would make the request ambiguous and skip bili.
	// bili declares its compression tool in Anthropic shape, so the provider
	// receiving that tool is proof the request went through bili rather than
	// the ordinary CPA route.
	const claudeSession = 'smoke-claude';
	for (const stream of [false, true]) {
		let release;
		if (stream) streamTail = new Promise(done => { release = done; });
		try {
			const result = await call('messages', {
				model, max_tokens: 1000, system: 'smoke system prompt', stream,
				messages: [{ role: 'user', content: 'Synthetic conversation' }],
			}, { 'x-acp-session': claudeSession });
			assert.equal(result.status, 200);
			if (stream) {
				assert.match(result.headers.get('content-type'), /text\/event-stream/);
				const reader = result.body.getReader();
				const decoder = new TextDecoder();
				let prefix = '';
				while (!prefix.includes('smoke-ok')) {
					const chunk = await reader.read();
					assert(!chunk.done, 'The first Anthropic text must arrive before the provider finishes.');
					prefix += decoder.decode(chunk.value, { stream: true });
				}
				assert.match(prefix, /event: content_block_delta/, 'Anthropic frames need their event line');
				release();
				while (!(await reader.read()).done) { }
			} else {
				assert.match(await result.text(), /smoke-ok/);
			}
		} finally {
			release?.();
			streamTail = undefined;
		}
		const received = requests.at(-1);
		assert.equal(received.body.model, target);
		assert.equal(received.auth, account);
		const sessions = await (await readWebUI('/__bili/sessions?page=1&pageSize=20')).json();
		const anthropicSessions = (sessions.sessions ?? []).filter(item => item.protocol === 'claude').length;
		assert(anthropicSessions > 0, 'bili must record the Anthropic conversation');
		assert(received.body.tools?.some(tool => ['acp_status', 'compress', 'acp_compress'].includes(tool.name ?? tool.function?.name)),
			`An Anthropic request must carry bili's own tool, which proves it entered bili. tools=${JSON.stringify(received.body.tools?.map(tool => tool.name ?? tool.function?.name))}`);
		console.log(`messages, ${stream ? 'streaming' : 'JSON'}: CPA routed the Anthropic endpoint through bili`);
	}
	const opaque = await call('responses', { model, input: [{ type: 'reasoning', encrypted_content: 'opaque-fixture', summary: [] }, ...messages] });
	const opaqueBody = await opaque.text();
	assert.equal(opaque.status, 200, opaqueBody);
	assert.equal(requests.at(-1).body.tools?.length ?? 0, 0, 'Encrypted continuation must stay on the ordinary CPA route');
	const protectedInput = {
		model, reasoning: { context: 'current_turn' }, max_output_tokens: 1000, input: [
			...messages,
			{ type: 'reasoning', id: 'rs_fixture', encrypted_content: 'synthetic-blob', summary: [] },
			{ type: 'function_call', id: 'fc_fixture', call_id: 'call_fixture', name: 'lookup', arguments: '{}' },
			{ type: 'function_call_output', call_id: 'call_fixture', output: 'done' },
			{ role: 'user', content: 'Start the next turn.' },
		]
	};
	for (const storage of [{}, { store: true }]) {
		const start = requests.length;
		const clientTool = { type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } };
		const stored = await call('responses', { model, input: messages, tools: [clientTool], stream: true, ...storage }, { 'x-acp-session': 'stored-replay' });
		const wire = await stored.text(); assert.equal(stored.status, 200, wire);
		const events = wire.split(/\r?\n/).filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
		const created = events.find(e => e.type === 'response.created')?.response.id;
		assert(created); assert.equal(events.find(e => e.type === 'response.completed')?.response.id, created);
		assert.equal(requests.length - start, 1); assert.deepEqual(requests.at(-1).body.tools.map(t => t.function?.name ?? t.name), ['lookup']);
	}
	const priorSkips = async () => (await (await readWebUI('/bypass')).json()).formats?.['openai-response']?.previous_response_id ?? 0;
	const beforeDelta = await priorSkips();
	const protectedReply = await call('responses', protectedInput, { 'x-acp-session': 'protected-responses' });
	assert.equal(protectedReply.status, 200, await protectedReply.text());
	assert(requests.at(-1).body.tools?.some(tool => tool.function?.name === 'compress'), 'Identified full replay must enter bili through CPA');
	const delta = await call('responses', { ...protectedInput, previous_response_id: 'resp_fixture' });
	await delta.text();
	assert.equal(await priorSkips(), beforeDelta + 1, 'A server-side continuation must bypass the executor');
	console.log('CPA compressed an eligible Responses replay and kept its server-side continuation native');
	for (const query of ['alt=sse', '$alt=sse']) {
		const sse = await call(`chat/completions?${query}`, { model, messages, stream: true });
		const sseBody = await sse.text();
		assert.equal(sse.status, 200, sseBody);
		assert.match(sse.headers.get('content-type'), /text\/event-stream/);
		assert.match(sseBody, /smoke-ok/);
		assert(requests.at(-1).body.tools?.length, 'CPA normalizes explicit SSE to the standard compression path');
	}
	const alternate = await call('chat/completions?alt=json', { model, messages });
	const alternateBody = await alternate.text();
	assert.equal(alternate.status, 200, alternateBody);
	assert.equal(requests.at(-1).body.tools?.length ?? 0, 0, 'Alternate modes must stay on the ordinary CPA route');
	console.log('Bundled bili injected tools; unsupported requests bypassed it');

	const overview = await readWebUI('/__bili/overview');
	assert.equal(overview.status, 200);
	const counters = await overview.json();
	assert(counters.sessions > 0 && counters.cpaCompression, JSON.stringify(counters));
	const sessions = await readWebUI('/__bili/sessions?page=1&pageSize=20');
	assert.equal(sessions.status, 200);
	const sessionPage = await sessions.json();
	const session = sessionPage.sessions.find(item => !item.legacy);
	assert(session?.id, 'The native Sessions list must include a live session from the model requests');
	const detail = await readWebUI(`/__bili/sessions/${encodeURIComponent(session.id)}/detail`);
	assert.equal(detail.status, 200);
	assert.equal((await detail.json()).session.id, session.id);
	console.log('Native Overview and Sessions reflected CPA model requests');

	assert(requests.every(request => request.engineToken === undefined), 'Private worker state must not reach the provider');

	const history = Array.from({ length: 12 }, (_, index) => ({
		role: index % 2 ? 'assistant' : 'user',
		content: `Turn ${index}: ${(index < 4 ? `${foldMarker}${index} ` : 'Recent synthetic context ').repeat(320)}`,
	}));
	const setHandoffHistory = handoffHistory => bridge(bridgeTarget('/__bili/settings'), {
		method: 'PUT', headers: { ...managementHeaders, 'content-type': 'application/json' }, body: JSON.stringify({ handoffHistory }),
	});
	assert.equal((await (await readWebUI('/__bili/settings')).json()).handoffHistory, false);
	const enabledHandoff = await setHandoffHistory(true);
	assert.equal(enabledHandoff.status, 200);
	assert.equal((await enabledHandoff.json()).visibilityMarkers, false);
	const beforeFold = requests.length;
	const folded = await call('chat/completions', { model, stream: true, messages: history, prompt_cache_key: 'existing-cache-key' }, { 'x-acp-session': 'smoke-compress' });
	const foldedText = await folded.text();
	assert.equal(folded.status, 200, foldedText);
	assert.match(foldedText, /smoke-ok/);
	assert.match(foldedText, /Preparing the fold/);
	assert.equal((foldedText.match(/\[DONE\]/g) ?? []).length, 1);
	assert(!foldedText.includes('[ACP]'), 'Disabling notifications must keep markers out of client output');
	assert(!foldedText.includes('call_smoke'), 'The client must not execute the compression tool');
	assert(requestedFold);
	const replay = requests.slice(beforeFold + 1).find(({ body }) => JSON.stringify(body.messages).includes(foldSummary));
	assert(replay, 'billion-context must replay the request with the model-generated summary');
	const replayInput = JSON.stringify(replay.body.messages);
	assert(!replayInput.includes(`${foldMarker}1 `.repeat(10)), 'The folded assistant reply must leave the wire');
	assert(replayInput.includes(history[0].content) && replayInput.includes(history[2].content), 'Both surrounding user turns must survive verbatim');
	assert(replayInput.includes('Turn 11:'), 'The replay must preserve the recent conversation');
	const cacheFields = body => ({ key: body.prompt_cache_key, model: body.model });
	const anchor = replay.body.messages.findIndex(item => JSON.stringify(item).includes(foldSummary));
	assert(anchor >= 0, 'Fold replay has a summary anchor');
	assert.equal(JSON.stringify(replay.body.messages.slice(0, anchor)), JSON.stringify(requests[beforeFold].body.messages.slice(0, anchor)), 'The fold must preserve the provider prefix before its anchor');
	assert.equal(replay.body.prompt_cache_key, 'existing-cache-key');
	assert.deepEqual(cacheFields(replay.body), cacheFields(requests[beforeFold].body));
	assert.equal(replay.auth, account, 'The replay stays on the same available fill-first account');

	const followup = [...history, { role: 'user', content: 'Continue the previous task.' }, { role: 'assistant', content: 'smoke-ok' }, { role: 'user', content: 'Next turn after folding' }];
	const cycleHeaders = { 'x-acp-session': 'smoke-compress' };
	const next = await call('chat/completions', { model, stream: true, messages: followup, prompt_cache_key: 'existing-cache-key' }, cycleHeaders);
	const nextText = await next.text();
	assert.equal(next.status, 200, nextText);
	const nextBody = requests.at(-1).body;
	assert.equal(JSON.stringify(nextBody.messages.slice(0, anchor + 1)), JSON.stringify(replay.body.messages.slice(0, anchor + 1)), 'The next request keeps the provider prefix through the summary');
	assert.deepEqual(cacheFields(nextBody), cacheFields(replay.body));
	assert.equal(requests.at(-1).auth, account);

	const other = await call('chat/completions', { model, stream: true, messages: followup, prompt_cache_key: 'existing-cache-key' }, { ...cycleHeaders, authorization: ['Bearer', 'synthetic-other-client'].join(' ') });
	const otherText = await other.text();
	assert.equal(other.status, 200, otherText);
	assert(!JSON.stringify(requests.at(-1).body.messages).includes(foldSummary), 'A second CPA client must not inherit the first client’s summary');
	const savedSessions = async () => {
		const response = await readWebUI('/__bili/sessions?page=1&pageSize=100');
		assert.equal(response.status, 200);
		return (await response.json()).sessions;
	};
	const foldedRows = (await savedSessions()).filter(row => row.blocks > 0);
	assert.equal(foldedRows.length, 1, 'Only the original caller folded this fixture');
	const foldedSessionId = foldedRows[0].id;
	assert(foldedSessionId);
	const streamPayback = (await (await readWebUI(`/__bili/sessions/${foldedSessionId}/detail`)).json()).payback;
	assert.equal(streamPayback?.requests, 2, 'Both protocol-complete streamed replies carried the saved summary');
	console.log('Bundled bili folded history; CPA preserved the account, cache key and prefix; caller state stayed isolated');

	// Keep the offered history oversized while leaving enough assistant output to reclaim.
	const largeStoredInput = Array.from({ length: 32 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: (`STORED_HISTORY_${i} `).repeat(i % 2 ? 3600 : 1200) }));
	largeStoredInput.push({ role: 'user', content: 'Return the final answer.' });
	const storedStart = requests.length;
	summaryMode = 'json';
	try {
		const result = await call('responses', { model, input: largeStoredInput, stream: true, tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }] }, { 'x-acp-session': 'stored-under-pressure' });
		const wire = await result.text(); assert.equal(result.status, 200, wire); assert.match(wire, /smoke-ok/);
		const seen = requests.slice(storedStart).map(r => r.body);
		const main = seen.filter(b => b.stream), auxiliary = seen.filter(b => !b.stream);
		assert.equal(main.length, 2, 'The fixture refuses one still-oversized projection before recovery');
		assert.equal(seen[1], main[0], 'Only one advisory summary precedes the provider’s refusal');
		assert(auxiliary.length > 1 && auxiliary.length <= 9, 'Recovery can make at most eight provider calls after the advisory fold');
		const pairs = auxiliary.map(excerptInputs).filter(Boolean);
		assert(pairs.length > 0 && pairs.every(group => group.length >= 2 && group.length <= 16), 'At least one paid request must serve disjoint ranges within the configured cap');
		assert.equal((wire.match(/event: response\.completed\r?\n/g) ?? []).length, 1);
		const final = seen.at(-1);
		assert.equal(final, main[1]);
		assert(JSON.stringify(main[0].messages).length > 750000 && JSON.stringify(final.messages).length <= 750000);
		assert.deepEqual(final.tools, main[0].tools);
		assert.deepEqual(final.tools.map(t => t.function?.name ?? t.name), ['lookup']);
		const expectedUsers = largeStoredInput.filter(m => m.role === 'user').map(m => m.content);
		const exactUsers = new Set(expectedUsers);
		assert.deepEqual(final.messages.filter(m => m.role === 'user' && exactUsers.has(m.content)).map(m => m.content), expectedUsers);
		for (const parts of pairs.flat()) {
			const part = parts[0].text.trim();
			const sourceIndex = Number(/STORED_HISTORY_(\d+) /.exec(part)?.[1]);
			assert(sourceIndex > 0 && sourceIndex % 2 === 1, 'The selected excerpt must belong to an eligible assistant answer');
			const before = final.messages.findIndex(m => m.content === largeStoredInput[sourceIndex - 1].content);
			const after = final.messages.findIndex(m => m.content === largeStoredInput[sourceIndex + 1].content);
			assert(final.messages.slice(before + 1, after).some(m => typeof m.content === 'string' && m.content.includes(part)), 'Its own source excerpt must stay between its question and the next question');
			assert(!final.messages.some(m => m.content === largeStoredInput[sourceIndex].content));
		}
		assert(JSON.stringify(final.messages).includes(preflightSummary)); assert(JSON.stringify(final.messages).includes('STORED_HISTORY_0 '.repeat(10))); assert(!JSON.stringify(final.messages).includes('STORED_HISTORY_1 '.repeat(10))); assert(JSON.stringify(final.messages).includes('Return the final answer.'));
		const onlyUser = 'do not rewrite this instruction '.repeat(30000);
		const start = requests.length;
		const refused = await call('responses', { model, input: [{ role: 'user', content: onlyUser }], stream: true, tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }] }, { 'x-acp-session': 'stored-user-only' });
		await refused.text(); assert(refused.status >= 400, 'Do not fabricate a successful fold when only user text exceeds the limit');
		const attempts = requests.slice(start);
		assert.equal(attempts.length, 1); assert(attempts[0].body.messages.some(m => m.role === 'user' && m.content === onlyUser));
		const existing = new Set((await savedSessions()).map(row => row.id));
		const beforeInvalid = requests.length;
		swapExcerpts = true;
		const invalid = await call('responses', { model, input: largeStoredInput, stream: true, tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }] }, { 'x-acp-session': 'stored-recovery-crossed-excerpts' });
		await invalid.text(); assert(invalid.status >= 400, 'Never accept an excerpt selected from the other range');
		const invalidCalls = requests.slice(beforeInvalid).map(r => r.body);
		assert.equal(invalidCalls.filter(b => b.stream).length, 1, 'No main retry after an invalid selection');
		assert(invalidCalls.length <= 10 && excerptInputs(invalidCalls.at(-1)), 'The invalid selection stops further spending');
		const added = (await savedSessions()).filter(row => !existing.has(row.id));
		assert.equal(added.length, 1); assert.equal(added[0].blocks, 1, 'Keep only the earlier advisory fold; nothing from the rejected recovery batch');
		console.log('stored Responses: safe pooled recovery, atomic refusal of crossed excerpts, no fold for user-only input');
	} finally { summaryMode = undefined; swapExcerpts = false; }

	summaryMode = 'nonpositive';
	try {
		for (const [mode, store, exceeds] of [['explicit', true, false], ['default', undefined, false], ['real-overflow', true, true], ['no-visible-text', true, false]]) {
			const emptyTitle = 'Verify the refusal-only summary diagnostic.';
			summaryMode = mode === 'no-visible-text' ? 'empty' : 'nonpositive';
			const input = [
				{ role: 'user', content: mode === 'no-visible-text' ? emptyTitle : 'Keep my work as written.' },
				{ role: 'assistant', content: 'A'.repeat(5000) },
				{ role: 'user', content: 'Keep this decision too.' },
				{ role: 'assistant', content: 'B'.repeat(129000) },
				{ role: 'user', content: 'No need to rewrite my notes.' },
				{ role: 'assistant', content: 'C'.repeat(40000) },
				...Array.from({ length: 12 }, (_, i) => ({ role: 'user', content: `Keep instruction ${i}` })),
				{ role: 'user', content: 'Your active work: ' + 'x'.repeat(exceeds ? 800000 : 500000) },
			];
			const payload = { model, input, store, stream: true, prompt_cache_key: 'advisory-keep-prefix', tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }] };
			const start = requests.length;
			const mark = mode === 'no-visible-text' ? await telemetryMark() : undefined;
			const result = await call('responses', payload, { 'x-acp-session': 'advisory-refused-' + mode });
			const wire = await result.text();
			if (exceeds) assert(result.status >= 400, wire);
			else {
				assert.equal(result.status, 200, wire);
				assert.equal((wire.match(/event: response\.completed\r?\n/g) ?? []).length, 1);
				assert.match(wire, /smoke-ok/);
			}
			const attempts = requests.slice(start).map(r => r.body);
			assert.equal(attempts.length, 2, 'Refused advisory followed by one main request, never another summary');
			const [summary, main] = attempts;
			assert.equal(summary.stream, false);
			assert(JSON.stringify(summary.messages).includes('A'.repeat(5000)));
			assert.equal(main.stream, true);
			assert(main.messages.some(m => m.role === 'assistant' && m.content === input[1].content));
			assert(main.messages.some(m => m.role === 'user' && m.content === input.at(-1).content));
			assert.deepEqual(main.tools.map(t => t.function?.name ?? t.name), ['lookup']);
			if (mode === 'explicit') {
				const baselineStart = requests.length;
				const baseline = await call('responses?alt=json', payload, { 'x-acp-session': 'native-advisory-comparison' });
				assert.equal(baseline.status, 200, await baseline.text());
				assert.equal(requests.length, baselineStart + 1);
				assert.deepEqual(main, requests.at(-1).body, 'The same CPA route must translate an unchanged prepared request like the bypass route');
			}
			if (mode === 'no-visible-text') {
				const measuredRefusal = await lastObservedTurn(mark);
				assert.equal(measuredRefusal.folds.advisory_rejected, 1);
				assert.equal(measuredRefusal.main_calls, 1); assert.equal(measuredRefusal.summary_calls, 1);
				assert(!measuredRefusal.folds.advisory_saved);
				const list = await (await readWebUI('/__bili/sessions?q=' + encodeURIComponent(emptyTitle))).json();
				assert.equal(list.sessions.length, 1);
				const detail = await (await readWebUI(`/__bili/sessions/${list.sessions[0].id}/detail`)).json();
				assert.equal(detail.blocks.length, 0);
				assert.equal(detail.events.filter(e => e.kind === 'rejected' && e.message.includes('No visible summary')).length, 1);
			}
		}
		console.log('CPA stored Responses: a rejected advisory fold leaves the main request intact and never costs a second auxiliary call');
	} finally { summaryMode = undefined; }

	for (const kind of ['format', 'length']) {
		const notifications = kind === 'length';
		assert.equal((await setMarkers(notifications)).status, 200);
		repair = { kind, calls: 0 };
		const start = requests.length;
		const result = await call('chat/completions', { model, messages: history }, { 'x-acp-session': 'smoke-repair-' + kind });
		const message = await result.text();
		assert.equal(result.status, 200, message);
		assert.equal(repair.calls, 3, 'One rejected tool, one repaired tool and one final answer');
		const { latestFold } = await (await readWebUI('/__bili/overview')).json();
		const detail = await (await readWebUI(`/__bili/sessions/${latestFold.session.id}/detail`)).json();
		assert.deepEqual(detail.payback, latestFold.payback);
		assert.equal(detail.payback.requests, 1, 'Only the final provider request carried the committed fold');
		const first = detail.payback.firstReplay;
		assert.equal(first?.state, 'observed');
		assert.equal(first.readTokens, 2, 'Use the final response, not the private tool call that read 80 tokens');
		assert.equal(first.originalItems, history.length);
		assert(Number.isInteger(first.unchangedItems) && first.unchangedItems < first.originalItems);
		assert.equal(first.controlsChanged, true, 'ACP tools were added to the CPA request');
		assert.equal(detail.payback.status, 'measuring');
		assert(Number.isSafeInteger(detail.payback.rereadTokens));
		console.log('CPA fold payback: identical receipt in Overview and Session; one observed replay, no extra model call');
		assert.match(message, /smoke-ok/);
		assert(!message.includes('call_repair_') && !message.includes('x'.repeat(100)));
		assert.equal(message.includes('[ACP]'), notifications, 'Only the successful marker is visible, and only when enabled');
		assert(JSON.stringify(requests[start + 2].body.messages).includes(foldSummary));
		assert(!JSON.stringify(requests[start + 2].body.messages).includes(`${foldMarker}1 `.repeat(10)));
		repair = undefined;
	}
	assert.equal((await setMarkers(false)).status, 200);
	for (const [path, body, endType] of [['messages', { messages: history, max_tokens: 1200 }, 'message_stop'], ['responses', { input: history, store: false }, 'response.completed']]) {
		preambleProbe = true;
		const reply = await call(path, { model, stream: true, ...body }, { 'x-acp-session': 'prelude-' + path }); const output = await reply.text();
		assert.equal(reply.status, 200, output); assert.match(output, /Preparing the fold/); assert.match(output, /smoke-ok/); assert(!output.includes('call_smoke'));
		const frames = output.split(/\r?\n/).filter(x => x.startsWith('data: {')).map(x => JSON.parse(x.slice(6)));
		assert.equal(frames.filter(x => x.type === endType).length, 1, 'Only the final round may close ' + path);
		assert.equal(frames.filter(x => x.type === (path === 'messages' ? 'message_start' : 'response.created')).length, 1, 'All rounds share one envelope');
		console.log(`${path}: visible preamble, private fold, final answer, one client envelope`);
	}
	const cacheStats = (await (await readWebUI('/__bili/overview')).json()).cache;
	assert(cacheStats.reported > 0 && cacheStats.reported <= cacheStats.requests);
	assert(cacheStats.readTokens > 0 && cacheStats.ratio > 0 && cacheStats.ratio <= 1);
	assert.equal(cacheStats.beforeFold?.ratio, 0.8, JSON.stringify(cacheStats));
	assert.equal(cacheStats.afterFold?.ratio, 0.4, JSON.stringify(cacheStats));
	console.log(JSON.stringify({ fixture: 'provider-cache', beforeFold: cacheStats.beforeFold.ratio, afterFold: cacheStats.afterFold.ratio, reported: cacheStats.reported, attempts: cacheStats.requests }));
	console.log('The fixture reported cache usage before and after an actual fold; missing reports are not cache misses');

	async function eventually(check, message, milliseconds = 10000) {
		const deadline = Date.now() + milliseconds;
		do {
			if (await check()) return;
			await delay(50);
		} while (Date.now() < deadline);
		assert.fail(`${message}\n${cpa.log}`);
	}
	async function reconfigure(priority) {
		const response = await fetch(`${cpaUrl}/v0/management/plugins/omp-billion-context/config`, {
			method: 'PUT', headers: { ...managementHeaders, 'content-type': 'application/json' },
			body: JSON.stringify({ enabled: true, priority }), signal: AbortSignal.timeout(3000),
		});
		assert.equal(response.status, 200, await response.text());
		await eventually(async () => {
			const listing = await fetch(`${cpaUrl}/v8/management/plugins`, { headers: managementHeaders, signal: AbortSignal.timeout(2000) });
			assert.equal(listing.status, 200);
			const plugin = (await listing.json()).plugins.find(item => item.id === 'omp-billion-context');
			return plugin?.registered && plugin.effective_enabled && plugin.priority === priority;
		}, `CPA did not finish reconfigure with priority ${priority}`);
	}
	async function assertStoredFold() {
		const row = (await savedSessions()).find(item => item.id === foldedSessionId);
		assert(row, 'The historic session must be in the WebUI before the client sends any replay');
		const response = await call('chat/completions', { model, stream: true, messages: followup, prompt_cache_key: 'existing-cache-key' }, cycleHeaders);
		const text = await response.text();
		assert.equal(response.status, 200, text);
		assert.match(text, /smoke-ok/);
		const received = requests.at(-1).body;
		assert(JSON.stringify(received.messages).includes(foldSummary), 'The restored engine must send the previous summary');
		assert(!JSON.stringify(received.messages).includes(`${foldMarker}1 `.repeat(10)), 'The restored engine must omit the folded originals');
		assert.deepEqual(cacheFields(received), cacheFields(replay.body));
		const otherClient = await call('chat/completions', { model, stream: true, messages: followup, prompt_cache_key: 'existing-cache-key' }, { ...cycleHeaders, authorization: ['Bearer', 'synthetic-other-client'].join(' ') });
		assert.equal(otherClient.status, 200, await otherClient.text());
		assert(!JSON.stringify(requests.at(-1).body.messages).includes(foldSummary), 'Restoration must keep CPA callers isolated');
	}
	async function coldRecovery() {
		await assertStoredFold();
		assert.equal(await savedMarkers(), false);
		assert.deepEqual(await runtimeSnapshot(runtimeParent), originalRuntime, 'Recovery reuses the immutable runtime');
	}
	async function publishLibrary(version, source) {
		const staged = join(scratch, `replacement-${version}${extname(pluginPath)}`);
		if (source) await copyFile(source, staged);
		else await writeFile(staged, 'invalid native library fixture\n');
		const destination = join(pluginDir, `omp-billion-context-v${version}${extname(pluginPath)}`);
		await rename(staged, destination);
		return destination;
	}

	await reconfigure(11);
	const preserved = await call('chat/completions', { model, stream: true, messages: followup, prompt_cache_key: 'existing-cache-key' }, cycleHeaders);
	assert.equal(preserved.status, 200, await preserved.text());
	assert.equal(JSON.stringify(requests.at(-1).body.messages.slice(0, anchor + 1)), JSON.stringify(replay.body.messages.slice(0, anchor + 1)), 'Ordinary reconfigure must preserve the summary and provider prefix');
	assert.deepEqual(cacheFields(requests.at(-1).body), cacheFields(replay.body));

	let releaseBusy;
	streamTail = new Promise(done => { releaseBusy = done; });
	try {
		const held = await call('chat/completions', { model, messages, stream: true }, { 'x-acp-session': 'held-replacement-stream' });
		assert.equal(held.status, 200);
		const reader = held.body.getReader();
		const decoder = new TextDecoder();
		let text = '';
		while (!text.includes('smoke-ok')) {
			const chunk = await reader.read();
			assert(!chunk.done, 'Busy replacement fixture must hold a live stream');
			text += decoder.decode(chunk.value, { stream: true });
		}
		const logStart = cpa.log.length;
		const invalidBusy = await publishLibrary(fixtureVersion(1));
		const started = Date.now();
		await reconfigure(12);
		await eventually(() => cpa.log.slice(logStart).includes('plugin quiesce failed'), 'Held stream did not refuse replacement');
		assert(Date.now() - started < 6500, 'CPA must receive bounded busy refusal without canceling the stream');
		assert(!cpa.log.slice(logStart).includes('failed to load plugin'), 'Busy quiesce must abort before invalid-library loading');
		await rm(invalidBusy, { force: true });
		releaseBusy();
		for (; ;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			text += decoder.decode(chunk.value, { stream: true });
		}
		assert.match(text, /\[DONE\]/, 'The refused replacement must let the original stream finish normally');
	} finally {
		releaseBusy?.();
		streamTail = undefined;
	}
	console.log('Ordinary reconfigure preserved the engine, summary and prefix; held streaming replacement returned busy and finished normally');

	const failureStart = cpa.log.length;
	const invalid = await publishLibrary(fixtureVersion(2));
	await reconfigure(13);
	await eventually(() => cpa.log.slice(failureStart).split('\n').some(line => line.includes('failed to load plugin omp-billion-context from') && line.includes(basename(invalid))), 'Invalid replacement did not fail in the native loader after quiesce');
	await rm(invalid, { force: true });
	await coldRecovery();
	console.log('Invalid-library loading failed after old quiesce; CPA rollback resumed a fresh lazy engine with complete client history');

	if (replacementLibrary) {
		const reloadStart = cpa.log.length;
		activeLibrary = await publishLibrary(fixtureVersion(3), replacementLibrary);
		await reconfigure(14);
		await eventually(() => cpa.log.slice(reloadStart).split('\n').some(line => line.includes('plugin hot reloaded') && line.includes(basename(activeLibrary))), 'Valid path-changing replacement did not become active');
		await coldRecovery();
		console.log('A distinct native image replaced the old path, released its engine and private instance, and reused the shared runtime');
	} else {
		console.log('Successful native-image replacement was not exercised; pass a distinct same-source replacement library as the third argument');
	}
	async function setEnabled(enabled) {
		const response = await fetch(`${cpaUrl}/v0/management/plugins/omp-billion-context/enabled`, {
			method: 'PATCH', headers: { ...managementHeaders, 'content-type': 'application/json' },
			body: JSON.stringify({ enabled }), signal: AbortSignal.timeout(3000),
		});
		assert.equal(response.status, 200, await response.text());
		let entry;
		await eventually(async () => {
			const listing = await fetch(`${cpaUrl}/v8/management/plugins`, { headers: managementHeaders, signal: AbortSignal.timeout(2000) });
			assert.equal(listing.status, 200);
			entry = (await listing.json()).plugins.find(item => item.id === 'omp-billion-context');
			return entry?.enabled === enabled && entry.registered === enabled && entry.effective_enabled === enabled;
		}, `CPA did not finish setting plugin enabled=${enabled}`);
		assert.equal(resolve(entry.path), activeLibrary, 'Disable/re-enable must keep the same selected library');
		return entry;
	}
	const nativeHistory = Array.from({ length: 37 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `${decision} Step ${i}: ` + `trace_${i} `.repeat(2700) }));
	const nativeHeaders = { 'x-acp-session': 'provider-owned-replay', 'anthropic-beta': 'compact-2026-01-12' };
	const edits = { edits: [{ type: 'compact_20260112' }] };
	const checkpoint = { type: 'compaction', content: 'Native checkpoint: preserve the original outcome.' };
	const baseNative = { model: nativeModel, max_tokens: 512, messages: nativeHistory };
	assert.equal((await saveSummary(summaryAlias, 'medium')).status, 200);
	const beforeAux = auxiliary.length;
	const seed = await call('messages', baseNative, nativeHeaders);
	assert.equal(seed.status, 200, await seed.text());
	assert(auxiliary.length > beforeAux, 'The positive control must exercise the configured summary provider');
	assert(auxiliary.slice(beforeAux).every(b => b.reasoning_effort === 'medium'), 'Messages caller must reach the registered summary receiver with its saved effort');
	assert(JSON.stringify(nativeRequests.at(-1).body.messages).includes(summaryReceipt), 'The native receiver must first see an actual bili fold in this history');

	// Replay witness: a saved fold is bound to the exact history that produced it.
	// The successful and the failed tool pair differ only in is_error, so the
	// provider's own ingress shows whether the corrected error or the stale
	// summary arrived. Everything below is read from the receiver, not from a
	// decision label.
	const witnessTool = { name: 'lookup', description: 'Synthetic witness lookup', input_schema: { type: 'object', properties: { query: { type: 'string' } } } };
	const witnessCallId = 'toolu_witness_fixture';
	const witnessResult = `synthetic tool output witnessresult: ${decision} ` + 'row evidence '.repeat(1500);
	const witnessHistory = isError => [
		{ role: 'user', content: `${decision} Keep this instruction.` },
		{ role: 'assistant', content: [{ type: 'tool_use', id: witnessCallId, name: 'lookup', input: { query: 'synthetic rows' } }] },
		{ role: 'user', content: [{ type: 'tool_result', tool_use_id: witnessCallId, content: witnessResult, is_error: isError }] },
		...Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `Witness ${i}: ${decision} ` + (`witness_${i} `).repeat(1600) })),
		{ role: 'user', content: 'Continue the synthetic witness task.' },
	];
	const witnessBody = isError => ({ model: nativeModel, max_tokens: 512, tools: [witnessTool], messages: witnessHistory(isError) });
	const witnessHeaders = { 'x-acp-session': 'replay-witness-messages' };
	const blockText = block => typeof block?.content === 'string' ? block.content : (block?.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('');
	const toolResultOf = body => body.messages.flatMap(m => Array.isArray(m.content) ? m.content : []).find(block => block?.type === 'tool_result' && block.tool_use_id === witnessCallId);
	const toolNamesOf = body => (body.tools ?? []).map(tool => tool.name ?? tool.function?.name);
	const witnessAppend = [...witnessHistory(false), { role: 'assistant', content: [{ type: 'text', text: 'native-ok' }] }, { role: 'user', content: 'Witness append: keep the saved fold.' }];

	const unsafeHistory = [
		{ role: 'user', content: 'Inspect the synthetic lookup.' },
		{
			role: 'assistant', content: [
				{ type: 'thinking', thinking: 'Synthetic private reasoning.', signature: 'fixture-signature' },
				{ type: 'text', text: 'Old visible lookup decision. '.repeat(475) },
				{ type: 'tool_use', id: witnessCallId, name: 'lookup', input: { query: 'x'.repeat(8000) } },
			]
		},
		{ role: 'user', content: [{ type: 'tool_result', tool_use_id: witnessCallId, content: 'Oversized lookup output '.repeat(12000) }] },
		...Array.from({ length: 30 }, (_, i) => ({ role: 'user', content: `Synthetic follow-up ${i}` })),
		{ role: 'user', content: 'Keep the latest request intact. ' + 'latest user text '.repeat(36000) },
	];
	const unsafeBody = { ...witnessBody(false), messages: unsafeHistory };
	const nativeBaseline = await call('messages', { ...unsafeBody, context_management: edits }, { 'x-acp-session': 'unsafe-fold-native' });
	assert.equal(nativeBaseline.status, 200, await nativeBaseline.text());
	const nativeMessagesBaseline = nativeRequests.at(-1).body.messages;
	const unsafeAux = auxiliary.length, unsafeMain = nativeRequests.length;
	for (let retry = 0; retry < 2; retry++) {
		const reply = await call('messages', unsafeBody, { 'x-acp-session': 'unsafe-fold-retry' });
		assert.equal(reply.status, 200, await reply.text());
		assert.equal(auxiliary.length, unsafeAux, 'Known unsafe history must never reach the summary receiver');
		assert.equal(nativeRequests.length, unsafeMain + retry + 1);
		assert.deepEqual(nativeRequests.at(-1).body.messages, nativeMessagesBaseline, 'Refusing a fold leaves the same provider history as the native CPA path');
	}
	const unsafeOverview = await (await readWebUI('/__bili/overview')).json();
	assert.equal(unsafeOverview.lastSummary?.outcome, 'skipped', 'The plugin must inspect the oversized turn rather than bypass it');
	console.log('CPA checked the unsafe history twice: two ordinary replies, zero auxiliary model calls');

	const foldCount = nativeRequests.length, foldAux = auxiliary.length;
	const witnessMark = await telemetryMark();
	const witnessFoldReply = await call('messages', witnessBody(false), witnessHeaders);
	assert.equal(witnessFoldReply.status, 200, await witnessFoldReply.text());
	assert.equal(nativeRequests.length, foldCount + 1, 'The witness fold must reach the main provider exactly once');
	assert.equal(auxiliary.slice(foldAux).length, 1, 'The witness fold must ask the configured summarizer once');
	const measuredFold = await lastObservedTurn(witnessMark);
	assert.equal(measuredFold.outcome, 'ok');
	assert.equal(measuredFold.main_calls, nativeRequests.length - foldCount);
	assert.equal(measuredFold.summary_calls, auxiliary.length - foldAux);
	assert.equal(measuredFold.folds.advisory_saved, 1, 'The confirmed fold and its physical sends must belong to the same execution');
	const witnessReplay = nativeRequests.at(-1).body;
	const witnessWire = JSON.stringify(witnessReplay.messages);
	assert(witnessWire.includes(summaryReceipt), 'The folded turn must publish its summary to the provider');
	assert(!witnessWire.includes('synthetic tool output'), 'The folded tool result must leave the provider wire');
	assert(witnessWire.indexOf(`witness_3 `.repeat(50)) > witnessWire.indexOf(summaryReceipt), 'An answer after another user question must remain after the folded tool exchange');
	assert.deepEqual(toolNamesOf(witnessReplay), ['lookup'], 'A folded turnaround keeps only the client tool');
	const witnessAnchor = witnessReplay.messages.findIndex(item => JSON.stringify(item).includes(summaryReceipt));
	assert(witnessAnchor >= 0, 'The folded replay must carry one summary anchor');
	const witnessFoldView = (await (await readWebUI('/__bili/overview')).json()).latestFold;
	assert.equal(witnessFoldView?.session.blocks, 1, 'The witness fold must be recorded once');
	const witnessSessionId = witnessFoldView.session.id;

	// Same ids, same text, same length: only is_error flipped. The provider must
	// see the corrected failure, one main call, no summary call and no private tool.
	const flipCount = nativeRequests.length, flipAux = auxiliary.length;
	const witnessFlipReply = await call('messages', witnessBody(true), witnessHeaders);
	assert.equal(witnessFlipReply.status, 200, await witnessFlipReply.text());
	assert.equal(nativeRequests.length, flipCount + 1, 'A divergent replay must reach the main provider exactly once');
	assert.equal(auxiliary.length, flipAux, 'A divergent replay must not ask the summarizer');
	const flipped = nativeRequests.at(-1).body;
	assert(!JSON.stringify(flipped.messages).includes(summaryReceipt), 'The provider must never receive the stale summary');
	const corrected = toolResultOf(flipped);
	assert(corrected, 'The corrected tool result must stay on the provider wire');
	assert.equal(corrected.is_error, true, 'The provider must see the failed tool result');
	assert.equal(corrected.tool_use_id, witnessCallId, 'The tool result keeps its own id');
	assert.equal(blockText(corrected), witnessResult, 'Only is_error may differ between the two requests');
	assert.deepEqual(toolNamesOf(flipped), ['lookup'], 'The bypass keeps the client tool and adds no private tool');
	assert(JSON.stringify(flipped.messages).includes(`witness_3 `.repeat(50)), 'The bypass sends the current history, not a folded range');

	// An ordinary content edit without an error flag must also refuse the old fold.
	const edited = witnessBody(false);
	edited.messages[2].content[0].content = 'Corrected synthetic lookup value';
	const changedAux = auxiliary.length, changedMain = nativeRequests.length;
	const changedReply = await call('messages', { ...edited, stream: true }, witnessHeaders);
	const changedStream = await changedReply.text();
	assert.equal(changedReply.status, 200, changedStream.slice(0, 1000));
	assert(changedStream.includes('msg_native_fixture') && changedStream.includes('message_stop'));
	assert.equal(nativeRequests.length, changedMain + 1); assert.equal(auxiliary.length, changedAux);
	const changedBody = nativeRequests.at(-1).body;
	assert.equal(blockText(toolResultOf(changedBody)), 'Corrected synthetic lookup value');
	assert(!JSON.stringify(changedBody.messages).includes(summaryReceipt));
	assert.deepEqual(toolNamesOf(changedBody), ['lookup']);

	// A plain append is a true continuation: the summary and the prefix through
	// it survive, and the client's own tool list is unchanged.
	const appendCount = nativeRequests.length;
	const witnessAppendReply = await call('messages', { ...witnessBody(false), messages: witnessAppend }, witnessHeaders);
	assert.equal(witnessAppendReply.status, 200, await witnessAppendReply.text());
	assert.equal(nativeRequests.length, appendCount + 1, 'An append must reach the main provider exactly once');
	const appended = nativeRequests.at(-1).body;
	assert(JSON.stringify(appended.messages).includes(summaryReceipt), 'An append must reuse the saved summary');
	assert(!JSON.stringify(appended.messages).includes('synthetic tool output'), 'The saved fold still covers the appended history');
	assert.equal(JSON.stringify(appended.messages.slice(0, witnessAnchor + 1)), JSON.stringify(witnessReplay.messages.slice(0, witnessAnchor + 1)), 'An append must keep the provider prefix through the summary');
	assert.deepEqual(toolNamesOf(appended), ['lookup'], 'An append keeps the client tool list');

	// The refused reuse must not overwrite the saved branch: the original
	// history still yields the same single summary and provider prefix.
	const reuseCount = nativeRequests.length;
	const witnessReuseReply = await call('messages', { ...witnessBody(false), messages: witnessAppend }, witnessHeaders);
	assert.equal(witnessReuseReply.status, 200, await witnessReuseReply.text());
	assert.equal(nativeRequests.length, reuseCount + 1, 'The original branch must still reach the provider exactly once');
	const reused = nativeRequests.at(-1).body;
	assert(JSON.stringify(reused.messages).includes(summaryReceipt), 'A bypass must leave the saved fold reusable');
	assert(!JSON.stringify(reused.messages).includes('synthetic tool output'), 'The saved fold still covers the old tool result');
	assert.equal(JSON.stringify(reused.messages.slice(0, witnessAnchor + 1)), JSON.stringify(witnessReplay.messages.slice(0, witnessAnchor + 1)), 'The reused prefix through the summary is unchanged');
	const witnessAfterBypass = await (await readWebUI(`/__bili/sessions/${witnessSessionId}/detail`)).json();
	assert.equal(witnessAfterBypass.session.blocks, 1, 'A divergent replay must not add or replace a stored fold');
	assert(witnessAfterBypass.blocks[0].summary.includes(decision), 'The stored summary survives the bypass');

	// The first request of another session already carries a failed tool result.
	// It is the same oversized fixture, so a summary would have been offered.
	const firstCount = nativeRequests.length, firstAux = auxiliary.length;
	const newHistory = witnessHistory(true);
	newHistory[0] = { role: 'user', content: 'Separate first request with an existing failed result.' };
	const firstFailureReply = await call('messages', { ...witnessBody(true), messages: newHistory }, { 'x-acp-session': 'replay-witness-first-failure' });
	assert.equal(firstFailureReply.status, 200, await firstFailureReply.text());
	assert.equal(nativeRequests.length, firstCount + 1, 'A first failed tool pair reaches the main provider exactly once');
	assert.equal(auxiliary.length, firstAux, 'A first failed tool pair must not be summarized');
	const firstFailed = nativeRequests.at(-1).body;
	assert(!JSON.stringify(firstFailed.messages).includes(summaryReceipt), 'No summary may be invented for a first failed pair');
	assert.equal(toolResultOf(firstFailed)?.is_error, true, 'The first request keeps its explicit failure');
	assert.equal(blockText(toolResultOf(firstFailed)), witnessResult);
	assert.deepEqual(toolNamesOf(firstFailed), ['lookup']);
	console.log('Replay witness: fold published, append preserved the prefix, is_error flip reached the provider with the client tool only, and a first failed pair bypassed the summarizer');

	async function nativeReceipts() {
		const results = [];
		for (const [endpoint, request, receiver] of [
			['messages', { ...baseNative, context_management: edits }, nativeRequests],
			['messages', { ...baseNative, stream: true, messages: [...nativeHistory, { role: 'assistant', content: [checkpoint] }, { role: 'user', content: 'Continue from the native checkpoint.' }] }, nativeRequests],
			['responses', { model, input: nativeHistory, store: true, stream: true, context_management: [{ type: 'compaction', compact_threshold: 100000 }] }, requests],
		]) {
			const before = receiver.length, all = nativeRequests.length + requests.length, summaries = auxiliary.length;
			const result = await call(endpoint, request, nativeHeaders);
			const text = await result.text();
			assert.equal(result.status, 200, text.slice(0, 1000));
			assert.equal(nativeRequests.length + requests.length, all + 1, 'Exactly one call must reach a main provider');
			assert.equal(receiver.length, before + 1);
			assert.equal(auxiliary.length, summaries, 'Native context management must not ask for a bili summary');
			const { path, auth, body } = receiver.at(-1);
			assert(!JSON.stringify(body.messages).includes('SUMMARY_FROM_B'));
			assert.equal(body.tools?.length ?? 0, 0);
			if (endpoint === 'messages') {
				if (request.context_management) assert.deepEqual(body.context_management, edits);
				else assert.deepEqual(body.messages.at(-2).content, [checkpoint]);
				assert(text.includes('msg_native_fixture'));
				if (request.stream) assert(text.includes('message_stop'));
			} else {
				const events = text.split(/\r?\n/).filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
				const id = events.find(e => e.type === 'response.created')?.response.id;
				assert(id);
				assert.equal(events.find(e => e.type === 'response.completed')?.response.id, id);
			}
			results.push({ path, auth, messages: body.messages, tools: body.tools, edits: body.context_management, model: body.model, stream: body.stream });
		}
		return results;
	}
	const disableLogStart = cpa.log.length;
	await setEnabled(false);
	await eventually(async () => (await engineDirs()).length === 0 && cpa.log.slice(disableLogStart).split('\n').some(line => line.includes('plugin unloaded') && line.includes(basename(activeLibrary))), 'Disable did not complete native shutdown and cleanup');
	const pluginOff = await nativeReceipts();
	const reenabled = await setEnabled(true);
	assert.deepEqual(await nativeReceipts(), pluginOff, 'Native requests must reach the provider as on unmodified CPA');
	assert.deepEqual(await engineDirs(), [], 'Declining an externally managed request must not start a worker');
	console.log('Provider-owned context: three enabled/disabled pairs, one main call each, no auxiliary calls or cold worker; native Messages checkpoint and stream completion preserved');
	assert.equal((await saveSummary('')).status, 200);
	assert.equal(reenabled.metadata?.version, pluginVersion, 'Reinitialized native metadata must match VERSION');
	const reopenedShell = await fetch(cpaUrl + menu.path, { signal: AbortSignal.timeout(3000) });
	assert.equal(reopenedShell.status, 200, await reopenedShell.text());
	await coldRecovery();
	console.log('CPA disabled and re-enabled the same selected native image with a fresh host binding and lazy engine');
	assert.deepEqual(await runtimeSnapshot(runtimeParent), originalRuntime, 'Real requests must not modify the installed runtime');

	// Inline recovery. The ledger fact exists only inside a folded tool result:
	// the summary never mentions it. The provider asks for it by searching, then
	// by reading the block the search named, and it may only answer from the
	// bytes it actually read back. Every assertion below reads the provider's
	// own request bodies and the durable files, not the plugin's report.
	const sessionDir = join(dataRoot, 'sessions', 'kernel-v1');
	const sessionsBefore = new Set(await readdir(sessionDir));
	const recoverKey = 'recover-cache-key';
	const recoverHeaders = { 'x-acp-session': 'recover-inline' };
	const recoverHistoryMessages = recoverHistory();
	async function recoverTurn(headers, messages) {
		const probeState = createProbe();
		const start = requests.length, auxStart = auxiliary.length;
		probe = probeState;
		let response, text;
		try {
			response = await call('chat/completions', { model, messages, tools: [clientTool], prompt_cache_key: recoverKey }, headers);
			text = await response.text();
		} finally { probe = undefined; }
		return { probeState, start, auxStart, response, text, rounds: requests.slice(start).map(entry => entry.body) };
	}
	const offeredNames = body => (body.tools ?? []).map(tool => tool.function?.name ?? tool.name);
	const recoverAux = auxiliary.length;
	const recovered = await recoverTurn(recoverHeaders, recoverHistoryMessages);
	assert.equal(recovered.response.status, 200, recovered.text);
	assert.match(recovered.text, /RECOVERED: exact-ledger-match/, 'The answer must come from the recovered original, not from the offer of a tool');
	assert.equal(recovered.probeState.seen.compress, 1, 'The fixture folds the synthetic ledger range once');
	assert.equal(recovered.rounds.length, 5, 'fold, search, read and the final answer each reach the provider once');
	assert.equal(auxiliary.length, recoverAux, 'Reading an original never spends the summary model');
	for (const body of recovered.rounds) {
		const offered = offeredNames(body);
		assert(offered.includes('search_context') && offered.includes('decompress'), 'Every inline round offers both read tools: ' + JSON.stringify(offered));
		assert(offered.includes('compress') && offered.includes('acp_status') && offered.includes('lookup_ledger'), 'Inline rounds keep the fold tool, the status tool and the caller tool: ' + JSON.stringify(offered));
	}
	assert.deepEqual(offeredNames(recovered.rounds.at(-1)), offeredNames(recovered.rounds[0]), 'The tool block is a stable prefix, independent of whether a fold exists yet');
	assert.deepEqual([...new Set(offeredNames(recovered.rounds[0]))].sort(), ['acp_status', 'compress', 'decompress', 'lookup_ledger', 'search_context'], 'The caller tool plus the fixed plugin block, each name once');

	const searchReply = recovered.probeState.seen.search;
	assert.equal(searchReply?.status, 'matches', 'A literal query over the folded history must report matches: ' + JSON.stringify(searchReply)?.slice(0, 400));
	const blockId = searchReply.matches?.[0]?.blockId;
	assert.equal(typeof blockId, 'string', 'A match row names its own block: ' + JSON.stringify(searchReply)?.slice(0, 400));
	assert.equal(searchReply.matches[0].ref, 'm00004', 'The match row points at the tool result that holds the fact');
	assert.equal(searchReply.matches[0].source, 'original', 'The fact is reported from an original, not from a summary');
	assert(JSON.stringify(searchReply).includes(canary), 'The search row carries the literal source text of the fact');
	assert(!JSON.stringify(searchReply).includes(bodyMarker), 'A search returns a bounded window, not the whole original');
	assert(searchReply.matches[0].snippet.length <= 200, 'A snippet is a window, not the original: ' + searchReply.matches[0].snippet.length);
	assert(Buffer.byteLength(JSON.stringify(searchReply)) <= 8192, 'One search result stays inside the 8192-byte budget');
	assert.deepEqual(Object.keys(searchReply.source ?? {}).sort(), ['protocol', 'revision'], 'A read result names its protocol and revision');
	assert.equal(searchReply.source.protocol, 'openai');
	assert.match(searchReply.source.revision, /^[0-9a-f]{32}$/, 'The revision is the saved replay revision Go owns');

	const missReply = recovered.probeState.seen.miss;
	assert.equal(missReply?.status, 'no_match', 'An absent literal is a distinct no-match, not an empty success: ' + JSON.stringify(missReply)?.slice(0, 300));
	assert.deepEqual(missReply.matches, [], 'A no-match carries no rows');
	assert.equal(missReply.count, 0);

	const readReply = recovered.probeState.seen.read;
	assert.equal(readReply?.status, 'exact', 'A read of a block with no folded children returns its own originals: ' + JSON.stringify(readReply)?.slice(0, 400));
	assert.equal(readReply.blockId, blockId, 'The read answers for the block the search named');
	const returned = readReply.entries?.find(entry => entry.text === recoverToolBody);
	assert(returned, 'The exact entry keeps the original bytes, CRLF, CJK and astral characters included');
	assert.equal(returned.ref, 'm00004', 'The entry keeps its own ref');
	assert.equal(returned.complete, undefined, 'An exact row claims nothing partial');
	assert.equal(returned.source, undefined, 'A read row does not duplicate the top-level source');
	assert.deepEqual(readReply.source, searchReply.source, 'Both reads answer for the same proven protocol and revision');
	assert(Buffer.byteLength(JSON.stringify(readReply)) <= 8192, 'One read result stays inside the 8192-byte budget');

	// Nothing the model did not change may move while the tail grows: the whole
	// conversation up to the private results, the tool schemas and their order,
	// the injected instructions and the caller's cache key all stay put. This is
	// the append contract, not evidence about provider cache behaviour.
	//
	// R0 is the caller's own request; R1 the folded body asking for a search;
	// R2 carries that search result, R3 the no-match, R4 the exact original.
	const [R0, R1, R2, R3, R4] = recovered.rounds;
	for (const [earlier, later] of [[R1, R2], [R2, R3], [R3, R4]]) {
		assert(later.messages.length > earlier.messages.length, 'Each private read appends to the previous body');
		assert.deepEqual(later.messages.slice(0, earlier.messages.length), earlier.messages, 'Previous history and earlier private pairs are preserved verbatim');
	}
	for (const body of [R2, R3, R4]) {
		assert.deepEqual(body.tools, R1.tools, 'Tool schemas and their order are unchanged by a read');
		assert.deepEqual(body.messages.filter(item => item.role === 'system'), R1.messages.filter(item => item.role === 'system'), 'Injected instructions are unchanged by a read');
	}
	for (const body of [R0, R1, R2, R3, R4]) assert.equal(body.prompt_cache_key, recoverKey, 'The caller’s cache key survives every private round');

	// The fact leaves the provider wire when the range folds, and returns only
	// through the reads the model asked for.
	const counts = recovered.probeState.seen.canaryCounts;
	assert.equal(counts[0], 1, 'The fixture begins with the fact in the tool result');
	assert.equal(counts[1], 0, 'Once folded, the fact is absent from the provider prefix');
	assert(counts[2] >= 1, 'The search result brings the literal text back to the model');
	assert.equal(counts[3], counts[2], 'A no-match adds no text of its own');
	assert(counts[4] > counts[2], 'The read adds the complete original beyond the search snippet');
	assert.equal(counts.length, 5, 'No further round copies the fact');
	const anchorAt = R1.messages.findIndex(item => JSON.stringify(item).includes(recoverSummary));
	assert(anchorAt >= 0, 'The fold replay carries its summary anchor');
	for (const body of [R1, R2, R3, R4]) {
		assert.deepEqual(body.messages.slice(0, anchorAt + 1), R1.messages.slice(0, anchorAt + 1), 'The folded prefix through the summary never moves');
		assert(JSON.stringify(body.messages).includes(recoverQuestion), 'Every round keeps the caller’s own new question');
	}
	assert(!JSON.stringify(R1.messages).includes(bodyMarker), 'The folded tool result is gone from the wire');
	assert(!JSON.stringify(R1.messages).includes(canary), 'The fact itself is gone from the folded wire');

	// A read never changes who wrote what: the private calls are a real tool pair,
	// and the tool result that carries the answer is not a user turn.
	for (const [index, wire] of [R2, R3, R4].entries()) {
		const ids = [searchCallId, missCallId, readCallId].slice(0, index + 1);
		const timeline = wire.messages.flatMap(item => {
			if (item.role === 'assistant') return (item.tool_calls ?? []).filter(call => ids.includes(call.id)).map(call => ['call', call.id]);
			if (item.role === 'tool' && ids.includes(item.tool_call_id)) {
				assert(Buffer.byteLength(item.content) <= 8192);
				return [['result', item.tool_call_id]];
			}
			return [];
		});
		assert.deepEqual(timeline, ids.flatMap(id => [['call', id], ['result', id]]));
	}

	// The next ordinary request of the same conversation must not carry the fact,
	// the old original or a leftover private result: a read tail is one-shot.
	const continuation = [...recoverHistoryMessages, { role: 'assistant', content: 'RECOVERED: exact-ledger-match' }, { role: 'user', content: 'Continue with the release report.' }];
	const normalStart = requests.length;
	const normal = await call('chat/completions', { model, messages: continuation, tools: [clientTool], prompt_cache_key: recoverKey }, recoverHeaders);
	assert.equal(normal.status, 200, await normal.text());
	const normalBody = requests.slice(normalStart).at(-1).body;
	assert.equal(requests.length, normalStart + 1, 'A request without a private call reaches the provider once');
	const normalWire = JSON.stringify(normalBody.messages);
	assert(normalWire.includes(recoverSummary), 'The saved fold still stands for the conversation');
	assert(!normalWire.includes(canary) && !normalWire.includes(bodyMarker), 'The next working request carries neither the fact nor the folded original');
	assert(!normalBody.messages.some(item => [searchCallId, missCallId, readCallId].includes(item.tool_call_id)), 'A private read tail is never replayed into a later turn');
	assert.equal(normalBody.prompt_cache_key, recoverKey);

	// Nothing new about the original reaches durable storage, the handoff or the
	// application log: only the summary the model itself wrote.
	const newSessions = (await readdir(sessionDir)).filter(name => !sessionsBefore.has(name) && name.endsWith('.session'));
	assert.equal(newSessions.length, 1, 'One inline recovery session, no extra record per read');
	const recoverSessionId = newSessions[0].slice(0, -'.session'.length);
	const storedSession = await readFile(join(sessionDir, newSessions[0]), 'utf8');
	assert(storedSession.includes(recoverSummary), 'The fold itself is durable');
	assert(!storedSession.includes(canary), 'The raw fact is not written to the session record');
	assert(!storedSession.includes(bodyMarker), 'No new archive of the read content is kept');
	assert(!cpa.log.includes(canary), 'The application log never carries the recovered original');
	const recoverHandoff = await (await readWebUI(`/__bili/sessions/${recoverSessionId}/handoff`)).json();
	assert(!recoverHandoff.markdown.includes(canary), 'The handoff never carries the recovered original');

	// Same ids and text under another caller scope: the saved fold must not
	// follow the conversation across CPA API keys. The second caller may write
	// its own identical summary, so the check is on the body before its fold.
	const otherScope = await recoverTurn({ ...recoverHeaders, authorization: ['Bearer', 'synthetic-other-client'].join(' ') }, recoverHistoryMessages);
	assert.equal(otherScope.response.status, 200, otherScope.text);
	assert.equal(otherScope.probeState.seen.compress, 1, 'Another caller scope folds for itself');
	assert(!JSON.stringify(otherScope.rounds[0].messages).includes(recoverSummary), 'Another caller scope never inherits the saved summary');
	assert(JSON.stringify(otherScope.rounds[0].messages).includes(bodyMarker), 'Another caller scope receives its own unfolded history');
	assert.equal(otherScope.probeState.seen.read?.status, 'exact', 'Another caller scope reads its own verified original');
	assert(otherScope.probeState.seen.read.entries?.some(entry => entry.text === recoverToolBody), 'Its own original matches byte for byte');

	// A caller that never folded anything may still guess a block id. The worker
	// answers in-band as "unavailable": nothing from another session may leak.
	const crossProbe = createCrossScopeProbe();
	probe = crossProbe;
	let crossReply, crossText;
	try {
		crossReply = await call('chat/completions', { model, messages: [{ role: 'user', content: recoverPrompt }], tools: [clientTool] }, { 'x-acp-session': 'recover-cross-scope' });
		crossText = await crossReply.text();
	} finally { probe = undefined; }
	if (crossProbe.seen.read) {
		assert.equal(crossProbe.seen.read.status, 'unavailable', 'A guessed block in a session without that fold is unavailable: ' + JSON.stringify(crossProbe.seen.read)?.slice(0, 400));
		assert.equal(crossProbe.seen.read.reason, 'unknown_block', 'The refusal names the missing block rather than echoing an id');
		assert.equal(crossProbe.seen.read.entries, undefined, 'An unavailable read returns no entries');
		assert(!JSON.stringify(crossProbe.seen.read).includes(canary), 'An unavailable read returns no source content');
	} else {
		assert(crossReply.status >= 400, 'A guessed block is either answered unavailable or refused outright: ' + crossText.slice(0, 400));
		assert(!crossText.includes(canary), 'A refusal carries no source content');
	}
	assert.equal(crossProbe.seen.canaryCounts.at(-1), 0, 'The foreign fact never reaches the guessed-block session');

	// A client that owns the name `decompress` keeps it: the plugin must not add
	// a second tool with the same name, and must still offer its own unique one.
	const collisionStart = requests.length;
	const clientDecompress = { type: 'function', function: { name: 'decompress', description: 'Client-owned decompress', parameters: { type: 'object', properties: {} } } };
	const collision = await call('chat/completions', { model, messages: [{ role: 'user', content: 'CALLER_TOOL_COLLISION' }], tools: [clientDecompress] }, { 'x-acp-session': 'recover-collision' });
	assert.equal(collision.status, 200, await collision.text());
	const collisionTools = requests.slice(collisionStart).at(-1).body.tools ?? [];
	const named = collisionTools.map(tool => tool.function?.name ?? tool.name);
	assert.equal(named.filter(name => name === 'decompress').length, 1, 'A caller tool named decompress is neither duplicated nor replaced: ' + JSON.stringify(named));
	assert.equal(collisionTools.find(tool => (tool.function?.name ?? tool.name) === 'decompress').function.description, 'Client-owned decompress');
	assert(named.includes('search_context') && named.includes('compress') && named.includes('acp_status'), 'Only the colliding name is withheld: ' + JSON.stringify(named));

	// A block whose original exceeds one read must come back as a structured
	// partial answer with its flags intact, never as a silently sliced string.
	const oversized = oversizedHistory();
	const oversizedProbe = createOversizedProbe();
	probe = oversizedProbe;
	const oversizedState = oversizedProbe.seen;
	let oversizedReply, oversizedText;
	try {
		oversizedReply = await call('chat/completions', { model, messages: oversized.messages, tools: [clientTool] }, { 'x-acp-session': 'recover-oversized' });
		oversizedText = await oversizedReply.text();
	} finally { probe = undefined; }
	assert.equal(oversizedReply.status, 200, oversizedText);
	assert.match(oversizedText, /OVERSIZED: partial/, 'An original larger than one read is answered as partial: ' + JSON.stringify(oversizedState.read)?.slice(0, 400));
	assert.equal(oversizedState.read?.status, 'partial');
	assert.equal(oversizedState.read?.truncated, true, 'A truncated read says so instead of claiming exact');
	assert.equal(oversizedState.read?.blockId, oversizedState.blockId, 'A truncated read still names its block');
	assert(Buffer.byteLength(JSON.stringify(oversizedState.read)) <= 8192, 'The truncated answer still fits one read');
	assert(!JSON.stringify(oversizedState.read).includes(oversized.huge), 'A truncated read never carries the entire original');

	// An argument the tool does not serve is refused by name, before any read
	// runs, and the refusal must not echo the value the caller passed.
	const unsupportedProbe = createUnsupportedArgProbe();
	probe = unsupportedProbe;
	let unsupportedReply, unsupportedText;
	try {
		unsupportedReply = await call('chat/completions', { model, messages: oversized.messages, tools: [clientTool] }, { 'x-acp-session': 'recover-unsupported-arg' });
		unsupportedText = await unsupportedReply.text();
	} finally { probe = undefined; }
	assert.equal(unsupportedReply.status, 200, unsupportedText);
	assert.equal(unsupportedProbe.seen.raised, 1, 'The unsupported call reached the provider exactly once');
	const refusedRead = unsupportedProbe.seen.read;
	assert.equal(refusedRead?.status, 'unavailable', JSON.stringify(refusedRead)?.slice(0, 300));
	assert.equal(refusedRead?.reason, 'unsupported_argument');
	assert.deepEqual(refusedRead?.arguments, ['toFile'], 'The refusal names only the unsupported key');
	assert(!unsupportedText.includes('C:/synthetic/secret.txt'), 'The refusal never echoes the rejected value');
	assert(!JSON.stringify(refusedRead ?? {}).includes('synthetic/secret'), 'The refusal body carries no value, only key names');
	assert.equal(refusedRead?.entries, undefined, 'Nothing was read for a refused call');

	// A branch the plugin never proved must not answer for the saved block, even
	// when the caller's own text still contains the fact.
	const editedBranch = continuation.map(message => message.role === 'tool' && message.tool_call_id === 'call_recover_ledger' ? { ...message, content: 'A different ledger result on this branch.' } : message);
	const beforeEdit = requests.length;
	const editedReply = await call('chat/completions', { model, messages: editedBranch, tools: [clientTool], prompt_cache_key: recoverKey }, recoverHeaders);
	assert.equal(editedReply.status, 200, await editedReply.text());
	assert.equal(requests.length, beforeEdit + 1, 'An edited replay passes through exactly once');
	const editedWire = requests.at(-1).body;
	assert.deepEqual(editedWire.messages, editedBranch, 'CPA receives the caller’s own edited branch unchanged');
	assert.deepEqual(offeredNames(editedWire), ['lookup_ledger'], 'A rewritten branch does not inherit private tools or a fold');
	assert.equal(await readFile(join(sessionDir, newSessions[0]), 'utf8'), storedSession, 'An edited branch cannot replace the original fold');
	console.log('Inline recovery: fold, literal search, exact read with CRLF/Unicode, stable prefix and append, no durable copy of the fact, scope, collision, truncation and stale-branch isolation');

	const historyProbe = { model, messages: [{ role: 'user', content: 'Inspect the cache history fixture' }] };
	const historyHeaders = { 'x-acp-session': 'history-upgrade-fixture' };
	const hitsBeforeSeed = BigInt((await installationCache())['24h'].hitTokens);
	cacheProbe = { prompt_tokens: 1000010, total_tokens: 1000011, prompt_tokens_details: { cached_tokens: 1000000 } };
	try {
		const seedHistory = await call('chat/completions', historyProbe, historyHeaders);
		assert.equal(seedHistory.status, 200, await seedHistory.text());
	} finally { cacheProbe = undefined; }
	await eventually(async () => BigInt((await installationCache())['24h'].hitTokens) >= hitsBeforeSeed + 1000000n, 'Last usage record was not committed before restart');
	const historyID = (await savedSessions()).find(row => row.title === historyProbe.messages[0].content)?.id;
	assert(historyID);
	const beforeRestart = (await installationCache())['24h'];
	assert(BigInt(beforeRestart.hitTokens) >= 80n);
	const savingsBeforeImport = (await (await readWebUI('/__bili/overview')).json()).tokensSaved;
	assert(Number.isFinite(savingsBeforeImport));
	assert.equal((await saveSummary(summaryAlias, 'medium')).status, 200);
	await stopCPA(cpa, dataRoot);
	assert.deepEqual(await runtimeSnapshot(runtimeParent), originalRuntime, 'Shutdown must retain the immutable runtime and stable lock');

	const historyFile = join(dataRoot, 'sessions', 'kernel-v1', historyID + '.session');
	const oldPairs = { requests: 3, reported: 2, reads: 80, writes: 0, written: 0, pairs: 2, pairedInput: 200, pairedRead: 80 };
	const oldHistory = (await readFile(historyFile, 'utf8')).split('\n').map(line => {
		const record = JSON.parse(line);
		Object.assign(record.cacheStats, { total: oldPairs, chat: oldPairs });
		return JSON.stringify(record);
	}).join('\n');
	await writeFile(historyFile, oldHistory);
	const [runtimeOS, runtimeArch] = completion.platform.split('-');
	const platformDir = join(pluginDir, runtimeOS, runtimeArch);
	await mkdir(platformDir, { recursive: true });
	await rename(activeLibrary, join(platformDir, basename(activeLibrary)));
	const restartConfig = await readFile(cpaConfig, 'utf8');
	await writeFile(cpaConfig, restartConfig.replace(
		`  dir: ${JSON.stringify(pluginDir)}\n`,
		'  dir: "../custom-native-store"\n',
	));
	const archiveDir = join(dataRoot, 'sessions', 'anthropic');
	await mkdir(archiveDir, { recursive: true });
	const archive = join(archiveDir, 'fixture-history.json');
	const legacyBody = JSON.stringify({
		version: 1, payload: {
			id: 'fixture-history', stats: { tokensSaved: 0 }, state: {
				blocks: [
					{ blockId: 'b1', active: true, compressedTokens: 1024, summary: 'abcd'.repeat(10), directBlockIds: [] }
				]
			}
		}
	});
	await writeFile(archive, legacyBody);
	const pastQuestion = 'Archived visible question about a Friday deployment';
	const pastAnswer = 'Archived confirmed reply: deploy after lunch';
	const legacyChat = JSON.stringify({
		version: 1, id: 'fixture-archive-chat', meta: { hostTitle: 'Stored Friday conversation' },
		stats: { requests: 3 }, state: { blocks: [] }, messagesFolded: true,
		messages: [{ id: 'm1', role: 'user', contentType: 'text', text: pastQuestion }],
		metadata: {
			handoffResponse: {
				request: 3, messages: [
					{ id: 'm2', role: 'assistant', contentType: 'reasoning', text: hiddenReasoning },
					{ id: 'm3', role: 'assistant', contentType: 'text', text: pastAnswer },
				]
			}
		},
	});
	const legacyChatPath = join(archiveDir, 'fixture-archive-chat.json');
	await writeFile(legacyChatPath, legacyChat);
	const restarted = start(cpaPath, ['-config', cpaConfig, '-local-model', '-password', localPassword], {});
	await startHeartbeat(restarted, cpaUrl);
	const restartedListing = await ready(`${cpaUrl}/v0/management/plugins`, restarted, managementHeaders);
	assert.equal(restartedListing.plugins.find(plugin => plugin.id === 'omp-billion-context')?.registered, true);
	assert.deepEqual(await engineDirs(), [], 'Restart must not start an engine before its first supported request');
	const afterRestart = (await installationCache())['24h'];
	for (const field of ['observed', 'measured', 'hitTokens', 'missTokens']) {
		assert.equal(afterRestart[field], beforeRestart[field], 'A CPA restart must retain ' + field);
	}
	const restoredSettings = await (await readWebUI('/__bili/settings')).json();
	assert.equal(restoredSettings.summaryModel, summaryAlias); assert.equal(restoredSettings.summaryEffort, 'medium');
	const historyCache = async () => (await (await readWebUI(`/__bili/sessions/${historyID}/detail`)).json()).cache;
	const oldCache = await historyCache();
	assert.deepEqual(oldCache.historical, { pairedCalls: 2, inputTokens: 200, readTokens: 80 });
	assert.equal(oldCache.exact.observedCalls, 0); assert.equal(oldCache.unattributedCalls, 1);
	assert.equal(await readFile(historyFile, 'utf8'), oldHistory);
	cacheProbe = { prompt_tokens_details: { cached_tokens: 90 } };
	const historyReplay = await call('chat/completions', historyProbe, historyHeaders);
	assert.equal(historyReplay.status, 200, await historyReplay.text()); cacheProbe = undefined;
	const mixedCache = await historyCache();
	assert.deepEqual(mixedCache.historical, oldCache.historical);
	assert.equal(mixedCache.requests, 4); assert.equal(mixedCache.exact.observedCalls, 1);
	assert.equal(mixedCache.exact.hitTokens, 90); assert.equal(mixedCache.exact.missTokens, 10);
	assert.deepEqual((await (await readWebUI('/__bili/overview')).json()).cache.historical, oldCache.historical);
	console.log('Historical 80 of 200 (40%) survives restart; 90 hits and 10 misses from a new call stay separate.');
	const restoredReply = await call('messages', { ...witnessBody(false), messages: witnessAppend }, witnessHeaders);
	assert.equal(restoredReply.status, 200, await restoredReply.text());
	const restoredWire = nativeRequests.at(-1).body;
	assert.deepEqual(restoredWire.messages.slice(0, witnessAnchor + 1), witnessReplay.messages.slice(0, witnessAnchor + 1));
	assert.equal(toolResultOf(restoredWire), undefined, 'A restarted CPA must reuse the witnessed Messages fold');
	const imported = await (await readWebUI('/__bili/overview')).json();
	assert.equal(imported.tokensSaved, savingsBeforeImport + 1014, 'Archive must contribute 1024 input tokens minus 10 summary tokens despite the stale session zero');
	const restartedAux = auxiliary.length;
	const newHistoryAfterRestart = [{ role: 'user', content: 'Independent effort persistence check.' }, ...nativeHistory.slice(1)];
	const restartedFold = await call('messages', { ...baseNative, messages: newHistoryAfterRestart }, { 'x-acp-session': 'summary-effort-restart' });
	assert.equal(restartedFold.status, 200, await restartedFold.text());
	assert(auxiliary.length > restartedAux && auxiliary.slice(restartedAux).every(body => body.model === summaryTarget && body.reasoning_effort === 'medium'), 'The receiver must get the saved model and effort on a new fold after restart');
	assert.equal((await saveSummary('')).status, 200);
	assert.equal(await readFile(archive, 'utf8'), legacyBody, 'Import is read-only');
	console.log('CPA Overview includes the archive’s estimated saving of 1014 tokens instead of its stale zero');

	// After a cold restart the stored fold names the original in the replay.
	// The same complete history must still find and read the original, which
	// proves the read path is bound to the stored branch rather than to anything
	// the process kept in memory.
	const restartedRecover = await recoverTurn(recoverHeaders, continuation);
	assert.equal(restartedRecover.response.status, 200, restartedRecover.text);
	assert.match(restartedRecover.text, /RECOVERED: exact-ledger-match/, 'A restarted CPA must still recover the fact from the stored fold');
	assert.equal(restartedRecover.probeState.seen.compress, 0, 'The saved fold is reused; the fixture never folds a second time');
	assert.equal(restartedRecover.probeState.seen.search?.status, 'matches', 'The literal search still finds the folded block after restart');
	assert.equal(restartedRecover.probeState.seen.miss?.status, 'no_match', 'The negative search stays a no-match after restart');
	assert.equal(restartedRecover.probeState.seen.read?.status, 'exact', 'The read still returns the original after restart');
	assert(restartedRecover.probeState.seen.read.entries?.some(entry => entry.text === recoverToolBody), 'The recovered bytes are identical to the pre-restart read');
	assert(restartedRecover.probeState.seen.read.entries?.some(entry => entry.text.includes('\r\n') && entry.text.includes('🧪')), 'CRLF and Unicode survive the restart');
	assert.equal(restartedRecover.rounds.length, 4, 'search, no-match, read and the answer after restart');
	assert.deepEqual(restartedRecover.probeState.seen.canaryCounts, [0, 1, 1, 2], 'The stored fold already hides the fact; each result adds it back exactly once');
	const [S0, S1, S2, S3] = restartedRecover.rounds;
	assert.deepEqual(S1.messages.slice(0, S0.messages.length), S0.messages, 'The restarted tail appends to the stored folded body');
	assert.deepEqual(S2.messages.slice(0, S1.messages.length), S1.messages, 'Consecutive restored reads append');
	assert.deepEqual(S3.messages.slice(0, S2.messages.length), S2.messages, 'The read result extends the same tail');
	assert.deepEqual(S3.tools, S0.tools, 'The restarted turn advertises the same tool block throughout');
	assert.equal(S3.prompt_cache_key, recoverKey, 'The saved cache key is untouched by a restart');
	console.log('Restart: the same complete history still searches and reads the stored original byte for byte');
	const handoffRoute = `/__bili/sessions/${foldedSessionId}/handoff`;
	const callsBeforeHandoff = requests.length;
	for (const headers of [{}, { authorization: `Bearer ${clientKey}` }]) {
		const denied = await bridge(bridgeTarget(handoffRoute), { headers });
		assert.equal(denied.status, 401); await denied.text();
	}
	const exported = await readWebUI(handoffRoute);
	assert.equal(exported.status, 200);
	assert.match(exported.headers.get('cache-control') ?? '', /no-store/);
	const document = await exported.json();
	assert.equal(document.kind, 'conversation');
	assert.equal(document.pending, false);
	assert(document.markdown.includes(foldSummary));
	assert(document.markdown.includes('Next turn after folding'));
	assert(document.markdown.lastIndexOf('smoke-ok') > document.markdown.lastIndexOf('Next turn after folding'));
	assert(!document.markdown.includes(`${foldMarker}1 `.repeat(10)));
	const archiveRows = (await savedSessions()).filter(item => item.legacy);
	const pastRow = archiveRows.find(item => item.title === 'Stored Friday conversation');
	const past = await (await readWebUI(`/__bili/sessions/${pastRow.id}/handoff`)).json();
	assert.equal(past.kind, 'conversation');
	assert(past.markdown.includes(pastQuestion) && past.markdown.includes(pastAnswer));
	assert(!past.markdown.includes(hiddenReasoning));
	assert.equal(await readFile(legacyChatPath, 'utf8'), legacyChat);
	const oldRow = archiveRows.find(item => item.id !== pastRow.id);
	const archived = await (await readWebUI(`/__bili/sessions/${oldRow.id}/handoff`)).json();
	assert.equal(archived.kind, 'summaries'); assert(archived.markdown.includes('abcd'.repeat(10)));
	assert.equal(await readFile(archive, 'utf8'), legacyBody);
	assert.equal(requests.length, callsBeforeHandoff, 'Preparing handoffs must not call the provider');
	const continued = await call('chat/completions', { model, messages: [{ role: 'user', content: document.markdown }] }, { 'x-acp-session': 'fresh-handoff-chat' });
	assert.equal(continued.status, 200, await continued.text());
	assert(requests.at(-1).body.messages.some(m => m.role === 'user' && typeof m.content === 'string' && m.content.includes(foldSummary) && m.content.includes('Next turn after folding')));
	const refusalSubject = 'Verify historical refusal export';
	const refusedText = 'This operation was declined in the earlier turn.';
	const refusalHistory = [{ role: 'user', content: refusalSubject }, { role: 'assistant', content: null, refusal: refusedText }, { role: 'user', content: 'Keep that decision and continue.' }];
	const refusalStart = requests.length;
	const refusalReply = await call('chat/completions', { model, messages: refusalHistory }, { 'x-acp-session': 'historical-refusal-export' });
	assert.equal(refusalReply.status, 200, await refusalReply.text());
	const refusalRows = (await (await readWebUI('/__bili/sessions?q=' + encodeURIComponent(refusalSubject))).json()).sessions;
	assert.equal(refusalRows.length, 1);
	const refusalNote = await (await readWebUI(`/__bili/sessions/${refusalRows[0].id}/handoff`)).json();
	assert.equal(refusalNote.pending, false);
	assert(refusalNote.markdown.indexOf(refusedText) > refusalNote.markdown.indexOf(refusalSubject));
	assert(refusalNote.markdown.indexOf(refusalHistory[2].content) > refusalNote.markdown.indexOf(refusedText));
	assert.equal(requests.length, refusalStart + 1, 'Export preserves the refusal without another model call');
	assert.equal((await setHandoffHistory(false)).status, 200);
	console.log('A fresh CPA chat received the restored handoff; exports preserve prior refusals without model calls');
	await assertStoredFold();
	await assert.rejects(stat(join(platformDir, 'omp-billion-context')), { code: 'ENOENT' });
	assert.equal(await savedMarkers(), false);
	assert.deepEqual(await runtimeSnapshot(runtimeParent), originalRuntime, 'Restart must reuse the same marker, executable identity, mtimes and content');
	for (const stream of [false, true]) {
		const response = await call('chat/completions', { model, messages, stream }, { 'x-acp-session': 'restart-session' });
		const text = await response.text();
		assert.equal(response.status, 200, text);
		assert.match(text, /smoke-ok/);
		assert(requests.at(-1).body.tools?.length, 'The reused runtime must still compress supported requests');
	}
	for (summaryMode of ['json', 'visible', 'empty']) {
		const before = requests.length;
		const knownSessions = new Set((await savedSessions()).map(row => row.id));
		const history = Array.from({ length: 211 }, (_, i) => ({
			role: i % 2 ? 'assistant' : 'user',
			content: Array.from({ length: 470 }, (_, j) => `cases${i}p${j}`).join(' '),
		}));
		const reply = await call('messages', { model: preflightModel, stream: true, max_tokens: 8192, messages: history }, { 'x-acp-session': 'preflight-' + summaryMode });
		const text = await reply.text();
		const calls = requests.slice(before).map(r => r.body);
		const probes = calls.filter(b => !b.tools?.length);
		assert(probes.length > 0);
		const streamedProbes = probes.filter(b => b.stream);
		if (summaryMode === 'json') {
			assert.equal(streamedProbes.length, 0, 'A usable JSON summary must not trigger the alternate transport');
		} else {
			assert.equal(probes.filter(b => !b.stream).length, 1, 'Try the regular JSON summary once before switching');
			assert(streamedProbes.length > 0);
		}
		assert(!text.includes(hiddenReasoning), 'No private reasoning in the client response');
		const answers = calls.filter(b => b.tools?.length && JSON.stringify(b.messages).length <= 750000);
		if (summaryMode !== 'empty') {
			assert.equal(reply.status, 200, text);
			assert.match(text, /smoke-ok/);
			assert.equal(answers.length, 1);
			const historySent = JSON.stringify(answers[0].messages);
			assert(probes.length <= 8, 'A required recovery may spend at most eight physical calls, including a switch to streaming');
			const groups = probes.map(excerptInputs).filter(Boolean);
			assert(groups.length && groups.some(group => group.length > 2), 'Long histories need multiple causal ranges per call');
			for (const parts of groups.flat()) {
				const first = parts[0].text.trim();
				assert(historySent.includes(first), 'The projected history must actually carry the selected excerpt');
			}
			assert(historySent.includes('cases210p469'));
			const questions = history.filter(m => m.role === 'user').map(m => m.content);
			const receivedQuestions = answers[0].messages.filter(m => m.role === 'user').flatMap(m => typeof m.content === 'string' ? m.content : m.content.map(part => part.text ?? '')).join('\n');
			let cursor = 0;
			for (const question of questions) {
				const start = receivedQuestions.indexOf(question, cursor);
				assert(start >= cursor, 'Every original user question must arrive in order');
				cursor = start + question.length;
			}
			assert(!historySent.includes(hiddenReasoning));
			const fresh = (await savedSessions()).filter(row => !knownSessions.has(row.id));
			assert.equal(fresh.length, 1);
			const detail = await (await readWebUI(`/__bili/sessions/${fresh[0].id}/detail`)).json();
			const receipts = detail.foldReceipts.filter(receipt => receipt.outcome === 'saved');
			assert.equal(receipts.length, 1);
			assert.equal(receipts[0].calls.length, probes.length);
			assert(receipts[0].blockIds.length > 32, 'The receipt must name the complete operation, not just its first few blocks');
			assert.deepEqual(new Set(receipts[0].blockIds), new Set(detail.blocks.map(block => block.id)));
		} else {
			assert.equal(reply.status, 422, text);
			assert.equal(answers.length, 0, 'Do not dispatch oversized history without a summary');
			assert(streamedProbes.length <= 3, 'Stop once the engine confirms an unusable summary');
			assert.equal(new Set(streamedProbes.map(b => JSON.stringify(b.messages))).size, streamedProbes.length, 'Do not reissue an identical empty summary');
			const fresh = (await savedSessions()).filter(row => !knownSessions.has(row.id));
			assert.equal(fresh.length, 1);
			const detail = await (await readWebUI(`/__bili/sessions/${fresh[0].id}/detail`)).json();
			assert.equal(detail.foldReceipts.reduce((n, receipt) => n + receipt.calls.length, 0), probes.length, 'A failed JSON-to-stream fallback must account for both host invocations even without a configured alias');
			assert(detail.foldReceipts.every(receipt => receipt.outcome === 'not_saved' && receipt.blockIds.length === 0));
		}
	}
	summaryMode = undefined;
	console.log('Preflight accepted visible summary text and refused the reasoning-only response without forwarding the original history');
	assert.deepEqual(await runtimeSnapshot(runtimeParent), originalRuntime, 'Warm requests must leave installed runtime files unchanged');
	assert.equal((await saveSummary(summaryAlias, 'low')).status, 200);
	const pressureHistory = Array.from({ length: 28 }, (_, i) => ({
		role: i % 2 ? 'assistant' : 'user',
		content: `Entry ${i}: ` + (i % 2 ? 'old decision capsule '.repeat(1600) : 'working user material '.repeat(450)),
	}));
	pressureHistory[1].content = decision + ' First standalone decision '.repeat(4400);
	pressureHistory.push({ role: 'user', content: 'Current decision ' + 'stable text '.repeat(400) });
	const pressureHeaders = { 'x-acp-session': 'dedicated-post-fold-pressure' };
	const beforePressure = requests.length, beforePressureAux = auxiliary.length;
	let pressureReply = await call('chat/completions', { model, messages: pressureHistory }, pressureHeaders);
	assert.equal(pressureReply.status, 200, await pressureReply.text());
	assert.equal(requests.length, beforePressure + 1);
	assert.equal(auxiliary.length, beforePressureAux + 1);
	assert(JSON.stringify(requests.at(-1).body.messages).includes(summaryReceipt));

	const latestPressure = { role: 'user', content: [{ type: 'text', text: 'Check the same inputs.' }] };
	const followupPressure = [...pressureHistory, { role: 'assistant', content: 'Done' }, latestPressure];
	pressureReply = await call('chat/completions', { model, messages: followupPressure }, pressureHeaders);
	assert.equal(pressureReply.status, 200, await pressureReply.text());
	assert.equal(requests.length, beforePressure + 2);
	assert.equal(auxiliary.length, beforePressureAux + 1, 'The same raw prefix no longer triggers another summary below projected pressure');
	assert.deepEqual(requests.at(-1).body.messages.at(-1), latestPressure, 'CPA forwards the untouched input array next to the saved summary');
	const pressureWire = JSON.stringify(requests.at(-1).body.messages);
	assert(pressureWire.includes(summaryReceipt) && pressureWire.includes('Check the same inputs.') && !pressureWire.includes('First standalone decision'));

	const namedHistory = [...pressureHistory, { role: 'assistant', content: null, refusal: 'Earlier provider refusal' }, { role: 'user', name: 'named_speaker', content: 'Keep my caller identity.' }];
	const nativeChat = await call('chat/completions?alt=json', { model, messages: namedHistory }, pressureHeaders);
	assert.equal(nativeChat.status, 200, await nativeChat.text());
	const nativeChatHistory = requests.at(-1).body.messages;
	const beforeChatReplay = requests.length;
	const chatReplay = await call('chat/completions', { model, messages: namedHistory }, pressureHeaders);
	assert.equal(chatReplay.status, 200, await chatReplay.text());
	assert.equal(requests.length, beforeChatReplay + 1);
	assert.equal(auxiliary.length, beforePressureAux + 1);
	assert.deepEqual(requests.at(-1).body.messages, nativeChatHistory, 'Chat replay with irreversible fields must keep the original CPA path');
	console.log('CPA replay: the saved fold avoids a second advisory call, and a named or refused Chat history stays native');

	assert.equal((await saveSummary(nativeModel)).status, 200);
	const partialStart = nativeRequests.length;
	const partialMessages = nativeHistory.map(m => m.role === 'assistant' ? { ...m, content: 'partial-receipt-case: ' + m.content } : m);
	const partialReply = await call('messages', { ...baseNative, messages: partialMessages }, { 'x-acp-session': 'receipt-native-partial' });
	assert.equal(partialReply.status, 200, await partialReply.text());
	assert.equal(nativeRequests.length - partialStart, 2, 'One native summary and one visible reply, even without a cache breakdown');
	assert(JSON.stringify(nativeRequests.at(-1).body.messages).includes(summaryReceipt));
	const partialId = (await (await readWebUI('/__bili/overview')).json()).latestFold.session.id;
	const partialDetail = await (await readWebUI(`/__bili/sessions/${partialId}/detail`)).json();
	assert.deepEqual(partialDetail.foldReceipts[0].calls, [{ inputLowerBound: 9038, outputTokens: 961 }], 'Missing Claude cache buckets leave a directly attributable lower bound, not a fabricated exact total');
	assert.equal((await saveSummary(summaryAlias, 'low')).status, 200);

	const beforeRace = new Set((await savedSessions()).map(row => row.id));
	const auxBeforeRace = auxiliary.length;
	const sendReceiptProbe = label => call('chat/completions', { model, messages: pressureHistory.map(m => m.role === 'assistant' ? { ...m, content: `${label}: ${m.content}` } : m) }, { 'x-acp-session': label });
	holdReceipt = Promise.withResolvers();
	const firstProbe = sendReceiptProbe('receipt-first-session');
	try {
		await eventually(() => auxiliary.slice(auxBeforeRace).some(b => b.messages[1].content.includes('receipt-first-session')), 'The first summary must reach the receiver before starting the second');
		const second = await sendReceiptProbe('receipt-second-session');
		assert.equal(second.status, 200, await second.text());
	} finally {
		holdReceipt.resolve();
		holdReceipt = null;
	}
	const first = await firstProbe;
	assert.equal(first.status, 200, await first.text());
	assert.equal(auxiliary.length - auxBeforeRace, 2);
	const concurrentRows = (await savedSessions()).filter(row => !beforeRace.has(row.id));
	assert.equal(concurrentRows.length, 2);
	const concurrentReceipts = await Promise.all(concurrentRows.map(async row => {
		const detail = await (await readWebUI(`/__bili/sessions/${row.id}/detail`)).json();
		assert.equal(detail.foldReceipts.length, 1);
		return detail.foldReceipts[0];
	}));
	assert.equal(new Set(concurrentReceipts.map(r => r.id)).size, 2);
	for (const [outcome, input, output] of [['saved', 389, 38], ['not_saved', 725, 1]]) {
		const receipt = concurrentReceipts.find(r => r.outcome === outcome);
		assert.deepEqual(receipt?.calls.map(call => [call.inputTokens, call.outputTokens]), [[input, output]], 'A reversed callback completion must stay with its own fold');
		assert.equal(receipt.blockIds.length, outcome === 'saved' ? 1 : 0);
	}
	console.log('CPA correlated two concurrent summary calls on the same alias to their own results, including the rejected one');

	dedicatedOverflow = true;
	const splitHistory = width => [
		{ role: 'user', content: 'Keep both reports.' },
		{ role: 'assistant', content: decision.padEnd(width, 'A') },
		{ role: 'user', content: 'Keep the earlier decision.' },
		{ role: 'assistant', content: 'x'.repeat(129000) },
		{ role: 'user', content: 'Keep the later decision too.' },
		{ role: 'assistant', content: decision.padEnd(width, 'B') },
		...Array.from({ length: 12 }, (_, i) => ({ role: 'user', content: `User instruction ${i}` })),
		{ role: 'user', content: 'Keep the active turn '.repeat(4000) },
	];
	for (const mode of ['too-short', 'no-room', 'confirmed']) {
		const mainStart = requests.length, auxStart = auxiliary.length;
		batchSummaryMode = mode;
		const messages = splitHistory(mode === 'confirmed' ? 3000 : 4990);
		const existingSessions = new Set((await savedSessions()).map(row => row.id));
		const result = await call('chat/completions', { model, messages }, { 'x-acp-session': 'dedicated-batch-' + mode });
		const text = await result.text();
		if (mode !== 'confirmed') {
			assert.equal(result.status, 413, text);
			assert.equal(requests.length, mainStart + 1, 'No main retry after a refused part');
			assert.equal(auxiliary.length, auxStart + 1, 'No second paid summary after an unfit first part');
		} else {
			assert.equal(result.status, 200, text);
			assert.equal(requests.length, mainStart + 2, 'Main retry follows the saved two-part fold');
			assert.equal(auxiliary.length, auxStart + 2);
			const projected = JSON.stringify(requests.at(-1).body.messages);
			assert(projected.includes(summaryReceipt) && projected.includes('Keep the later decision too.') && !projected.includes(messages[1].content) && !projected.includes(messages[5].content));
		}
		const newSessions = (await savedSessions()).filter(row => !existingSessions.has(row.id));
		assert.equal(newSessions.length, 1);
		const detail = await (await readWebUI(`/__bili/sessions/${newSessions[0].id}/detail`)).json();
		assert.equal(detail.foldReceipts.length, 1, 'One operation owns all calls even when two blocks were saved');
		const [receipt] = detail.foldReceipts;
		assert.match(receipt.id, /^[0-9a-f]{32}$/);
		assert.equal(receipt.outcome, mode === 'confirmed' ? 'saved' : 'not_saved');
		assert.equal(receipt.blockIds.length, mode === 'confirmed' ? 2 : 0);
		assert.equal(receipt.calls.length, auxiliary.length - auxStart, 'Receipt count must match actual requests at the summary provider');
		assert.deepEqual(receipt.calls.map(call => [call.inputTokens, call.outputTokens]), Array.from({ length: receipt.calls.length }, () => [500, 24]));
	}
	dedicatedOverflow = false; batchSummaryMode = '';
	console.log('CPA linked actual summary provider usage to each saved or rejected batch without double-counting its blocks');

	for (const mode of ['proactive', 'overflow', 'refused']) {
		const old = Array.from({ length: mode === 'proactive' ? 37 : 21 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `${decision} Trace ${i}. ` + (`archive_${i}_ `).repeat(mode === 'proactive' ? 2700 : 260) }));
		const history = [{ role: 'system', content: 'PRIVATE_SYSTEM_SENTINEL' }, ...old, { role: 'user', content: 'RECENT_USER_SENTINEL: what remains open?' }];
		const mainStart = requests.length, auxStart = auxiliary.length;
		dedicatedOverflow = mode !== 'proactive'; declineSummary = mode === 'refused';
		const result = await call('chat/completions', { model, messages: history, prompt_cache_key: 'MAIN_CACHE_SENTINEL', reasoning_effort: 'xhigh' }, { 'x-acp-session': 'dedicated-' + mode });
		const text = await result.text(); const main = requests.slice(mainStart).map(r => r.body), aux = auxiliary.slice(auxStart);
		assert(aux.length > 0, mode + ' did not reach the selected summary provider');
		assert(aux.every(b => b.model === summaryTarget && !JSON.stringify(b).includes('RECENT_USER_SENTINEL') && !JSON.stringify(b).includes('PRIVATE_SYSTEM_SENTINEL') && !JSON.stringify(b).includes('MAIN_CACHE_SENTINEL') && b.reasoning_effort === 'low'), 'The separate model must receive its saved low effort');
		assert(main.every(b => b.reasoning_effort === 'xhigh'), 'The chat keeps its own effort');
		assert(main.every(b => b.model === target && !(b.tools ?? []).some(t => ['compress', 'acp_status'].includes(t.function?.name))));
		if (declineSummary) {
			assert(result.status >= 400, text); assert(main.every(b => !JSON.stringify(b.messages).includes('SUMMARY_FROM_B')));
		} else {
			assert.equal(result.status, 200, text); assert.match(text, /smoke-ok/);
			assert(JSON.stringify(main.at(-1).messages).includes(summaryReceipt));
			assert(!JSON.stringify(main.at(-1).messages).includes(modelTitle), 'Session metadata must stay out of the provider prefix');
			assert.equal(aux.filter(b => b.messages[0].content.includes('Session title:')).length, 1, 'Ask once within a planned summary call');
			assert(aux.every(b => b.messages[1]?.content.includes(decision)), 'Every auxiliary request must summarize real history');
			const dashboard = await (await readWebUI('/__bili/overview')).json();
			assert.equal(dashboard.latestFold?.session.title, modelTitle);
			const id = dashboard.latestFold.session.id;
			const hits = await (await readWebUI('/__bili/sessions?q=Friday%20release%20checks')).json();
			assert(hits.sessions.some(row => row.id === id && row.title === modelTitle));
			assert.equal((await (await readWebUI(`/__bili/sessions/${id}/detail`)).json()).session.title, modelTitle);
			assert(JSON.stringify(main.at(-1).messages).includes('RECENT_USER_SENTINEL') && main.at(-1).prompt_cache_key === 'MAIN_CACHE_SENTINEL');
			if (mode === 'proactive') { assert.equal(main.length, 1, 'Main model must not write even the first draft'); assert.equal(aux.length, 1, 'An advisory fold must not fan out to eight auxiliary calls'); }
		}
		if (mode === 'proactive') {
			const auxStart = auxiliary.length, mainCount = requests.length;
			const result = await call('responses', { model, input: history, stream: true, store: true, reasoning: { effort: 'high' } }, { 'x-acp-session': 'dedicated-responses-effort' });
			const wire = await result.text(); assert.equal(result.status, 200, wire.slice(0, 800));
			assert(wire.includes('response.completed')); assert.equal(requests.length, mainCount + 1);
			assert(auxiliary.length > auxStart && auxiliary.slice(auxStart).every(b => b.reasoning_effort === 'low'), 'Responses caller uses its saved summary effort at the receiver');
		}
		const observation = (await (await readWebUI('/__bili/overview')).json()).lastSummary;
		assert.equal(observation?.model, summaryAlias); assert.equal(observation.outcome, declineSummary ? 'failed' : 'saved');
		console.log(`Dedicated summary ${mode}: received by auxiliary ${summaryTarget}; ${aux.length} summary calls, ${main.length} main calls`);
	}
	dedicatedOverflow = false; declineSummary = false;
	const lanes = (await (await readWebUI('/__bili/overview')).json()).cache;
	assert(lanes.chat.requests > 0 && lanes.auxiliary.requests > 0 && lanes.chat.reported > 0);
	assert.equal(lanes.requests, lanes.chat.requests + lanes.auxiliary.requests);
	assert.equal((await saveSummary('')).status, 200);

	const exactCache = async () => (await (await readWebUI('/__bili/overview')).json()).cache.exact;
	for (const [name, endpoint, stream, fields, expected] of [
		['ordinary', 'chat/completions', false, { prompt_tokens_details: { cached_tokens: 80, cache_write_tokens: 12 } }, [80, 20]],
		['deepseek-hit', 'chat/completions', false, { prompt_cache_hit_tokens: 80, prompt_cache_miss_tokens: 20 }, [80, 20]],
		['deepseek-full-miss', 'chat/completions', false, { prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 100 }, [0, 100]],
		['missing', 'chat/completions', false, {}, null],
		['translated-missing', 'responses', true, {}, null],
		['translated-zero', 'responses', true, { prompt_tokens_details: { cached_tokens: 0 } }, null],
		['conflict', 'chat/completions', false, { prompt_tokens_details: { cached_tokens: 60 }, prompt_cache_hit_tokens: 80, prompt_cache_miss_tokens: 20 }, null],
	]) {
		const before = await exactCache(), started = requests.length; cacheProbe = fields;
		const turns = [{ role: 'user', content: 'Count input ' + name }];
		const res = await call(endpoint, { model, stream, ...(endpoint === 'responses' ? { input: turns, store: true } : { messages: turns }) }, { 'x-acp-session': 'exact-cache-' + name });
		assert.equal(res.status, 200, await res.text()); cacheProbe = undefined;
		const after = await exactCache();
		assert.equal(requests.length - started, 1, name); assert.equal(after.measuredCalls - before.measuredCalls, expected ? 1 : 0, name);
		assert.equal(after.unknownCalls - before.unknownCalls, expected ? 0 : 1, name);
		assert.deepEqual(['hitTokens', 'missTokens'].map(key => Number(after[key]) - Number(before[key])), expected ?? [0, 0], name);
	}
	const beforeRaw = await exactCache(), rawCount = nativeRequests.length;
	const raw = await call('messages', witnessBody(true), witnessHeaders); assert.equal(raw.status, 200, await raw.text());
	assert.equal(nativeRequests.length, rawCount + 1); assert.equal((await exactCache()).unknownCalls, beforeRaw.unknownCalls + 1);
	console.log('Provider receiver confirmed integer hit/miss counts, explicit full miss, unknown translated zero, contradictory usage and one untracked call');

	for (const [status, chosen] of [[502, model], [429, preflightModel]]) {
		const before = requests.length;
		refusalStatus = status;
		const reply = await call('messages', { model: chosen, max_tokens: 100, messages: [{ role: 'user', content: 'FIXTURE_MODEL_HTTP_' + status }] }, { 'x-acp-session': 'refused-' + status });
		const text = await reply.text(); assert.equal(reply.status, status, text);
		const attempts = requests.slice(before); assert(attempts.length > 0);
		assert(attempts.every(r => r.body.tools?.length), 'Provider refusal must not launch a summary call');
		console.log(`CPA returned ${status} to the Anthropic client; no summary was attempted`);
	}
	refusalStatus = undefined;
	await stopCPA(restarted, dataRoot);
	assert.deepEqual(await engineDirs(), [], 'Both CPA starts must clean their private instances');
	assert.deepEqual(await runtimeSnapshot(runtimeParent), originalRuntime, 'The installed runtime and its lock remain unchanged after shutdown');
	console.log('Root and platform plugin locations reused one plugins-root runtime and removed their separate private instances');
} catch (error) {
	for (const { log } of children) if (log) console.error(log);
	throw error;
} finally {
	await Promise.all(children.map(stopHeartbeat));
	const cleanup = await Promise.allSettled(children.map(async record => {
		if (record.child.exitCode === null && record.child.signalCode === null) record.child.kill('SIGKILL');
		await waitForExit(record, 5000);
	}));
	for (const provider of [upstream, summaryProvider, nativeMessages]) {
		provider.closeAllConnections();
		if (provider.listening) await new Promise(done => provider.close(done));
	}
	await rm(scratch, { recursive: true, force: true, maxRetries: 4 });
	for (const result of cleanup) if (result.status === 'rejected') throw result.reason;
}

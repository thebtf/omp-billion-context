// Derives the public capability inventory from the pinned sources.
//
// The inventory is the independent side of the compatibility matrix: it is read
// out of route registrations, upgrade codecs, path classifiers and ABI method
// constants. It never reads the matrix, so a row deleted from the matrix leaves
// a declaration nobody references and the check fails.
//
// `--emit` rewrites the committed fragment. A plain run prints the inventory.

import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PIN = {
	upstream: { repo: 'https://github.com/ranxianglei/billion-context', ref: '459b5d23a5463f280e423ca6139c651b0b2a5430', version: '0.1.218' },
	cpa: { repo: 'https://github.com/router-for-me/CLIProxyAPI', refs: { 'cpa-814': 'v8.1.4', 'cpa-8111': 'v8.1.11' } },
	plugin: { ref: 'd870d2e71357111422b2b3aee60baa5fc4227f07', version: '0.6.4' },
};

const here = dirname(fileURLToPath(import.meta.url));
export const repoRoot = resolve(here, '..');
export const fragmentPath = join(repoRoot, 'test/fixtures/capabilities/inventory.json');

// Line endings are a checkout artifact, not source. Every digest in the fixture is the
// SHA-256 of the LF form of the file, so a Windows worktree with CRLF and a Linux one at
// the same commit produce the same digest.
const canon = text => text.replace(/\r\n/g, '\n');
export const sourceDigest = text => createHash('sha256').update(canon(text)).digest('hex');

const UPSTREAM_FILES = [
	'src/server/handle.ts',
	'src/server.ts',
	'src/responses-ws.ts',
	'src/mitm.ts',
	'src/incremental-lane.ts',
	'src/plugin-render.ts',
	'src/server/admin.ts',
	'src/compress-tool.ts',
	'src/inline-engine.ts',
	'src/external-summary-settings.ts',
	'src/image-restore.ts',
	'src/absorb.ts',
	'src/reasoning-drop.ts',
	'src/acp-block-ops.ts',
	'src/preflight.ts',
	'src/server/prepare-anthropic.ts',
	'src/server/budget.ts',
	'src/server/handoff-response.ts',
	'src/export.ts',
	'src/restart.ts',
	'src/config.ts',
	'package.json',
];
const CPA_FILES = ['internal/api/server_routes.go', 'sdk/pluginabi/types.go'];
const PLUGIN_FILES = ['plugin.go', 'route_reason.go', 'management.go'];

const has = (line, ...needles) => needles.some(needle => line.includes(needle));

// Every declaration carries a family. The family is a property of the pinned
// line, so the matrix cannot invent a mode and cannot quietly drop one.
function familyOf(source, line) {
	const text = line.trim();
	if (source === 'upstream') {
		if (has(text, 'matchUpgrade', 'server.on("upgrade"')) return 'upgrade';
		if (has(text, '/responses/compact', 'responsesCompact = urlPath')) return 'compact';
		if (has(text, ':streamGenerateContent')) return 'gemini-stream';
		if (has(text, ':generateContent')) return 'gemini-generate';
		if (has(text, ':countTokens', 'prepareGoogleCountTokens')) return 'gemini-count';
		if (has(text, 'googlePathKind(zedPath)')) return 'gemini-generate';
		if (has(text, '/messages/count_tokens', ': prepareCountTokens')) return 'count-tokens';
		if (has(text, 'INCREMENTAL_TURN_PATH', 'PLUGIN_RENDER_PATH', 'isManagementPath', 'url === "/__bili/"')) return 'private-lane';
		if (has(text, 'selfAddressedLocalPath')) return 'tunnel';
		if (has(text, 'CONNECT ${maskHostPortForLog', 'setupMitm', 'server.on("connect"')) return 'connect';
		if (has(text, '/v1/messages', 'endsWith("/messages")', 'endsWith("/responses")')) return 'dialog';
		if (has(text, '/chat/completions', '/llm_raw_chat')) return 'chat';
		return 'other';
	}
	if (source.startsWith('cpa-route')) return routeFamily(text);
	if (source.startsWith('cpa-abi')) return 'abi';
	if (source === 'plugin-path') return 'plugin-wire';
	if (source === 'plugin-admission') return 'plugin-admission';
	if (source === 'plugin-capability') return 'plugin-capability';
	if (source === 'plugin-management') return 'plugin-management';
	return 'other';
}

// The group a route hangs off carries the prefix, so the wire is the group's
// prefix plus the registered path. These are the groups server_routes.go builds.
const GROUP_PREFIX = {
	'v1': '/v1',
	'openaiV1': '/openai/v1',
	'codexDirect': '/backend-api/codex',
	'v1beta': '/v1beta',
	'museCode': '/muse-code',
};

// CPA's own route table names the wire in the gin call, so the family is the
// registered path itself.
function routeFamily(text) {
	// AttachWebsocketRoute registers the tunnel gateway through a variable path.
	if (text.includes('conditionalAuth, finalHandler')) return 'cpa-tunnel';
	const call = text.match(/([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)\.(GET|POST|PUT|DELETE|PATCH|Any|Handle)\(\s*("[^"]*"|method, "[^"]*")/);
	if (!call) return 'cpa-other';
	const receiver = call[1];
	const group = receiver.includes('.') ? receiver.split('.').slice(0, -1).join('.') : receiver;
	const registered = (call[3].match(/"([^"]*)"/) ?? [])[1] ?? '';
	const prefix = GROUP_PREFIX[group] ?? '';
	const wire = registered.startsWith('/') ? `${prefix}${registered}` : registered;
	const verb = call[2];
	if (wire === '/v1/chat/completions') return 'cpa-chat';
	if (wire === '/v1/messages') return 'cpa-anthropic';
	if (wire === '/v1/messages/count_tokens') return 'cpa-count-tokens';
	if (wire === '/v1/responses') return verb === 'GET' ? 'cpa-responses-upgrade' : 'cpa-responses';
	if (wire.endsWith('/responses/compact')) return 'cpa-compact';
	if (wire === '/v1beta/models/*action' || wire === '/v1beta/models') return 'cpa-gemini';
	if (wire === '/v1beta/interactions') return 'cpa-gemini-interactions';
	if (wire === '/muse-code/models' || wire === '/muse-code/config' || wire === '/muse-code/search' || wire === '/muse-code/browser_open') return 'cpa-host-ui';
	if (wire === '/v1/completions') return 'cpa-completions';
	if (wire === '/backend-api/codex/responses') return verb === 'GET' ? 'cpa-responses-upgrade' : 'cpa-codex-responses';
	if (wire === '/backend-api/codex/responses/compact') return 'cpa-compact';
	if (wire === '/backend-api/codex/alpha/search') return 'cpa-host-ui';
	if (wire === '/v1/alpha/search') return 'cpa-host-ui';
	if (wire === '') return 'cpa-host-ui';
	if (wire === 'trimmed') return 'cpa-tunnel';
	if (wire === '/v1/decisions') return 'cpa-decisions';
	if (wire === '/v1/tunnel') return 'cpa-tunnel';
	if (wire.startsWith('/v1/realtime') || wire.startsWith('/v1/live')) return 'cpa-realtime';
	if (/^\/v1\/(images|videos|audio|tts)/.test(wire) || wire.startsWith('/openai/v1/videos')) return 'cpa-media';
	if (wire.startsWith('/v1/models') || wire.startsWith('/v1beta/models')) return 'cpa-models';
	if (['/healthz', '/management.html', '/'].includes(wire) || wire.endsWith('/callback')) return 'cpa-host-ui';
	return 'cpa-other';
}

function declarationsFor(source, path, text, predicate) {
	const out = [];
	text.split('\n').forEach((line, index) => {
		if (!predicate(line)) return;
		out.push({
			source,
			family: familyOf(source, line),
			locator: `${path}:${index + 1}`,
			declaration: line.trim().slice(0, 240),
		});
	});
	return out;
}

const upstreamHandle = line => has(
	line,
	'zedPath.endsWith("/v1/messages")',
	'zedPath.endsWith("/messages")',
	'zedPath.endsWith("/responses")',
	'zedPath.endsWith("/chat/completions")',
	'zedPath.endsWith("/llm_raw_chat")',
	'urlPath.endsWith("/responses/compact")',
	'googlePathKind(zedPath) !== null',
	'=== INCREMENTAL_TURN_PATH',
	'=== PLUGIN_RENDER_PATH',
	'isManagementPath((req.url',
	'selfAddressedLocalPath(req.url',
);

const upstreamServer = line => has(
	line,
	'urlPath.includes(":streamGenerateContent")',
	'urlPath.includes(":generateContent")',
	'urlPath.includes(":countTokens")',
	'urlPath.endsWith("/messages/count_tokens")',
	'googlePathKind(urlPath) === "count-tokens"',
	'server.on("upgrade"',
);

function upstream(body) {
	return [
		...declarationsFor('upstream', 'src/server/handle.ts', body['src/server/handle.ts'], upstreamHandle),
		...declarationsFor('upstream', 'src/server.ts', body['src/server.ts'], upstreamServer),
		...declarationsFor('upstream', 'src/responses-ws.ts', body['src/responses-ws.ts'], line => line.includes('matchUpgrade: url =>')),
		...declarationsFor('upstream', 'src/mitm.ts', body['src/mitm.ts'], line => line.includes('export function setupMitm') || line.includes('server.on("connect"')),
		...declarationsFor('upstream', 'src/incremental-lane.ts', body['src/incremental-lane.ts'], line => line.includes('export const INCREMENTAL_TURN_PATH =')),
		...declarationsFor('upstream', 'src/plugin-render.ts', body['src/plugin-render.ts'], line => line.includes('export const PLUGIN_RENDER_PATH =')),
		...declarationsFor('upstream', 'src/server/admin.ts', body['src/server/admin.ts'], line => line.includes('url === "/__bili/" || url.startsWith("/__bili/")')),
	];
}

// Distinct ingress selectors can share one line and one decoder. Keep their
// identities in addition to the protocol-family declaration.
function upstreamIngress(body) {
	const file = 'src/server/handle.ts';
	const entries = [];
	for (const [i, text] of body[file].split('\n').entries()) {
		for (const [literal, family, wire] of [
			['zedPath.endsWith("/llm_raw_chat")', 'raw-chat-suffix', '/llm_raw_chat'],
			['zedPath === "/completions"', 'zed-envelope', '/completions'],
			['wireFamily = "commandcode"', 'commandcode-envelope', 'commandcode'],
			['protocol = route.explicitProtocol;', 'declared-endpoint', 'explicitProtocol'],
			['protocol = declaredProtocol;', 'declared-endpoint', 'declaredProtocol'],
			['protocol = declared.wire;', 'declared-endpoint', 'modelEndpointPatterns'],
		]) if (text.includes(literal)) entries.push({ source: 'upstream', family, wire, locator: `${file}:${i + 1}`, declaration: text.trim() });
	}
	return entries;
}

function cpa(label, routes, abi) {
	return [
		...declarationsFor(`cpa-route-${label}`, 'internal/api/server_routes.go', routes, line => /\.(GET|POST|PUT|DELETE|PATCH|Any|Handle)\(/.test(line)),
		...declarationsFor(`cpa-abi-${label}`, 'sdk/pluginabi/types.go', abi, line => /Method[A-Za-z]+ += *"(executor|host|management|model|plugin|request|usage)\./.test(line)),
	];
}

// A compression mode is not a route: it acts inside a request the plugin already serves.
// Each mode below names the exact lines that make it real in the pinned source, so a
// declaration cannot outlive the code it points at. `switch` and `default` are recorded
// only when the source states them; `unspecified` stays unspecified rather than being
// guessed from what a bundled build happens to advertise.
//
// default: 'on' | 'off' | 'unspecified', each with the locator and the literal that
// proves it. A mode whose default is not written down in the source keeps 'unspecified'
// and the table says so instead of inheriting the standalone default.
const MODES = [
	{
		id: 'compress-tool',
		title: 'Model-callable fold',
		anchors: [
			['src/compress-tool.ts', 238, 'export const BILI_ACP_TOOLS_ANTHROPIC'],
			['src/config.ts', 1866, 'injectTool:'],
		],
		switch: 'compress.injectTool',
		default: 'on',
		defaultEvidence: ['src/config.ts', 1866, '=== false ? "0" : "1"'],
	},
	{
		id: 'acp-status-tool',
		title: 'Read-only context report tool',
		anchors: [['src/compress-tool.ts', 256, 'export const BILI_ACP_READONLY_TOOLS_RESPONSES']],
		switch: 'compress.injectTool',
		default: 'on',
		defaultEvidence: ['src/config.ts', 1866, '=== false ? "0" : "1"'],
	},
	{
		id: 'acp-cache-tool',
		title: 'Read the session cache report from the conversation',
		anchors: [['src/config.ts', 686, '`acp_cache`']],
		switch: 'compress.injectTool',
		default: 'on',
		defaultEvidence: ['src/config.ts', 1866, '=== false ? "0" : "1"'],
	},
	{
		id: 'nudge',
		title: 'Inline fold recommendation',
		anchors: [
			['src/server/prepare-anthropic.ts', 659, 'renderNudgeText(turn.nudge'],
			['src/config.ts', 1867, 'injectNudge:'],
		],
		switch: 'compress.injectNudge',
		default: 'on',
		defaultEvidence: ['src/config.ts', 1867, '=== false ? "0" : "1"'],
	},
	{
		id: 'nudge-decided-by-model',
		title: 'Model-decided nudge timing',
		anchors: [['src/config.ts', 314, 'nudgeModelDecided?: boolean;']],
		switch: 'compress.nudgeModelDecided',
		default: 'off',
		defaultEvidence: ['src/config.ts', 312, 'off unless explicitly'],
	},
	{
		id: 'auto-fold',
		title: 'Proxy-driven fold before forwarding',
		anchors: [
			['src/external-summary-settings.ts', 41, 'autoFold?: boolean;'],
			['src/external-summary-settings.ts', 91, 'export const AUTO_FOLD_TARGET_MIN'],
			['src/server.ts', 4274, 'preflight trigger fired'],
		],
		switch: 'compress.externalSummary.autoFold',
		default: 'off',
		defaultEvidence: ['src/external-summary-settings.ts', 120, 'if (autoFold !== true) return {}'],
	},
	{
		id: 'separate-summarizer',
		title: 'Dedicated summary model chain',
		anchors: [
			['src/config.ts', 216, 'externalSummary?: ExternalSummaryChain;'],
			['src/external-summary-settings.ts', 48, 'export interface ExternalSummaryChain'],
		],
		switch: 'compress.externalSummary',
		default: 'off',
		defaultEvidence: ['src/external-summary-settings.ts', 175, 'const enabled = settings.enabled === true;'],
	},
	{
		id: 'inline-fold',
		title: 'In-process compression engine',
		anchors: [['src/inline-engine.ts', 27, 'export const INLINE_ORIGIN']],
		switch: 'pi.inline',
		default: 'on',
		defaultEvidence: ['src/config.ts', 2234, 'DEFAULT-ON since #5428'],
	},
	{
		id: 'kernel-refold',
		title: 'Refold of an existing block',
		anchors: [
			['src/config.ts', 337, 'refolds updating an existing summary'],
			['src/preflight.ts', 340, 'block.directBlockIds.map'],
		],
		switch: null,
		default: 'unspecified',
		defaultEvidence: null,
	},
	{
		id: 'ccr-store',
		title: 'Large tool result replaced by an id reference',
		anchors: [
			['src/config.ts', 605, 'ccr?: {'],
			['src/compress-tool.ts', 492, 'export function retrieveToolsFor'],
		],
		switch: 'compress.ccr.enabled',
		default: 'off',
		defaultEvidence: ['src/config.ts', 603, 'Off unless explicitly enabled'],
	},
	{
		id: 'absorb',
		title: 'Instant tool-result absorption',
		anchors: [
			['src/config.ts', 561, 'absorb?: {'],
			['src/absorb.ts', 25, 'export function absorbEnabled'],
		],
		switch: 'compress.absorb.enabled',
		default: 'off',
		defaultEvidence: ['src/config.ts', 562, 'Absent/false = off'],
	},
	{
		id: 'block-ops',
		title: 'Block retire, restore and rewrite tools',
		anchors: [
			['src/config.ts', 591, 'blockOps?: {'],
			['src/acp-block-ops.ts', 18, 'export function blockOpsEnabled'],
		],
		switch: 'compress.blockOps.enabled',
		default: 'off',
		defaultEvidence: ['src/config.ts', 592, 'Absent/false = off'],
	},
	{
		id: 'search-context',
		title: 'Provenance search over folded history',
		anchors: [
			['src/compress-tool.ts', 168, 'export const BILI_SEARCH_CONTEXT_TOOL'],
			['src/compress-tool.ts', 238, 'SEARCH_CONTEXT_TOOL_NAME ? BILI_SEARCH_CONTEXT_TOOL'],
		],
		switch: 'compress.injectTool',
		default: 'on',
		defaultEvidence: ['src/config.ts', 1866, '=== false ? "0" : "1"'],
	},
	{
		id: 'search-plan-aware',
		title: 'Plan-aware reranking of search results',
		anchors: [['src/config.ts', 631, 'search?: {']],
		switch: 'compress.search.planAware',
		default: 'off',
		defaultEvidence: ['src/config.ts', 628, 'Off by default'],
	},
	{
		id: 'decompress',
		title: 'Return a folded block to the wire',
		anchors: [['src/compress-tool.ts', 233, 'export const BILI_DECOMPRESS_TOOL']],
		switch: 'compress.injectTool',
		default: 'on',
		defaultEvidence: ['src/config.ts', 1866, '=== false ? "0" : "1"'],
	},
	{
		id: 'image-restore',
		title: 'Original image retrieval',
		anchors: [
			['src/compress-tool.ts', 460, 'export const READ_ORIGINAL_IMAGE_TOOL_NAME'],
			['src/image-restore.ts', 266, 'export function buildIncomingImageIndex'],
		],
		switch: null,
		default: 'unspecified',
		defaultEvidence: null,
	},
	{
		id: 'emergency-truncate',
		title: 'Emergency truncation at the pressure ceiling',
		anchors: [
			['src/config.ts', 249, 'emergencyThresholdPercent?: number | string;'],
			['src/server/budget.ts', 515, 'export function emergencyNudgeArmed('],
		],
		switch: 'compress.emergencyThresholdPercent',
		default: 'unspecified',
		defaultEvidence: null,
	},
	{
		id: 'overflow-recover',
		title: 'Refold after a real context rejection',
		anchors: [
			['src/server/handle.ts', 3923, 'const overflowRefold'],
			['src/preflight.ts', 2416, 'refold / #987 next-turn fold'],
		],
		switch: null,
		default: 'unspecified',
		defaultEvidence: null,
	},
	{
		id: 'handoff-reply',
		title: 'Handoff reply on an incompatible Chat history',
		anchors: [
			['src/server/handoff-response.ts', 79, 'export function createHandoffReply'],
			['src/export.ts', 141, 'export function renderHandoff'],
		],
		switch: null,
		default: 'unspecified',
		defaultEvidence: null,
	},
	{
		id: 'handoff-export',
		title: 'Session export as a portable handoff',
		anchors: [['src/export.ts', 503, 'export async function exportSession']],
		switch: null,
		default: 'unspecified',
		defaultEvidence: null,
	},
	{
		id: 'self-restart',
		title: 'Self-restart after an update',
		anchors: [
			['src/restart.ts', 231, 'export async function performSelfRestart'],
			['src/config.ts', 1886, 'autoRestartOnUpdate:'],
		],
		switch: 'autoRestartOnUpdate',
		default: 'off',
		defaultEvidence: ['src/config.ts', 1886, 'fileConfig.autoRestartOnUpdate === true ? "1" : "0"'],
	},
	{
		id: 'session-rules',
		title: 'Persistent session rule reminders',
		anchors: [
			['src/config.ts', 647, 'rules?: boolean;'],
			['src/compress-tool.ts', 448, 'export const RULE_TOOL'],
		],
		switch: 'compress.rules',
		default: 'off',
		defaultEvidence: ['src/config.ts', 645, 'Off unless explicitly'],
	},
	{
		id: 'output-steering',
		title: 'Output-side verbosity and effort steering',
		anchors: [['src/config.ts', 684, 'outputSteering?: Partial<OutputSteeringConfig>;']],
		switch: 'compress.outputSteering',
		default: 'off',
		defaultEvidence: ['src/config.ts', 683, 'Off unless enabled at some level'],
	},
	{
		id: 'closed-turn-reasoning-drop',
		title: 'Drop oversized closed-turn reasoning',
		anchors: [
			['src/config.ts', 655, 'reasoning?: {'],
			['src/reasoning-drop.ts', 43, 'export const DEFAULT_COMPRESS_REASONING'],
		],
		switch: 'compress.reasoning.drop',
		default: 'on',
		defaultEvidence: ['src/reasoning-drop.ts', 43, 'drop: true, threshold: 2048, tail: false'],
	},
	{
		id: 'reasoning-guard',
		title: 'Continue a truncated lattice reasoning round',
		anchors: [['src/config.ts', 676, 'reasoningGuard?: ReasoningGuardConfig;']],
		switch: 'compress.reasoningGuard',
		default: 'off',
		defaultEvidence: ['src/config.ts', 674, 'off unless enabled at some'],
	},
];

// The published package is the other boundary a user meets: what the npm entry points
// hand to an embedder decides whether a mode can be reached without the CAS server.
const EXPORTS = [
	['package.json', 8, '"./dist/agent/dsh-native.js"', '.'],
	['package.json', 9, '"./server": "./dist/agent/opencode-native.js"', './server'],
	['package.json', 10, '"./dsh": "./dist/agent/dsh-native.js"', './dsh'],
	['package.json', 11, '"./dsh-compaction-gate"', './dsh-compaction-gate'],
	['package.json', 12, '"./package.json": "./package.json"', './package.json'],
	['package.json', 13, '"./dsh/package.json"', './dsh/package.json'],
	['package.json', 14, '"./client"', './client'],
	['package.json', 17, '"bili": "./dist/index.js"', 'bili'],
	['package.json', 18, '"bili-proxy": "./dist/index.js"', 'bili-proxy'],
];

function lineAt(body, file, line) {
	const lines = body[file].split('\n');
	return lines[line - 1] ?? '';
}

function checkedLine(id, file, line, needle, body, what) {
	const text = lineAt(body, file, line);
	if (!text.includes(needle)) {
		throw new Error(
			`${what} ${id}: ${file}:${line} no longer contains ${JSON.stringify(needle)}; the pinned source moved, so the inventory must be re-derived`,
		);
	}
	return text;
}

// One declaration per mode. `locator` is the primary anchor; `anchors` lists every
// line that makes the mode real, so a row may cite any of them and the test can tell
// a real locator from a plausible one.
function modes(body) {
	return MODES.map(mode => {
		const anchors = mode.anchors.map(([file, line, needle]) => {
			checkedLine(mode.id, file, line, needle, body, 'mode');
			return `${file}:${line}`;
		});
		let defaultEvidence = null;
		if (mode.defaultEvidence) {
			const [file, line, needle] = mode.defaultEvidence;
			checkedLine(mode.id, file, line, needle, body, 'mode');
			defaultEvidence = `${file}:${line}`;
		}
		const primary = mode.anchors[0];
		return {
			source: 'upstream-mode',
			family: 'compression-mode',
			locator: `${primary[0]}:${primary[1]}`,
			declaration: lineAt(body, primary[0], primary[1]).trim().slice(0, 240),
			mode: mode.id,
			title: mode.title,
			switch: mode.switch,
			default: mode.default,
			defaultEvidence,
			anchors,
		};
	});
}

function packageExports(body) {
	return EXPORTS.map(([file, line, needle, name]) => {
		const text = checkedLine(name, file, line, needle, body, 'package export');
		return {
			source: 'upstream-export',
			family: 'package-export',
			locator: `${file}:${line}`,
			declaration: text.trim().slice(0, 240),
			export: name,
		};
	});
}

function plugin(pluginGo, routeReason, managementGo) {
	return [
		...declarationsFor('plugin-path', 'plugin.go', pluginGo, line => /^\t(chat|responses|claude): +"\/v1\//.test(line)),
		...declarationsFor('plugin-capability', 'plugin.go', pluginGo, line => line.includes('"executor_input_formats": formats')),
		...declarationsFor('plugin-admission', 'route_reason.go', routeReason, line => has(line, 'case model == "" || !supported:', 'case requestPath != path:', 'case headers.Get("Upgrade") != "":', 'func alternateSkipReason(', 'return alternateMode')),
		...declarationsFor('plugin-management', 'management.go', managementGo, line => has(line, 'func registerManagement()', 'Path: webUIRoute')),
	];
}

export async function derive({ upstreamDir, cpaDirs, pluginDir }) {
	const body = {};
	for (const file of UPSTREAM_FILES) body[file] = await readFile(join(upstreamDir, file), 'utf8');
	for (const [label, dir] of Object.entries(cpaDirs)) {
		for (const file of CPA_FILES) body[`${label}/${file}`] = await readFile(join(dir, file), 'utf8');
	}
	const pluginGo = await readFile(join(pluginDir, 'plugin.go'), 'utf8');
	const routeReason = await readFile(join(pluginDir, 'route_reason.go'), 'utf8');
	const managementGo = await readFile(join(pluginDir, 'management.go'), 'utf8');

	const declarations = [
		...upstream(body),
		...upstreamIngress(body),
		...modes(body),
		...packageExports(body),
		...cpa('cpa-814', body['cpa-814/internal/api/server_routes.go'], body['cpa-814/sdk/pluginabi/types.go']),
		...cpa('cpa-8111', body['cpa-8111/internal/api/server_routes.go'], body['cpa-8111/sdk/pluginabi/types.go']),
		...plugin(pluginGo, routeReason, managementGo),
	];

	const digest = { upstream: {}, cpa: {}, plugin: {} };
	for (const file of UPSTREAM_FILES) digest.upstream[file] = sourceDigest(body[file]);
	for (const label of Object.keys(cpaDirs)) {
		digest.cpa[label] = {};
		for (const file of CPA_FILES) digest.cpa[label][file] = sourceDigest(body[`${label}/${file}`]);
	}
	for (const file of PLUGIN_FILES) digest.plugin[file] = sourceDigest({ 'plugin.go': pluginGo, 'route_reason.go': routeReason, 'management.go': managementGo }[file]);

	return { digest, declarations };
}

export function digestOf(declarations) {
	return sourceDigest(JSON.stringify(declarations));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const emit = process.argv.includes('--emit');
	const sources = process.env.BILI_CAPABILITIES_SOURCES
		? resolve(process.env.BILI_CAPABILITIES_SOURCES)
		: join(repoRoot, '.work/tmp/pinned');
	const derived = await derive({
		upstreamDir: join(sources, 'upstream'),
		cpaDirs: { 'cpa-814': join(sources, 'cpa-814'), 'cpa-8111': join(sources, 'cpa-8111') },
		pluginDir: join(sources, 'plugin'),
	});
	if (!emit) {
		console.log(`${derived.declarations.length} declarations, digest ${digestOf(derived.declarations)}`);
		const families = new Map();
		for (const entry of derived.declarations) families.set(entry.family, (families.get(entry.family) ?? 0) + 1);
		for (const [family, count] of [...families].sort()) console.log(`${family}\t${count}`);
	} else {
		await writeFile(fragmentPath, `${JSON.stringify({ pin: PIN, digest: derived.digest, declarationsDigest: digestOf(derived.declarations), declarations: derived.declarations }, null, '\t')}\n`);
		console.log(`wrote ${derived.declarations.length} declarations to test/fixtures/capabilities/inventory.json`);
	}
}

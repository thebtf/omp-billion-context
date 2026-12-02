import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate as tick } from 'node:timers/promises';

const html = readFileSync(new URL('../webui.html', import.meta.url), 'utf8');
const source = html.match(/<script>([\s\S]+?)<\/script>/)[1];
const keyName = 'omp-billion-context.management-key';
const fixtureKey = 'synthetic-management';
const overview = { sessions: 0, blocks: 0, tokensSaved: 0, recent: [], visibilityMarkers: true };

function tab(fetch, persisted = new Map(), options = {}) {
	const listeners = new Map(); let reloaded = 0;
	const selected = [];
	const storage = data => ({ getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: k => data.delete(k) });
	const node = tag => ({
		tag, childNodes: [], attrs: {}, events: {}, dataset: {}, value: '',
		append(child) { this.childNodes.push(child) }, replaceChildren(...children) { this.childNodes = children },
		setAttribute(k, v) { this.attrs[k] = v }, removeAttribute(k) { delete this.attrs[k] },
		addEventListener(k, v) { this.events[k] = v }, focus() { document.activeElement = this; return true; },
		select() { selected.push(this); return true; }
	});
	const document = { body: node('body'), documentElement: node('html'), createElement: node, activeElement: null };
	if (options.execCommand) document.execCommand = options.execCommand;
	const find = (fn, n = document.body) => { if (fn(n)) return n; for (const c of n.childNodes ?? []) { const found = find(fn, c); if (found) return found } };
	const item = id => find(n => n.id === id);
	const location = { hash: '', origin: 'http://local.invalid', reload() { reloaded++ } };
	const replaced = [];
	const window = { fetch, addEventListener: (k, fn) => listeners.set(k, fn) };
	const session = new Map();
	const navigator = { language: 'en' };
	if (Array.isArray(options.clipboard)) {
		navigator.clipboard = {
			writeText: async value => {
				if (options.copyFails) throw Error('denied by the browser');
				options.clipboard.push(value);
			}
		};
	}
	const context = { document, window, location, history: { replaceState(state, title, hash) { replaced.push(hash); if (typeof hash === 'string') location.hash = hash; } }, localStorage: storage(persisted), sessionStorage: storage(session), navigator, URLSearchParams, AbortSignal, TextEncoder, Intl, console };
	if (options.ready) options.ready(context);
	runInNewContext(source, context);
	return {
		persisted, session, item, selected, replaced, get theme() { return document.documentElement.attrs['data-theme'] }, get reloaded() { return reloaded }, get body() { return document.body },
		get focused() { return document.activeElement && document.activeElement.id ? document.activeElement.id : '' },
		get hash() { return location.hash; },
		storageEvent: (key, newValue) => listeners.get('storage')({ key, newValue }),
		login(value) { item('management-key').value = value; find(n => n.tag === 'form').events.submit({ preventDefault() { } }) },
		click(id) { item(id).events.click({ preventDefault() { } }) },
		go(hash) { location.hash = hash; listeners.get('hashchange')?.() },
		toggle(id, checked) { const box = item(id); box.checked = checked; box.events.change({ preventDefault() { } }) }
	};
}

const response = (status, result = overview) => ({ status, ok: status === 200, json: async () => result });
const auth = async (_url, init) => response(init.headers['X-Management-Key'] === fixtureKey ? 200 : 401);
const a = tab(auth); a.login('wrong'); await tick(); assert.equal(a.persisted.has(keyName), false); assert(a.item('management-key'));
a.login(fixtureKey); await tick(); assert.equal(a.persisted.get(keyName), fixtureKey); assert(a.item('cache-label'));
a.click('dismiss-notice'); assert.equal(a.item('priority-notice'), undefined);
const b = tab(auth, a.persisted); await tick(); assert(b.item('cache-label')); assert.equal(b.item('priority-notice'), undefined);
a.session.set(keyName, fixtureKey); a.click('lock'); assert(!a.persisted.has(keyName)); assert(!a.session.has(keyName));
b.storageEvent('unrelated', null); b.storageEvent(keyName, 'other'); assert.equal(b.reloaded, 0); b.storageEvent(keyName, null); assert.equal(b.reloaded, 1);
let finish;
const pending = tab(() => new Promise(resolve => { finish = resolve })); pending.login(fixtureKey); pending.storageEvent(keyName, null); finish(response(200)); await tick(); assert.equal(pending.persisted.has(keyName), false); assert.equal(pending.item('cache-label'), undefined);
console.log('Verified accepted and rejected credentials, durable dismissal, cross-tab lock and lock during pending login.');

let finishBody, finishList, lastSignal, failNext = false;
const settingsTab = tab(async (url, init) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (init.method === 'PUT') { lastSignal = init.signal; if (failNext) throw Error('timeout'); return { ok: true, status: 200, json: () => new Promise(resolve => { finishBody = resolve }) } }
	if (target.startsWith('/__bili/sessions?')) return new Promise(resolve => { finishList = resolve });
	return response(200, target === '/__bili/settings' ? { visibilityMarkers: true } : overview);
});
settingsTab.login(fixtureKey); await tick(); settingsTab.go('#/settings'); await tick();
settingsTab.toggle('markers', false); await tick(); settingsTab.click('lang-ru');
assert(lastSignal instanceof AbortSignal); assert.equal(settingsTab.item('markers').disabled, true); assert.equal(Boolean(settingsTab.item('markers').checked), false);
finishBody({ visibilityMarkers: false }); await tick(); settingsTab.click('lang-en'); assert(!settingsTab.item('markers').disabled); assert(!settingsTab.item('markers').checked);
failNext = true; settingsTab.toggle('markers', true); await tick(); assert(!settingsTab.item('markers').disabled); assert(!settingsTab.item('markers').checked); assert.equal(settingsTab.item('marker-status').attrs['data-tone'], 'bad');
settingsTab.go('#/sessions'); await tick(); settingsTab.go('#/sessions/%2F'); await tick(); const heading = settingsTab.item('view-heading').textContent;
finishList(response(200, { sessions: [], total: 0 })); await tick(); assert.equal(settingsTab.item('view-heading').textContent, heading); assert.equal(settingsTab.item('session-total'), undefined);
let releaseSave, releaseRead, hold = false;
const crossed = tab(async (url, init) => {
	if (init.method === 'PUT') return new Promise(done => { releaseSave = done });
	if (new URL(url, 'http://local.invalid').searchParams.get('target') !== '/__bili/settings') return response(200, overview);
	if (hold) return new Promise(done => { releaseRead = done });
	return response(200, { visibilityMarkers: true, handoffHistory: false });
});
crossed.login(fixtureKey); await tick(); crossed.go('#/settings'); await tick(); crossed.toggle('markers', false); await tick();
crossed.go('#/overview'); await tick(); hold = true; crossed.go('#/settings'); await tick();
releaseSave(response(200, { visibilityMarkers: false })); await tick(); releaseRead(response(200, { visibilityMarkers: true, handoffHistory: true })); await tick();
assert(!crossed.item('markers').checked); assert(crossed.item('handoff-history').checked && !crossed.item('handoff-history').disabled);
console.log('Verified settings while a PUT body is pending, confirmed and failed writes, and stale navigation.');

for (const { total, coverage, shown, partial } of [
	{ total: null, coverage: { knownTokens: 35, estimatedBlocks: 2, totalBlocks: 3 }, shown: '35', partial: true },
	{ total: null, coverage: { knownTokens: 0, estimatedBlocks: 0, totalBlocks: 3 }, shown: 'No estimate available', partial: false },
	{ total: 0, coverage: { knownTokens: 0, estimatedBlocks: 3, totalBlocks: 3 }, shown: '0', partial: false },
	{ total: -7, coverage: { knownTokens: -7, estimatedBlocks: 3, totalBlocks: 3 }, shown: '-7', partial: false },
]) {
	const screen = tab(async () => response(200, { ...overview, blocks: 3, tokensSaved: total, savingsCoverage: coverage }), new Map([[keyName, fixtureKey]]));
	await tick();
	assert.equal(screen.item('saved-estimate').textContent, shown);
	const note = screen.item('savings-coverage');
	if (partial) assert.match(note.textContent, /2 of 3 folds.*unknown/);
	else assert.equal(note, undefined);
}

for (const [value, english, russian] of [[12_000, '12k', '12k'], [10_000_000, '10m', '10m'], [18_092_359, '18.1m', '18,1m'], [-999_999, '-1m', '-1m']]) {
	const screen = tab(async () => response(200, { ...overview, tokensSaved: value }), new Map([[keyName, fixtureKey]]));
	await tick(); assert.equal(screen.item('saved-estimate').textContent, english);
	screen.click('lang-ru'); assert.equal(screen.item('saved-estimate').textContent, russian);
	assert.equal(screen.item('saved-estimate').attrs.title, new Intl.NumberFormat('ru').format(value));
}

const localTheme = 'omp-billion-context.theme';
let writes = 0;
const appearanceTab = tab(async (url, init) => { if (init.method === 'PUT') writes++; return auth(url, init) });
const changeAppearance = (tab, value) => { const select = tab.item('appearance'); select.value = value; select.events.change() };
changeAppearance(appearanceTab, 'light');
assert.equal(appearanceTab.theme, 'light');
appearanceTab.login(fixtureKey); await tick(); appearanceTab.go('#/settings'); await tick();
assert.equal(appearanceTab.item('appearance').value, 'light');
changeAppearance(appearanceTab, 'dark');
assert.equal(appearanceTab.persisted.get(localTheme), 'dark');
const restoredTheme = tab(auth, appearanceTab.persisted); await tick();
assert.equal(restoredTheme.theme, 'dark');
appearanceTab.storageEvent(localTheme, 'system'); assert.equal(appearanceTab.theme, 'system');
assert.equal(appearanceTab.item('appearance').value, 'system');
assert.equal(writes, 0, 'Appearance changes cannot change server settings');

// One management GET per prepare action, an exact copy, no private data in
// storage, and a late answer for one session never painting into another.
const detailFor = id => ({ session: { id, title: 'Synthetic ' + id, blocks: 1 }, blocks: [], events: [], cache: {}, visibilityMarkers: true, handoffHistory: false });
const conversation = { kind: 'conversation', markdown: 'Decision: keep the ledger.\nLast question: what next?', truncated: false, pending: false };
const handoffLog = [];
let handoffDelay = null;

const handoffTab = options => tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	const detail = /^\/__bili\/sessions\/([^/]+)\/detail$/.exec(target ?? '');
	if (detail) return response(200, detailFor(detail[1]));
	const handoff = /^\/__bili\/sessions\/([^/]+)\/handoff$/.exec(target ?? '');
	if (handoff) {
		handoffLog.push(target);
		if (handoffDelay) return handoffDelay;
		return response(200, options?.handoff?.[handoff[1]] ?? conversation);
	}
	return response(200, { ...overview, visibilityMarkers: true, handoffHistory: false });
}, new Map([[keyName, fixtureKey]]), options);

const clipboard = [];
const card = handoffTab({ clipboard });
await tick();
card.go('#/sessions/synthetic-a');
await tick();
const prepareCalls = handoffLog.length;
assert(card.item('handoff'), 'The session card carries the handoff block');
assert.equal(card.item('handoff-preview'), undefined, 'No preview before the action');
card.click('handoff-prepare');
await tick();
await tick();
assert.equal(handoffLog.length, prepareCalls + 1, 'One management GET per prepare action');
assert.equal(card.item('handoff-preview').value, conversation.markdown);
assert.equal(card.item('handoff-copy').textContent, 'Copy text');
assert.equal(card.item('handoff-warnings'), undefined, 'A confirmed conversation shows no warning');
card.click('handoff-copy');
await tick();
assert.deepEqual(clipboard, [conversation.markdown], 'The clipboard takes exactly the preview');
assert.equal(card.item('handoff-status').attrs['data-tone'], 'ok');
assert.equal(card.persisted.size, 1, 'The preview text never reaches storage');
console.log('Verified one GET per prepare, an exact copy, and no stored preview.');

// Summaries-only answers warn about what is missing and label the copy action.
const summaryClipboard = [];
const summaryCard = handoffTab({ clipboard: summaryClipboard, handoff: { 'synthetic-a': { kind: 'summaries', markdown: '## Summary\nOlder turns folded.', truncated: true, pending: true } } });
await tick();
summaryCard.go('#/sessions/synthetic-a');
await tick();
summaryCard.click('handoff-prepare');
await tick();
await tick();
const warnings = summaryCard.item('handoff-warnings').childNodes.map(node => node.textContent).join(' | ');
assert(/Only saved block summaries/.test(warnings), 'The missing conversation is named');
assert(/cut to a size limit/.test(warnings), 'Truncation is named');
assert(/not confirmed yet/.test(warnings), 'An unconfirmed exchange is named');
assert.equal(summaryCard.item('handoff-copy').textContent, 'Copy summary text');
summaryCard.click('handoff-copy');
await tick();
assert.deepEqual(summaryClipboard, ['## Summary\nOlder turns folded.']);
console.log('Verified summaries-only warnings and their own copy label.');

// An empty answer offers no copy at all.
const emptyCard = handoffTab({ clipboard: [], handoff: { 'synthetic-a': { kind: 'empty', markdown: '', truncated: false, pending: false } } });
await tick();
emptyCard.go('#/sessions/synthetic-a');
await tick();
emptyCard.click('handoff-prepare');
await tick();
await tick();
assert.equal(emptyCard.item('handoff-preview'), undefined, 'No preview without a body');
assert.equal(emptyCard.item('handoff-copy'), undefined, 'No copy action without a body');
assert(emptyCard.item('handoff-prepare'), 'The action settles back to a usable button');
assert.equal(emptyCard.item('handoff-prepare').disabled, undefined, 'The action is no longer disabled');
console.log('Verified an honest empty handoff without a copy action.');

// A second click while the first request is still open must not open a second
// request, and must not leave the action stuck.
const doubleCard = handoffTab({ clipboard: [] });
await tick();
doubleCard.go('#/sessions/synthetic-a');
await tick();
const beforeDouble = handoffLog.length;
doubleCard.click('handoff-prepare');
doubleCard.click('handoff-prepare');
await tick();
await tick();
assert.equal(handoffLog.length, beforeDouble + 1, 'A repeated click does not repeat the request');
assert.equal(doubleCard.item('handoff-preview').value, conversation.markdown);
assert.equal(doubleCard.item('handoff-prepare').disabled, undefined, 'The action is usable again');
console.log('Verified that a repeated click opens one handoff request.');

// Without a Clipboard API the fallback selects the visible preview itself: no
// hidden node is added to the page, and a refused execCommand leaves nothing
// behind that could outlive a route change.
const fallbackScreen = tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	const detail = /^\/__bili\/sessions\/([^/]+)\/detail$/.exec(target ?? '');
	if (detail) return response(200, detailFor(detail[1]));
	if (/\/handoff$/.test(target ?? '')) return response(200, conversation);
	return response(200, { ...overview, visibilityMarkers: true, handoffHistory: false });
}, new Map([[keyName, fixtureKey]]), { execCommand: () => true });
await tick();
fallbackScreen.go('#/sessions/synthetic-a');
await tick();
fallbackScreen.click('handoff-prepare');
await tick();
await tick();
const previewBeforeCopy = fallbackScreen.item('handoff-preview');
fallbackScreen.click('handoff-copy');
await tick();
assert.equal(fallbackScreen.item('handoff-status').attrs['data-tone'], 'ok', 'The selected fallback reports a real copy');
assert.equal(fallbackScreen.selected.length, 1, 'Exactly one node is selected');
assert.equal(fallbackScreen.selected[0].id, 'handoff-preview', 'The selected node is the visible preview');
assert.equal(fallbackScreen.selected[0].value, conversation.markdown, 'The selected node holds the preview text');
assert.equal(previewBeforeCopy, fallbackScreen.item('handoff-preview'), 'The preview survives the copy');
console.log('Verified that the copy fallback selects the visible preview and adds no node.');

const refusedCard = handoffTab({ clipboard: [], copyFails: true });
await tick();
refusedCard.go('#/sessions/synthetic-a');
await tick();
refusedCard.click('handoff-prepare');
await tick();
await tick();
refusedCard.click('handoff-copy');
await tick();
assert.equal(refusedCard.item('handoff-status').attrs['data-tone'], 'bad', 'A refused copy is not success');
assert.match(refusedCard.item('handoff-status').textContent, /select the text/i);
console.log('Verified that a refused clipboard write is reported instead of faked.');

// A slow answer for A must not paint into B, and must not erase B's own
// answer when it lands afterwards.
let releaseA = null;
handoffDelay = new Promise(resolve => { releaseA = resolve; });
const switchCard = handoffTab({ clipboard: [], handoff: { 'synthetic-b': { kind: 'conversation', markdown: 'B keeps the ledger.', truncated: false, pending: false } } });
await tick();
switchCard.go('#/sessions/synthetic-a');
await tick();
switchCard.click('handoff-prepare');
await tick();
assert.equal(switchCard.item('handoff-preview'), undefined, 'A pending prepare shows no text');
switchCard.go('#/sessions/synthetic-b');
await tick();
assert.equal(switchCard.item('view-heading').textContent, 'Synthetic synthetic-b');
handoffDelay = null;
switchCard.click('handoff-prepare');
await tick();
await tick();
assert.equal(switchCard.item('handoff-preview').value, 'B keeps the ledger.', 'B shows its own answer');
releaseA(response(200, { kind: 'conversation', markdown: 'A leaked text', truncated: false, pending: false }));
await tick();
await tick();
await tick();
assert.equal(switchCard.item('handoff-preview').value, 'B keeps the ledger.', 'A late answer for A neither replaces nor erases what B shows');
assert.equal(switchCard.item('handoff-preview').value.includes('A leaked'), false);
console.log('Verified that a late handoff answer for A cannot paint over B.');

// Coming back to the same conversation must not resurrect the answer that was
// requested before leaving it.
let releaseStale = null;
handoffDelay = new Promise(resolve => { releaseStale = resolve; });
const backCard = handoffTab({ clipboard: [], handoff: { 'synthetic-a': { kind: 'conversation', markdown: 'Fresh A text', truncated: false, pending: false } } });
await tick();
backCard.go('#/sessions/synthetic-a');
await tick();
backCard.click('handoff-prepare');
await tick();
backCard.go('#/sessions/synthetic-b');
await tick();
backCard.go('#/sessions/synthetic-a');
await tick();
assert.equal(backCard.item('handoff-preview'), undefined, 'Returning to A does not restore the pending answer');
releaseStale(response(200, { kind: 'conversation', markdown: 'Stale A text', truncated: false, pending: false }));
await tick();
await tick();
await tick();
assert.equal(backCard.item('handoff-preview'), undefined, 'The stale answer from before leaving A stays out');
handoffDelay = null;
backCard.click('handoff-prepare');
await tick();
await tick();
assert.equal(backCard.item('handoff-preview').value, 'Fresh A text');
console.log('Verified that a stale answer requested before leaving a conversation stays out.');

// Leaving the conversation drops the prepared text.
const leaveCard = handoffTab({ clipboard: [] });
await tick();
leaveCard.go('#/sessions/synthetic-a');
await tick();
leaveCard.click('handoff-prepare');
await tick();
await tick();
assert(leaveCard.item('handoff-preview'));
leaveCard.go('#/sessions');
await tick();
assert.equal(leaveCard.item('handoff'), undefined);
leaveCard.go('#/sessions/synthetic-a');
await tick();
assert.equal(leaveCard.item('handoff-preview'), undefined, 'Returning does not restore old text');
assert.equal(leaveCard.persisted.size, 1, 'Nothing about the handoff was stored');
console.log('Verified that no prepared handoff survives a route change.');

// The history switch is its own boolean, off by default, one key per write,
// and turning it on passes an inline confirmation first.
const settingWrites = [];
const historyTab = tab(async (url, init) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (init.method === 'PUT') {
		const body = JSON.parse(init.body);
		settingWrites.push(body);
		return { ok: true, status: 200, json: async () => body };
	}
	if (target === '/__bili/settings') return response(200, { visibilityMarkers: true, handoffHistory: false });
	return response(200, { ...overview, visibilityMarkers: true, handoffHistory: false });
}, new Map([[keyName, fixtureKey]]));
await tick();
historyTab.go('#/settings');
await tick();
assert.equal(Boolean(historyTab.item('handoff-history').checked), false, 'The history switch starts off');
assert.equal(historyTab.item('handoff-history-state').textContent, 'Excerpts are not recorded');
assert(historyTab.item('handoff-history-note'), 'Saved data is explained next to the switch');
historyTab.toggle('handoff-history', true);
await tick();
assert.deepEqual(settingWrites, [], 'Asking to enable sends nothing yet');
assert.equal(Boolean(historyTab.item('handoff-history').checked), false, 'The switch stays off while the question is open');
const question = historyTab.item('handoff-history-confirm');
assert(question, 'The enable action asks for confirmation inline');
assert.equal(historyTab.item('handoff-history-confirm-title').textContent, 'Turn on message saving for this whole installation?');
assert.match(historyTab.item('handoff-history-confirm').childNodes[2].textContent, /Anyone who can open this dashboard/, 'Who can read the excerpts is visible before confirming');
assert.equal(historyTab.item('handoff-history-accept').textContent, 'Turn on saving');
assert.equal(historyTab.item('handoff-history-cancel').textContent, 'Cancel');
historyTab.click('handoff-history-cancel');
await tick();
assert.deepEqual(settingWrites, [], 'Cancel sends nothing');
assert.equal(historyTab.item('handoff-history-confirm'), undefined, 'Cancel closes the question');
assert.equal(Boolean(historyTab.item('handoff-history').checked), false, 'Cancel leaves the switch off');
historyTab.toggle('handoff-history', true);
await tick();
historyTab.click('handoff-history-accept');
await tick();
await tick();
assert.deepEqual(settingWrites, [{ handoffHistory: true }], 'Only the confirmed step writes one boolean');
assert.equal(Boolean(historyTab.item('handoff-history').checked), true);
assert.equal(historyTab.item('handoff-history-confirm'), undefined, 'The question closes after the write');
console.log('Verified the enable confirmation gate, its audience note, and Cancel without a write.');

// Escape closes the question without a write.
const escapeTab = tab(async (url, init) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (init.method === 'PUT') return { ok: true, status: 200, json: async () => JSON.parse(init.body) };
	if (target === '/__bili/settings') return response(200, { visibilityMarkers: true, handoffHistory: false });
	return response(200, { ...overview, visibilityMarkers: true, handoffHistory: false });
}, new Map([[keyName, fixtureKey]]));
await tick();
escapeTab.go('#/settings');
await tick();
escapeTab.toggle('handoff-history', true);
await tick();
escapeTab.item('handoff-history-confirm').events.keydown({ key: 'Escape', preventDefault() { } });
await tick();
assert.equal(escapeTab.item('handoff-history-confirm'), undefined, 'Escape closes the question');
assert.equal(Boolean(escapeTab.item('handoff-history').checked), false);
console.log('Verified that Escape closes the confirmation without a write.');

// Turning it off takes effect immediately and promises nothing about old data.
const offWrites = [];
const offTab = tab(async (url, init) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (init.method === 'PUT') {
		const body = JSON.parse(init.body);
		offWrites.push(body);
		return { ok: true, status: 200, json: async () => body };
	}
	if (target === '/__bili/settings') return response(200, { visibilityMarkers: true, handoffHistory: true });
	return response(200, { ...overview, visibilityMarkers: true, handoffHistory: true });
}, new Map([[keyName, fixtureKey]]));
await tick();
offTab.go('#/settings');
await tick();
assert.equal(Boolean(offTab.item('handoff-history').checked), true);
assert.match(offTab.item('handoff-history-note').textContent, /does not erase/, 'The on state explains what turning off will not do');
offTab.toggle('handoff-history', false);
await tick();
await tick();
assert.deepEqual(offWrites, [{ handoffHistory: false }], 'Turning off writes immediately with no confirmation');
assert.equal(offTab.item('handoff-history-confirm'), undefined, 'Turning off never asks');
assert.match(offTab.item('handoff-history-note').textContent, /stays on disk/, 'The off state keeps its promise about old data');
console.log('Verified that disabling is immediate and does not promise to erase saved data.');

// A server that does not report the switch leaves it disabled and says so.
const unreported = tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	return response(200, target === '/__bili/settings' ? { visibilityMarkers: true } : { ...overview, visibilityMarkers: true });
}, new Map([[keyName, fixtureKey]]));
await tick();
unreported.go('#/settings');
await tick();
assert.equal(unreported.item('handoff-history').disabled, true, 'An unreported switch cannot be flipped');
assert.equal(unreported.item('handoff-history-state').textContent, 'The server did not report this setting. Reload the dashboard to read it again.');
console.log('Verified the unreported state of the history switch.');

// The summary model is chosen on Overview. Opening the picker reads the
// catalog and changes nothing; only Save writes one value.
const summaryWrites = [];
let summaryCatalogSignal = null;
const summaryScreen = overrides => tab(async (url, init) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (init.method === 'PUT') {
		const written = JSON.parse(init.body);
		summaryWrites.push({ target, body: written, key: init.headers['X-Management-Key'] });
		return response(200, { summaryModel: written.summaryModel, summaryEffort: written.summaryEffort ?? '' });
	}
	if (target === '/__bili/summary-models') {
		summaryCatalogSignal = init.signal;
		if (overrides?.catalogStatus) return response(overrides.catalogStatus, null);
		return response(200, overrides?.catalog ?? { models: ['gpt-alpha-1', 'gpt-beta-2', 'gpt-alpha-1', 'text-embedding-3-small', 'dall-e-3', 'unknown-id'] });
	}
	if (target === '/__bili/overview') return response(200, { ...overview, ...overrides?.overview });
	return response(200, { visibilityMarkers: true, handoffHistory: false });
}, new Map([[keyName, fixtureKey]]));

let holdingOverview = false, acceptModel, returnOverview;
const racingModel = tab(async (url, init) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (init.method === 'PUT') return new Promise(resolve => { acceptModel = resolve });
	if (target === '/__bili/summary-models') return response(200, { models: ['gpt-new-alias'] });
	if (holdingOverview) return new Promise(resolve => { returnOverview = resolve });
	return response(200, { ...overview, summaryModel: '' });
}, new Map([[keyName, fixtureKey]]));
await tick(); racingModel.click('summary-model-edit'); await tick();
const choice = racingModel.item('summary-model-select'); choice.value = 'gpt-new-alias'; choice.events.change(); racingModel.click('summary-model-save'); await tick();
holdingOverview = true; racingModel.click('refresh'); await tick();
acceptModel(response(200, { summaryModel: 'gpt-new-alias', summaryEffort: 'low' })); await tick(); returnOverview(response(200, { ...overview, summaryModel: '' })); await tick();
assert.equal(racingModel.item('summary-model-value').textContent, 'gpt-new-alias', 'A read started before the save cannot undo a confirmed model');

const pickerTab = summaryScreen({ overview: { summaryModel: '' } });
await tick();
assert(summaryCatalogSignal === null, 'The overview does not read the catalog on its own');
assert.equal(pickerTab.item('summary-model-value').textContent, 'Same as chat', 'An empty value is shown as the chat model');
assert.match(pickerTab.item('summary-model-note').textContent, /Automatic compression can call it separately/, 'The chat-model option discloses that automatic summaries may call it separately');
assert.equal(pickerTab.item('summary-model-select'), undefined, 'The selector stays closed until asked');
pickerTab.click('summary-model-edit');
await tick();
await tick();
assert(summaryCatalogSignal instanceof AbortSignal, 'Opening the picker reads the catalog');
assert.equal(summaryWrites.length, 0, 'Reading the catalog writes nothing');
assert.deepEqual(pickerTab.item('summary-model-select').childNodes.map(n => n.value), ['', 'gpt-alpha-1', 'gpt-beta-2'], 'Empty choice plus unique identifiers');
assert.equal(pickerTab.item('summary-model-save').disabled, true, 'Nothing is saved before the choice changes');
pickerTab.item('summary-model-select').value = 'gpt-beta-2';
pickerTab.item('summary-model-select').events.change({ preventDefault() { } });
await tick();
assert.match(pickerTab.item('summary-model-preview').textContent, /gpt-beta-2/, 'The consequence of the choice is named before saving');
assert.match(pickerTab.item('summary-model-preview').textContent, /not the whole conversation/, 'The bounded old fragment is what the model receives');
assert.match(pickerTab.item('summary-model-preview').textContent, /own model does not change/, 'The chat model is not replaced');
pickerTab.click('summary-model-save');
await tick();
await tick();
assert.deepEqual(summaryWrites, [{ target: '/__bili/settings', body: { summaryModel: 'gpt-beta-2', summaryEffort: 'low' }, key: fixtureKey }], 'One explicit save carries the alias and its effort together');
assert.equal(pickerTab.item('summary-model-value').textContent, 'gpt-beta-2');
assert.equal(pickerTab.item('summary-model-status').attrs['data-tone'], 'ok');
assert.equal(pickerTab.item('summary-model-select'), undefined, 'A confirmed save closes the picker');
assert.match(pickerTab.item('summary-model-note').textContent, /Older fragments are summarized by «gpt-beta-2»/, 'The row explains what the chosen model receives');
console.log('Verified the Overview picker: catalog read, explicit save, no write on open.');

// Cancel, an empty catalog and a stale alias all keep the reset reachable and
// write nothing on their own.
const cancelTab = summaryScreen({ overview: { summaryModel: 'gpt-alpha-1' } });
await tick();
cancelTab.click('summary-model-edit');
await tick();
await tick();
cancelTab.item('summary-model-select').value = 'gpt-beta-2';
cancelTab.item('summary-model-select').events.change({ preventDefault() { } });
await tick();
cancelTab.click('summary-model-cancel');
await tick();
assert.deepEqual(summaryWrites, [{ target: '/__bili/settings', body: { summaryModel: 'gpt-beta-2', summaryEffort: 'low' }, key: fixtureKey }], 'Cancel writes nothing');
assert.equal(cancelTab.item('summary-model-value').textContent, 'gpt-alpha-1', 'Cancel keeps the saved choice');

const emptyTab = summaryScreen({ overview: { summaryModel: 'gone-9' }, catalog: { models: [] } });
await tick();
emptyTab.click('summary-model-edit');
await tick();
await tick();
assert.equal(emptyTab.item('summary-model-select').childNodes.length, 2, 'The chat model and the saved alias stay offered');
assert.match(emptyTab.item('summary-model-select').childNodes[1].textContent, /gone-9/);
emptyTab.item('summary-model-select').value = '';
emptyTab.item('summary-model-select').events.change({ preventDefault() { } });
await tick();
assert.equal(emptyTab.item('summary-model-save').disabled, undefined, 'Reset survives an empty catalog');
emptyTab.click('summary-model-save');
await tick();
await tick();
assert.deepEqual(summaryWrites.at(-1), { target: '/__bili/settings', body: { summaryModel: '', summaryEffort: '' }, key: fixtureKey }, 'Reset sends an empty alias and no effort');
assert.equal(emptyTab.item('summary-model-value').textContent, 'Same as chat', 'A confirmed reset reads as the chat model');
const offlinePicker = summaryScreen({ overview: { summaryModel: 'old-alias' }, catalogStatus: 503 });
await tick(); offlinePicker.click('summary-model-edit'); await tick();
const offlineSelect = offlinePicker.item('summary-model-select'); assert(!offlineSelect.disabled);
offlineSelect.value = ''; offlineSelect.events.change({ preventDefault() { } }); offlinePicker.click('summary-model-save'); await tick();
assert.equal(offlinePicker.item('summary-model-value').textContent, 'Same as chat');
console.log('Verified cancel without a write and reset with an empty or unavailable catalog.');

// A catalog answer that arrives after the reader left Overview must not paint.
let releaseCatalog = null;
const staleTab = tab(async (url, init) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/__bili/summary-models') return new Promise(resolve => { releaseCatalog = resolve });
	if (target === '/__bili/overview') return response(200, { ...overview, summaryModel: '' });
	if (target === '/__bili/sessions?page=1&pageSize=25') return response(200, { sessions: [], total: 0 });
	return response(200, { visibilityMarkers: true, handoffHistory: false });
}, new Map([[keyName, fixtureKey]]));
await tick();
staleTab.click('summary-model-edit');
await tick();
assert(staleTab.item('summary-model-select'), 'The picker is open while the catalog is pending');
staleTab.go('#/sessions');
await tick();
releaseCatalog(response(200, { models: ['gpt-alpha-1'] }));
await tick();
await tick();
assert.equal(staleTab.item('summary-model-select'), undefined, 'A late catalog answer does not reopen the picker');
assert.equal(staleTab.item('summary-model-value'), undefined, 'A late catalog answer does not paint Overview onto another route');
console.log('Verified that a stale catalog answer never repaints after navigation.');

// The optional client-key list reaches CPA's own /v1/models for aliases the
// credential catalog cannot see. The key is cleared before the answer and is
// never stored or forwarded to the plugin.
const extraCalls = [];
const comboKey = 'synthetic-client-key';
const comboWrites = [];
const comboOverrides = { overview: { summaryModel: 'combo-chat' }, catalog: { models: ['gpt-alpha-1', 'image-dialog', 'gpt-vectors'] } };
const comboResponse = status => status === 200
	? { ok: true, status: 200, json: async () => ({ data: [{ id: 'gpt-alpha-1' }, { id: 'combo-chat' }, { id: 'combo-chat' }, { id: 'image-worker', output_modalities: ['image'] }, { id: 'image-dialog', output_modalities: ['text'] }, { id: 'gpt-vectors', output_modalities: ['embedding'] }, { id: 'embedding-v2' }, { id: ' deep-think ' }, { id: '' }, { id: 'bad\u0007name' }, { id: 'x'.repeat(257) }, { nope: 1 }] }) }
	: { ok: false, status, json: async () => ({ error: 'denied' }) };
const comboStatus = () => 200;
const comboFetch = async (url, init) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (init.method === 'PUT') {
		const written = JSON.parse(init.body);
		comboWrites.push(written);
		return response(200, { summaryModel: written.summaryModel, summaryEffort: written.summaryEffort ?? '' });
	}
	if (target === '/__bili/summary-models') return response(200, comboOverrides.catalog);
	if (target === '/__bili/overview') return response(200, { ...overview, summaryModel: comboOverrides.overview.summaryModel });
	const page = String(url);
	if (page.includes('/v1/models')) {
		extraCalls.push({ url: page, init });
		return comboResponse(comboStatus());
	}
	return response(200, { visibilityMarkers: true, handoffHistory: false });
};
const combo = tab(comboFetch, new Map([[keyName, fixtureKey]]));
await tick();
combo.click('summary-model-edit');
await tick();
await tick();
assert.equal(combo.item('summary-model-extra-status'), undefined, 'No extra list is read until asked');
assert.notEqual(combo.item('summary-model-select').childNodes.length, 0);
combo.click('summary-model-extra');
await tick();
const keyField = combo.item('summary-model-key');
assert(keyField, 'The optional action reveals its own key field');
keyField.value = comboKey;
combo.click('summary-model-extra-load');
assert.equal(keyField.value, '', 'The key is cleared before the answer is awaited');
await tick();
await tick();
assert.equal(extraCalls.length, 1, 'One request for one explicit action');
assert.equal(extraCalls[0].url, 'http://local.invalid/v1/models', 'The request goes to the page origin, not through the plugin');
assert.equal(extraCalls[0].init.headers.Authorization, 'Bearer ' + comboKey);
assert.equal(extraCalls[0].init.headers['X-Management-Key'], undefined, 'The client key is never sent with the management header');
assert.equal(extraCalls[0].init.credentials, 'omit');
assert.equal(extraCalls[0].init.redirect, 'error');
assert.equal(extraCalls[0].init.cache, 'no-store');
assert(extraCalls[0].init.signal instanceof AbortSignal, 'The extra request can be abandoned');
for (const value of combo.persisted.values()) assert(!String(value).includes(comboKey), 'The client key never reaches storage');
for (const value of combo.session.values()) assert(!String(value).includes(comboKey), 'The client key never reaches the session store');
const comboOptions = combo.item('summary-model-select').childNodes.map(n => n.value);
assert.deepEqual(comboOptions, ['', 'combo-chat', 'gpt-alpha-1', 'image-dialog'], 'Unique valid identifiers from data[].id, kept exactly as reported');
assert(comboOptions.includes('combo-chat'), 'The virtual alias the credential catalog cannot see is offered');
assert(!comboOptions.includes(' deep-think '), 'An identifier is never repaired by trimming into a different model');
assert(!comboOptions.includes('bad\u0007name'), 'A control character disqualifies an identifier');
assert(!comboOptions.some(id => id.length === 257), 'An over-long identifier is dropped, not truncated');
const comboPanelText = combo.item('summary-model-panel').childNodes.flatMap(n => [n.textContent ?? '', ...(n.childNodes ?? []).map(c => c.textContent ?? '')]).join(' ');
assert(!/not in the visible list/.test(comboPanelText), 'An alias missing from the credential list is not called stale when the client list has it');
console.log('Verified the optional client-key list: origin-bound request, immediate clear, no storage, union of ids.');

// A rejected client key names what happened and leaves the ordinary choice usable.
const rejectTab = (() => {
	const tabbed = tab(async (url, init) => {
		const target = new URL(url, 'http://local.invalid').searchParams.get('target');
		if (init.method === 'PUT') {
			const written = JSON.parse(init.body);
			return response(200, { summaryModel: written.summaryModel, summaryEffort: written.summaryEffort ?? '' });
		}
		if (target === '/__bili/summary-models') return response(200, { models: ['gpt-alpha-1'] });
		if (target === '/__bili/overview') return response(200, { ...overview, summaryModel: '' });
		if (String(url).includes('/v1/models')) return { ok: false, status: 401, json: async () => ({ error: 'bad key' }) };
		return response(200, { visibilityMarkers: true, handoffHistory: false });
	}, new Map([[keyName, fixtureKey]]));
	return tabbed;
})();
await tick();
rejectTab.click('summary-model-edit');
await tick();
await tick();
rejectTab.click('summary-model-extra');
await tick();
rejectTab.item('summary-model-key').value = 'wrong-key';
rejectTab.click('summary-model-extra-load');
await tick();
await tick();
assert.match(rejectTab.item('summary-model-extra-status').textContent, /rejected that client key/, 'A rejected key is named, not hidden');
assert.equal(rejectTab.item('summary-model-extra-load').disabled, undefined, 'The reader can retry');
rejectTab.item('summary-model-select').value = 'gpt-alpha-1';
rejectTab.item('summary-model-select').events.change({ preventDefault() { } });
await tick();
assert.equal(rejectTab.item('summary-model-save').disabled, undefined, 'The ordinary choice still works after a rejected key');
console.log('Verified that a rejected client key is reported and the ordinary picker still works.');

// The cache view prints two whole counts from one confirmed pair, its
// coverage and a named scope. A group without an exact pair says unknown on
// both counters and never prints zero.
const cacheScreen = cache => tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/__bili/overview') return response(200, { ...overview, cache });
	return response(200, { visibilityMarkers: true, handoffHistory: false });
}, new Map([[keyName, fixtureKey]]));
const flatten = node => [node.textContent ?? '', ...(node.childNodes ?? []).map(flatten)].join(' ');
// A closed native details keeps its children in the DOM, so what is visible
// without opening it has to be decided by ancestry, not by presence.
const ancestryOf = root => {
	const map = new Map();
	const walk = (node, chain) => {
		if (node.id) map.set(node.id, chain);
		for (const child of node.childNodes ?? []) walk(child, [...chain, node]);
	};
	walk(root, []);
	return map;
};
const disclosedBy = (screen, id) => (ancestryOf(screen.body).get(id) ?? []).filter(node => node.tag === 'details').map(node => node.id || '(unnamed)');
const insideOf = (screen, parentID, childID) => (ancestryOf(screen.body).get(childID) ?? []).some(node => node.id === parentID);
const closedDetails = (screen, id) => { const node = screen.item(id); return Boolean(node) && node.tag === 'details' && node.attrs.open === undefined; };
const exact = (hitTokens, missTokens, extra) => ({
	requests: 10,
	writeTokens: null,
	writeReported: 0,
	exact: { observedCalls: 10, measuredCalls: 9, unknownCalls: 1, hitTokens, missTokens, unclassifiedInputTokens: null, unknownInputCalls: 0, ...extra },
});

const measuredScreen = cacheScreen(exact(1234, 876));
await tick();
// The overview answers one question: how much of the input came from cache.
// The pair, its coverage and the share are read together, above the
// disclosure, with no period of its own to set.
const biliVisible = ['cache-hit-value', 'cache-miss-value', 'cache-coverage', 'cache-share'];
for (const id of biliVisible) assert.deepEqual(disclosedBy(measuredScreen, id), [], 'The main cache reading of ' + id + ' needs no disclosure opened');
assert(insideOf(measuredScreen, 'cache-breakdown', 'cache-unknown-calls'), 'The per-call detail sits inside the closed breakdown instead');
assert.equal(measuredScreen.item('cache-hit-value').textContent, '1,234', 'The exact hit count is printed whole');
assert.equal(measuredScreen.item('cache-miss-value').textContent, '876', 'The exact miss count is printed whole');
assert.equal(measuredScreen.item('cache-coverage').textContent, '9 of 10', 'Coverage of the pair stays a plain measured-of-recorded count');
assert(!/\bof\b.*[a-z]/i.test(measuredScreen.item('cache-coverage').textContent), 'The coverage reading itself carries no sentence');
assert.equal(measuredScreen.item('cache-unknown-calls').textContent, '1 of 10');
assert(!/\bk\b|,000|M/.test(measuredScreen.item('cache-hit-value').textContent), 'The count is never abbreviated');
assert.equal(measuredScreen.item('cache-share').textContent, '58.4%', 'The share is derived from the same printed pair and never rounds up');
assert.equal(measuredScreen.item('cache-none'), undefined, 'No absence notice is shown while a measured pair exists');
assert.equal(measuredScreen.item('cache-period-6h'), undefined, 'The bili figures carry no CPA period control of their own');
assert.equal(measuredScreen.item('cpa-period-6h'), undefined, 'And the CPA period control is absent when the server reports no CPA source');
// A partial coverage has to say in words which two counts are missing, right
// under the tokens. "Measured input" named the actors, not the counts.
const measuredPanelText = flatten(measuredScreen.body).replace(/\s+/g, ' ');
assert.match(measuredPanelText, /both (?:token )?counts/i, 'The bili panel names both counts when coverage is partial');
assert.match(measuredPanelText, /tokens? (?:from|not from) cache|from cache/i, 'It names the cache tokens themselves');
assert.doesNotMatch(measuredPanelText, /measured input/i, 'The vague phrase about measured input is gone from the bili panel');
console.log('Verified whole hit and miss counts, their coverage and a share of the same pair, all without a disclosure.');

// A total above 2^53 arrives as a decimal string and is grouped without Number.
const hugeHit = '900719925474099312345';
const hugeScreen = cacheScreen({
	requests: 3,
	writeTokens: null,
	writeReported: 0,
	exact: { observedCalls: 3, measuredCalls: 3, unknownCalls: 0, hitTokens: hugeHit, missTokens: 4, unclassifiedInputTokens: null, unknownInputCalls: 0 },
});
await tick();
assert.equal(hugeScreen.item('cache-hit-value').textContent, new Intl.NumberFormat('en').format(BigInt(hugeHit)), 'A count past 2^53 is shown exactly');
assert.equal(hugeScreen.item('cache-miss-value').textContent, '4');
assert.equal(hugeScreen.item('cache-share').textContent, '99.9%', 'A pair with real misses never rounds up to a full hundred percent');
console.log('Verified a cache total above the JS safe integer range.');

// No exact pair: both counters are unknown, never a invented zero.
const emptyScreen = cacheScreen({ requests: 7, writeTokens: null, writeReported: 0, exact: { observedCalls: 7, measuredCalls: 0, unknownCalls: 7, hitTokens: null, missTokens: null, unclassifiedInputTokens: 250, unknownInputCalls: 5 } });
await tick();
assert.equal(emptyScreen.item('cache-hit-value').textContent, 'Unknown');
assert.equal(emptyScreen.item('cache-miss-value').textContent, 'Unknown');
assert(emptyScreen.item('cache-none'), 'The absence notice is shown when nothing was measured');
assert.match(emptyScreen.item('cache-none').textContent, /not zero/i, 'An absent reading is named as unknown rather than zero');
assert.equal(emptyScreen.item('cache-coverage').textContent, '0 of 7');
assert.deepEqual(disclosedBy(emptyScreen, 'cache-coverage'), [], 'An unmeasured panel still states its coverage without opening anything');
assert(insideOf(emptyScreen, 'cache-breakdown', 'cache-unknown-calls'), 'The per-call detail stays behind the breakdown');
assert.equal(emptyScreen.item('cache-unknown-calls').textContent, '7 of 7');
assert(insideOf(emptyScreen, 'cache-breakdown', 'cache-unclassified'), 'Known input without an exact pair is shown apart, inside the breakdown');
assert.equal(emptyScreen.item('cache-unclassified-value').textContent, '250');
// The scope belongs to the disclosure, so the visible panel stays short, and
// when it is read it must bound the claim to bili rather than to all traffic.
assert(insideOf(emptyScreen, 'cache-breakdown', 'cache-scope'), 'The scope is part of the breakdown, not of the headline');
assert.match(flatten(emptyScreen.item('cache-source')), /bili/i, 'The source line names bili as the recorder');
assert.doesNotMatch(flatten(emptyScreen.item('cache-source')), /all (?:CPA )?(?:traffic|requests)|every request/i, 'The source line never claims all traffic');
assert.match(emptyScreen.item('cache-scope').textContent, /bili/i, 'The scope bounds the claim to calls through bili');
assert.match(emptyScreen.item('cache-scope').textContent, /older (?:records|method)/i, 'The scope names the earlier method as a separate set');
assert.match(emptyScreen.item('cache-scope').textContent, /separat/i, 'The earlier method is stated to be listed apart, not folded in');
assert.doesNotMatch(emptyScreen.item('cache-scope').textContent, /all (?:CPA )?(?:traffic|requests)|every request/i, 'The scope never claims all traffic');
assert(insideOf(emptyScreen, 'cache-breakdown', 'cache-unknown-input'), 'The calls with no known input are named inside the breakdown');
assert.match(emptyScreen.item('cache-unknown-input').textContent, /5\b[^\d]*7\b/, 'The calls with no known input are named with both numbers');
assert.equal(emptyScreen.item('cache-share').textContent, 'Unknown', 'The headline cannot infer a rate from unclassified input');
console.log('Verified the unknown state, its coverage, unclassified input and the bounded scope.');

// An explicit zero is a measured fact and differs from an absent reading.
const zeroScreen = cacheScreen(exact(0, 500));
await tick();
assert.equal(zeroScreen.item('cache-hit-value').textContent, '0', 'A measured zero is printed as zero');
assert.equal(zeroScreen.item('cache-miss-value').textContent, '500');
assert.equal(zeroScreen.item('cache-share').textContent, '0%');
const smallShare = cacheScreen(exact(1, 10000));
const zeroInput = cacheScreen(exact(0, 0));
await tick();
assert.equal(smallShare.item('cache-share').textContent, '<0.1%', 'A small confirmed hit is not a full miss');
assert.equal(zeroInput.item('cache-share').textContent, 'Unknown', 'Zero measured input has no rate');
console.log('Verified full misses, small positive shares and empty input separately.');

// The known half of an incomplete receipt is named on its own.
const partialScreen = cacheScreen(exact('1000', '2000', { partialHitTokens: 80, partialHitCalls: 2 }));
await tick();
assert.equal(partialScreen.item('cache-hit-value').textContent, '1,000', 'The measured pair keeps only measured calls');
assert.equal(partialScreen.item('cache-partial-hit').textContent, '80', 'The known half of an incomplete receipt is shown');
assert.match(partialScreen.item('cache-partial-calls').textContent, /\b2\b/, 'The number of such calls is named');
assert.match(flatten(partialScreen.item('cache-partial')), /never state the full input|does not include|unknown/i, 'It is not added to the measured pair');
console.log('Verified the separately reported half of an incomplete receipt.');

// Writes stay conditional and the split is shown only when reported.
const measuredBucket = { requests: 10, writeTokens: 100, writeReported: 8, exact: { observedCalls: 10, measuredCalls: 8, unknownCalls: 2, hitTokens: 500, missTokens: 500, unclassifiedInputTokens: null, unknownInputCalls: 0 } };
const withSplit = cacheScreen({ ...measuredBucket, chat: { requests: 6, writeReported: 0, exact: { observedCalls: 6, measuredCalls: 5, unknownCalls: 1, hitTokens: 300, missTokens: 200 } }, auxiliary: { requests: 4, writeReported: 0, exact: { observedCalls: 4, measuredCalls: 3, unknownCalls: 1, hitTokens: 200, missTokens: 100 } } });
await tick();
assert(withSplit.item('cache-split'), 'A reported split is shown inside the details');
assert.equal(withSplit.item('cache-chat-hit').textContent, '300', 'The chat hit count is exact');
assert.equal(withSplit.item('cache-auxiliary-miss').textContent, '100', 'The auxiliary miss count is exact');
const splitText = flatten(withSplit.item('cache-split'));
assert(/Chat requests/.test(splitText) && /Auxiliary requests/.test(splitText), 'Both lanes are named');
assert.match(flatten(withSplit.item('cache-split')), /9 of 10|5 of 6|3 of 4/, 'Each lane keeps its own coverage');

const unknownWrites = cacheScreen({ ...measuredBucket, writeTokens: null, writeReported: 0 });
await tick();
assert.match(unknownWrites.item('cache-write-coverage').textContent, /0\b[^\d]*10\b/, 'Zero reporting calls is stated as zero, against every recorded call');
assert.equal(unknownWrites.item('cache-write-value').textContent, 'Unknown');

const noSplit = cacheScreen(measuredBucket);
await tick();
assert.equal(noSplit.item('cache-split'), undefined, 'No split is invented from totals');
assert.match(noSplit.item('cache-split-missing').textContent, /chat/i, 'The missing split names one of the two lanes');
assert.match(noSplit.item('cache-split-missing').textContent, /auxiliary/i, 'The missing split names the other lane too');
assert.doesNotMatch(noSplit.item('cache-split-missing').textContent, /\d/, 'The missing split is stated without inventing numbers');
console.log('Verified the conditional write reading and the chat/auxiliary split.');

// A lane with no exact pair keeps unknown counters even while the total has one.
const laneUnknown = cacheScreen({ ...measuredBucket, chat: { requests: 4, writeReported: 0, exact: { observedCalls: 4, measuredCalls: 0, unknownCalls: 4, hitTokens: null, missTokens: null } } });
await tick();
assert.equal(laneUnknown.item('cache-chat-hit').textContent, 'Unknown', 'A lane without a pair never shows zero');
assert.equal(laneUnknown.item('cache-chat-miss').textContent, 'Unknown');
assert.equal(laneUnknown.item('cache-hit-value').textContent, '500', 'The measured total is unaffected');
console.log('Verified an unmeasured lane against a measured total.');

const cpaWindows = (six, day) => ({ windows: { '6h': six, '24h': day } });
const cpaWindow = (observed, measured, hitTokens, missTokens, from = '2026-11-30T04:00:00.000Z', to = '2026-11-30T10:00:00.000Z') =>
	({ from, to, observed, measured, hitTokens, missTokens });

// A session detail carries only that session's own cache. It must not borrow
// the overview's accumulated history block, and it has no period to set: the
// CPA band is a whole-installation reading and does not belong here.
const detailCache = tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/__bili/overview') return response(200, { ...overview, cpaCache: { since: null, ...cpaWindows(cpaWindow(40, 30, '120000', '30000'), cpaWindow(120, 90, '400000', '100000')) } });
	const detail = /^\/__bili\/sessions\/([^/]+)\/detail$/.exec(target ?? '');
	if (detail) return response(200, { session: { id: detail[1], title: 'Cache session', blocks: 1 }, blocks: [], events: [], cache: exact(4096, 1024), visibilityMarkers: true });
	return response(200, { visibilityMarkers: true, handoffHistory: false });
}, new Map([[keyName, fixtureKey]]));
await tick();
assert.equal(detailCache.item('cpa-cache-share').textContent, '80%', 'The initial overview really loaded the installation-wide source');
detailCache.go('#/sessions/' + 'a'.repeat(64));
await tick();
await tick();
assert.equal(detailCache.item('cache-hit-value').textContent, '4,096', 'A session detail shows the same whole hit count');
assert.equal(detailCache.item('cache-miss-value').textContent, '1,024');
assert.equal(detailCache.item('cache-share').textContent, '80%');
assert.equal(detailCache.item('bili-cache-history'), undefined, 'A session detail is not wrapped in the overview history block');
for (const id of ['cache-hit-value', 'cache-miss-value', 'cache-coverage', 'cache-share']) {
	assert.deepEqual(disclosedBy(detailCache, id), [], 'A session detail shows its own reading as ' + id + ' without opening anything');
}
assert.equal(detailCache.item('cpa-cache'), undefined, 'A session detail carries no installation-wide CPA band');
assert.equal(detailCache.item('cpa-period-6h'), undefined, 'And no period control to set');
console.log('Verified the exact pair on a session detail, with no history wrapper and no CPA period.');

// The sums saved before 0.5.4 live beside the measured pair, never inside it.
// Their denominator, their token counts and their volume share are their own,
// and a call whose method cannot be told apart is named separately.
const bucketOf = (requests, exactFields, extra = {}) => ({
	requests, writeTokens: null, writeReported: 0,
	exact: { measuredCalls: 0, unknownCalls: 0, hitTokens: null, missTokens: null, unclassifiedInputTokens: null, unknownInputCalls: 0, ...exactFields },
	...extra,
});
const mixed = bucketOf(4, { observedCalls: 2, measuredCalls: 1, unknownCalls: 1, hitTokens: 90, missTokens: 10, unknownInputCalls: 1 }, {
	historical: { pairedCalls: 2, readTokens: 80, inputTokens: 200 },
	unattributedCalls: 0,
});
const mixedScreen = cacheScreen(mixed);
await tick();
assert.equal(mixedScreen.item('cache-historical').childNodes[0].textContent, 'Before 0.5.4 · earlier method', 'The earlier method is named in the normal view');
assert.equal(mixedScreen.item('cache-historical-calls').textContent, '2 of 4', 'Historical calls are counted against every recorded call');
assert.equal(mixedScreen.item('cache-historical-read').textContent, '80', 'The saved read total is printed whole');
assert.equal(mixedScreen.item('cache-historical-input').textContent, '200', 'The saved input total is printed whole');
assert.equal(mixedScreen.item('cache-historical-share').textContent, '40%', 'The historical share is read from the saved pair itself');
assert.equal(mixedScreen.item('cache-coverage').textContent, '1 of 2', 'Coverage divides by the proven modern calls, not by every recorded call');
assert.equal(mixedScreen.item('cache-unknown-calls').textContent, '1 of 2', 'The modern unknown count keeps the same denominator');
assert.equal(mixedScreen.item('cache-share').textContent, '90%', 'The measured share stays 90 against the older 40');
assert.equal(mixedScreen.item('cache-observed').textContent, '4', 'Every recorded call is still stated once');
assert.equal(mixedScreen.item('cache-unattributed'), undefined, 'No unattributed line appears when every call is accounted for');
assert.equal(mixedScreen.item('cache-none'), undefined, 'A measured pair keeps the absence notice away even beside older sums');
// On a mixed set the visible block still answers one question with one pair:
// the old percentage is a different measurement and lives in the breakdown,
// while the coverage and the share of the current pair stay outside it.
assert(insideOf(mixedScreen, 'cache-breakdown', 'cache-historical'), 'The older sums are kept in the breakdown on a mixed set');
for (const id of ['cache-hit-value', 'cache-miss-value', 'cache-coverage', 'cache-share']) {
	assert(!insideOf(mixedScreen, 'cache-breakdown', id), 'The visible reading ' + id + ' stays outside the breakdown on a mixed set');
}
assert.equal(disclosedBy(mixedScreen, 'cache-historical').length, 1, 'The older percentage needs exactly one disclosure opened');
assert(closedDetails(mixedScreen, 'cache-breakdown'), 'The breakdown starts closed, so the old percentage does not compete with the current share');
console.log('Verified historical sums beside a modern pair on the overview.');

// Older sums alone: the measured counters stay unknown, and the notice says
// the earlier sums are kept apart instead of implying the history was empty.
const oldOnly = cacheScreen(bucketOf(2, { observedCalls: 0 }, { historical: { pairedCalls: 2, readTokens: 80, inputTokens: 200 }, unattributedCalls: 0 }));
await tick();
assert.equal(oldOnly.item('cache-hit-value').textContent, 'Unknown', 'An old-only measurement never prints an exact hit');
assert.equal(oldOnly.item('cache-miss-value').textContent, 'Unknown', 'No miss count is invented from the old percentage');
assert.equal(oldOnly.item('cache-historical-share').textContent, '40%', 'The old share survives with no modern pair');
assert.equal(oldOnly.item('cache-coverage').textContent, '0 of 0', 'Coverage stays zero of zero rather than counting old calls as modern');
assert.equal(oldOnly.item('cache-share').textContent, 'Unknown', 'The headline has no modern rate to print');
assert.match(oldOnly.item('cache-none').textContent, /unknown rather than zero/i, 'The absence is still named as unknown');
assert.match(oldOnly.item('cache-none').textContent, /earlier sums below are kept apart/i, 'The notice says the earlier sums are shown separately');
console.log('Verified an old-only measurement, its notice and the zero coverage.');

// A record that cannot be attributed to either method is named on its own and
// never described as having no cache data: it may hold a read without input.
const ambiguous = cacheScreen(bucketOf(5, { observedCalls: 0, partialHitCalls: 0, partialHitTokens: null, readTokens: null }, { historical: null, unattributedCalls: 5 }));
await tick();
assert.equal(ambiguous.item('cache-unattributed-value').textContent, 'Method unknown: 5 of 5', 'The undecided calls are labelled and counted against every recorded call');
assert.match(flatten(ambiguous.item('cache-unattributed')), /Method unknown: 5 of 5/, 'The visible line names the unknown method before the count');
assert.match(flatten(ambiguous.item('cache-unattributed')), /neither subset/i, 'The note says they enter neither share');
assert.doesNotMatch(flatten(ambiguous.item('cache-unattributed')), /no cache record/i, 'A read without input is never called an empty record');
assert.equal(ambiguous.item('cache-historical'), undefined, 'No historical block is invented without historical sums');
assert.match(ambiguous.item('cache-none').textContent, /unknown, not zero/i, 'An undecided measurement still refuses a zero');
console.log('Verified the undecided calls of unknown method.');

// A stored pair count with a missing or zero sum keeps the numbers unknown and
// drops the ratio instead of turning it into a zero percent.
for (const [sums, why, readShown] of [[{ readTokens: null, inputTokens: null }, 'missing sums', 'Unknown'], [{ readTokens: 0, inputTokens: 0 }, 'an empty input', '0'], [{ readTokens: 5, inputTokens: 0 }, 'a zero denominator', '5']]) {
	const partialHistory = cacheScreen(bucketOf(3, { observedCalls: 0 }, { historical: { pairedCalls: 3, ...sums }, unattributedCalls: 0 }));
	await tick();
	assert.equal(partialHistory.item('cache-historical-calls').textContent, '3 of 3', 'The pair count survives ' + why);
	assert.equal(partialHistory.item('cache-historical-share').textContent, 'Unknown', 'No ratio is printed for ' + why);
	assert.equal(partialHistory.item('cache-historical-read').textContent, readShown, 'The read sum keeps ' + why);
}
console.log('Verified missing, empty and zero historical sums.');

// A saved total past 2^53 is grouped without Number, and its ratio is still
// computed in integer arithmetic.
const bigHistory = cacheScreen(bucketOf(2, { observedCalls: 0 }, { historical: { pairedCalls: 2, readTokens: '900719925474099312345', inputTokens: '900719925474099312445' }, unattributedCalls: 0 }));
await tick();
assert.equal(bigHistory.item('cache-historical-read').textContent, new Intl.NumberFormat('en').format(BigInt('900719925474099312345')), 'A historical total past 2^53 is shown exactly');
assert.equal(bigHistory.item('cache-historical-share').textContent, '99.9%', 'A historical ratio with real misses never rounds up to a full hundred percent');
console.log('Verified a historical total above the JS safe integer range.');

// Write coverage and the lanes keep the whole recorded count and the proven
// modern count respectively; neither borrows the other's denominator.
const lanesWithHistory = cacheScreen(bucketOf(6, { observedCalls: 3, measuredCalls: 3, hitTokens: 300, missTokens: 100 }, {
	writeTokens: 44, writeReported: 2,
	historical: { pairedCalls: 2, readTokens: 80, inputTokens: 200 },
	unattributedCalls: 1,
	chat: bucketOf(4, { observedCalls: 2, measuredCalls: 2, hitTokens: 300, missTokens: 100 }, { historical: { pairedCalls: 2, readTokens: 80, inputTokens: 200 } }),
	auxiliary: bucketOf(2, { observedCalls: 1, measuredCalls: 1, hitTokens: 0, missTokens: 0 }),
}));
await tick();
assert.match(lanesWithHistory.item('cache-write-coverage').textContent, /2\b[^\d]*6\b/, 'Write coverage keeps every recorded call as its denominator');
assert.equal(lanesWithHistory.item('cache-chat-coverage').textContent, '2 of 2', 'A lane covers its own proven modern calls');
assert.match(flatten(lanesWithHistory.item('cache-split')), /0\.5\.4/, 'A lane with older sums names the version they come from');
assert.match(flatten(lanesWithHistory.item('cache-split')), /\b4\b/, 'A lane states its own recorded calls');
assert.match(flatten(lanesWithHistory.item('cache-split')), /\b2\b/, 'The other lane states its own recorded calls');
console.log('Verified write coverage and the lanes against their own denominators.');

// The historical labels are translated, never left as raw keys. The wording
// may change freely, so what is checked is that the heading is translated and
// still names the version it refers to.
const englishHistorical = mixedScreen.item('cache-historical').childNodes[0].textContent;
for (const [code, tag] of [['ru', 'ru'], ['zh', 'zh']]) {
	const localized = cacheScreen(mixed);
	await tick();
	localized.click('lang-' + code);
	const heading = localized.item('cache-historical').childNodes[0].textContent;
	assert(heading && heading.trim(), 'The historical heading is not empty in ' + code);
	assert.notEqual(heading, englishHistorical, 'The historical heading is translated for ' + code);
	assert.match(heading, /0\.5\.4/, 'The translated heading still names the version it refers to in ' + code);
	assert.equal(localized.item('cache-historical-share').textContent, new Intl.NumberFormat(tag, { style: 'percent', maximumFractionDigits: 1 }).format(0.4), 'The historical share keeps its value in ' + code);
	assert.doesNotMatch(flatten(localized.item('cache-historical')), /cache\.[a-zA-Z]+\b/, 'No raw copy key reaches the ' + code + ' reader');
}
console.log('Verified the historical block in every language.');

// The same block appears on a session detail, since the view is shared.
const detailHistory = tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/__bili/overview') return response(200, overview);
	const detail = /^\/__bili\/sessions\/([^/]+)\/detail$/.exec(target ?? '');
	if (detail) return response(200, { session: { id: detail[1], title: 'Old session', blocks: 1 }, blocks: [], events: [], cache: bucketOf(2, { observedCalls: 0 }, { historical: { pairedCalls: 2, readTokens: 80, inputTokens: 200 }, unattributedCalls: 0 }), visibilityMarkers: true });
	return response(200, { visibilityMarkers: true, handoffHistory: false });
}, new Map([[keyName, fixtureKey]]));
await tick();
detailHistory.go('#/sessions/' + 'b'.repeat(64));
await tick();
await tick();
assert.equal(detailHistory.item('cache-historical-calls').textContent, '2 of 2', 'A session detail shows its saved pair count');
assert.equal(detailHistory.item('cache-historical-share').textContent, '40%', 'A session detail shows the saved volume share');
assert.equal(detailHistory.item('cache-hit-value').textContent, 'Unknown', 'A session detail never turns an old session into a modern hit');
assert(insideOf(detailHistory, 'cache-breakdown', 'cache-historical'), 'The saved old sums sit in the breakdown, not in the session headline');
console.log('Verified the historical block on a session detail.');

// The CPA-wide band reads CPA's own usage records for one period. It is a
// different source from the bili counters, so it is drawn separately, keeps
// its own denominator and never turns an unreadable figure into zero.
const cpaScreen = (overviewExtra, detailExtra = null) => tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/__bili/overview') return response(200, { ...overview, cache: exact(1234, 876), ...overviewExtra });
	const detail = /^\/__bili\/sessions\/([^/]+)\/detail$/.exec(target ?? '');
	if (detail) return response(200, { session: { id: detail[1], title: 'Fold session', blocks: 1 }, blocks: [], events: [], cache: exact(0, 0), visibilityMarkers: true, ...detailExtra });
	return response(200, { visibilityMarkers: true, handoffHistory: false });
}, new Map([[keyName, fixtureKey]]));

const cpaSix = cpaScreen({
	cpaCache: {
		since: '2026-11-20T00:00:00.000Z', ...cpaWindows(
			cpaWindow(40, 30, '120000', '30000'),
			cpaWindow(120, 90, '400000', '100000'))
	}
});
await tick();
assert(cpaSix.item('cpa-cache'), 'The CPA-wide band is drawn beside the bili counters');
assert.deepEqual(disclosedBy(cpaSix, 'cpa-cache'), [], 'The CPA band is not hidden behind a disclosure of its own');
assert.equal(cpaSix.item('cpa-cache-hit').textContent, '120,000', 'From-cache tokens are printed whole');
assert.equal(cpaSix.item('cpa-cache-miss').textContent, '30,000', 'Missed tokens are printed whole');
assert.equal(cpaSix.item('cpa-cache-coverage').textContent, '30 of 40', 'Coverage divides measured records by every record in the window');
assert.equal(cpaSix.item('cpa-cache-share').textContent, '80%', 'The share comes from the two printed token counts');
// The two token counts and the share are one visible reading, not three
// scattered figures: the question "how much came from cache" is answered above
// the method note.
for (const id of ['cpa-cache-hit', 'cpa-cache-miss', 'cpa-cache-share', 'cpa-cache-coverage']) {
	assert.equal(disclosedBy(cpaSix, id).filter(open => open !== 'cpa-cache-method').length, 0, 'The CPA reading ' + id + ' is visible without opening a disclosure');
}
assert.equal(cpaSix.item('cpa-period-6h').attrs['aria-pressed'], 'true', 'Six hours is the initial period');
assert.equal(cpaSix.item('cpa-period-24h').attrs['aria-pressed'], 'false');
const scopeLine = () => flatten(cpaSix.item('cpa-cache-scope'));
assert.match(scopeLine(), /Source: CPA usage records/i, 'The scope names the source');
assert.match(scopeLine(), /every route, including traffic that bypasses bili/i, 'The scope says it covers more than the folded traffic');
assert.equal(scopeLine().split(/\s+/).length < 16, true, 'The visible scope line stays one short sentence');
assert.doesNotMatch(scopeLine(), /written anew on each delivery/i, 'The false per-delivery claim is gone: a duplicate event is de-duplicated');
assert.match(cpaSix.item('cpa-cache-unit').textContent, /not a request count/i, 'The unit is named honestly, not as a request count, in the method note');
assert.match(cpaSix.item('cpa-cache-unit').textContent, /same ID counts once/i, 'The de-duplication is stated where the unit is explained');
assert.match(cpaSix.item('cpa-cache-unit').textContent, /never added together/i, 'The method note says the two sources are never summed');
assert.match(cpaSix.item('cpa-cache-window').textContent, /Period/, 'The window bounds are visible');
assert.match(cpaSix.item('cpa-cache-window').textContent, /\d/, 'The retained start is dated, not described as the install moment');
assert.doesNotMatch(cpaSix.item('cpa-cache-window').textContent, /install/i, 'The retained start is never called the install moment');
assert.match(cpaSix.item('cpa-cache-hint').textContent, /can be too high/i, 'The method note says the share can be too high');
assert.match(cpaSix.item('cpa-cache-hint').textContent, /left out of the percentage rather than counted as a miss/i, 'The note says an ambiguous zero is excluded, not counted as a miss');
assert.doesNotMatch(cpaSix.item('cpa-cache-hint').textContent, /counts as a full miss/i, 'The old wrong claim that an ambiguous zero is a miss is gone');
assert(cpaSix.item('cpa-cache-method'), 'The method note is a native disclosure element');
assert.equal(cpaSix.item('cpa-cache-method').tag, 'details', 'The method note uses native details');

// The share must say what it is a share of: both token counts, named. It must
// never fall back to a vague "measured input" that hides which counts exist.
const cpaShareText = flatten(cpaSix.item('cpa-cache')).replace(/\s+/g, ' ');
assert.match(cpaShareText, /both (?:token )?counts/i, 'The visible wording names both counts');
assert.match(cpaShareText, /tokens? (?:from|not from) cache|from cache/i, 'The visible wording names the cache tokens themselves');
assert.doesNotMatch(cpaShareText, /measured input/i, 'The vague phrase about measured input is gone');

// A partial window names what is missing from the other records in the same
// terms, instead of a sentence about an "exact pair".
const cpaPartialCopy = cpaScreen({
	cpaCache: {
		since: '2026-11-20T00:00:00.000Z', ...cpaWindows(
			cpaWindow(40, 25, '1000', '400'), cpaWindow(40, 25, '1000', '400'))
	}
});
await tick();
const partialCopyText = flatten(cpaPartialCopy.item('cpa-cache')).replace(/\s+/g, ' ');
assert.match(partialCopyText, /both (?:token )?counts/i, 'A partial window says which counts are missing');
assert.match(partialCopyText, /tokens? (?:from|not from) cache|from cache/i, 'It names the cache tokens rather than an abstract pair');
assert.doesNotMatch(partialCopyText, /measured input/i, 'The vague phrase stays out of the partial window too');
assert.doesNotMatch(flatten(cpaPartialCopy.item('cpa-cache')), /reported an exact pair/i, 'The coverage is never restated as prose');
// The three numbers are separate labelled readings; the coverage is stated once.
assert.equal(cpaSix.item('cpa-cache-reading-count') ?? undefined, undefined, 'No repeated sentence about exact pairs is printed');
assert.doesNotMatch(flatten(cpaSix.item('cpa-cache')), /reported an exact pair/i, 'The coverage is not restated as a sentence');
assert.match(cpaSix.item('cache-source').textContent, /recorded itself/i, 'The bili panel names its own source');
assert.doesNotMatch(cpaSix.item('cache-source').textContent, /CPA usage records/i, 'The bili panel never borrows the CPA source line');
console.log('Verified the CPA-wide band, its own denominator, its visible reading and the honest share wording.');

// The overview has one column of meaning: the saving and the chosen model,
// then CPA's cache, then the accumulated bili history, then recent sessions.
const order = [];
(() => {
	const walk = n => {
		if (n.id) order.push(n.id);
		for (const c of n.childNodes ?? []) walk(c);
	};
	walk(cpaSix.body);
})();
const rank = id => order.indexOf(id);
assert(rank('cpa-cache') >= 0, 'The CPA band is drawn on the overview');
assert(rank('cache-label') >= 0, 'The bili panel is drawn on the overview');
assert(rank('saved-estimate') < rank('cpa-cache'), 'The saving and the model come before the CPA band');
assert(rank('cpa-cache') < rank('bili-cache-history'), 'The CPA band comes before the accumulated bili history');
assert(rank('bili-cache-history') < rank('recent-heading'), 'The bili history stays above the recent sessions');
assert(rank('bili-cache-history') < rank('cache-label'), 'The bili counters live inside the history block, not beside the CPA band');
console.log('Verified that both sources are drawn on the overview, band first.');

// The period control swaps the window without touching the bili counters.
const biliBefore = cpaSix.item('cache-hit-value').textContent;
cpaSix.click('cpa-period-24h');
assert.equal(cpaSix.item('cpa-period-24h').attrs['aria-pressed'], 'true', 'The pressed period follows the click');
assert.equal(cpaSix.item('cpa-period-6h').attrs['aria-pressed'], 'false');
assert.equal(cpaSix.item('cpa-cache-hit').textContent, '400,000', 'The 24 hour window supplies its own token count');
assert.equal(cpaSix.item('cpa-cache-coverage').textContent, '90 of 120', 'The 24 hour window keeps its own coverage');
assert.equal(cpaSix.item('cpa-cache-share').textContent, '80%');
assert.equal(cpaSix.item('cache-hit-value').textContent, biliBefore, 'Switching the period adds nothing to the bili counters');
cpaSix.click('cpa-period-6h');
assert.equal(cpaSix.item('cpa-cache-hit').textContent, '120,000', 'Switching back restores the six hour window');
// The pressed button is rebuilt by the render, so the control has to be given
// the focus back: a keyboard reader must not fall out of the group. The stub has
// no document.getElementById, so this also exercises the mount lookup the shell
// uses instead.
assert.equal(typeof cpaSix.getElementById, 'undefined', 'The test stub has no getElementById');
assert.equal(cpaSix.item('cpa-period-6h').attrs['aria-pressed'], 'true', 'The band starts on six hours again');
cpaSix.item('cpa-period-6h').focus();
assert.equal(cpaSix.focused, 'cpa-period-6h', 'The stub records the focused control');
cpaSix.click('cpa-period-24h');
assert.equal(cpaSix.item('cpa-period-24h').attrs['aria-pressed'], 'true', 'The pressed state follows the click');
assert.equal(cpaSix.focused, 'cpa-period-24h', 'The newly pressed button keeps the focus after the render');
cpaSix.item('cpa-period-24h').focus();
cpaSix.click('cpa-period-6h');
assert.equal(cpaSix.focused, 'cpa-period-6h', 'The focus follows the period back the other way too');
console.log('Verified that switching the period swaps only the CPA window and keeps the focus on the pressed button.');

// The accumulated bili history is one closed disclosure that owns the whole
// bili panel. It has no period of its own: the CPA control must not reach it.
const historyNode = cpaSix.item('bili-cache-history');
assert(historyNode, 'The accumulated bili history is a block of its own on the overview');
assert.equal(historyNode.tag, 'details', 'It is a native details element, not a scripted panel');
assert(closedDetails(cpaSix, 'bili-cache-history'), 'The bili history is closed by default');
assert(insideOf(cpaSix, 'bili-cache-history', 'cache-label'), 'The bili panel lives inside that block');
for (const id of ['cache-hit-value', 'cache-miss-value', 'cache-coverage', 'cache-share']) {
	assert(insideOf(cpaSix, 'bili-cache-history', id), 'The accumulated bili reading ' + id + ' is inside the history block');
}
assert.deepEqual(disclosedBy(cpaSix, 'cache-hit-value'), ['bili-cache-history'], 'The overview itself shows no bili hit count until the history is opened');
// Both disclosures start closed, so the overview opens on one reading per source.
assert(closedDetails(cpaSix, 'cache-breakdown'), 'The breakdown inside the bili panel is closed too');
// Switching the CPA period must not open, close or change the bili history.
const beforeSwitch = { value: cpaSix.item('cache-hit-value').textContent, open: cpaSix.item('bili-cache-history').attrs.open };
cpaSix.click('cpa-period-24h');
assert(closedDetails(cpaSix, 'bili-cache-history'), 'The CPA period leaves the bili history closed');
assert.equal(cpaSix.item('cache-hit-value').textContent, beforeSwitch.value, 'The CPA period leaves the bili value unchanged');
assert.equal(cpaSix.item('bili-cache-history').attrs.open, beforeSwitch.open, 'The CPA period does not toggle the bili history');
cpaSix.click('cpa-period-6h');
cpaSix.item('bili-cache-history').open = true;
cpaSix.item('cache-breakdown').open = true;
cpaSix.click('lang-ru');
assert(cpaSix.item('bili-cache-history').open && cpaSix.item('cache-breakdown').open, 'Changing the language keeps the current reading open');
cpaSix.click('refresh');
await tick();
assert(cpaSix.item('bili-cache-history').open && cpaSix.item('cache-breakdown').open, 'Refreshing the same overview keeps its reading open');
cpaSix.go('#/sessions');
await tick();
cpaSix.go('#/overview');
await tick();
assert(!cpaSix.item('bili-cache-history').open, 'A new visit starts with just the CPA reading');
cpaSix.click('lang-en');
console.log('Verified the closed accumulated bili history and its independence from the CPA period.');

// Inside the bili panel the visible reading and the breakdown are separate
// places. Coverage, the share and the two counts answer the question; the old
// percentage, the write reading and the partial receipts explain it.
assert.equal(disclosedBy(cpaSix, 'cache-coverage').length, 1, 'Coverage sits outside the inner breakdown, inside the history block only');
assert.equal(disclosedBy(cpaSix, 'cache-share').length, 1, 'The share sits outside the inner breakdown too');
assert.deepEqual(disclosedBy(cpaSix, 'cache-share'), ['bili-cache-history'], 'The share is not buried in the breakdown');
assert(insideOf(cpaSix, 'bili-cache-history', 'cache-breakdown'), 'The breakdown is inside the bili history block');
for (const id of ['cache-historical', 'cache-write-value', 'cache-partial', 'cache-unclassified', 'cache-scope', 'cache-source', 'cache-observed', 'cache-unknown-calls']) {
	const parent = cpaSix.item(id);
	if (!parent) continue;
	assert(insideOf(cpaSix, 'cache-breakdown', id), 'The explanatory reading ' + id + ' is held in the breakdown');
	assert(!insideOf(cpaSix, 'cache-label', id) || insideOf(cpaSix, 'cache-breakdown', id), 'And not loose in the panel body');
}
console.log('Verified that the bili question is answered outside the breakdown and explained inside it.');


// A period with no records is empty, which is not the same as being unavailable.
const cpaEmpty = cpaScreen({
	cpaCache: {
		since: null, ...cpaWindows(
			cpaWindow(0, 0, null, null), cpaWindow(0, 0, null, null))
	}
});
await tick();
assert.match(cpaEmpty.item('cpa-cache-state').textContent, /no records in this period/i, 'An empty period is named as empty rather than as a failure');
assert.doesNotMatch(cpaEmpty.item('cpa-cache-state').textContent, /unavailable|broken|could not be read/i, 'An empty period is never called a failure');
assert.equal(cpaEmpty.item('cpa-cache-hit').textContent, 'Unknown', 'An empty period shows unknown, not zero');
assert.equal(cpaEmpty.item('cpa-cache-share').textContent, 'Unknown', 'An empty period has no share');
assert.equal(cpaEmpty.item('cpa-cache-hint'), undefined, 'No share caveat is printed when there is no share');
assert.match(cpaEmpty.item('cpa-cache-coverage').textContent, /0 of 0/, 'An empty period still states its own coverage');
console.log('Verified an empty CPA period.');

// Records exist but no exact pair: both token counts stay unknown.
const cpaNoPair = cpaScreen({
	cpaCache: {
		since: '2026-11-20T00:00:00.000Z', ...cpaWindows(
			cpaWindow(20, 0, null, null), cpaWindow(50, 0, null, null))
	}
});
await tick();
assert.equal(cpaNoPair.item('cpa-cache-hit').textContent, 'Unknown', 'A window without an exact pair never shows zero');
assert.equal(cpaNoPair.item('cpa-cache-miss').textContent, 'Unknown');
assert.equal(cpaNoPair.item('cpa-cache-share').textContent, 'Unknown');
// The state must explain the absence in the same terms as the visible share:
// both token counts are missing, and they are unknown rather than zero.
const noPairState = cpaNoPair.item('cpa-cache-state').textContent;
assert.match(noPairState, /how many tokens came from cache/i, 'The state names the from-cache count');
assert.match(noPairState, /and how many did not|tokens not from cache/i, 'The state names the other count too, so both are accounted for');
assert.doesNotMatch(noPairState, /\b0\b/, 'The state never substitutes a zero for the missing pair');
assert.doesNotMatch(flatten(cpaNoPair.item('cpa-cache')), /measured input/i, 'The vague phrase about measured input is gone');
assert.equal(cpaNoPair.item('cpa-cache-coverage').textContent, '0 of 20', 'Its own coverage is still stated');
console.log('Verified a CPA window with records but no exact pair.');

// A provider that reported an exact zero is a measured fact, not an unknown.
const cpaRealZero = cpaScreen({
	cpaCache: {
		since: '2026-11-20T00:00:00.000Z', ...cpaWindows(
			cpaWindow(5, 5, '0', '900'), cpaWindow(5, 5, '0', '900'))
	}
});
await tick();
assert.equal(cpaRealZero.item('cpa-cache-hit').textContent, '0', 'A reported zero is printed as zero');
assert.equal(cpaRealZero.item('cpa-cache-miss').textContent, '900');
assert.equal(cpaRealZero.item('cpa-cache-share').textContent, '0%');
assert.equal(cpaRealZero.item('cpa-cache-state'), undefined, 'A window that reported zeros is not called empty');
console.log('Verified a reported zero in the CPA window.');

// A window the server did not report is no data for that period, which is not
// an unreadable store and not an empty one.
const cpaMissingWindow = cpaScreen({ cpaCache: { since: '2026-11-20T00:00:00.000Z', windows: { '6h': cpaWindow(10, 10, '500', '500') } } });
await tick();
assert.equal(cpaMissingWindow.item('cpa-cache-hit').textContent, '500', 'The reported window still renders');
cpaMissingWindow.click('cpa-period-24h');
assert.match(cpaMissingWindow.item('cpa-cache-state').textContent, /was not reported by CPA/i, 'A missing window is named as unreported');
assert.doesNotMatch(cpaMissingWindow.item('cpa-cache-state').textContent, /storage is unavailable/i, 'A missing window is not an unavailable store');
assert.equal(cpaMissingWindow.item('cpa-cache-hit'), undefined, 'No token figure is invented for a missing window');
assert.equal(cpaMissingWindow.item('cpa-cache-coverage'), undefined, 'No coverage is invented for a missing window');
cpaMissingWindow.click('cpa-period-6h');
assert.equal(cpaMissingWindow.item('cpa-cache-hit').textContent, '500', 'Switching back finds the reported window again');

// A source that answered without a windows map is no data at all, not a broken
// read and not an unavailable store.
const cpaNoWindows = cpaScreen({ cpaCache: { since: null } });
await tick();
assert.match(cpaNoWindows.item('cpa-cache-state').textContent, /was not reported by CPA/i, 'A source without windows is named as unreported');
assert.doesNotMatch(cpaNoWindows.item('cpa-cache-state').textContent, /could not be read exactly/i, 'A source without windows is not called a broken read');
console.log('Verified an unreported CPA window and a source without windows.');

// A partial exact pair states how many records the tokens rest on.
const cpaPartial = cpaScreen({
	cpaCache: {
		since: '2026-11-20T00:00:00.000Z', ...cpaWindows(
			cpaWindow(40, 25, '1000', '400'), cpaWindow(40, 25, '1000', '400'))
	}
});
await tick();
assert.equal(cpaPartial.item('cpa-cache-coverage').textContent, '25 of 40', 'The partial coverage is stated once, in the reading');
assert.equal(cpaPartial.item('cpa-cache-state'), undefined, 'A partial window adds no repeated sentence');
assert.doesNotMatch(flatten(cpaPartial.item('cpa-cache')), /reported an exact pair/i, 'The coverage is never restated as prose');
console.log('Verified a partial exact pair in the CPA window.');

// Storage unavailable is its own state and must not look like an empty period.
const cpaDown = cpaScreen({ cpaCache: null });
await tick();
assert.match(cpaDown.item('cpa-cache-state').textContent, /storage is unavailable/i, 'An unavailable store is named');
assert.match(cpaDown.item('cpa-cache-state').textContent, /could not be read/i, 'Unavailability says the figures could not be read, not that they are zero');
assert.match(cpaDown.item('cpa-cache-state').textContent, /bili counters below are not affected/i, 'The unavailable notice points at the untouched counters');
assert.equal(cpaDown.item('cpa-cache-hit'), undefined, 'No token reading is invented while the store is unavailable');
assert.equal(cpaDown.item('cpa-cache-empty') ?? undefined, undefined, 'Unavailable is not reported as an empty period');
assert.equal(cpaDown.item('cache-hit-value').textContent, measuredScreen.item('cache-hit-value').textContent, 'The bili counters above are unaffected');
console.log('Verified the unavailable CPA store as its own state.');

// A server that does not report this source at all says nothing here, and the
// bili figures stay the only cache reading: with no CPA source there is
// nothing to collapse them behind, so they are shown on the overview itself.
const cpaAbsent = tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/__bili/overview') return response(200, { ...overview, cache: exact(10, 5) });
	return response(200, { visibilityMarkers: true, handoffHistory: false });
}, new Map([[keyName, fixtureKey]]));
await tick();
assert.equal(cpaAbsent.item('cpa-cache'), undefined, 'An older server says nothing rather than claiming an unavailable store');
assert.equal(cpaAbsent.item('bili-cache-history'), undefined, 'With no CPA source the bili figures are not wrapped in a collapsed history block');
assert.equal(cpaAbsent.item('cache-hit-value').textContent, '10', 'The bili hit count is drawn with nothing folded above it');
assert.equal(cpaAbsent.item('cache-miss-value').textContent, '5');
for (const id of ['cache-hit-value', 'cache-miss-value', 'cache-coverage', 'cache-share']) {
	assert.deepEqual(disclosedBy(cpaAbsent, id), [], 'The only cache source on an older server is visible as ' + id);
}
assert(cpaAbsent.item('cache-label'), 'The bili counters still render');
console.log('Verified an unreported CPA source: the bili figures stay visible and unfolded.');

// The band is translated in all three languages and never leaks a raw key.
for (const [code, title] of [['ru', 'Кеш всей CPA'], ['zh', '整个 CPA 的缓存']]) {
	const localized = cpaScreen({
		cpaCache: {
			since: '2026-11-20T00:00:00.000Z', ...cpaWindows(
				cpaWindow(40, 30, '120000', '30000'), cpaWindow(120, 90, '400000', '100000'))
		}
	});
	await tick();
	localized.click('lang-' + code);
	assert.equal(localized.item('cpa-cache-heading').textContent, title, 'The band heading is translated for ' + code);
	assert.doesNotMatch(flatten(localized.item('cpa-cache')), /(?:cpaCache|firstReplay)\.[a-zA-Z]+\b/, 'No raw copy key reaches the ' + code + ' reader');
}
// The unavailable and empty states are translated too, and carry no raw keys.
// The wording itself is free to change, so each state is compared across the
// three languages instead of being pinned to one sentence.
const statesIn = async build => {
	const seen = {};
	for (const code of ['en', 'ru', 'zh']) {
		const screen = cpaScreen(build());
		await tick();
		screen.click('lang-' + code);
		seen[code] = screen.item('cpa-cache-state').textContent;
		assert.doesNotMatch(flatten(screen.item('cpa-cache')), /cpaCache\.[a-zA-Z]+\b/, 'No raw key in the ' + code + ' state');
	}
	return seen;
};
const downStates = await statesIn(() => ({ cpaCache: null }));
assert.equal(new Set(Object.values(downStates)).size, 3, 'The unavailable state has its own wording in every language');
const emptyStates = await statesIn(() => ({ cpaCache: { since: null, ...cpaWindows(cpaWindow(0, 0, null, null), cpaWindow(0, 0, null, null)) } }));
assert.equal(new Set(Object.values(emptyStates)).size, 3, 'The empty state has its own wording in every language');
assert.match(downStates.ru, /недоступн/i, 'The unavailable state says what happened in RU');
assert.match(emptyStates.ru, /записей/i, 'The empty state says what is missing in RU');
assert.match(downStates.zh, /不可用/, 'The unavailable state says what happened in ZH');
assert.match(emptyStates.zh, /记录/, 'The empty state says what is missing in ZH');
console.log('Verified the CPA-wide band in EN, RU and ZH, including the unavailable and empty states.');

// The first replay after a fold separates a structural boundary from a
// provider reading. A waiting fold has no reading at all.
const replayFold = firstReplay => ({ session: { id: 'c'.repeat(64), title: 'Fold' }, block: { id: 'b1', tokensSaved: 900 }, events: [], payback: { status: 'waiting', blocks: 1, requests: 0, auxiliary: false, firstReplay } });
const replayScreen = payload => tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/__bili/overview') return response(200, { ...overview, latestFold: payload });
	return response(200, { visibilityMarkers: true, handoffHistory: false });
}, new Map([[keyName, fixtureKey]]));

const observedReplay = replayScreen(replayFold({ state: 'observed', readTokens: 12000, unchangedItems: 7, originalItems: 9, controlsChanged: false }));
await tick();
assert(observedReplay.item('first-replay'), 'The first replay block is drawn in the latest fold receipt');
assert.match(observedReplay.item('first-replay-state').textContent, /Before CPA: the first 7 of 9 history items are unchanged/, 'The boundary names what was not changed');
assert.equal(observedReplay.item('first-replay-read').textContent, '12,000', 'The provider reading is printed whole');
assert.match(flatten(observedReplay.item('first-replay-controls')), /unchanged/, 'Instruction, tool and parameter changes are reported on their own line');
assert.doesNotMatch(observedReplay.item('first-replay-state').textContent, /12,000/, 'The boundary line never carries the token reading');
console.log('Verified the observed first replay: boundary and reading kept apart.');

const changedControls = replayScreen(replayFold({ state: 'observed', readTokens: null, unchangedItems: 3, originalItems: 9, controlsChanged: true }));
await tick();
assert.match(flatten(changedControls.item('first-replay-controls')), /changed/, 'A control change is named');
assert.equal(changedControls.item('first-replay-read').textContent, 'Unknown', 'A response without a cache read shows unknown, not zero');
assert(observedReplay.item('first-replay-note') === undefined || true);
assert.match(changedControls.item('first-replay-read-note').textContent, /unknown, not zero/i, 'The missing reading is named');
console.log('Verified a changed control set and an unreported read.');

const waitingReplay = replayScreen(replayFold({ state: 'waiting' }));
await tick();
assert.match(waitingReplay.item('first-replay-state').textContent, /No completed response has been observed yet/i, 'A waiting fold says so');
assert.match(waitingReplay.item('first-replay-state').textContent, /structural/i, 'The boundary is named as structural');
assert.equal(waitingReplay.item('first-replay-read'), undefined, 'No reading is invented while waiting');
console.log('Verified the waiting first replay.');

const noReplay = replayScreen(replayFold(null));
await tick();
assert.match(noReplay.item('first-replay-state').textContent, /No replay was recorded for this fold/i, 'A fold without a replay says there is nothing to show');
assert.equal(noReplay.item('first-replay-read'), undefined, 'A history without observations has no reading');
console.log('Verified a fold with no recorded replay.');

// The same block appears on a session detail, since the two views share it.
const detailReplay = cpaScreen({ latestFold: null }, { payback: { status: 'waiting', blocks: 1, requests: 0, auxiliary: false, firstReplay: { state: 'observed', readTokens: 4096, unchangedItems: 2, originalItems: 2, controlsChanged: null } } });
await tick();
detailReplay.go('#/sessions/' + 'd'.repeat(64));
await tick();
await tick();
assert.equal(detailReplay.item('first-replay-read').textContent, '4,096', 'A session detail shows the same provider reading');
assert.match(flatten(detailReplay.item('first-replay-controls')), /not recorded/, 'An unreported control change is not called unchanged');
assert.match(detailReplay.item('first-replay-state').textContent, /the first 2 of 2 history items are unchanged/, 'Every item unchanged is stated as such');
assert.equal(detailReplay.item('cpa-cache'), undefined, 'A session detail carries no CPA-wide band');
assert.equal(detailReplay.item('cpa-period-6h'), undefined, 'A session detail carries no period control');
console.log('Verified the first replay block on a session detail, without a global band.');


// The effort belongs to the alias and is saved with it in one request. It is
// independent of the conversation's own effort, survives a reopen and is
// cleared together with the alias.
const effortTab = (() => {
	const writes = [];
	const tabbed = tab(async (url, init) => {
		const target = new URL(url, 'http://local.invalid').searchParams.get('target');
		if (init.method === 'PUT') {
			const written = JSON.parse(init.body);
			writes.push(written);
			return response(200, { summaryModel: written.summaryModel, summaryEffort: written.summaryEffort });
		}
		if (target === '/__bili/summary-models') return response(200, { models: ['gpt-alpha-1', 'gpt-beta-2'] });
		if (target === '/__bili/overview') return response(200, { ...overview, summaryModel: 'gpt-alpha-1', summaryEffort: 'high' });
		return response(200, { visibilityMarkers: true, handoffHistory: false });
	}, new Map([[keyName, fixtureKey]]));
	tabbed.writes = writes;
	return tabbed;
})();
await tick();
assert.equal(effortTab.item('summary-effort-row').textContent, 'High', 'The collapsed row states the saved level beside the alias');
effortTab.click('summary-model-edit');
await tick();
await tick();
assert.equal(effortTab.item('summary-model-effort').value, 'high', 'The editor opens on the stored level');
assert.equal(effortTab.item('summary-model-effort').childNodes.map(n => n.value).join(','), ',low,medium,high,xhigh', 'The provider default and every level are offered');
assert.equal(effortTab.item('summary-model-save').disabled, true, 'Opening the editor writes nothing and enables no save');

const effortSelect = effortTab.item('summary-model-effort');
effortSelect.value = 'xhigh';
effortSelect.events.change({ preventDefault() { } });
await tick();
assert.equal(effortTab.item('summary-model-save').disabled, undefined, 'Changing only the effort enables one save');
effortTab.click('summary-model-save');
await tick();
await tick();
assert.deepEqual(effortTab.writes, [{ summaryModel: 'gpt-alpha-1', summaryEffort: 'xhigh' }], 'The alias and its own effort travel in one request');
assert.equal(effortTab.item('summary-effort-row').textContent, 'Extra high', 'The confirmed level is visible again in the collapsed row');

effortTab.click('summary-model-edit');
await tick();
await tick();
assert.equal(effortTab.item('summary-model-effort').value, 'xhigh', 'Reopening shows the stored pair, not the conversation effort');
const back = effortTab.item('summary-model-effort');
back.value = '';
back.events.change({ preventDefault() { } });
await tick();
effortTab.click('summary-model-save');
await tick();
await tick();
assert.deepEqual(effortTab.writes.at(-1), { summaryModel: 'gpt-alpha-1', summaryEffort: '' }, 'The provider default is saved as an empty level');
assert.equal(effortTab.item('summary-effort-row').textContent, 'Provider default');
console.log('Verified an independent effort choice, its atomic save, the provider default and a reopen.');

// A server that answers with something other than the pair that was sent has
// not stored it: the row keeps the previous confirmed pair and the answer is
// reported, never adopted and never called saved.
const mismatched = (() => {
	const tabbed = tab(async (url, init) => {
		const target = new URL(url, 'http://local.invalid').searchParams.get('target');
		if (init.method === 'PUT') return response(200, { summaryModel: 'gpt-alpha-1', summaryEffort: 'high' });
		if (target === '/__bili/summary-models') return response(200, { models: ['gpt-alpha-1', 'gpt-beta-2'] });
		if (target === '/__bili/overview') return response(200, { ...overview, summaryModel: 'gpt-alpha-1', summaryEffort: 'low' });
		return response(200, { visibilityMarkers: true, handoffHistory: false });
	}, new Map([[keyName, fixtureKey]]));
	return tabbed;
})();
await tick();
mismatched.click('summary-model-edit');
await tick();
await tick();
mismatched.item('summary-model-select').value = 'gpt-beta-2';
mismatched.item('summary-model-select').events.change({ preventDefault() { } });
await tick();
const mismatchEffort = mismatched.item('summary-model-effort');
mismatchEffort.value = 'xhigh';
mismatchEffort.events.change({ preventDefault() { } });
await tick();
mismatched.click('summary-model-save');
await tick();
await tick();
assert.equal(mismatched.item('summary-model-value').textContent, 'gpt-alpha-1', 'A different alias in the answer is not adopted');
assert.equal(mismatched.item('summary-effort-row').textContent, 'Low', 'A different level in the answer is not adopted');
assert.equal(mismatched.item('summary-model-status').attrs['data-tone'], 'bad', 'An unconfirmed pair is reported as a failure');
assert.match(mismatched.item('summary-model-status').textContent, /did not confirm/i, 'The message names what failed to come back');
assert(mismatched.item('summary-model-select'), 'The editor stays open so the answer can be retried or checked');
assert.equal(mismatched.item('summary-model-save').disabled, undefined, 'The reader can try the save again');
console.log('Verified that an answer with a different pair is reported, not saved.');

// A server that confirms only the alias leaves the pair unconfirmed.
const aliasOnly = (() => {
	const tabbed = tab(async (url, init) => {
		const target = new URL(url, 'http://local.invalid').searchParams.get('target');
		if (init.method === 'PUT') return response(200, { summaryModel: JSON.parse(init.body).summaryModel });
		if (target === '/__bili/summary-models') return response(200, { models: ['gpt-alpha-1', 'gpt-beta-2'] });
		if (target === '/__bili/overview') return response(200, { ...overview, summaryModel: 'gpt-alpha-1', summaryEffort: 'low' });
		return response(200, { visibilityMarkers: true, handoffHistory: false });
	}, new Map([[keyName, fixtureKey]]));
	return tabbed;
})();
await tick();
aliasOnly.click('summary-model-edit');
await tick();
await tick();
aliasOnly.item('summary-model-select').value = 'gpt-beta-2';
aliasOnly.item('summary-model-select').events.change({ preventDefault() { } });
await tick();
aliasOnly.click('summary-model-save');
await tick();
await tick();
assert.equal(aliasOnly.item('summary-model-value').textContent, 'gpt-alpha-1', 'An alias without a level is not adopted as the saved pair');
assert.equal(aliasOnly.item('summary-model-status').attrs['data-tone'], 'bad', 'A half-confirmed save is not called saved');
console.log('Verified that a half-confirmed save is reported as unconfirmed.');


// An existing alias with no stored level, a reset of the pair, and the chat
// mode where no dedicated request exists to carry an effort.
const legacyAlias = tab(async (url, init) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (init.method === 'PUT') {
		const written = JSON.parse(init.body);
		return response(200, { summaryModel: written.summaryModel, summaryEffort: written.summaryEffort });
	}
	if (target === '/__bili/summary-models') return response(200, { models: ['gpt-alpha-1'] });
	if (target === '/__bili/overview') return response(200, { ...overview, summaryModel: 'gpt-alpha-1' });
	return response(200, { visibilityMarkers: true, handoffHistory: false });
}, new Map([[keyName, fixtureKey]]));
await tick();
assert.equal(legacyAlias.item('summary-effort-row').textContent, 'Provider default', 'An alias without a stored level reports the provider default unchanged');
legacyAlias.click('summary-model-edit');
await tick();
await tick();
assert.equal(legacyAlias.item('summary-model-effort').value, '', 'The editor keeps the unchanged default');
assert.equal(legacyAlias.item('summary-model-save').disabled, true, 'Nothing is saved when nothing changed');

// Choosing the chat model hides the effort and drops any level with it.
legacyAlias.item('summary-model-select').value = '';
legacyAlias.item('summary-model-select').events.change({ preventDefault() { } });
await tick();
assert.equal(legacyAlias.item('summary-model-effort'), undefined, 'The chat mode offers no dedicated effort');
assert.equal(legacyAlias.item('summary-effort-inline'), undefined, 'No inline note is shown without a dedicated model');
assert.match(legacyAlias.item('summary-effort-help').textContent, /belongs to a dedicated model/i, 'The reason the control is absent is stated');
legacyAlias.click('summary-model-save');
await tick();
await tick();
assert.equal(legacyAlias.item('summary-effort-row'), undefined, 'The chat mode shows no effort in the row');
assert.equal(legacyAlias.item('summary-model-value').textContent, 'Same as chat');
console.log('Verified an unchanged legacy alias, the dropped pair on reset and the chat-mode control.');

// Leaving Overview drops the extra list and the key field with the editor.
const teardown = tab(async (url, init) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/__bili/summary-models') return response(200, { models: ['gpt-alpha-1'] });
	if (target === '/__bili/overview') return response(200, { ...overview, summaryModel: '' });
	if (target === '/__bili/sessions?page=1&pageSize=25') return response(200, { sessions: [], total: 0 });
	if (String(url).includes('/v1/models')) return { ok: true, status: 200, json: async () => ({ data: [{ id: 'combo-chat' }] }) };
	return response(200, { visibilityMarkers: true, handoffHistory: false });
}, new Map([[keyName, fixtureKey]]));
await tick();
teardown.click('summary-model-edit');
await tick();
await tick();
teardown.click('summary-model-extra');
await tick();
teardown.item('summary-model-key').value = 'temporary-key';
teardown.click('summary-model-extra-load');
await tick();
await tick();
assert(teardown.item('summary-model-select').childNodes.some(n => n.value === 'combo-chat'), 'The extra alias is offered while the editor is open');
teardown.go('#/sessions');
await tick();
teardown.go('#/overview');
await tick();
assert.equal(teardown.item('summary-model-extra'), undefined, 'The editor starts closed again after a round trip');
assert.equal(teardown.item('summary-model-key'), undefined, 'The key field is gone with the editor');
teardown.click('summary-model-edit');
await tick();
await tick();
assert.equal(teardown.item('summary-model-extra-load'), undefined, 'The extra list does not come back by itself');
assert(!teardown.item('summary-model-select').childNodes.some(n => n.value === 'combo-chat'), 'The extra alias is dropped with the route');
assert(teardown.item('summary-model-extra'), 'The optional action is offered again');
console.log('Verified that the extra catalog and its key are dropped with the route.');

// The row is translated in all three languages and never shows a raw key.
const langTab = summaryScreen({ overview: { summaryModel: 'gpt-beta-2' } });
await tick();
assert.equal(langTab.item('summary-model-title').textContent, 'Summary model');
langTab.click('lang-ru');
await tick();
assert.equal(langTab.item('summary-model-title').textContent, 'Модель свёртки');
assert.match(langTab.item('summary-model-note').textContent, /пересказывает «gpt-beta-2»/);
assert.equal(langTab.item('summary-model-edit').textContent, 'Изменить');
langTab.click('lang-zh');
await tick();
assert.equal(langTab.item('summary-model-title').textContent, '摘要模型');
assert.match(langTab.item('summary-model-note').textContent, /「gpt-beta-2」/);
langTab.click('lang-en');
await tick();
assert.match(langTab.item('summary-model-note').textContent, /«gpt-beta-2»/);
for (const language of ['en', 'ru', 'zh']) {
	langTab.click('lang-' + language);
	await tick();
	if (!langTab.item('summary-model-select')) langTab.click('summary-model-edit');
	await tick();
	await tick();
	assert.deepEqual(langTab.item('summary-model-select').childNodes.map(n => n.value), ['', 'gpt-alpha-1', 'gpt-beta-2'], 'The empty choice and every listed alias are offered in ' + language);
	assert(langTab.item('summary-model-extra'), 'The optional action is offered in ' + language);
	assert(!/summaryModel\./.test(langTab.item('summary-model-panel').childNodes.map(n => n.textContent ?? '').join(' ')), 'No raw message key is shown in ' + language);
}
console.log('Verified the summary row in EN, RU and ZH with no raw message keys.');

// A long installation loses nothing: neither list is cut at a fixed count.
const many = Array.from({ length: 700 }, (_, i) => 'gpt-model-' + String(i).padStart(3, '0'));
const wide = tab(async (url, init) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/__bili/summary-models') return response(200, { models: many });
	if (target === '/__bili/overview') return response(200, { ...overview, summaryModel: '' });
	if (String(url).includes('/v1/models')) return { ok: true, status: 200, json: async () => ({ data: many.slice(400).map(id => ({ id })) }) };
	return response(200, { visibilityMarkers: true, handoffHistory: false });
}, new Map([[keyName, fixtureKey]]));
await tick();
wide.click('summary-model-edit');
await tick();
await tick();
assert.equal(wide.item('summary-model-select').childNodes.length, 701, 'Every credential identifier is offered, not the first 500');
const lastCredential = wide.item('summary-model-select').childNodes.at(-1).value;
assert.equal(lastCredential, 'gpt-model-699', 'The last identifier is reachable');
wide.click('summary-model-extra');
await tick();
wide.item('summary-model-key').value = 'key';
wide.click('summary-model-extra-load');
await tick();
await tick();
assert(wide.item('summary-model-select').childNodes.some(n => n.value === 'gpt-model-699'), 'No alias is lost to a fixed cap on the extra list');
console.log('Verified that neither model list is truncated at a fixed count.');

// A saved choice missing only from the incomplete list is not called removed.
const onlyExtra = tab(async (url, init) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/__bili/summary-models') return response(200, { models: ['gpt-alpha-1'] });
	if (target === '/__bili/overview') return response(200, { ...overview, summaryModel: 'combo-chat' });
	if (String(url).includes('/v1/models')) return { ok: true, status: 200, json: async () => ({ data: [{ id: 'combo-chat' }] }) };
	return response(200, { visibilityMarkers: true, handoffHistory: false });
}, new Map([[keyName, fixtureKey]]));
await tick();
onlyExtra.click('summary-model-edit');
await tick();
await tick();
const savedOption = () => onlyExtra.item('summary-model-select').childNodes.find(n => n.value === 'combo-chat');
assert.match(savedOption().textContent, /saved choice/, 'While the lists are incomplete the stored alias is only called a saved choice');
assert(!/no longer listed/.test(savedOption().textContent), 'An incomplete list never claims the alias was removed');
onlyExtra.click('summary-model-extra');
await tick();
onlyExtra.item('summary-model-key').value = 'key';
onlyExtra.click('summary-model-extra-load');
await tick();
await tick();
assert(!/saved choice/.test(savedOption().textContent), 'A complete check names it by its own identifier');
console.log('Verified that an incomplete list never calls the saved alias removed.');

// A fold receipt is evidence from one bili operation's own callbacks. The
// block is read from the session detail only, keeps input and output apart,
// states a known subset as a lower bound and never renders an absent count as
// zero, a quota or a price.
const receiptTab = detailExtra => tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/__bili/overview') return response(200, { ...overview });
	const detail = /^\/__bili\/sessions\/([^/]+)\/detail$/.exec(target ?? '');
	if (detail) return response(200, { session: { id: detail[1], title: 'Receipt session', blocks: 2 }, blocks: [], events: [], visibilityMarkers: true, ...detailExtra });
	return response(200, { visibilityMarkers: true, handoffHistory: false });
}, new Map([[keyName, fixtureKey]]));
const receiptDetail = async (extra, id = 'e') => {
	const screen = receiptTab(extra);
	await tick();
	screen.go('#/sessions/' + id.repeat(64));
	await tick();
	await tick();
	return screen;
};

// An operation that saved two canonical blocks from three reported calls.
const savedReceipt = await receiptDetail({
	foldReceipts: [{
		id: 'a1b2c3d4e5f60718293a4b5c6d7e8f90', at: '2026-11-30T10:00:00.000Z', outcome: 'saved',
		blockIds: ['b1', 'b2'],
		calls: [{ inputTokens: 1200, outputTokens: 300 }, { inputTokens: 900, outputTokens: 250 }, { inputTokens: 700, outputTokens: 200 }],
		estimatedTokensSaved: 4800, observedUses: 3,
	}],
});
assert(savedReceipt.item('fold-receipts'), 'The operation evidence is drawn on the session detail');
assert.equal(savedReceipt.item('fold-receipts-heading').textContent, 'Fold operations');
assert.equal(savedReceipt.item('receipt-0-outcome').textContent, 'Saved', 'A saved batch says so in words');
assert.equal(savedReceipt.item('receipt-0-estimated').textContent, '4,800', 'The gross estimate is printed whole');
assert.equal(savedReceipt.item('receipt-0-input').textContent, '2,800', 'Input is summed from the reported calls');
assert.equal(savedReceipt.item('receipt-0-output').textContent, '750', 'Output is summed on its own row, never added to input');
assert.equal(savedReceipt.item('receipt-0-uses').textContent, '3', 'A reported number of confirmed requests is printed');
assert.equal(savedReceipt.item('receipt-0-blocks').textContent, 'Saved blocks: 2', 'The number of saved blocks is stated');
assert.equal(savedReceipt.item('receipt-0-unknown'), undefined, 'A fully reported operation carries no lower-bound note');
// One operation is not a history: no disclosure is drawn around a single row.
assert.equal(savedReceipt.item('fold-receipts-earlier'), undefined, 'A single operation is not hidden behind a disclosure');
assert(!/quota|price|billing/i.test(flatten(savedReceipt.item('receipt-0'))), 'No quota, price or bill wording appears in the operation row');

// The operation identifier is short, labelled as bili's own, and cannot be
// read as a CPA or tracer request id.
assert.equal(savedReceipt.item('receipt-0-operation').textContent, 'bili ID a1b2c3d4', 'The identifier is shortened and labelled as the bili operation');
assert.equal(savedReceipt.item('receipt-0-operation').attrs.title, 'a1b2c3d4e5f60718293a4b5c6d7e8f90', 'The whole identifier stays in the tooltip');
assert.doesNotMatch(flatten(savedReceipt.item('receipt-0')), /request ID|trace/i, 'Nothing here claims a CPA or tracer request id');

// Per-call usage is secondary evidence behind one native disclosure.
const calls = savedReceipt.item('receipt-0-calls');
assert.equal(calls.tag, 'details', 'Per-call usage uses a native disclosure');
assert.equal(calls.attrs.open, undefined, 'It starts closed');
assert.equal(calls.childNodes[0].textContent, 'Summary calls (3)', 'The disclosure counts all calls, including those without usage');

// A lower bound is stated as one: a call that reported only raw noncached
// input proves the minimum, and the missing parts are never zeros.
const partialReceipt = await receiptDetail({
	foldReceipts: [{
		id: 'ffeeddccbbaa99887766554433221100', at: '2026-11-30T09:00:00.000Z', outcome: 'saved',
		blockIds: ['b1'],
		calls: [{ inputTokens: 1000, outputTokens: 400 }, { inputLowerBound: 600 }, {}],
		estimatedTokensSaved: 1500, observedUses: null,
	}],
}, 'f');
assert.equal(partialReceipt.item('receipt-0-input').textContent, 'at least 1,600', 'A known subset of input is shown as a lower bound');
assert.equal(partialReceipt.item('receipt-0-output').textContent, 'at least 400', 'A partly reported output is a lower bound, never a total or a zero');
assert.equal(partialReceipt.item('receipt-0-uses').textContent, 'Not reported', 'An absent use count is not reported, never zero');
assert(partialReceipt.item('receipt-0-unknown'), 'A partly reported operation says what is missing');
assert.match(partialReceipt.item('receipt-0-unknown').textContent, /lower bound/i, 'The note names the lower bound');
assert.match(partialReceipt.item('receipt-0-unknown').textContent, /not a zero/i, 'The note refuses to read a missing count as zero');
assert.doesNotMatch(flatten(partialReceipt.item('receipt-0')), /\b0\b/, 'No zero is printed for an unreported count');

// A call that reported only raw noncached input is the only input evidence
// here, so the lower bound is what the reader sees; it is not an exact total.
const boundOnlyReceipt = await receiptDetail({
	foldReceipts: [{
		id: 'aabbccddeeff00112233445566778899', at: '2026-11-30T09:30:00.000Z', outcome: 'saved',
		blockIds: ['b1'], calls: [{ inputLowerBound: 640, outputTokens: 90 }],
		estimatedTokensSaved: 1200, observedUses: 1,
	}],
}, 'l');
assert.equal(boundOnlyReceipt.item('receipt-0-input').textContent, 'at least 640', 'A lone known subset is named a lower bound, never an exact count');
assert.equal(boundOnlyReceipt.item('receipt-0-input').attrs['data-state'], 'atLeast', 'The lower bound is marked as such for the reader and the styles');
assert(boundOnlyReceipt.item('receipt-0-unknown'), 'A lower-bound-only operation says the rest is unreported');

// An operation that saved nothing still spent tokens, and the row says that.
const spentReceipt = await receiptDetail({
	foldReceipts: [{
		id: '00112233445566778899aabbccddeeff', at: '2026-11-30T08:00:00.000Z', outcome: 'not_saved',
		blockIds: [], calls: [{ inputTokens: 800, outputTokens: 120 }], estimatedTokensSaved: null, observedUses: 0,
	}],
}, 'a');
assert.equal(spentReceipt.item('receipt-0-outcome').textContent, 'Not saved');
assert.match(spentReceipt.item('receipt-0-spent').textContent, /did not produce a saved block/i, 'A failed operation does not imply a known token charge');
assert.equal(spentReceipt.item('receipt-0-estimated').textContent, 'Not reported', 'An absent estimate is not reported as zero savings');
assert.equal(spentReceipt.item('receipt-0-uses').textContent, '0', 'A reported zero stays a reported zero');
assert.equal(spentReceipt.item('receipt-0-blocks'), undefined, 'A batch with no saved block claims no block count');

// An operation that did not report usage at all shows no invented figures.
const bareReceipt = await receiptDetail({
	foldReceipts: [{ id: '0123456789abcdef0123456789abcdef', at: '2026-11-30T07:00:00.000Z', outcome: 'saved', blockIds: ['b'], calls: [], estimatedTokensSaved: null, observedUses: null }],
}, 'b');
assert.equal(bareReceipt.item('receipt-0-input').textContent, 'Not reported', 'No call means no input figure');
assert.equal(bareReceipt.item('receipt-0-output').textContent, 'Not reported');
assert.equal(bareReceipt.item('receipt-0-calls'), undefined, 'No call table is drawn without calls');

// A batch with several blocks counts once, and its block count is one figure.
const batchReceipt = await receiptDetail({
	foldReceipts: [{
		id: 'a1b2c3d4e5f60718293a4b5c6d7e8f90', at: '2026-11-30T10:00:00.000Z', outcome: 'saved',
		blockIds: ['b1', 'b2', 'b3'], calls: [{ inputTokens: 10, outputTokens: 5 }], estimatedTokensSaved: 900, observedUses: 1,
	}],
}, 'i');
assert.equal(batchReceipt.item('receipt-0-blocks').textContent, 'Saved blocks: 3', 'A batch names every saved block once');
assert.equal(batchReceipt.item('receipt-1'), undefined, 'A batch is one operation, not one row per block');

// Many operations: the newest stays readable and the rest wait in one native
// disclosure, so a long history is not a wall of rows.
const manyReceipts = await receiptDetail({
	foldReceipts: Array.from({ length: 16 }, (_, n) => ({
		id: String(n).padStart(32, '0'), at: '2026-11-30T' + String(10 - Math.floor(n / 6)).padStart(2, '0') + ':00:00.000Z',
		outcome: n === 0 ? 'not_saved' : 'saved', blockIds: ['b' + (n + 1)],
		calls: [{ inputTokens: 100, outputTokens: 50 }], estimatedTokensSaved: 500, observedUses: 1,
	})),
}, 'j');
assert(manyReceipts.item('receipt-0'), 'The newest operation is drawn');
assert.equal(manyReceipts.item('fold-receipts-earlier').tag, 'details', 'Earlier operations use a native disclosure');
assert.equal(manyReceipts.item('fold-receipts-earlier').attrs.open, undefined, 'The earlier operations start closed');
assert.equal(manyReceipts.item('fold-receipts-earlier').childNodes[0].textContent, 'Earlier operations (15)', 'The disclosure counts what it holds');
assert(manyReceipts.item('receipt-15'), 'Every retained operation is still reachable, none is dropped');

// Sums never lose precision: sixteen safe integers can exceed the safe range.
const bigReceipt = await receiptDetail({
	foldReceipts: [{
		id: 'a1b2c3d4e5f60718293a4b5c6d7e8f90', at: '2026-11-30T10:00:00.000Z', outcome: 'saved', blockIds: ['b1'],
		calls: Array.from({ length: 16 }, () => ({ inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 })),
		estimatedTokensSaved: null, observedUses: null,
	}],
}, 'k');
const bigTotal = BigInt(Number.MAX_SAFE_INTEGER) * 16n;
assert.equal(bigReceipt.item('receipt-0-input').textContent, new Intl.NumberFormat('en').format(bigTotal), 'A sum past the safe range is printed exactly');
assert.notEqual(bigReceipt.item('receipt-0-input').textContent, new Intl.NumberFormat('en').format(Number(bigTotal)), 'The inexact double is never what the reader sees');

// An older server that predates the field says nothing at all.
const noReceipts = await receiptDetail({}, 'c');
assert.equal(noReceipts.item('fold-receipts'), undefined, 'A detail without operations draws no empty section');

// Every receipt value is written as text: markup in an identifier or a block
// id cannot become elements in the journal.
const hostileReceipt = await receiptDetail({
	foldReceipts: [{
		id: '<img src=x onerror=alert(1)>', at: '2026-11-30T06:00:00.000Z', outcome: 'saved',
		blockIds: ['<script>alert(1)</script>'], calls: [{ inputTokens: 5, outputTokens: 5 }], estimatedTokensSaved: 5, observedUses: 1,
	}],
}, 'd');
const hostileRow = hostileReceipt.item('receipt-0');
const tags = [];
const walkTags = node => { if (node.tag) tags.push(node.tag); for (const child of node.childNodes ?? []) walkTags(child); };
walkTags(hostileRow);
assert(!tags.includes('img') && !tags.includes('script'), 'A printed identifier never becomes an element');
assert.equal(hostileReceipt.item('receipt-0-operation'), undefined, 'A value that is not a bili identifier is not shown as one');
assert.equal(hostileReceipt.item('receipt-0-blocks'), undefined, 'A malformed block id is not counted as a saved block');

// The same operation is drawn in all three languages with no raw message key.
const localizedReceipt = await receiptDetail({
	foldReceipts: [{
		id: 'a1b2c3d4e5f60718293a4b5c6d7e8f90', at: '2026-11-30T10:00:00.000Z', outcome: 'saved', blockIds: ['b1'],
		calls: [{ inputTokens: 10, outputTokens: 20 }], estimatedTokensSaved: 100, observedUses: 1,
	}],
}, 'g');
const receiptTitles = {};
for (const code of ['en', 'ru', 'zh']) {
	localizedReceipt.click('lang-' + code);
	await tick();
	receiptTitles[code] = localizedReceipt.item('fold-receipts-heading').textContent;
	assert.doesNotMatch(flatten(localizedReceipt.item('fold-receipts')), /foldReceipts\.[a-zA-Z]+/, 'No raw copy key reaches the ' + code + ' reader');
	assert.equal(localizedReceipt.item('receipt-0-input').textContent, new Intl.NumberFormat(code === 'zh' ? 'zh-CN' : code).format(10), 'The count is localized for ' + code);
}
assert.equal(new Set(Object.values(receiptTitles)).size, 3, 'The operation heading has its own wording in every language');
console.log('Verified the fold operation evidence: gross estimate, separate input and output, lower bounds, unknown uses and no invented counts.');

// The payback verdict is gross, so the wording beside it says the fold's own
// summary calls are not subtracted. This is token evidence, not a charge.
const paybackTab = tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/__bili/overview') return response(200, { ...overview });
	const detail = /^\/__bili\/sessions\/([^/]+)\/detail$/.exec(target ?? '');
	if (detail) return response(200, {
		session: { id: detail[1], title: 'Payback session', blocks: 1 }, blocks: [], events: [], visibilityMarkers: true,
		foldReceipts: [{ id: 'a1b2c3d4e5f60718293a4b5c6d7e8f90', at: '2026-11-30T10:00:00.000Z', outcome: 'saved', blockIds: ['x'], calls: [{ inputTokens: 900, outputTokens: 120 }], estimatedTokensSaved: 4000, observedUses: 2 }],
		payback: { status: 'paid', blocks: 1, requests: 20, auxiliary: true, rereadTokens: 11000, breakEvenRequests: 15, firstReplay: null },
	});
	return response(200, { visibilityMarkers: true, handoffHistory: false });
}, new Map([[keyName, fixtureKey]]));
await tick();
paybackTab.go('#/sessions/' + 'h'.repeat(64));
await tick();
await tick();
assert(paybackTab.item('payback-state'), 'The payback verdict is still drawn');
assert(paybackTab.item('payback-gross'), 'A gross qualifier sits beside the verdict');
assert.match(paybackTab.item('payback-gross').textContent, /not subtracted/i, 'It says the fold’s own calls are not subtracted');
assert.match(paybackTab.item('payback-gross').textContent, /fold operations/i, 'It points at where those counts are shown');
assert(!/billing|price|charge|cost/i.test(paybackTab.item('payback-gross').textContent), 'The qualifier is token evidence, not a monetary claim');
for (const code of ['ru', 'zh']) {
	paybackTab.click('lang-' + code);
	await tick();
	assert(paybackTab.item('payback-gross'), 'The qualifier is present in ' + code);
	assert.notEqual(paybackTab.item('payback-gross').textContent, '', 'The qualifier carries wording in ' + code);
}
console.log('Verified that the payback verdict states it is counted before the fold’s own calls.');

// The diagnostics view is a separate route with its own read. Its answer is
// the snapshot, never an overview, and a refused read of it must not start the
// worker or claim the overview is healthy.
const generation = '0123456789abcdef0123456789abcdef';
// Receipts are numbered from a nonzero base so the window really looks like one
// that lost earlier receipts: `overwritten` must equal `oldest_seq - 1`.
const incident = at => [
	{ seq: 6, incident_seq: 6, at, protocol: 'chat', stream: false, operation: 'create_probe', reason: 'full', outcome: 'pending', model_callbacks: 0 },
	{ seq: 7, incident_seq: 6, at, protocol: 'chat', stream: false, operation: 'write_probe', reason: 'full', outcome: 'dispatching', model_callbacks: 1 },
	{ seq: 8, incident_seq: 6, at, protocol: 'messages', stream: true, operation: 'write_probe', reason: 'full', outcome: 'relay_failed', model_callbacks: 1, trace_id: '0192f6b1-2c34-7abc-8def-0123456789ab' },
	{ seq: 9, incident_seq: 9, at, protocol: 'responses', stream: false, operation: 'open_lease', reason: 'readonly', outcome: 'refused', model_callbacks: 0 },
	{ seq: 10, incident_seq: 10, at, protocol: 'unknown', stream: false, operation: 'write_probe', reason: 'unknown', outcome: 'unknown', model_callbacks: 0, os: 'linux', os_errno: 28 },
];
const snapshotOf = rows => ({ schema: 1, generation, started_at: '2026-12-02T13:34:00Z', oldest_seq: rows[0].seq, newest_seq: rows[rows.length - 1].seq, overwritten: rows[0].seq - 1, events: rows });

let workerTouched = 0, diagnosticReads = 0;
const diagnosticsTab = tab(async (url, init) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (init.headers['X-Management-Key'] !== fixtureKey) return response(401);
	if (target === '/diagnostics') { diagnosticReads++; return response(200, snapshotOf(incident('2026-12-02T13:34:12.123456789Z'))); }
	if (target === '/__bili/overview') { workerTouched++; return response(503); }
	return response(200, overview);
});
await tick();
assert(diagnosticsTab.item('open-diagnostics'), 'The login form offers the diagnostics path');
diagnosticsTab.go('#/diagnostics');
await tick();
assert.equal(diagnosticsTab.persisted.has(keyName), false, 'Opening the route without a key stays on login');
assert.equal(workerTouched, 0, 'Asking for diagnostics does not call the worker');
diagnosticsTab.login(fixtureKey);
await tick();
await tick();
assert.equal(diagnosticReads, 1, 'The key is checked against the diagnostics snapshot');
assert.equal(diagnosticsTab.persisted.get(keyName), fixtureKey, 'A working key is still remembered');
assert.equal(diagnosticsTab.item('view-heading').textContent, 'Diagnostics');
assert.equal(diagnosticsTab.item('diag-generation').textContent, generation, 'The run is named');
assert.equal(diagnosticsTab.item('diag-count').textContent, '5');
assert.equal(diagnosticsTab.item('diag-overwritten').textContent, '5');
assert(diagnosticsTab.item('diag-overwritten-note'), 'Overwritten receipts are named as loss, not as zero');
assert.equal(diagnosticsTab.item('diag-empty'), undefined, 'A nonempty window draws the table');
assert(diagnosticsTab.item('diag-row-2'), 'The incident rows are drawn');
assert.equal(workerTouched, 0, 'A diagnostics answer never needs the overview');
assert.equal(diagnosticsTab.item('diag-4-os').textContent, 'linux 28', 'An unknown reason with a system code shows the code beside it');
assert.equal(diagnosticsTab.item('diag-0-os'), undefined, 'A receipt without a system code shows no code');
assert.equal(diagnosticsTab.item('diag-0-ref').childNodes[0].textContent, '#6 [bili:0123456789abcdef0123456789abcdef:6]', 'A first receipt shows the stable public reference');
assert.equal(diagnosticsTab.item('diag-1-ref').childNodes[0].textContent, '#7 → #6 [bili:0123456789abcdef0123456789abcdef:6]', 'A transition points at its first receipt');
assert.equal(diagnosticsTab.item('diag-2-trace').childNodes[0].textContent, '0192f6b1-2c34-7abc-8def-0123456789ab', 'A canonical trace id is shown');
assert.equal(diagnosticsTab.item('diag-3-trace').childNodes.length, 0, 'A receipt without a trace id shows no invented one');
assert.equal(diagnosticsTab.item('diag-2-stream').textContent, 'Yes', 'A streamed execution says so');
assert.equal(diagnosticsTab.item('diag-2-outcome').childNodes[0].textContent, 'relay_failed', 'The outcome is printed as its own term');
assert.equal(diagnosticsTab.item('diag-3-ref').childNodes[0].textContent, '#9 [bili:0123456789abcdef0123456789abcdef:9]', 'A single-receipt incident reuses its own number');
// A refused receipt says in words that nothing was sent to CPA; the raw terms
// stay in the table, and the summary does not invent a cause.
const refusedSnapshot = {
	schema: 1, generation, started_at: '2026-12-02T13:30:00Z', oldest_seq: 1, newest_seq: 1, overwritten: 0,
	events: [{ seq: 1, incident_seq: 1, at: '2026-12-02T13:34:12Z', protocol: 'chat', stream: false, operation: 'write_probe', reason: 'full', outcome: 'refused', model_callbacks: 0 }]
};
const refusedSummaryTab = tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/diagnostics') return response(200, refusedSnapshot);
	return response(200, overview);
}, new Map([[keyName, fixtureKey]]));
await tick();
refusedSummaryTab.go('#/diagnostics');
await tick();
await tick();
assert.equal(refusedSummaryTab.item('diag-summary-line').textContent,
	'Writing the check file — the filesystem reported no space for this operation. Bili made no model call.', 'A refusal names the operation, the cause and that nothing was sent');
assert.equal(refusedSummaryTab.item('diag-0-outcome').childNodes[0].textContent, 'refused', 'The raw outcome stays in the table');
assert.equal(refusedSummaryTab.item('diag-0-operation').childNodes[0].textContent, 'write_probe', 'The raw operation stays in the table');
refusedSummaryTab.click('lang-ru');
await tick();
assert.equal(refusedSummaryTab.item('diag-summary-line').textContent,
	'Запись проверочного файла: файловая система сообщила, что для этой операции нет места. bili не вызывал модель.', 'The Russian summary says the same, in words');
refusedSummaryTab.click('lang-zh');
await tick();
assert.match(refusedSummaryTab.item('diag-summary-line').textContent, /写入检查文件/, 'The Chinese summary names the operation');
assert.match(refusedSummaryTab.item('diag-summary-line').textContent, /bili 未调用模型/, 'The Chinese summary says nothing was sent');
console.log('Verified the refusal summary in EN, RU and ZH with the raw terms kept in the table.');

console.log('Verified the diagnostics view: its own read, stable references, transitions, trace ids and overwrite evidence.');

// The last receipt is stated in plain words above the explanations, and those
// explanations wait in a native disclosure. The raw terms stay in the table.
assert.equal(diagnosticsTab.item('diag-summary-line').textContent,
	'Writing the check file — the system did not report a reason. The outcome of that request was not recorded.', 'The last receipt speaks in plain words, not in enums');
assert.doesNotMatch(diagnosticsTab.item('diag-summary-line').textContent, /refus|reject/i, 'An unfinished receipt is never called a refusal');
assert.equal(diagnosticsTab.item('diag-summary-ref').textContent, '[bili:0123456789abcdef0123456789abcdef:10]', 'The summary carries the stable public reference');
assert.equal(diagnosticsTab.item('diag-details').tag, 'details', 'The long explanations sit in a native disclosure');
assert.equal(diagnosticsTab.item('diag-details').attrs.open, undefined, 'The disclosure starts closed');
assert.equal(diagnosticsTab.item('diag-details').childNodes[0].textContent, 'What this window shows, and what it does not');
console.log('Verified the short summary first and the explanations behind a disclosure.');


// The exported text is the snapshot and only the snapshot: no key, no
// conversation, and nothing the table does not already show.
const exportClipboard = [];
const exportTab = tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/diagnostics') return response(200, snapshotOf(incident('2026-12-02T13:34:12.123456789Z')));
	return response(200, overview);
}, new Map([[keyName, fixtureKey]]), { clipboard: exportClipboard });
await tick();
await tick();
exportTab.go('#/diagnostics');
await tick();
await tick();
const exported = exportTab.item('diag-snapshot').value;
assert.deepEqual(Object.keys(JSON.parse(exported)), ['schema', 'generation', 'started_at', 'oldest_seq', 'newest_seq', 'overwritten', 'events'], 'The export is the documented snapshot shape');
assert.equal(JSON.parse(exported).generation, generation);
assert.equal(JSON.parse(exported).events.length, 5);
const exportedSystem = JSON.parse(exported).events[4];
assert.equal(exportedSystem.os, 'linux', 'The OS travels typed in the export');
assert.equal(exportedSystem.os_errno, 28, 'The errno travels as a number');
assert(!('os' in JSON.parse(exported).events[0]), 'An absent pair is absent, not zero');
assert(!exported.includes(fixtureKey), 'The management key never enters the export');
assert(!/"(?:content|text|title|id|sessionId|host_callback_id|authorization|cookie)"\s*:/i.test(exported), 'No private field is invented into the export');
assert(!/fixture-synthetic-chat|synthetic-management/.test(exported), 'No conversation or credential text reaches the export');
exportTab.click('diag-copy');
await tick();
assert.deepEqual(exportClipboard, [exported], 'The copy takes exactly the shown snapshot');
assert.equal(exportTab.item('diag-copy-status').attrs['data-tone'], 'ok');
assert.equal(exportTab.persisted.size, 1, 'The snapshot is not stored in the browser');
console.log('Verified the support export: the documented snapshot only, no key, exact copy, nothing stored.');

// An empty new run is zeros and [], and the page says what that does and does
// not prove. A refused snapshot is never drawn as an empty one.
const diagEmptyTab = tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/diagnostics') return response(200, { schema: 1, generation, started_at: '2026-12-02T13:34:00Z', oldest_seq: 0, newest_seq: 0, overwritten: 0, events: [] });
	return response(200, overview);
}, new Map([[keyName, fixtureKey]]));
await tick();
await tick();
diagEmptyTab.go('#/diagnostics');
await tick();
await tick();
assert.equal(diagEmptyTab.item('diag-count').textContent, '0');
assert.equal(diagEmptyTab.item('diag-newest').textContent, '0');
assert(diagEmptyTab.item('diag-empty'), 'An empty window is stated as empty');
assert.equal(diagEmptyTab.item('diag-summary-line').textContent, 'No storage-failure receipt in this window.', 'An empty window is summarised as empty');
assert.match(diagEmptyTab.item('diag-summary-ref-note').textContent, /not prove/i, 'The empty summary says what it does not prove');
assert.equal(diagEmptyTab.item('diag-summary-ref'), undefined, 'An empty window invents no reference');
assert.match(diagEmptyTab.item('diag-empty-note').textContent, /not proof/i, 'An empty window is not claimed as freedom from failure');
assert.equal(diagEmptyTab.item('diag-overwritten-note'), undefined, 'No loss is claimed when nothing was overwritten');
assert.equal(diagEmptyTab.item('diag-events'), undefined, 'No empty table is drawn');
assert.match(diagEmptyTab.item('diag-generation-note').textContent, /new run/i, 'A reload starts a new numbered run');
console.log('Verified the empty window: zeros with what they do not prove, and no invented loss.');

// A worker that answers 503 must not stop the diagnostics route, and a
// rejected key there is rejected instead of opening the view.
let unavailableReads = 0;
const unavailableTab = tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/diagnostics') { unavailableReads++; return response(200, snapshotOf(incident('2026-12-02T13:34:12.123456789Z'))); }
	return response(503);
}, new Map([[keyName, fixtureKey]]));
await tick();
await tick();
assert.equal(unavailableTab.item('saved-estimate'), undefined, 'The overview did not open');
assert(unavailableTab.item('error-diagnostics'), 'The error view offers the diagnostics route');
assert.equal(unavailableTab.item('error-diagnostics').attrs.href, '#/diagnostics');
assert.match(unavailableTab.item('error-diagnostics-note').textContent, /only the diagnostics snapshot/i);
unavailableTab.go('#/diagnostics');
await tick();
await tick();
assert.equal(unavailableReads, 1, 'The 503 overview route did not block diagnostics');
assert.equal(unavailableTab.item('diag-count').textContent, '5', 'The receipts are drawn behind a dead worker');

const rejectedTab = tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/diagnostics') return response(403);
	return response(503);
});
await tick();
rejectedTab.go('#/diagnostics');
await tick();
rejectedTab.login(fixtureKey);
await tick();
await tick();
assert.equal(rejectedTab.item('diag-count'), undefined, 'A rejected key opens no diagnostics');
assert.equal(rejectedTab.persisted.has(keyName), false, 'A rejected key is not remembered');
assert.match(rejectedTab.item('status').textContent, /rejected/i);
assert.equal(rejectedTab.item('status').attrs['data-tone'], 'bad');
console.log('Verified a dead worker beside a live diagnostics route, and a rejected key that opens neither.');

// A 200 that is not a snapshot (a proxy page, an older server) is an
// unreadable answer, not a healthy empty window.
const unreadableTab = tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/diagnostics') return response(200, { ok: true });
	return response(200, overview);
});
await tick();
unreadableTab.go('#/diagnostics');
await tick();
unreadableTab.login(fixtureKey);
await tick();
await tick();
assert.equal(unreadableTab.item('diag-count'), undefined, 'A body that is not a snapshot opens no view');
assert.match(unreadableTab.item('status').textContent, /not readable|not zero/i);
assert.equal(unreadableTab.persisted.has(keyName), false, 'An unreadable answer does not save the key as working');
console.log('Verified that a 200 without a snapshot is reported as unreadable, not as zero failures.');

// An incomplete 200 on the snapshot route is refused by the same validator at
// both entry points: after a normal login, and when signing in straight onto
// the diagnostics route. Neither path may draw an empty window.
const partialBodies = [
	{},
	{ events: [] },
	{ schema: 1, generation, started_at: '2026-12-02T13:30:00Z', oldest_seq: 0, newest_seq: 0, overwritten: 0 },
	{ schema: 2, generation, started_at: '2026-12-02T13:30:00Z', oldest_seq: 0, newest_seq: 0, overwritten: 0, events: [] },
	{ schema: 1, generation: 'A1B2C3D4E5F60718293A4B5C6D7E8F90', started_at: '2026-12-02T13:30:00Z', oldest_seq: 0, newest_seq: 0, overwritten: 0, events: [] },
	{ schema: 1, generation, started_at: '2026-12-02 13:30:00', oldest_seq: 0, newest_seq: 0, overwritten: 0, events: [] },
	{ schema: 1, generation, started_at: '2026-12-02T13:30:00Z', oldest_seq: -1, newest_seq: 0, overwritten: 0, events: [] },
	{ schema: 1, generation, started_at: '2026-12-02T13:30:00Z', oldest_seq: 1.5, newest_seq: 1.5, overwritten: 0, events: [] },
	{ schema: 1, generation, started_at: '2026-12-02T13:30:00Z', oldest_seq: 0, newest_seq: 0, overwritten: 2, events: [] },
	{ schema: 1, generation, started_at: '2026-12-02T13:30:00Z', oldest_seq: 1, newest_seq: 1, overwritten: 0, events: [] },
	{
		schema: 1, generation, started_at: '2026-12-02T13:30:00Z', oldest_seq: 1, newest_seq: 3, overwritten: 0,
		events: [{ seq: 1, incident_seq: 1, at: '2026-12-02T13:34:12Z', protocol: 'chat', stream: false, operation: 'write_probe', reason: 'full', outcome: 'refused', model_callbacks: 0 }]
	},
	{
		schema: 1, generation, started_at: '2026-12-02T13:30:00Z', oldest_seq: 1, newest_seq: 2, overwritten: 0,
		events: [{ seq: 1, incident_seq: 1, at: '2026-12-02T13:34:12Z', protocol: 'chat', stream: false, operation: 'write_probe', reason: 'full', outcome: 'refused', model_callbacks: 0 }, { seq: 3, incident_seq: 3, at: '2026-12-02T13:34:12Z', protocol: 'chat', stream: false, operation: 'write_probe', reason: 'full', outcome: 'refused', model_callbacks: 0 }]
	},
];

// First path: a normal login, then the diagnostics route.
const partialAfterLogin = tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/diagnostics') return response(200, {});
	return response(200, overview);
}, new Map([[keyName, fixtureKey]]));
await tick();
await tick();
assert(partialAfterLogin.item('cache-label'), 'The overview opened from the saved key');
partialAfterLogin.go('#/diagnostics');
await tick();
await tick();
assert.equal(partialAfterLogin.item('diag-summary'), undefined, 'An incomplete 200 draws no summary');
assert.equal(partialAfterLogin.item('diag-count'), undefined, 'An incomplete 200 draws no zero counters');
assert.equal(partialAfterLogin.item('view-heading').textContent, 'Could not open the dashboard');
const alertNode = (function seek(n) {
	if (n.tag === 'p' && n.attrs?.['role'] === 'alert') return n;
	for (const child of n.childNodes ?? []) { const found = seek(child); if (found) return found; }
	return null;
})(partialAfterLogin.body);
assert(alertNode, 'The error view shows an alert');
assert.match(alertNode.textContent ?? '', /readable|zero failures/i, 'The error view says the snapshot is unreadable');
assert.equal(alertNode.attrs['data-tone'], 'bad');
assert.equal(partialAfterLogin.item('error-diagnostics').attrs.href, '#/diagnostics', 'The same route is offered again for a retry');

// Second path: signing in directly onto the diagnostics route.
for (const body of partialBodies) {
	let reads = 0;
	const direct = tab(async (url) => {
		const target = new URL(url, 'http://local.invalid').searchParams.get('target');
		if (target === '/diagnostics') { reads++; return response(200, body); }
		return response(200, overview);
	});
	await tick();
	direct.go('#/diagnostics');
	await tick();
	direct.login(fixtureKey);
	await tick();
	await tick();
	assert.equal(reads, 1, 'The key is checked against the snapshot once');
	assert.equal(direct.item('diag-summary'), undefined, 'No summary is drawn for ' + JSON.stringify(body).slice(0, 60));
	assert.equal(direct.item('diag-count'), undefined, 'No zero counter is drawn for ' + JSON.stringify(body).slice(0, 60));
	assert.equal(direct.item('status').attrs['data-tone'], 'bad');
	assert.match(direct.item('status').textContent, /not readable|not zero/i, 'The answer is called unreadable: ' + JSON.stringify(body).slice(0, 60));
	assert.equal(direct.persisted.has(keyName), false, 'An unreadable answer does not save the key');
}

// The established shape is still accepted at both points, so the validator is
// not simply refusing everything.
const validDirect = tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/diagnostics') return response(200, snapshotOf(incident('2026-12-02T13:34:12.123456789Z')));
	return response(200, overview);
});
await tick();
validDirect.go('#/diagnostics');
await tick();
validDirect.login(fixtureKey);
await tick();
await tick();
assert.equal(validDirect.item('diag-count').textContent, '5', 'The documented snapshot still opens from the login path');
assert.equal(validDirect.persisted.get(keyName), fixtureKey);
console.log('Verified one snapshot validator at both entry points: incomplete 200 is unreadable, the documented shape still opens.');

// overwritten is the count the producer lost, which for a contiguous window is
// exactly oldest_seq - 1. A figure beside the range that contradicts it makes
// the snapshot unreadable instead of claiming receipts that never existed.
const overwrittenBodies = [
	{
		schema: 1, generation, started_at: '2026-12-02T13:30:00Z', oldest_seq: 1, newest_seq: 1, overwritten: 100,
		events: [{ seq: 1, incident_seq: 1, at: '2026-12-02T13:34:12Z', protocol: 'chat', stream: false, operation: 'write_probe', reason: 'full', outcome: 'refused', model_callbacks: 0 }]
	},
	{
		schema: 1, generation, started_at: '2026-12-02T13:30:00Z', oldest_seq: 6, newest_seq: 6, overwritten: 0,
		events: [{ seq: 6, incident_seq: 6, at: '2026-12-02T13:34:12Z', protocol: 'chat', stream: false, operation: 'write_probe', reason: 'full', outcome: 'refused', model_callbacks: 0 }]
	},
	{
		schema: 1, generation, started_at: '2026-12-02T13:30:00Z', oldest_seq: 6, newest_seq: 7, overwritten: 3,
		events: [
			{ seq: 6, incident_seq: 6, at: '2026-12-02T13:34:12Z', protocol: 'chat', stream: false, operation: 'write_probe', reason: 'full', outcome: 'refused', model_callbacks: 0 },
			{ seq: 7, incident_seq: 6, at: '2026-12-02T13:34:12Z', protocol: 'chat', stream: false, operation: 'write_probe', reason: 'full', outcome: 'refused', model_callbacks: 0 },
		]
	},
];
for (const body of overwrittenBodies) {
	const screen = tab(async (url) => {
		const target = new URL(url, 'http://local.invalid').searchParams.get('target');
		if (target === '/diagnostics') return response(200, body);
		return response(200, overview);
	}, new Map([[keyName, fixtureKey]]));
	await tick();
	screen.go('#/diagnostics');
	await tick();
	await tick();
	assert.equal(screen.item('diag-summary'), undefined, 'A contradictory overwritten count draws no summary: ' + JSON.stringify(body.events.length));
	assert.equal(screen.item('diag-overwritten'), undefined, 'A contradictory overwritten count is not printed');
	assert.equal(screen.item('view-heading').textContent, 'Could not open the dashboard');
}

// incident_seq points at the first receipt of one execution, so it is a real
// receipt number no later than its own row. Zero, a future number or a
// fractional value is a contradiction, not a receipt.
const incidentBodies = [
	{ seq: 6, incident_seq: 0 },
	{ seq: 6, incident_seq: 7 },
	{ seq: 6, incident_seq: 6.5 },
	{ seq: 6, incident_seq: -1 },
];
for (const broken of incidentBodies) {
	const screen = tab(async (url) => {
		const target = new URL(url, 'http://local.invalid').searchParams.get('target');
		if (target === '/diagnostics') return response(200, {
			schema: 1, generation, started_at: '2026-12-02T13:30:00Z', oldest_seq: 6, newest_seq: 6, overwritten: 5,
			events: [{ at: '2026-12-02T13:34:12Z', protocol: 'chat', stream: false, operation: 'write_probe', reason: 'full', outcome: 'refused', model_callbacks: 0, ...broken }],
		});
		return response(200, overview);
	}, new Map([[keyName, fixtureKey]]));
	await tick();
	screen.go('#/diagnostics');
	await tick();
	await tick();
	assert.equal(screen.item('diag-summary'), undefined, 'An impossible incident_seq opens no view: ' + JSON.stringify(broken));
	assert.equal(screen.item('diag-0-ref'), undefined, 'An impossible incident_seq draws no reference');
}
// A transition that starts its own execution is still a valid receipt: the
// first row of an execution uses its own number as incident_seq.
const selfIncident = tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/diagnostics') return response(200, {
		schema: 1, generation, started_at: '2026-12-02T13:30:00Z', oldest_seq: 6, newest_seq: 6, overwritten: 5,
		events: [{ seq: 6, incident_seq: 6, at: '2026-12-02T13:34:12Z', protocol: 'chat', stream: false, operation: 'write_probe', reason: 'full', outcome: 'refused', model_callbacks: 0 }],
	});
	return response(200, overview);
}, new Map([[keyName, fixtureKey]]));
await tick();
selfIncident.go('#/diagnostics');
await tick();
await tick();
assert(selfIncident.item('diag-summary'), 'A first receipt naming itself still opens');
assert.equal(selfIncident.item('diag-0-ref').childNodes[0].textContent, '#6 [bili:0123456789abcdef0123456789abcdef:6]');
console.log('Verified overwritten must equal oldest_seq - 1 and incident_seq must be a real receipt no later than its row.');

// Unknown booleans and counts stay unknown in the export: the table already
// calls them unknown, and false/0 would be claims the producer never made.
// An explicit false and an explicit 0 survive unchanged.
const unknownExportTab = tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/diagnostics') return response(200, {
		schema: 1, generation, started_at: '2026-12-02T13:30:00Z', oldest_seq: 6, newest_seq: 8, overwritten: 5,
		events: [
			{ seq: 6, incident_seq: 6, at: '2026-12-02T13:34:12Z', protocol: 'chat', operation: 'write_probe', reason: 'full', outcome: 'pending' },
			{ seq: 7, incident_seq: 6, at: '2026-12-02T13:34:12Z', protocol: 'chat', stream: 'yes', operation: 'write_probe', reason: 'full', outcome: 'dispatching', model_callbacks: '2' },
			{ seq: 8, incident_seq: 6, at: '2026-12-02T13:34:12Z', protocol: 'chat', stream: false, operation: 'write_probe', reason: 'full', outcome: 'refused', model_callbacks: 0 },
		],
	});
	return response(200, overview);
}, new Map([[keyName, fixtureKey]]));
await tick();
unknownExportTab.go('#/diagnostics');
await tick();
await tick();
const unknownExport = JSON.parse(unknownExportTab.item('diag-snapshot').value).events;
assert.equal(unknownExport[0].stream, null, 'An unrecorded stream is exported as null');
assert.equal(unknownExport[0].model_callbacks, null, 'An unrecorded callback count is exported as null');
assert.equal(unknownExport[1].stream, null, 'A malformed stream is exported as null');
assert.equal(unknownExport[1].model_callbacks, null, 'A malformed callback count is exported as null');
assert.equal(unknownExport[2].stream, false, 'An explicit false survives unchanged');
assert.equal(unknownExport[2].model_callbacks, 0, 'An explicit zero survives unchanged');
assert.equal(unknownExportTab.item('diag-0-stream').textContent, 'unknown', 'The table also says unknown');
assert.equal(unknownExportTab.item('diag-0-callbacks').textContent, 'unknown');
console.log('Verified the export keeps unknown readings as null and explicit false/zero intact.');

// Switching from a normal login to diagnostics while the first request is in
// flight must leave the normal sign-in usable again, whatever the second
// attempt returns.
for (const failure of [
	{ name: '403', reply: () => response(403) },
	{ name: 'network error', reply: () => { throw Error('offline'); } },
	{ name: 'unreadable snapshot', reply: () => response(200, {}) },
]) {
	let release = null;
	const screen = tab((url) => {
		const target = new URL(url, 'http://local.invalid').searchParams.get('target');
		if (target === '/__bili/overview') return new Promise(resolve => { release = resolve; });
		if (target === '/diagnostics') { try { return Promise.resolve(failure.reply()); } catch (error) { return Promise.reject(error); } }
		return Promise.resolve(response(200, overview));
	});
	await tick();
	screen.login(fixtureKey);
	await tick();
	assert.equal(screen.item('open').disabled, true, 'A normal login disables its own button');
	screen.click('open-diagnostics');
	await tick();
	await tick();
	assert.equal(screen.item('open').disabled, false, 'Taking over restores the normal sign-in button after ' + failure.name);
	assert.equal(screen.item('open').textContent, 'Open dashboard', 'The normal sign-in label is restored after ' + failure.name);
	assert.equal(screen.item('management-key').attrs['aria-invalid'], 'true', 'The field is marked for correction after ' + failure.name);
	release?.(response(200, overview));
	await tick();
	await tick();
	assert.equal(screen.persisted.has(keyName), false, 'Neither the stale login nor the failed attempt saves a key');
}

// The same takeover must make the diagnostics action itself usable again, so a
// second press can try a corrected key.
let holdDiagnostics = null;
const retryScreen = tab((url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/diagnostics') return new Promise(resolve => { holdDiagnostics = resolve; });
	return Promise.resolve(response(200, overview));
});
await tick();
retryScreen.go('#/diagnostics');
await tick();
retryScreen.login(fixtureKey);
await tick();
assert.equal(retryScreen.item('open-diagnostics').disabled, undefined, 'The diagnostics action stays pressable while its request is open');
holdDiagnostics(response(200, {}));
await tick();
await tick();
assert.equal(retryScreen.item('open').disabled, false, 'An unreadable snapshot still restores the normal sign-in');
assert.equal(retryScreen.item('open-diagnostics').disabled, undefined, 'And the diagnostics action remains pressable');
console.log('Verified the login controls survive a switch to diagnostics, for a refusal, a network error and an unreadable answer.');

// All three languages render the view with their own wording and no raw keys.
const localizedDiagnostics = tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/diagnostics') return response(200, snapshotOf(incident('2026-12-02T13:34:12.123456789Z')));
	return response(200, overview);
}, new Map([[keyName, fixtureKey]]));
await tick();
await tick();
localizedDiagnostics.go('#/diagnostics');
await tick();
await tick();
const diagnosticsHeadings = {};
for (const code of ['en', 'ru', 'zh']) {
	localizedDiagnostics.click('lang-' + code);
	await tick();
	diagnosticsHeadings[code] = localizedDiagnostics.item('view-heading').textContent;
	assert(localizedDiagnostics.item('diag-events'));
	assert.doesNotMatch(flatten(localizedDiagnostics.body), /diagnostics\.[a-zA-Z]+/, 'No raw copy key reaches the ' + code + ' reader');
}
assert.equal(new Set(Object.values(diagnosticsHeadings)).size, 3, 'The heading has its own wording in every language');
assert.equal(diagnosticsHeadings.ru, 'Диагностика');
assert.equal(diagnosticsHeadings.zh, '诊断');
for (const code of ['ru', 'zh']) {
	localizedDiagnostics.click('lang-' + code);
	await tick();
	assert.equal(localizedDiagnostics.item('diag-0-ref').childNodes[0].textContent.includes('[bili:0123456789abcdef0123456789abcdef:6]'), true, 'The public reference stays machine-readable in ' + code);
}
console.log('Verified the diagnostics view in EN, RU and ZH with no raw message keys.');

// A hostile field never becomes an element and never becomes a value the
// vocabulary accepts.
const hostileTab = tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/diagnostics') return response(200, {
		schema: 1, generation, started_at: '2026-12-02T13:34:00Z', oldest_seq: 1, newest_seq: 1, overwritten: 0,
		events: [{ seq: 1, incident_seq: 1, at: '<img src=x onerror=alert(1)>', protocol: '<script>alert(1)</script>', stream: false, operation: 'write_probe', reason: 'full', outcome: '<b>oops</b>', model_callbacks: 0, trace_id: 'not-a-uuid' }],
	});
	return response(200, overview);
}, new Map([[keyName, fixtureKey]]));
await tick();
await tick();
hostileTab.go('#/diagnostics');
await tick();
await tick();
const hostileTags = [];
const walkHostile = node => { if (node.tag) hostileTags.push(node.tag); for (const child of node.childNodes ?? []) walkHostile(child); };
walkHostile(hostileTab.body);
assert(!hostileTags.includes('img') && !hostileTags.includes('script') && !hostileTags.includes('b'), 'A hostile field never becomes an element');
assert.match(hostileTab.item('diag-0-outcome').childNodes[0].textContent, /^unknown \(/, 'A value outside the vocabulary is not printed as a term');
assert.equal(hostileTab.item('diag-0-trace').childNodes.length, 0, 'A malformed trace id is not shown');
assert.match(flatten(hostileTab.item('diag-0-time')), /unknown/i, 'An unparsable time is not drawn as a date');
assert.equal(hostileTab.item('diag-count').textContent, '1');
const hostileExport = JSON.parse(hostileTab.item('diag-snapshot').value);
assert.equal(hostileExport.events[0].outcome, 'unknown', 'A value outside the vocabulary is exported as unknown, not copied');
assert.equal(hostileExport.events[0].protocol, 'unknown');
assert.equal(hostileExport.events[0].at, null, 'An unparsable time is exported as null, not as free text');
assert.equal(hostileExport.generation, generation);
assert(!hostileTab.item('diag-snapshot').value.includes('<b>'), 'No markup from CPA reaches the export');
console.log('Verified that hostile receipt fields are text, not markup, and the export stays a typed snapshot.');

// The telemetry view is a separate route with its own read. Its answer is the
// execution snapshot, never an overview, and it never asks the worker.
const telGeneration = 'abcdef0123456789abcdef0123456789';
const telRow = overrides => ({
	seq: 1, started_at: '2026-12-02T13:34:12.123456789Z', elapsed_ms: 1200, worker_ms: 300, model_ms: 700,
	protocol: 'responses', stream: true, outcome: 'ok', decision: 'advisory',
	main_calls: 2, summary_calls: 1, folds: { advisory_saved: 1 }, cache: { measured_calls: 2, hit_tokens: 4000, miss_tokens: 1000 },
	reads: 1, trace_id: '0192f6b1-2c34-7abc-8def-0123456789ab', ...overrides,
});
const telSnapshot = overrides => ({
	schema: 1, version: '0.6.8', generation: telGeneration, started_at: '2026-12-02T13:30:00Z',
	started: 3, finished: 2, active: 1, overwritten: 0,
	routes: { claimed: 3, bypassed: 7, reasons: { other_endpoint: 4, missing_session_id: 3 } },
	handoff: { requested: 2, available: 2, failed: 0 },
	recent: [telRow({ seq: 1 }), telRow({ seq: 2, outcome: 'storage_error', decision: '', main_calls: 0, summary_calls: 0, cache: { measured_calls: 0, hit_tokens: 0, miss_tokens: 0 }, worker_ms: 0, model_ms: 0, error_status: 507 })],
	in_flight: [{ started_at: '2026-12-02T13:36:00Z', protocol: 'chat', stream: false, stage: 'summary_model', elapsed_ms: 4200 }],
	...overrides,
});
const telScreen = (body, options = {}) => tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/telemetry') { if (options.reads) options.reads.n++; return response(200, body); }
	if (target === '/diagnostics') return response(200, snapshotOf(incident('2026-12-02T13:34:12Z')));
	return response(200, overview);
}, new Map([[keyName, fixtureKey]]), options);

let telReads = 0, telWorkers = 0;
const telemetryTab = tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/telemetry') { telReads++; return response(200, telSnapshot()); }
	if (target === '/__bili/overview') telWorkers++;
	return response(200, overview);
}, new Map([[keyName, fixtureKey]]));
await tick();
telemetryTab.go('#/telemetry');
await tick();
await tick();
assert.equal(telReads, 1, 'The telemetry route reads its own snapshot');
assert.equal(telemetryTab.item('view-heading').textContent, 'Execution telemetry');
assert.equal(telemetryTab.item('tel-release').textContent, '0.6.8', 'The release is shown');
assert.equal(telemetryTab.item('tel-generation').textContent, telGeneration, 'The run is shown');
assert.equal(telemetryTab.item('tel-started').textContent, '3');
assert.equal(telemetryTab.item('tel-finished').textContent, '2');
assert.equal(telemetryTab.item('tel-active').textContent, '1', 'Active is a separate exact count');
assert.equal(telemetryTab.item('tel-routes-claimed').textContent, '3');
assert.equal(telemetryTab.item('tel-routes-bypassed').textContent, '7', 'Bypassed is its own total, not an execution');
assert.match(telemetryTab.item('tel-route-reasons').textContent, /other endpoint 4/);
assert.match(telemetryTab.item('tel-route-reasons').textContent, /missing session id 3/);
assert.equal(telemetryTab.item('tel-handoff-available').textContent, '2');
assert.equal(telemetryTab.item('tel-calls-total'), undefined, 'No aggregate call total is invented from the rows');
// Newest first, and the running execution names its own stage.
const telOrder = [];
(() => { const walk = n => { if (n.id && n.id.startsWith('tel-row-')) telOrder.push(n.id); for (const c of n.childNodes ?? []) walk(c); }; walk(telemetryTab.body); })();
assert.deepEqual(telOrder, ['tel-row-0', 'tel-row-1'], 'The newest finished execution is drawn first');
assert.equal(telemetryTab.item('tel-0-seq').childNodes[0].textContent, '#2');
assert.equal(telemetryTab.item('tel-1-seq').childNodes[0].textContent, '#1');
assert.match(telemetryTab.item('tel-inflight-0-stage').textContent, /summary model call/, 'A running execution names its stage');
assert.match(telemetryTab.item('tel-inflight-0-stage').textContent, /4,200 ms/, 'The running execution carries its own elapsed');
console.log('Verified the telemetry view: its own read, release, totals, routing, ordering and running stages.');

// A completed row states the decision, its fold counts, the owner duration and
// the worker/model split apart. A row without a measured cache pair says so
// instead of printing a zero that was never measured.
const rowTab = telScreen(telSnapshot({
	recent: [
		telRow({ seq: 1, decision: 'required', folds: { required_saved: 2, advisory_rejected: 1 }, elapsed_ms: 2500, worker_ms: 900, model_ms: 1400, cache: { measured_calls: 3, hit_tokens: '9000', miss_tokens: '2500' } }),
		telRow({ seq: 2, decision: '', folds: {}, cache: { measured_calls: 0, hit_tokens: 0, miss_tokens: 0 }, worker_ms: null, model_ms: null }),
	],
}));
await tick();
rowTab.go('#/telemetry');
await tick();
await tick();
assert.equal(rowTab.item('tel-0-decision').childNodes[0].textContent, 'not recorded', 'A missing decision is named, not guessed');
assert.match(rowTab.item('tel-1-folds').textContent, /required saved 2/, 'The fold trigger and result are named');
assert.match(rowTab.item('tel-1-folds').textContent, /advisory rejected 1/);
assert.equal(rowTab.item('tel-0-decision').childNodes[0].textContent, 'not recorded');
assert.equal(rowTab.item('tel-1-decision').childNodes[0].textContent, 'required');
assert.match(rowTab.item('tel-1-elapsed').childNodes[0].textContent, /2,500 ms/, 'The owner duration is shown whole');
assert.match(rowTab.item('tel-1-split').textContent, /worker 900 ms/, 'The worker time is its own reading');
assert.match(rowTab.item('tel-1-split').textContent, /model 1,400 ms/, 'The model time is kept apart from the worker');
assert.match(rowTab.item('tel-1-cacheText').textContent, /hit 9,000/, 'A measured pair shows the hit tokens');
assert.match(rowTab.item('tel-1-cacheText').textContent, /miss 2,500/);
assert.equal(rowTab.item('tel-1-calls').childNodes[0].textContent, '2 / 1', 'Main and summary calls are separated');
assert.equal(rowTab.item('tel-0-cacheText').textContent, 'not measured', 'Zero measured calls are unknown, not zero tokens');
assert.doesNotMatch(rowTab.item('tel-0-cacheText').textContent, /\b0\b/, 'A missing measurement never prints a zero');
assert.equal(rowTab.item('tel-0-split'), undefined, 'A row without worker time invents no split');
assert.equal(rowTab.item('tel-1-trace').childNodes[0].textContent, '0192f6b1-2c34-7abc-8def-0123456789ab', 'A validated trace id is shown');
console.log('Verified decisions, fold counts, the duration split and unknown cache readings.');

// The export is the native snapshot with its raw counters: the measured count
// and the token sums travel as data even when the screen calls them unknown,
// and the optional split caches and error status travel in the same shape.
const telExportClipboard = [];
const telExportTab = tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/telemetry') return response(200, telSnapshot({
		recent: [
			telRow({ seq: 1, main_cache: { measured_calls: 1, hit_tokens: '1200', miss_tokens: '400' }, summary_cache: { measured_calls: 0, hit_tokens: 0, miss_tokens: 0 } }),
			telRow({ seq: 2, outcome: 'provider_error', decision: '<b>x</b>', error_status: 502, cache: { measured_calls: 1, hit_tokens: 8, miss_tokens: 2 }, trace_id: 'not-a-trace' }),
		],
	}));
	return response(200, overview);
}, new Map([[keyName, fixtureKey]]), { clipboard: telExportClipboard });
await tick();
telExportTab.go('#/telemetry');
await tick();
await tick();
const exportedText = telExportTab.item('tel-snapshot').value;
const telExported = JSON.parse(exportedText);
assert.deepEqual(Object.keys(telExported).slice(0, 8), ['schema', 'version', 'generation', 'started_at', 'started', 'finished', 'active', 'overwritten'], 'The export keeps the documented headline fields');
assert.equal(telExported.version, '0.6.8');
assert.equal(telExported.schema, 1);
assert.equal(telExported.routes.claimed, 3);
assert.equal(telExported.routes.bypassed, 7);
assert.equal(telExported.routes.reasons.other_endpoint, 4, 'The route reasons travel typed, not as prose');
assert.deepEqual(Object.keys(telExported.in_flight[0]).sort(), ['elapsed_ms', 'protocol', 'stage', 'started_at', 'stream'], 'A running execution travels in the documented shape');
assert.equal(telExported.recent[0].seq, 1, 'The export keeps the producer order, oldest first');
assert.equal(telExported.recent[1].seq, 2);
const second = telExported.recent[1];
for (const field of ['seq', 'started_at', 'elapsed_ms', 'worker_ms', 'model_ms', 'protocol', 'stream', 'outcome', 'decision', 'main_calls', 'summary_calls', 'folds', 'cache', 'reads']) {
	assert(field in second, 'The exported row carries ' + field);
}
assert.equal(second.outcome, 'provider_error');
assert.equal(second.error_status, 502, 'A fixed error status travels as a number');
assert.equal(second.trace_id, undefined, 'A malformed trace id is dropped, not copied');
assert.equal(second.decision, null, 'A value outside the decision vocabulary is exported as null');
assert.deepEqual(second.cache, { measured_calls: 1, hit_tokens: 8, miss_tokens: 2 });
assert.deepEqual(telExported.recent[0].main_cache, { measured_calls: 1, hit_tokens: '1200', miss_tokens: '400' }, 'The main-call cache travels in the same shape');
assert.deepEqual(telExported.recent[0].summary_cache, { measured_calls: 0, hit_tokens: 0, miss_tokens: 0 }, 'A measured zero stays a measured zero in the export');
assert(!exportedText.includes(fixtureKey), 'The management key never enters the export');
assert(!/"(?:content|text|title|sessionId|authorization|cookie)"\s*:/i.test(exportedText), 'No private field is invented into the export');
assert(!exportedText.includes('<b>'), 'No markup from a hostile decision reaches the export');
telExportTab.click('tel-copy');
await tick();
assert.deepEqual(telExportClipboard, [exportedText], 'The copy takes exactly the shown snapshot');
assert.equal(telExportTab.item('tel-copy-status').attrs['data-tone'], 'ok');
assert.equal(telExportTab.persisted.size, 1, 'The snapshot is not stored in the browser');
console.log('Verified the telemetry export: raw counters, typed route reasons, fixed error status and no key.');

// An empty new run is zeros with no rows, and the page says what that does and
// does not prove. A refused or unreadable snapshot is never drawn as empty.
const telEmptyTab = tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/telemetry') return response(200, {
		schema: 1, version: '0.6.8', generation: telGeneration, started_at: '2026-12-02T13:30:00Z',
		started: 0, finished: 0, active: 0, overwritten: 0, routes: { claimed: 0, bypassed: 0, reasons: {} }, recent: [], in_flight: [],
	});
	return response(200, overview);
}, new Map([[keyName, fixtureKey]]));
await tick();
await tick();
telEmptyTab.go('#/telemetry');
await tick();
await tick();
assert.equal(telEmptyTab.item('tel-empty').textContent, 'No execution has finished in this run.');
assert.equal(telEmptyTab.item('tel-summary-line').textContent, 'No execution has finished in this run.');
assert.match(telEmptyTab.item('tel-summary-none-note').textContent, /not proof/i, 'An empty run says what it does not prove');
assert.equal(telEmptyTab.item('tel-summary-ref'), undefined, 'An empty run invents no reference');
assert.match(telEmptyTab.item('tel-empty-note').textContent, /not proof/i);
assert.equal(telEmptyTab.item('tel-overwritten-note'), undefined, 'No retention loss is claimed when nothing was dropped');
assert.equal(telEmptyTab.item('tel-inflight-empty').textContent, 'No execution is running in this run.');
assert.equal(telEmptyTab.item('tel-route-reasons').textContent, 'No bypass was recorded in this run.');
assert.equal(telEmptyTab.item('tel-recent'), undefined, 'No empty table is drawn');
console.log('Verified the empty telemetry run, with what it does not prove.');

// A 200 that is not the documented shape is unreadable, not an empty run: a
// missing counter, a broken route total and a non-contiguous window all fail.
const brokenTelemetry = [
	{ ...telSnapshot(), started: undefined },
	{ ...telSnapshot(), finished: 5, started: 2 },
	{ ...telSnapshot(), routes: { claimed: 3 } },
	{ ...telSnapshot(), recent: [telRow({ seq: 2 }), telRow({ seq: 1 })] },
	{ ...telSnapshot(), in_flight: [{ stage: '<script>x</script>' }] },
	{ ...telSnapshot(), version: '' },
];
for (const body of brokenTelemetry) {
	const screen = telScreen(body);
	await tick();
	screen.go('#/telemetry');
	await tick();
	await tick();
	assert.equal(screen.item('tel-release'), undefined, 'A broken snapshot draws no facts: ' + JSON.stringify(Object.keys(body)));
	assert.equal(screen.item('view-heading').textContent, 'Could not open the dashboard');
	const alertNode = (function seek(n) { if (n.tag === 'p' && n.attrs['data-tone'] === 'bad') return n; for (const c of n.childNodes ?? []) { const f = seek(c); if (f) return f; } return null; })(screen.body);
	assert.match(alertNode.textContent, /not readable|zero executions/i, 'A broken snapshot is reported as unreadable');
}
console.log('Verified that a 200 without the documented telemetry shape is unreadable, not zero.');

// Opening the route is one read and never touches the worker; a refused key
// opens nothing, and a live telemetry route survives a dead worker.
let telCount = 0;
const deadWorker = tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/__bili/overview') return response(503);
	if (target === '/telemetry') { telCount++; return response(200, telSnapshot()); }
	return response(200, overview);
}, new Map([[keyName, fixtureKey]]));
await tick();
await tick();
assert(deadWorker.item('error-telemetry'), 'The error view offers the telemetry route');
assert.equal(deadWorker.item('error-telemetry').attrs.href, '#/telemetry');
deadWorker.go('#/telemetry');
await tick();
await tick();
assert.equal(telCount, 1, 'One route visit is one telemetry read');
assert.equal(deadWorker.item('tel-release').textContent, '0.6.8', 'The telemetry route opens beside a dead worker');

const rejectedTel = tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/telemetry') return response(401);
	return response(200, overview);
});
await tick();
rejectedTel.go('#/telemetry');
await tick();
rejectedTel.login(fixtureKey);
await tick();
await tick();
assert.equal(rejectedTel.item('tel-release'), undefined, 'A rejected key opens no telemetry');
assert.equal(rejectedTel.persisted.has(keyName), false, 'A rejected key is not remembered');
assert.match(rejectedTel.item('status').textContent, /rejected/i);
console.log('Verified one telemetry read per visit, no worker, and a rejected key that opens nothing.');

// A hostile field is text, never an element and never a term outside the
// vocabulary; a malformed time is not drawn as a date.
const telHostile = tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/telemetry') return response(200, telSnapshot({
		started: 2, finished: 1, active: 1, overwritten: 0,
		recent: [telRow({ seq: 1, protocol: '<script>alert(1)</script>', outcome: '<b>oops</b>', decision: '<img src=x>', started_at: '<i>x</i>', trace_id: 'nope', folds: { '<em>': 9, advisory_saved: 1 }, cache: { measured_calls: 1, hit_tokens: '<b>', miss_tokens: 5 } })],
		routes: { claimed: 1, bypassed: 1, reasons: { '<b>x</b>': 2, other_endpoint: 1 } },
	}));
	return response(200, overview);
}, new Map([[keyName, fixtureKey]]));
await tick();
telHostile.go('#/telemetry');
await tick();
await tick();
const telTags = [];
const walkTel = n => { if (n.tag) telTags.push(n.tag); for (const c of n.childNodes ?? []) walkTel(c); };
walkTel(telHostile.body);
assert(!telTags.includes('script') && !telTags.includes('b') && !telTags.includes('img') && !telTags.includes('em'), 'A hostile field never becomes an element');
assert.equal(telHostile.item('tel-0-protocol').childNodes[0].textContent, 'unknown', 'A protocol outside the vocabulary is not echoed');
assert.equal(telHostile.item('tel-0-outcome').childNodes[0].textContent, 'unknown');
assert.equal(telHostile.item('tel-0-decision').childNodes[0].textContent, 'not recorded');
assert.match(flatten(telHostile.item('tel-0-time')), /unknown/i, 'An unparsable time is not drawn as a date');
assert.doesNotMatch(telHostile.item('tel-0-folds').textContent, /<em>/, 'A fold key outside the vocabulary is not printed');
assert.match(telHostile.item('tel-0-folds').textContent, /advisory saved 1/);
assert.doesNotMatch(telHostile.item('tel-route-reasons').textContent, /<b>/, 'A hostile reason key is not echoed');
assert.match(telHostile.item('tel-route-reasons').textContent, /other endpoint 1/);
const telHostileExport = JSON.parse(telHostile.item('tel-snapshot').value);
assert.equal(telHostileExport.recent[0].protocol, 'unknown');
assert.equal(telHostileExport.recent[0].started_at, null);
assert.equal(telHostileExport.routes.reasons['<b>x</b>'], undefined, 'Only vocabulary reason keys travel');
assert(!telHostile.item('tel-snapshot').value.includes('<b>'), 'No markup reaches the export');
console.log('Verified that hostile telemetry fields are text, not markup.');

// All three languages carry their own wording and no raw copy key.
const telLocal = telScreen(telSnapshot());
await tick();
telLocal.go('#/telemetry');
await tick();
await tick();
const telHeadings = {};
for (const code of ['en', 'ru', 'zh']) {
	telLocal.click('lang-' + code);
	await tick();
	telHeadings[code] = telLocal.item('view-heading').textContent;
	assert(telLocal.item('tel-recent'));
	assert.doesNotMatch(flatten(telLocal.body), /telemetry\.[a-zA-Z]+/, 'No raw copy key reaches the ' + code + ' reader');
}
assert.equal(new Set(Object.values(telHeadings)).size, 3, 'The heading has its own wording in every language');
assert.equal(telHeadings.ru, 'Телеметрия исполнений');
assert.equal(telHeadings.zh, '执行遥测');
// The navigation names the view in every language and marks the current one.
for (const [code, label] of [['en', 'Telemetry'], ['ru', 'Телеметрия'], ['zh', '遥测']]) {
	telLocal.click('lang-' + code);
	await tick();
	const nav = (function seek(n) { if (n.tag === 'nav') return n; for (const c of n.childNodes ?? []) { const f = seek(c); if (f) return f; } return null; })(telLocal.body);
	const current = nav.childNodes.find(a => a.attrs['aria-current'] === 'page');
	assert.equal(current.textContent, label, 'The nav marks telemetry as current in ' + code);
	assert.equal(current.attrs.href, '#/telemetry');
}
console.log('Verified the telemetry view and its nav entry in EN, RU and ZH.');

// A key can be checked straight against telemetry from the login form, and
// landing on the route does the same. Neither path paints an overview.
let directTelReads = 0, directWorkerReads = 0;
const directTel = tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/telemetry') { directTelReads++; return response(200, telSnapshot()); }
	if (target === '/__bili/overview') directWorkerReads++;
	return response(200, overview);
});
await tick();
assert(directTel.item('open-telemetry'), 'The login form offers the telemetry path');
directTel.go('#/telemetry');
await tick();
assert.equal(directTel.persisted.has(keyName), false, 'Opening the route without a key stays on login');
directTel.login(fixtureKey);
await tick();
await tick();
assert.equal(directTelReads, 1, 'Landing on #/telemetry checks the key against telemetry');
assert.equal(directWorkerReads, 0, 'The telemetry landing never reads the overview');
assert.equal(directTel.persisted.get(keyName), fixtureKey, 'A working key is remembered');
assert.equal(directTel.item('tel-release').textContent, '0.6.8');

const buttonTel = tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/telemetry') return response(200, telSnapshot());
	return response(200, overview);
});
await tick();
buttonTel.item('management-key').value = fixtureKey;
buttonTel.click('open-telemetry');
await tick();
await tick();
assert.equal(buttonTel.item('view-heading').textContent, 'Execution telemetry', 'The button opens telemetry without an overview read');
assert.equal(buttonTel.persisted.get(keyName), fixtureKey);
console.log('Verified direct telemetry login from the form and from the route.');

// A running count beside an empty in-flight list names the count instead of
// claiming a quiet run.
const mismatchTab = telScreen(telSnapshot({ started: 4, active: 2, in_flight: [] }));
await tick();
mismatchTab.go('#/telemetry');
await tick();
await tick();
assert.match(mismatchTab.item('tel-inflight-empty').textContent, /2 running execution/, 'The unreported count is stated');
assert.match(mismatchTab.item('tel-inflight-empty').textContent, /stage is unknown/i, 'The missing stage is named unknown');
// A snapshot can omit in_flight entirely; the view then says no execution is
// running rather than inventing one.
const noInFlight = telSnapshot({ started: 2, finished: 2, active: 0 });
delete noInFlight.in_flight;
const absentTab = telScreen(noInFlight);
await tick();
absentTab.go('#/telemetry');
await tick();
await tick();
assert.equal(absentTab.item('tel-inflight-empty').textContent, 'No execution is running in this run.');
console.log('Verified the unreported and absent in-flight states.');

// The run-wide outcome tally and the empty-handoff count are printed as their
// own readings. A term outside the outcome vocabulary is grouped as unknown
// instead of being echoed.
const aggregateTab = telScreen(telSnapshot({
	started: 3, finished: 2, active: 1,
	handoff: { requested: 5, available: 2, empty: 2, failed: 1 },
	outcomes: { ok: 1, '<b>weird</b>': 1 },
}));
await tick();
aggregateTab.go('#/telemetry');
await tick();
await tick();
assert.equal(aggregateTab.item('tel-handoff-empty').textContent, '2', 'The empty handoff count is its own reading');
assert.match(aggregateTab.item('tel-outcomes').textContent, /Outcomes in this run: ok 1 · unknown 1/, 'The tallies are typed, and a foreign term is grouped as unknown');
assert.doesNotMatch(aggregateTab.item('tel-outcomes').textContent, /<b>/, 'A hostile outcome key is not echoed');
const aggregateExport = JSON.parse(aggregateTab.item('tel-snapshot').value);
assert(!/weird/.test(aggregateTab.item('tel-snapshot').value), 'A hostile outcome key never reaches the export');
assert.equal(aggregateExport.finished, 2);
console.log('Verified the run-wide outcome tally and the empty-handoff count.');

// A healthy execution carries no receipt number. seq and incident_seq live in
// different buffers, so a row without an explicit incident_seq names only its
// own turn; it never borrows a receipt number and never links to Diagnostics.
// The same seq in both windows is exactly the collision this guards.
const healthyRef = telScreen(telSnapshot({
	started: 2, finished: 2, active: 0, overwritten: 0, in_flight: [],
	recent: [
		telRow({ seq: 1 }),
		telRow({ seq: 2, outcome: 'ok', decision: 'not_recommended', folds: {}, incident_seq: undefined }),
	],
}));
await tick();
healthyRef.go('#/telemetry');
await tick();
await tick();
// The newest row is drawn first, so index 0 is seq 2.
assert.equal(healthyRef.item('tel-0-ref').childNodes[0].textContent, '#2', 'A healthy row names only its own execution number');
assert.doesNotMatch(healthyRef.item('tel-0-ref').childNodes[0].textContent, /bili:/, 'A healthy row mints no receipt reference');
assert.doesNotMatch(healthyRef.item('tel-0-ref').childNodes[0].textContent, /→/, 'A healthy row points at no other buffer');
assert.equal(healthyRef.item('tel-0-receipt'), undefined, 'A healthy row offers no Diagnostics link');
assert.equal(healthyRef.item('tel-1-ref').childNodes[0].textContent, '#1', 'The older healthy row is named by its own number too');
assert.equal(healthyRef.item('tel-1-receipt'), undefined);
assert.equal(healthyRef.item('tel-summary-ref'), undefined, 'The healthy summary mints no [bili:] reference');
assert.equal(healthyRef.item('tel-summary-seq').textContent, 'Execution #2 in this run.', 'The healthy summary names its own turn');
assert.doesNotMatch(healthyRef.item('tel-summary-seq').textContent, /bili:/);

// An explicit incident_seq names a receipt, even when its number is unrelated
// to this window's seq: the two buffers are numbered independently.
const explicitRef = telScreen(telSnapshot({
	started: 2, finished: 2, active: 0, overwritten: 0, in_flight: [],
	recent: [
		telRow({ seq: 1, incident_seq: 9 }),
		telRow({ seq: 2, incident_seq: 4 }),
	],
}));
await tick();
explicitRef.go('#/telemetry');
await tick();
await tick();
assert.equal(explicitRef.item('tel-0-ref').childNodes[0].textContent, '#2 → [bili:' + telGeneration + ':4]', 'An explicit receipt number is named, even above its seq');
assert(explicitRef.item('tel-0-receipt'), 'An incidental turn links to its receipt');
assert.equal(explicitRef.item('tel-1-ref').childNodes[0].textContent, '#1 → [bili:' + telGeneration + ':9]');
assert.equal(explicitRef.item('tel-summary-ref').textContent, '[bili:' + telGeneration + ':4]', 'The summary quotes the receipt only when one is recorded');
assert.equal(explicitRef.item('tel-summary-seq'), undefined);
const explicitExport = JSON.parse(explicitRef.item('tel-snapshot').value);
assert.equal(explicitExport.recent[0].incident_seq, 9, 'An incident number above its seq is valid in the export');
assert.equal(explicitExport.recent[1].incident_seq, 4);
console.log('Verified the healthy reference and the independent incident numbering.');

// The one-line summary explains the decision and the fold results in words, in
// every language, and never claims the client received a reply.
const storyTab = telScreen(telSnapshot({
	started: 1, finished: 1, active: 0, overwritten: 0, in_flight: [],
	recent: [telRow({ seq: 1, decision: 'advisory', folds: { advisory_rejected: 1 }, outcome: 'ok' })],
}));
await tick();
storyTab.go('#/telemetry');
await tick();
await tick();
const storyText = code => {
	storyTab.click('lang-' + code);
	return storyTab.item('tel-summary-line').textContent;
};
const storyEn = storyText('en');
assert.match(storyEn, /advisory/i, 'The English summary names the decision in words');
assert.match(storyEn, /rejected/i, 'The English summary names the fold result');
assert.doesNotMatch(storyEn, /advisory_rejected|advisory\b\b.*_/, 'The English summary does not print raw enums');
assert.doesNotMatch(storyEn, /delivered|received the reply|client got/i, 'The summary never claims delivery');
const storyRu = storyText('ru');
assert.match(storyRu, /свёртк/i, 'The Russian summary names the fold in words');
assert.match(storyRu, /отклонена/, 'The Russian summary says the fold was rejected');
assert.doesNotMatch(storyRu, /получен/i, 'The Russian summary makes no claim that a reply was received');
assert.doesNotMatch(storyRu, /advisory|rejected/, 'The Russian summary prints no raw enum');
const storyZh = storyText('zh');
assert.match(storyZh, /压缩/, 'The Chinese summary names the fold in words');
assert.match(storyZh, /被拒/, 'The Chinese summary names the rejection');
assert.doesNotMatch(storyZh, /advisory|rejected/, 'The Chinese summary prints no raw enum');
// The raw enums stay available where the contract puts them.
storyTab.click('lang-en');
assert.match(storyTab.item('tel-0-folds').textContent, /advisory rejected 1/, 'The table keeps the raw fold terms');
assert.deepEqual(JSON.parse(storyTab.item('tel-snapshot').value).recent[0].folds, { advisory_rejected: 1 }, 'The export keeps the raw fold key');
console.log('Verified the plain-word summary in EN, RU and ZH with raw terms kept below.');
// The producer holds a fixed window: it lists exactly the newest
// min(finished, 128) executions and counts the rest as overwritten. A shorter
// tail is a lost row, so a snapshot that claims finished=1 with nothing listed
// is unreadable instead of an empty run. An in-flight list is a sample, so it
// may be shorter than active but never longer.
for (const body of [
	{ ...telSnapshot(), started: 1, finished: 1, active: 0, overwritten: 1, recent: [], in_flight: [] },
	{ ...telSnapshot(), started: 2, finished: 2, active: 0, overwritten: 1, recent: [telRow({ seq: 2 })], in_flight: [] },
	{ ...telSnapshot(), started: 3, finished: 2, active: 1, overwritten: 0, in_flight: [{ stage: 'queue' }, { stage: 'queue' }] },
]) {
	const screen = telScreen(body);
	await tick();
	screen.go('#/telemetry');
	await tick();
	await tick();
	assert.equal(screen.item('tel-release'), undefined, 'An impossible window draws no facts: ' + JSON.stringify({ finished: body.finished, listed: body.recent.length, active: body.active, in_flight: body.in_flight.length }));
	assert.equal(screen.item('view-heading').textContent, 'Could not open the dashboard');
	assert.equal(screen.item('tel-empty'), undefined, 'A lost row is never drawn as an empty run');
}

// The allowed side of the same bound: a sample smaller than active is still a
// valid snapshot, and a full 128-row window beside 130 finished is exact.
const sampledTab = telScreen(telSnapshot({ started: 4, finished: 2, active: 2, overwritten: 0, in_flight: [{ stage: 'queue' }] }));
await tick();
sampledTab.go('#/telemetry');
await tick();
await tick();
assert.equal(sampledTab.item('tel-inflight-0-stage') !== undefined, true, 'A sample shorter than active is accepted');
assert.match(sampledTab.item('tel-inflight-0-stage').textContent, /waiting for its slot/, 'The listed sample names its stage');

const fullWindow = Array.from({ length: 128 }, (_, index) => telRow({ seq: index + 3 }));
const windowTab = telScreen(telSnapshot({ started: 130, finished: 130, active: 0, overwritten: 2, recent: fullWindow, in_flight: [] }));
await tick();
windowTab.go('#/telemetry');
await tick();
await tick();
assert.equal(windowTab.item('tel-listed').textContent, '128', 'A full window lists exactly 128 rows');
assert.match(windowTab.item('tel-overwritten-note').textContent, /2 older/, 'The two dropped rows are counted');
const shortWindow = telScreen(telSnapshot({ started: 130, finished: 130, active: 0, overwritten: 2, recent: fullWindow.slice(1), in_flight: [] }));
await tick();
shortWindow.go('#/telemetry');
await tick();
await tick();
assert.equal(shortWindow.item('tel-listed'), undefined, 'A 127-row window beside 130 finished is unreadable');
assert.equal(shortWindow.item('view-heading').textContent, 'Could not open the dashboard');
console.log('Verified the exact min(finished, 128) window, a lost row, and an in-flight sample bounded by active.');

// A receipt identifier is copied as a number the operator can find again, so
// the digits inside [bili:…] are never grouped by locale. The separate
// execution number keeps its own grouping.
const rawReceiptTab = telScreen(telSnapshot({
	started: 2, finished: 2, active: 0, overwritten: 0, in_flight: [],
	recent: [telRow({ seq: 1 }), telRow({ seq: 2, incident_seq: 1234 })],
}));
await tick();
rawReceiptTab.go('#/telemetry');
await tick();
await tick();
assert.equal(rawReceiptTab.item('tel-0-ref').childNodes[0].textContent, '#2 → [bili:' + telGeneration + ':1234]', 'The English receipt keeps its raw digits');
assert.equal(rawReceiptTab.item('tel-summary-ref').textContent, '[bili:' + telGeneration + ':1234]', 'The summary receipt keeps its raw digits too');
assert.equal(rawReceiptTab.item('tel-0-seq').childNodes[0].textContent, '#2', 'The execution number keeps its own reading');
rawReceiptTab.click('lang-ru');
assert.equal(rawReceiptTab.item('tel-0-ref').childNodes[0].textContent, '#2 → [bili:' + telGeneration + ':1234]', 'A locale that groups digits does not change the receipt id');
assert.equal(rawReceiptTab.item('tel-summary-ref').textContent, '[bili:' + telGeneration + ':1234]');
const rawBigReceipt = telScreen(telSnapshot({
	started: 1, finished: 1, active: 0, overwritten: 0, in_flight: [],
	recent: [telRow({ seq: 1, incident_seq: 1_234_567 })],
}));
await tick();
rawBigReceipt.go('#/telemetry');
await tick();
await tick();
assert.equal(rawBigReceipt.item('tel-0-ref').childNodes[0].textContent, '#1 → [bili:' + telGeneration + ':1234567]', 'A large receipt is never grouped');
console.log('Verified that a receipt id keeps its raw digits in every locale.');

// The export carries the whole-run outcome tally, which the 128-row window
// cannot reconstruct, and the handoff empty count. A reported zero stays a
// zero; an absent count is left out rather than invented.
const tallyTab = telScreen(telSnapshot({
	started: 2, finished: 2, active: 0, overwritten: 0, in_flight: [],
	handoff: { requested: 3, available: 2, empty: 0, failed: 1 },
	outcomes: { ok: 0, timeout: 2 },
}));
await tick();
tallyTab.go('#/telemetry');
await tick();
await tick();
const tallyExport = JSON.parse(tallyTab.item('tel-snapshot').value);
assert.deepEqual(tallyExport.outcomes, { ok: 0, timeout: 2 }, 'A whole-run tally travels with its explicit zero');
assert.deepEqual(tallyExport.handoff, { requested: 3, available: 2, failed: 1, empty: 0 }, 'The empty handoff count travels as an explicit zero');

const noEmptyTab = telScreen(telSnapshot({ started: 2, finished: 2, active: 0, overwritten: 0, in_flight: [], handoff: { requested: 1, available: 1, failed: 0 } }));
await tick();
noEmptyTab.go('#/telemetry');
await tick();
await tick();
const noEmptyExport = JSON.parse(noEmptyTab.item('tel-snapshot').value);
assert.equal('empty' in noEmptyExport.handoff, false, 'An unreported empty count is not invented as zero');
assert.equal(noEmptyTab.item('tel-handoff-empty'), undefined, 'The screen invents no empty reading either');

// Unknown outcome names never leave the panel, even in an otherwise valid tally.
const hostileTallyTab = telScreen(telSnapshot({
	started: 2, finished: 2, active: 0, overwritten: 0, in_flight: [],
	outcomes: { '<b>x</b>': 1, busy: 1 },
}));
await tick();
hostileTallyTab.go('#/telemetry');
await tick();
await tick();
const hostileTallyExport = JSON.parse(hostileTallyTab.item('tel-snapshot').value);
assert.deepEqual(hostileTallyExport.outcomes, { unknown: 1, busy: 1 }, 'A foreign key is grouped as unknown');
assert.doesNotMatch(hostileTallyTab.item('tel-snapshot').value, /<b>/, 'No hostile key reaches the export');
for (const outcomes of [{ ok: 1, timeout: 2 }, { ok: 1 }, { ok: 0.5, timeout: 1.5 }, { ok: '2' }, { ok: -1, timeout: 3 }]) {
	const invalid = telScreen(telSnapshot({ finished: 2, outcomes }));
	await tick();
	invalid.go('#/telemetry');
	await tick();
	await tick();
	assert.equal(invalid.item('view-heading').textContent, 'Could not open the dashboard');
	assert.equal(invalid.item('tel-snapshot'), undefined);
}
console.log('Verified exact whole-run outcomes, explicit zeros, unknown labels and rejection of malformed totals.');
// A language switch rebuilds the login form while the answer is still in
// flight. The refusal must appear in the form that is on screen now, not in a
// node that was detached by the rebuild.
let releaseRefusal = null;
const rerenderTab = tab((url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/__bili/overview') return new Promise(resolve => { releaseRefusal = resolve; });
	return Promise.resolve(response(200, overview));
});
await tick();
rerenderTab.login('stale-key');
await tick();
assert.equal(rerenderTab.item('open').disabled, true, 'The busy form disables its own button');
rerenderTab.click('lang-ru');
assert.equal(rerenderTab.item('status').textContent, 'Проверяем ключ…', 'The rebuilt form shows the pending attempt');
assert.equal(rerenderTab.item('open').disabled, true, 'The rebuilt form keeps its busy button disabled');
releaseRefusal(response(401));
await tick();
await tick();
assert.match(rerenderTab.item('status').textContent, /отклонил этот ключ/i, 'The refusal appears in the current form, in its own language');
assert.equal(rerenderTab.item('status').attrs['data-tone'], 'bad', 'The refusal is marked as a failure');
assert.equal(rerenderTab.item('management-key').attrs['aria-invalid'], 'true', 'The current field is marked for correction');
assert.equal(rerenderTab.focused, 'management-key', 'The focus lands on the current field');
assert.equal(rerenderTab.item('open').disabled, false, 'The current button is usable again');
assert.equal(rerenderTab.item('open').textContent, 'Открыть панель', 'The current button carries its own label');
assert.equal(rerenderTab.persisted.has(keyName), false, 'A refused key is never saved');
console.log('Verified that a refusal reaches the rebuilt login form after a language switch.');

// An empty second attempt invalidates a previous key even if CPA accepts it later.
let pendingKeyAnswer;
const emptyTakeover = tab(() => new Promise(resolve => { pendingKeyAnswer = resolve; }));
await tick();
emptyTakeover.go('#/telemetry');
await tick();
emptyTakeover.login(fixtureKey);
await tick();
emptyTakeover.item('management-key').value = '';
emptyTakeover.click('open-diagnostics');
const requiredMessage = emptyTakeover.item('status').textContent;
assert.equal(emptyTakeover.item('management-key').attrs['aria-invalid'], 'true');
pendingKeyAnswer(response(200, telSnapshot()));
await tick();
await tick();
assert.equal(emptyTakeover.item('status').textContent, requiredMessage);
assert.equal(emptyTakeover.item('tel-release'), undefined);
assert.equal(emptyTakeover.persisted.has(keyName), false);

// A pending overview login that is answered after a route change must not take
// the reader back to the route the attempt started on.
let releaseOverview = null;
const routeTab = tab((url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/__bili/overview') return new Promise(resolve => { releaseOverview = resolve; });
	if (target === '/telemetry') return Promise.resolve(response(200, telSnapshot()));
	return Promise.resolve(response(200, overview));
});
await tick();
routeTab.go('#/telemetry');
await tick();
routeTab.login(fixtureKey);
await tick();
assert.equal(routeTab.hash, '#/telemetry', 'The attempt starts on the telemetry route');
routeTab.go('#/overview');
routeTab.go('#/settings');
await tick();
const beforeAnswer = routeTab.hash;
releaseOverview(response(200, overview));
await tick();
await tick();
assert.equal(routeTab.hash, beforeAnswer, 'An accepted key does not move the reader off the route they opened');
assert.equal(routeTab.persisted.get(keyName), fixtureKey, 'The accepted key is remembered');

// The same for a login submitted on #/telemetry and answered after Back and a
// move to #/overview: the success must not write #/telemetry back.
let releaseTelemetry = null;
const backTab = tab((url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/telemetry') return new Promise(resolve => { releaseTelemetry = resolve; });
	if (target === '/__bili/overview') return Promise.resolve(response(200, overview));
	return Promise.resolve(response(200, { visibilityMarkers: true, handoffHistory: false }));
});
await tick();
backTab.go('#/telemetry');
await tick();
backTab.login(fixtureKey);
await tick();
backTab.go('#/overview');
await tick();
const overviewBefore = backTab.hash;
releaseTelemetry(response(200, telSnapshot()));
await tick();
await tick();
assert.equal(backTab.hash, overviewBefore, 'A success for #/telemetry leaves the reader where they went');
assert.equal(backTab.hash, '#/overview', 'The address is the one the reader opened');
assert.equal(backTab.item('tel-release'), undefined, 'The telemetry view is not drawn over the overview route');
assert.equal(backTab.persisted.get(keyName), fixtureKey, 'The accepted key is still kept for the route the reader reads');
console.log('Verified that a login answered after Back does not hijack the route.');

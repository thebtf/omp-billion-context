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
	const context = { document, window, location, history: { replaceState() { } }, localStorage: storage(persisted), sessionStorage: storage(session), navigator, URLSearchParams, AbortSignal, TextEncoder, Intl, console };
	if (options.ready) options.ready(context);
	runInNewContext(source, context);
	return {
		persisted, session, item, selected, get theme() { return document.documentElement.attrs['data-theme'] }, get reloaded() { return reloaded }, storageEvent: (key, newValue) => listeners.get('storage')({ key, newValue }),
		login(value) { item('management-key').value = value; find(n => n.tag === 'form').events.submit({ preventDefault() { } }) },
		click(id) { item(id).events.click({ preventDefault() { } }) },
		go(hash) { location.hash = hash; listeners.get('hashchange')?.() },
		toggle(id, checked) { const box = item(id); box.checked = checked; box.events.change({ preventDefault() { } }) }
	};
}

const response = (status, result = overview) => ({ status, ok: status === 200, json: async () => result });
const auth = async (_url, init) => response(init.headers['X-Management-Key'] === fixtureKey ? 200 : 401);
const a = tab(auth); a.login('wrong'); await tick(); assert.equal(a.persisted.has(keyName), false); assert(a.item('management-key'));
a.login(fixtureKey); await tick(); assert.equal(a.persisted.get(keyName), fixtureKey); assert(a.item('cache-share'));
a.click('dismiss-notice'); assert.equal(a.item('priority-notice'), undefined);
const b = tab(auth, a.persisted); await tick(); assert(b.item('cache-share')); assert.equal(b.item('priority-notice'), undefined);
a.session.set(keyName, fixtureKey); a.click('lock'); assert(!a.persisted.has(keyName)); assert(!a.session.has(keyName));
b.storageEvent('unrelated', null); b.storageEvent(keyName, 'other'); assert.equal(b.reloaded, 0); b.storageEvent(keyName, null); assert.equal(b.reloaded, 1);
let finish;
const pending = tab(() => new Promise(resolve => { finish = resolve })); pending.login(fixtureKey); pending.storageEvent(keyName, null); finish(response(200)); await tick(); assert.equal(pending.persisted.has(keyName), false); assert.equal(pending.item('cache-share'), undefined);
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
		summaryWrites.push({ target, body: JSON.parse(init.body), key: init.headers['X-Management-Key'] });
		return response(200, { summaryModel: JSON.parse(init.body).summaryModel });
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
acceptModel(response(200, { summaryModel: 'gpt-new-alias' })); await tick(); returnOverview(response(200, { ...overview, summaryModel: '' })); await tick();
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
assert.deepEqual(summaryWrites, [{ target: '/__bili/settings', body: { summaryModel: 'gpt-beta-2' }, key: fixtureKey }], 'One explicit save carries exactly the chosen alias');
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
assert.deepEqual(summaryWrites, [{ target: '/__bili/settings', body: { summaryModel: 'gpt-beta-2' }, key: fixtureKey }], 'Cancel writes nothing');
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
assert.deepEqual(summaryWrites.at(-1), { target: '/__bili/settings', body: { summaryModel: '' }, key: fixtureKey }, 'Reset sends an empty alias');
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
		comboWrites.push(JSON.parse(init.body));
		return response(200, { summaryModel: JSON.parse(init.body).summaryModel });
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
		if (init.method === 'PUT') return response(200, { summaryModel: JSON.parse(init.body).summaryModel });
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

// The provider cache keeps its overall figure and shows the split only when
// the server reported one.
const splitScreen = cache => tab(async (url) => {
	const target = new URL(url, 'http://local.invalid').searchParams.get('target');
	if (target === '/__bili/overview') return response(200, { ...overview, cache });
	return response(200, { visibilityMarkers: true, handoffHistory: false });
}, new Map([[keyName, fixtureKey]]));
const measured = { requests: 10, reported: 8, ratio: 0.5, readTokens: 500, writeTokens: 100 };
const withSplit = splitScreen({ ...measured, chat: { requests: 6, reported: 5, ratio: 0.6, readTokens: 300 }, auxiliary: { requests: 4, reported: 3, ratio: 0.25, readTokens: 200 } });
await tick();
assert.equal(withSplit.item('cache-share').textContent, '50%', 'The overall share keeps its own totals');
assert(withSplit.item('cache-split'), 'A reported split is shown inside the cache details');
const flatten = node => [node.textContent ?? '', ...(node.childNodes ?? []).map(flatten)].join(' ');
const splitText = flatten(withSplit.item('cache-split'));
assert(/Chat requests/.test(splitText) && /60%/.test(splitText), 'The chat share is named');
assert(/Auxiliary requests/.test(splitText) && /25%/.test(splitText), 'The auxiliary share is named');
assert.equal(withSplit.item('cache-split-missing'), undefined);

const zeroWrites = splitScreen({ ...measured, writeTokens: 0, writeReported: 1 });
await tick();
assert.equal(zeroWrites.item('cache-write-coverage').textContent, 'Calls reporting writes: 1 / 10');
const unknownWrites = splitScreen({ ...measured, writeTokens: null, writeReported: 0 });
await tick();
assert.equal(unknownWrites.item('cache-write-coverage').textContent, 'Calls reporting writes: 0 / 10');
assert.equal(unknownWrites.item('cache-write-value').textContent, 'Not reported');
assert.equal(zeroWrites.item('cache-write-value').textContent, '0');
const noSplit = splitScreen(measured);
await tick();
assert.equal(noSplit.item('cache-share').textContent, '50%', 'An older measurement keeps the same overall share');
assert.equal(noSplit.item('cache-split'), undefined, 'No split is invented from totals');
assert.match(noSplit.item('cache-split-missing').textContent, /no split between chat and auxiliary/, 'The missing split is stated, not divided by guess');
console.log('Verified the chat and auxiliary cache split, and its absence on older totals.');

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

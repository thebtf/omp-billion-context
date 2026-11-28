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
	const location = { hash: '', reload() { reloaded++ } };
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
	const context = { document, window, location, history: { replaceState() { } }, localStorage: storage(persisted), sessionStorage: storage(session), navigator, URLSearchParams, AbortSignal, Intl, console };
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

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate as tick } from 'node:timers/promises';

const html = readFileSync(new URL('../webui.html', import.meta.url), 'utf8');
const source = html.match(/<script>([\s\S]+?)<\/script>/)[1];
const keyName = 'omp-billion-context.management-key';
const fixtureKey = 'synthetic-management';
const overview = { sessions: 0, blocks: 0, tokensSaved: 0, recent: [], visibilityMarkers: true };

function tab(fetch, persisted = new Map()) {
	const listeners = new Map(); let reloaded = 0;
	const storage = data => ({ getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: k => data.delete(k) });
	const node = tag => ({
		tag, childNodes: [], attrs: {}, events: {}, dataset: {}, value: '',
		append(child) { this.childNodes.push(child) }, replaceChildren(...children) { this.childNodes = children },
		setAttribute(k, v) { this.attrs[k] = v }, removeAttribute(k) { delete this.attrs[k] },
		addEventListener(k, v) { this.events[k] = v }, focus() { document.activeElement = this }
	});
	const document = { body: node('body'), documentElement: node('html'), createElement: node, activeElement: null };
	const find = (fn, n = document.body) => { if (fn(n)) return n; for (const c of n.childNodes ?? []) { const found = find(fn, c); if (found) return found } };
	const item = id => find(n => n.id === id);
	const location = { hash: '', reload() { reloaded++ } };
	const window = { fetch, addEventListener: (k, fn) => listeners.set(k, fn) };
	const session = new Map(); runInNewContext(source, { document, window, location, history: { replaceState() { } }, localStorage: storage(persisted), sessionStorage: storage(session), navigator: { language: 'en' }, URLSearchParams, AbortSignal, Intl, console });
	return {
		persisted, session, item, get theme() { return document.documentElement.attrs['data-theme'] }, get reloaded() { return reloaded }, storageEvent: (key, newValue) => listeners.get('storage')({ key, newValue }),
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

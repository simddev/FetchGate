// Tests for the WebExtension: background.js, popup.js and content_script.js.
//
// Run from the project root (Node 18+, no external dependencies):
//     node --test tests/extension.test.mjs
//
// The real files are loaded, not copies of their functions. The browser around them is
// simulated. How it treats scripts, tabs and hosts was measured in Firefox 163 and
// LibreWolf 162; the comments below say where that behaviour is surprising.
//
// FETCHGATE_EXT points the suite at another copy of the extension folder. Use it to
// check that a test really fails when the bug it covers is put back.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const EXT = process.env.FETCHGATE_EXT ?? fileURLToPath(new URL('../extension/', import.meta.url));
const load = (file, context) => vm.runInContext(fs.readFileSync(path.join(EXT, file), 'utf8'), context);

// Lets everything that is ready to run finish, without waiting for timers.
const settle = () => new Promise(resolve => setImmediate(resolve));

// What is left of a reply after its trip to the native host: undefined does not survive.
const viaJson = value => JSON.parse(JSON.stringify(value));

class FakeEvent {
    listeners = [];
    addListener(fn) { this.listeners.push(fn); }
    fire(...args) { for (const fn of this.listeners) fn(...args); }
}

class FakeClock {
    now = 0; nextId = 0; timers = new Map();
    setTimeout = (fn, ms) => { this.timers.set(++this.nextId, { fn, at: this.now + ms }); return this.nextId; };
    clearTimeout = (id) => { this.timers.delete(id); };
    async advance(ms) {
        await settle();
        const end = this.now + ms;
        for (;;) {
            const [id, timer] = [...this.timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0] ?? [];
            if (!timer) break;
            this.timers.delete(id);
            this.now = timer.at;
            timer.fn();
            await settle();
        }
        this.now = end;
        await settle();
    }
}

// ─── background.js ───────────────────────────────────────────────────────────

// What a tab shows, and how it reacts to executeScript:
//   'ok'       runs the script
//   'loading'  runs it once the page is there; the 'document_start' probe runs at once
//   'refuses'  rejects: PDFs, raw JSON, error pages, addons.mozilla.org, and any tab
//              whose server has not answered yet
//   'pretends' resolves with [null] and runs nothing: about:support, about:addons, and
//              in Firefox a page that is replaced by another one while still loading
//   'crashed'  the same, but the tab still has its web address
//   'unloaded' rejects; the tab still has its address, and says that it is complete
class Browser {
    constructor({ tabs = [], storage = {} } = {}) {
        this.tabs = new Map(tabs.map(t => [t.id, { page: 'ok', status: t.page === 'loading' ? 'loading' : 'complete', discarded: t.page === 'unloaded', incognito: false, cookieStoreId: 'firefox-default', ...t }]));
        this.storage = { ...storage };
        this.clock = new FakeClock();
        this.badges = {}; this.notices = []; this.ports = []; this.reloaded = []; this.received = []; this.injections = 0; this.active = null;
        this.onUpdated = new FakeEvent(); this.onRemoved = new FakeEvent(); this.onCommand = new FakeEvent(); this.onMessage = new FakeEvent();
        const existing = async id => { if (!this.tabs.has(id)) throw new Error(`Invalid tab ID: ${id}`); return this.tabs.get(id); };
        this.bg = vm.createContext({
            URL, setTimeout: this.clock.setTimeout, clearTimeout: this.clock.clearTimeout,
            console: { log() {}, error() {} },
            browser: {
                runtime: { onInstalled: new FakeEvent(), onMessage: this.onMessage, getURL: p => `moz-extension://fetchgate/${p}`, connectNative: () => this.newPort() },
                storage: {
                    onChanged: new FakeEvent(),
                    local: {
                        get: async () => ({ ...this.storage }),
                        set: async items => { Object.assign(this.storage, items); },
                        remove: async keys => { for (const k of [keys].flat()) delete this.storage[k]; },
                    },
                },
                tabs: {
                    onUpdated: this.onUpdated, onRemoved: this.onRemoved, onActivated: new FakeEvent(),
                    get: async id => ({ ...await existing(id) }),
                    query: async q => [...this.tabs.values()].filter(t => !q.active || t.id === this.active).map(t => ({ ...t })),
                    reload: async id => { this.reloaded.push(id); this.clock.setTimeout(() => this.reload(id), 35); },
                    executeScript: (id, details) => this.executeScript(id, details),
                    sendMessage: (id, message) => this.sendMessage(id, message),
                },
                browserAction: {
                    setBadgeText: async ({ text, tabId }) => { await existing(tabId); this.badges[tabId] = text; },
                    setBadgeBackgroundColor: async ({ tabId }) => { await existing(tabId); },
                },
                notifications: { create: async n => { this.notices.push(`${n.title}: ${n.message}`); } },
                commands: { onCommand: this.onCommand },
                windows: { getAll: async () => [...new Set([...this.tabs.values()].map(t => t.window))].map(id => ({ id })) },
            },
        });
        load('background.js', this.bg);
    }

    async executeScript(id, details) {
        this.injections++;
        const tab = this.tabs.get(id);
        if (!tab) throw new Error(`Invalid tab ID: ${id}`);
        if (tab.page === 'unloaded') throw new Error('An unexpected error occurred');
        if (tab.page === 'refuses') throw new Error('Missing host permission for the tab');
        if (tab.page === 'pretends' || tab.page === 'crashed') return [null];
        const run = () => { if (details.file) tab.script = true; return [details.code ? true : new URL(tab.url).origin]; };
        if (tab.page === 'loading' && details.runAt !== 'document_start') {
            return new Promise((resolve, reject) => { (tab.waiting ??= []).push({ resolve: () => resolve(run()), giveUp: () => resolve([null]), reject }); });
        }
        return run();
    }

    // Only the content script can take a message.
    async sendMessage(id, message) {
        const tab = this.tabs.get(id);
        if (!tab?.script) throw new Error('Could not establish connection. Receiving end does not exist.');
        this.received.push([id, viaJson(message)]);
        if (tab.crashesAtWork) {
            // The browser reports this just as if there had been nobody to take the message.
            Object.assign(tab, { page: 'crashed', script: false, crashesAtWork: false });
            throw new Error('Could not establish connection. Receiving end does not exist.');
        }
        if (tab.fails) throw new Error(tab.fails);
        if (tab.slow) await new Promise(resolve => this.clock.setTimeout(resolve, tab.slow));
        if (tab.reports) return { error: tab.reports };
        return { status: 200, body: `tab ${id} got ${JSON.stringify(message.request)}` };
    }

    newPort() {
        const port = {
            error: null, sent: [], closed: false, onMessage: new FakeEvent(), onDisconnect: new FakeEvent(),
            postMessage(m) { this.sent.push(viaJson(m)); },
            disconnect() { this.closed = true; },   // does not fire our own onDisconnect
        };
        this.ports.push(port);
        return port;
    }

    get state() { return this.bg.getState(); }
    get port() { return this.ports.at(-1); }
    notified(title) { return this.notices.filter(n => n.startsWith(title)).length; }

    async hostStarts() { await this.clock.advance(400); }
    async hostIsReady(port = this.port) { port.onMessage.fire({ __fg_ready: true }); await settle(); }
    async hostDies(error = null) { this.port.error = error && { message: error }; this.port.onDisconnect.fire(this.port); await settle(); }

    // A caller sends something through the host.
    async request(id, req = '{"url":"/x"}', more = {}) { this.port.onMessage.fire({ __fg_id: id, ...more, req }); await settle(); }
    answer(id) { return this.ports.flatMap(p => p.sent).find(m => m.__fg_id === id); }

    async tabEvent(id, info) { this.onUpdated.fire(id, info, { ...this.tabs.get(id), waiting: undefined }); await settle(); }

    // A tab goes to a new page. First the old page is still there; then the new one takes
    // its place, which clears the badge. Its pictures may take a lot longer.
    async open(id, url, page = 'ok') {
        const tab = this.tabs.get(id);
        tab.status = 'loading';
        await this.tabEvent(id, { status: 'loading' });
        Object.assign(tab, { url, page, script: false, discarded: false });
        delete this.badges[id];
        await this.tabEvent(id, { status: 'loading', url });
    }
    async loaded(id) { this.tabs.get(id).status = 'complete'; await this.tabEvent(id, { status: 'complete' }); }
    async show(id, url, page) { await this.open(id, url, page); await this.loaded(id); }

    async reload(id) { const tab = this.tabs.get(id); await this.show(id, tab.url, tab.afterReload ?? 'ok'); }

    // A page that was still loading is there.
    async finishLoading(id) {
        const tab = this.tabs.get(id), waiting = tab.waiting ?? [];
        Object.assign(tab, { page: 'ok', waiting: [] });
        for (const w of waiting) w.resolve();
        await settle();
        await this.loaded(id);
    }

    async close(id, isWindowClosing = false) {
        const waiting = this.tabs.get(id).waiting ?? [];
        this.tabs.delete(id);
        for (const w of waiting) w.reject(new Error('An unexpected error occurred'));
        this.onRemoved.fire(id, { isWindowClosing });
        await settle();
    }

    async pressShortcut(id) { this.active = id; this.onCommand.fire('toggle-arm'); await settle(); }
}

async function start(options) { const b = new Browser(options); await settle(); return b; }

const SHOP = { id: 1, url: 'https://shop.example/list' };
const BANK = { id: 2, url: 'https://bank.example/account' };

test('arming a tab connects the host, and requests reach that tab', async () => {
    const b = await start({ tabs: [SHOP, BANK] });
    await b.bg.armByUser(1);
    assert.equal(b.state.armedTabId, 1);
    await b.hostStarts();
    assert.equal(b.badges[1], 'ON');
    assert.equal(b.notified('FetchGate Armed'), 1);
    await b.request(7);
    assert.deepEqual(b.port.sent, [{ __fg_id: 7, status: 200, body: 'tab 1 got {"url":"/x"}' }]);
});

test('a request while no tab is armed gets an error', async () => {
    const b = await start({ tabs: [SHOP] });
    await b.bg.armByUser(1);
    b.bg.disarm(1, 'test');
    await b.request(1);
    assert.deepEqual(b.port.sent, [{ __fg_id: 1, error: 'no tab is armed' }]);
});

// Restarting. Tab IDs start from 1 again, so a saved ID can belong to any other tab.

test('restart: a saved ID that now belongs to another site is not armed', async () => {
    const b = await start({ tabs: [{ ...BANK, id: 1 }], storage: { armedTabId: 1, armedSite: 'https://shop.example' } });
    assert.equal(b.state.armedTabId, null);
    assert.equal(b.ports.length, 0, 'the host must not be started');
    assert.deepEqual(b.storage, {});
    assert.equal(b.notified('FetchGate Disarmed'), 1, 'the user must be told');
});

test('restart: the same tab on the same site is armed again', async () => {
    const b = await start({ tabs: [SHOP, BANK], storage: { armedTabId: 1, armedSite: 'https://shop.example' } });
    assert.equal(b.state.armedTabId, 1);
    await b.hostStarts();
    assert.equal(b.badges[1], 'ON');
    assert.equal(b.notified('FetchGate Disarmed'), 0);
});

test('restart: an armed tab stays saved when the browser quits, but not when only its window is closed', async () => {
    const saved = { armedTabId: 1, armedSite: 'https://shop.example', armedPage: SHOP.url, armedContainer: 'firefox-default' };
    for (const [windowsLeft, storage, notices] of [[0, saved, 0], [1, {}, 1]]) {
        const b = await start({ tabs: windowsLeft ? [SHOP, { ...BANK, window: 2 }] : [SHOP] });
        await b.bg.armByUser(1);
        await b.hostStarts();
        await b.close(1, true);
        assert.equal(b.state.armedTabId, null);
        assert.equal(b.port.closed, true, 'the host is let go at once');
        assert.deepEqual(b.storage, saved, 'the browser may be gone any moment');
        await b.clock.advance(5000);
        assert.deepEqual(b.storage, storage);
        assert.equal(b.notified('FetchGate Disarmed'), notices);
    }
});

test('a tab that is armed right after the window of the old one was closed stays saved', async () => {
    const b = await start({ tabs: [SHOP, { ...BANK, window: 2 }] });
    await b.bg.armByUser(1);
    await b.close(1, true);
    await b.bg.armByUser(2);
    await b.clock.advance(5000);
    assert.deepEqual(b.storage, { armedTabId: 2, armedSite: 'https://bank.example', armedPage: BANK.url, armedContainer: 'firefox-default' });
});

test('restart: the tab is found again although it has a new ID', async () => {
    const saved = { armedTabId: 7, armedSite: 'https://shop.example', armedPage: SHOP.url, armedContainer: 'firefox-default' }, other = 'https://shop.example/other';
    for (const [tabs, expected, why] of [
        [[{ ...BANK, id: 7 }, { ...SHOP, id: 3 }], 3, 'the only tab on the site'],
        [[{ ...BANK, id: 7 }, { id: 3, url: other }], 3, 'the same, but it has moved on to another page'],
        [[{ ...SHOP, id: 3 }, { id: 4, url: other }], 3, 'two on the site: the one on the same page'],
        [[{ id: 7, url: other }, { ...SHOP, id: 4 }], 4, 'the page counts for more than the ID'],
        [[{ ...SHOP, id: 3 }, { ...SHOP, id: 7 }], 7, 'two on the same page: the ID decides'],
        [[{ ...SHOP, id: 3 }, { ...SHOP, id: 4 }], null, 'no way to tell which one it was'],
        [[{ ...SHOP, id: 3 }, { ...SHOP, id: 4 }, { id: 7, url: other }], null, 'nor does the ID of a third one help'],
        [[{ id: 3, url: other }, { id: 7, url: 'https://shop.example/cart' }], null, 'both on other pages: the ID proves nothing'],
        [[{ ...BANK, id: 7 }], null, 'not there any more'],
    ]) {
        const b = await start({ tabs, storage: { ...saved } });
        await settle();
        assert.equal(b.state.armedTabId, expected, why);
        assert.equal(b.notified('FetchGate Disarmed'), expected ? 0 : 1, why);
        assert.deepEqual(b.storage, expected ? { ...saved, armedTabId: expected, armedPage: tabs.find(t => t.id === expected).url } : {}, why);
    }
});

test('restart: the same page in another container is another account, and not armed', async () => {
    const inContainer = (id, n) => ({ ...SHOP, id, cookieStoreId: `firefox-container-${n}` });
    const saved = { armedTabId: 1, armedSite: 'https://shop.example', armedPage: SHOP.url, armedContainer: 'firefox-container-1' };
    for (const [tabs, expected, why] of [
        [[inContainer(1, 2), inContainer(3, 1)], 3, 'the container counts for more than the ID'],
        [[inContainer(1, 2)], null, 'the armed one is gone'],
        [[{ ...SHOP, id: 1 }], null, 'a normal tab is not in the container either'],
    ]) {
        const b = await start({ tabs, storage: { ...saved } });
        assert.equal(b.state.armedTabId, expected, why);
        assert.equal(b.notified('FetchGate Disarmed'), expected ? 0 : 1, why);
    }
});

test('update from 0.3.8: it saved no container, so the page and the ID decide', async () => {
    const tabs = [SHOP, { ...SHOP, id: 5, cookieStoreId: 'firefox-container-1' }];
    const b = await start({ tabs, storage: { armedTabId: 5, armedSite: 'https://shop.example', armedPage: SHOP.url } });
    assert.equal(b.state.armedTabId, 5);
    assert.equal(b.storage.armedContainer, 'firefox-container-1');
});

test('restart: the tab stays armed if its page cannot be used yet, for example without a network', async () => {
    const saved = { armedTabId: 1, armedSite: 'https://shop.example', armedPage: SHOP.url, armedContainer: 'firefox-default' };
    const b = await start({ tabs: [{ ...SHOP, page: 'refuses' }], storage: { ...saved } });
    await b.clock.advance(1000);
    assert.deepEqual([b.state.armedTabId, b.state.pageBlocked, b.badges[1]], [1, true, 'ERR']);
    assert.deepEqual(b.storage, saved);
    assert.deepEqual(b.notices, [], 'it is neither disarmed nor ready');
    await b.show(1, SHOP.url);
    await b.request(1);
    assert.deepEqual([b.state.pageBlocked, b.badges[1], b.answer(1).status], [false, 'ON', 200]);
});

test('update from 0.3.7: it saved no page, but the browser keeps running, so the ID decides', async () => {
    const tabs = [SHOP, { id: 5, url: 'https://shop.example/cart' }, BANK];
    const b = await start({ tabs, storage: { armedTabId: 5, armedSite: 'https://shop.example' } });
    assert.equal(b.state.armedTabId, 5);
    assert.equal(b.notified('FetchGate Disarmed'), 0);
});

test('restart: a tab that the browser has not loaded yet is loaded and armed', async () => {
    for (const autoArm of [{}, { autoArmUrl: 'https://shop.example', autoArmEnabled: true }]) {
        const saved = autoArm.autoArmUrl ? {} : { armedTabId: 1, armedSite: 'https://shop.example' };
        const b = await start({ tabs: [{ ...SHOP, page: 'unloaded' }, BANK], storage: { ...saved, ...autoArm } });
        await b.clock.advance(1000);
        assert.deepEqual(b.reloaded, [1]);
        assert.equal(b.state.armedTabId, 1);
        assert.equal(b.badges[1], 'ON');
        assert.equal(b.notified('FetchGate Disarmed'), 0);
    }
});

test('restart: nothing about a private window is on the disk, and the user is told', async () => {
    const b = await start({ tabs: [{ ...SHOP, incognito: true, cookieStoreId: 'firefox-private' }] });
    await b.bg.armByUser(1);
    await b.show(1, 'https://pay.example/checkout');
    assert.deepEqual(b.storage, { armedTabId: 1, armedSite: null, armedPage: null, armedContainer: null });
    // No other tab may be taken for it, not even one that has no site at all.
    const next = await start({ tabs: [{ id: 1, url: 'about:home' }, { ...SHOP, id: 2 }], storage: b.storage });
    assert.equal(next.state.armedTabId, null);
    assert.equal(next.notified('FetchGate Disarmed'), 1);
});

test('restart: an ID saved without a site (by 0.3.6) is not trusted', async () => {
    const b = await start({ tabs: [SHOP], storage: { armedTabId: 1 } });
    assert.equal(b.state.armedTabId, null);
    assert.equal(b.notified('FetchGate Disarmed'), 1);
});

test('restart: auto-arm still takes over when the saved tab is gone', async () => {
    const b = await start({
        tabs: [{ ...BANK, id: 1 }, { ...SHOP, id: 5 }],
        storage: { armedTabId: 1, armedSite: 'https://shop.example', autoArmUrl: 'https://shop.example', autoArmEnabled: true },
    });
    assert.equal(b.state.armedTabId, 5);
    assert.equal(b.notified('FetchGate Disarmed'), 0, 'nothing was lost, so nothing to report');
});

test('restart: cancelling while the restored tab is loading is final', async () => {
    const b = await start({
        tabs: [{ ...SHOP, page: 'loading' }],
        storage: { armedTabId: 1, armedSite: 'https://shop.example', autoArmUrl: 'https://shop.example', autoArmEnabled: true },
    });
    assert.equal(b.state.arming, true);
    b.bg.disarm(1, 'Arming was cancelled.', true);
    await b.finishLoading(1);
    assert.equal(b.state.armedTabId, null, 'auto-arm must not bring it back');
    assert.equal(b.notified('FetchGate Disarmed'), 1, 'one notice, for cancelling');
});

test('the saved address follows the armed tab, on its site and to other ones', async () => {
    const b = await start({ tabs: [SHOP] });
    await b.bg.armByUser(1);
    await settle();
    assert.deepEqual(b.storage, { armedTabId: 1, armedSite: 'https://shop.example', armedPage: 'https://shop.example/list', armedContainer: 'firefox-default' });
    for (const [armedSite, path, page] of [
        ['https://shop.example', '/cart'],
        ['https://shop.example', '/manual.pdf', 'refuses'],
        ['https://pay.example', '/checkout'],
    ]) {
        await b.show(1, armedSite + path, page);
        assert.deepEqual(b.storage, { armedTabId: 1, armedSite, armedPage: armedSite + path, armedContainer: 'firefox-default' });
    }
    b.bg.disarm(1, 'test');
    assert.deepEqual(b.storage, {});
});

// Requests while the page is not ready. The hosts wait 30 s for an answer.

test('a request that comes during a page load waits for the page, not for its pictures', async () => {
    const b = await start({ tabs: [SHOP] });
    await b.bg.armByUser(1);
    await b.hostStarts();
    await b.open(1, 'https://shop.example/next', 'loading');
    await b.request(1);
    await b.clock.advance(5000);
    assert.equal(b.answer(1), undefined, 'no page, no answer yet');
    const tab = b.tabs.get(1);
    tab.page = 'ok';
    for (const w of tab.waiting) w.resolve();
    await settle();
    assert.equal(tab.status, 'loading', 'the pictures are still missing');
    assert.equal(b.answer(1).status, 200);
    assert.equal(b.badges[1], 'ON');
    assert.equal(b.received.length, 1);
    assert.deepEqual(b.reloaded, []);
});

test('a request to a page that never finishes loading gets an error, and nothing goes on after that', async () => {
    const b = await start({ tabs: [SHOP] });
    await b.bg.armByUser(1);
    await b.open(1, 'https://shop.example/slow', 'refuses');
    await b.request(1);
    await b.clock.advance(19_000);
    assert.equal(b.answer(1), undefined);
    await b.clock.advance(1500);
    assert.deepEqual(b.answer(1), { __fg_id: 1, error: 'the page in the armed tab is still loading or busy' });
    // Now only the attempt that belongs to the page load itself may still be running.
    const before = b.injections;
    await b.clock.advance(10_000);
    assert.ok(b.injections - before <= 51, `${b.injections - before} attempts in 10 s`);
    await b.show(1, SHOP.url);
    await b.clock.advance(1000);
    assert.equal(b.received.length, 0, 'the caller was told that it failed, so it must not run any more');
});

for (const page of ['unloaded', 'crashed']) {
    test(`a request brings an ${page} tab back`, async () => {
        const b = await start({ tabs: [SHOP] });
        await b.bg.armByUser(1);
        await b.hostStarts();
        Object.assign(b.tabs.get(1), { page, script: false, discarded: page === 'unloaded' });
        await b.request(1);
        await b.clock.advance(1000);
        assert.deepEqual(b.reloaded, [1]);
        assert.equal(b.answer(1).status, 200);
        assert.equal(b.badges[1], 'ON');
    });
}

test('a page that crashes every time is reloaded once per request, not for ever', async () => {
    const b = await start({ tabs: [{ ...SHOP, afterReload: 'crashed' }] });
    await b.bg.armByUser(1);
    Object.assign(b.tabs.get(1), { page: 'crashed', script: false });
    await b.request(1);
    await b.clock.advance(30_000);
    assert.deepEqual(b.reloaded, [1]);
    assert.deepEqual(b.answer(1), { __fg_id: 1, error: 'the page in the armed tab has crashed' });
    await b.clock.advance(60_000);
    assert.deepEqual(b.reloaded, [1]);
});

test('a request that may have run already is not sent again', async () => {
    const b = await start({ tabs: [{ ...SHOP, fails: 'Message manager disconnected' }] });
    await b.bg.armByUser(1);
    await b.request(1);
    await b.clock.advance(30_000);
    assert.deepEqual(b.answer(1), { __fg_id: 1, error: 'Message manager disconnected' });
    assert.equal(b.received.length, 1);
});

test('a request whose page crashes while working on it is not sent again either', async () => {
    const b = await start({ tabs: [{ ...SHOP, crashesAtWork: true }] });
    await b.bg.armByUser(1);
    await b.request(1);
    await b.clock.advance(30_000);
    assert.equal(b.received.length, 1);
    assert.deepEqual(b.answer(1), { __fg_id: 1, error: 'the tab navigated away before the request finished' });
    await b.request(2);
    await b.clock.advance(1000);
    assert.deepEqual([b.reloaded, b.answer(2).status], [[1], 200], 'the next one brings the page back');
});

test('a network error means that the page was left, if the tab has started to go elsewhere', async () => {
    const network = 'NetworkError when attempting to fetch resource.', left = 'the tab navigated away before the request finished';
    for (const [reports, leaves, expected] of [[network, true, left], [network, false, network], ['boom', true, 'boom']]) {
        const b = await start({ tabs: [{ ...SHOP, slow: 50, reports }, BANK] });
        await b.bg.armByUser(1);
        await b.tabEvent(1, { status: 'loading' });   // before the request: does not count
        await b.request(1);
        await b.tabEvent(2, { status: 'loading' });   // some other tab: neither
        if (leaves) await b.tabEvent(1, { status: 'loading' });
        await b.clock.advance(50);
        assert.deepEqual(b.answer(1), { __fg_id: 1, error: expected });
    }
});

test('a request that waits for the page is answered when the tab is disarmed or closed', async () => {
    for (const end of [b => b.bg.disarm(1, 'test'), b => b.close(1)]) {
        const b = await start({ tabs: [SHOP] });
        await b.bg.armByUser(1);
        await b.open(1, 'https://shop.example/next', 'refuses');
        await b.request(1);
        await end(b);
        await b.clock.advance(200);
        assert.deepEqual(b.answer(1), { __fg_id: 1, error: 'the tab was disarmed before the request could run' });
    }
});

test('a reply goes to the host that asked, not to the one that has replaced it', async () => {
    const b = await start({ tabs: [{ ...SHOP, slow: 1000 }] });
    await b.bg.armByUser(1);
    await b.request(1);
    await b.hostDies();
    b.bg.reconnect();
    await b.clock.advance(1000);
    assert.deepEqual(b.ports.map(p => p.sent.length), [1, 0]);
});

test('replies are limited to what the host can take', async () => {
    const b = await start({ tabs: [SHOP] });
    await b.bg.armByUser(1);
    const limit = async more => { b.received.length = 0; await b.request(1, '{}', more); return b.received[0][1].maxReply; };
    assert.equal(await limit({}), 1_000_000, 'hosts up to 0.3.7 do not say it');
    assert.equal(await limit({ max_reply: 33_554_432 }), 33_554_332);
    assert.equal(await limit({ max_reply: 2_000_000 }), 1_999_900);
    assert.equal(await limit({ max_reply: 1e12 }), 33_554_332, 'the browser would need minutes for more');
});

// The badge.

test('the badge says ON only once the host has proved that it runs', async () => {
    for (const proof of [b => b.hostStarts(), b => b.request(1)]) {
        const b = await start({ tabs: [SHOP] });
        await b.bg.armByUser(1);
        assert.deepEqual([b.badges[1], b.state.host], ['…', 'starting']);
        await proof(b);
        assert.deepEqual([b.badges[1], b.state.host], ['ON', 'on']);
    }
});

test('a host that says when it is ready is taken at its word, from the first time on', async () => {
    const b = await start({ tabs: [SHOP] });
    await b.bg.armByUser(1);
    await b.clock.advance(50);
    assert.equal(b.badges[1], '…');
    await b.hostIsReady();
    assert.deepEqual([b.badges[1], b.state.host, b.notified('FetchGate Armed')], ['ON', 'on', 1], 'at once');
    assert.deepEqual(b.port.sent, [], 'this is not a request');
    await b.clock.advance(20_000);
    assert.equal(b.notified('FetchGate Armed'), 1);
    assert.equal(b.storage.hostSaysReady, true);

    // The next time it is slow. An update or a restart in between makes no difference.
    const next = await start({ tabs: [SHOP], storage: { hostSaysReady: true } });
    await next.bg.armByUser(1);
    await next.clock.advance(9000);
    assert.deepEqual([next.badges[1], next.state.host, next.notices], ['…', 'starting', []], 'nothing listens yet');
    await next.hostIsReady();
    assert.deepEqual([next.badges[1], next.notified('FetchGate Armed')], ['ON', 1]);
});

test('a host that is slow the first time is believed from the second time on', async () => {
    const b = await start({ tabs: [SHOP] });
    await b.bg.armByUser(1);
    await b.hostStarts();
    assert.equal(b.badges[1], 'ON', 'too early, but it may be a host that never says anything');
    await b.clock.advance(1000);
    await b.hostIsReady();
    assert.deepEqual([b.notified('FetchGate Armed'), b.storage.hostSaysReady], [1, true]);
    b.bg.disarm(1, 'test', true);
    await b.bg.armByUser(1);
    await b.clock.advance(1000);
    assert.equal(b.badges[1], '…');
});

test('an older host after one that says when it is ready', async () => {
    const storage = { hostSaysReady: true };
    // It waits in silence for callers.
    const silent = await start({ tabs: [SHOP], storage });
    await silent.bg.armByUser(1);
    await silent.clock.advance(10_000);
    assert.deepEqual([silent.badges[1], silent.notified('FetchGate Armed'), silent.storage.hostSaysReady], ['ON', 1, false]);
    silent.bg.disarm(1, 'test', true);
    await silent.bg.armByUser(1);
    await silent.hostStarts();
    assert.equal(silent.badges[1], 'ON', 'the next time there is no need to wait');
    // It sends a request: a script that is its own host, or a caller who was quick.
    const busy = await start({ tabs: [SHOP], storage });
    await busy.bg.armByUser(1);
    await busy.request(1);
    assert.deepEqual([busy.badges[1], busy.notified('FetchGate Armed'), busy.answer(1).status, busy.storage.hostSaysReady], ['ON', 1, 200, false]);
});

test('a host that is replaced or gone before it is ready does not count any more', async () => {
    const b = await start({ tabs: [SHOP], storage: { hostSaysReady: true } });
    await b.bg.armByUser(1);
    const old = b.port;
    b.bg.disarm(1, 'test', true);
    await b.bg.armByUser(1);
    assert.equal(b.ports.length, 2);
    await b.hostIsReady(old);
    assert.deepEqual([b.badges[1], b.state.host], ['…', 'starting']);
    await b.hostDies();
    await b.clock.advance(20_000);
    assert.deepEqual([b.badges[1], b.notified('FetchGate - Host Quit'), b.notified('FetchGate Armed')], ['ERR', 1, 0]);
});

test('a page load does not turn the badge green while the host is gone', async () => {
    const b = await start({ tabs: [SHOP] });
    await b.bg.armByUser(1);
    await b.clock.advance(400);
    await b.hostDies();
    assert.equal(b.badges[1], 'ERR');
    await b.show(1, 'https://shop.example/next');
    assert.equal(b.badges[1], 'ERR');
    b.bg.reconnect();
    await settle();
    assert.equal(b.badges[1], '…');
    await b.hostStarts();
    assert.equal(b.badges[1], 'ON');
    await b.show(1, 'https://shop.example/last');
    assert.equal(b.badges[1], 'ON');
});

// Arming a page that is still loading can take a while. The user may move on meanwhile.

test('switching away from a tab that is still loading leaves only the new one armed', async () => {
    const b = await start({ tabs: [{ ...SHOP, page: 'loading' }, BANK] });
    b.bg.armByUser(1);
    await settle();
    await b.bg.armByUser(2);
    await b.finishLoading(1);
    await b.hostStarts();
    assert.equal(b.state.armedTabId, 2);
    assert.equal(b.badges[2], 'ON');
    assert.notEqual(b.badges[1], 'ON');
    assert.deepEqual(b.storage, { armedTabId: 2, armedSite: 'https://bank.example', armedPage: BANK.url, armedContainer: 'firefox-default' });
    assert.equal(b.notified('FetchGate Armed'), 1);
});

test('closing that abandoned tab does not disarm the new one', async () => {
    const b = await start({ tabs: [{ ...SHOP, page: 'loading' }, BANK] });
    b.bg.armByUser(1);
    await settle();
    await b.bg.armByUser(2);
    await b.close(1);
    await b.clock.advance(400);
    assert.equal(b.state.armedTabId, 2);
    assert.equal(b.badges[2], 'ON');
});

test('disarming a tab that is still loading keeps it disarmed', async () => {
    const b = await start({ tabs: [{ ...SHOP, page: 'loading' }] });
    b.bg.armByUser(1);
    await settle();
    assert.equal(b.state.arming, true);
    b.bg.reconnect();
    assert.equal(b.ports.length, 0, 'no host before the page is ready');
    b.bg.disarm(1, 'test', true);
    await b.finishLoading(1);
    assert.equal(b.state.armedTabId, null);
    assert.equal(b.state.arming, false);
    assert.equal(b.ports.length, 0);
    assert.notEqual(b.badges[1], 'ON');
});

test('pressing the shortcut twice on a loading tab arms it once', async () => {
    const b = await start({ tabs: [{ ...SHOP, page: 'loading' }] });
    await b.pressShortcut(1);
    await b.pressShortcut(1);
    await b.finishLoading(1);
    await b.clock.advance(400);
    assert.equal(b.state.armedTabId, 1);
    assert.equal(b.ports.length, 1);
    assert.equal(b.notified('FetchGate Armed'), 1);
});

test('a page that is replaced while loading is armed once the new page is there', async () => {
    const b = await start({ tabs: [{ ...SHOP, page: 'loading' }] });
    const armed = b.bg.armByUser(1);
    await settle();
    for (const w of b.tabs.get(1).waiting) w.giveUp();
    await settle();
    assert.equal(b.state.arming, true, 'must not give up yet');
    await b.show(1, 'https://shop.example/after-login');
    await b.clock.advance(200);
    await armed;
    await b.hostStarts();
    assert.equal(b.state.armedTabId, 1);
    assert.equal(b.badges[1], 'ON');
    assert.equal(b.notified('FetchGate - Cannot Arm'), 0);
});

test('a tab whose server has not answered yet is armed once the page is there', async () => {
    const b = await start({ tabs: [{ id: 1, url: 'about:blank', page: 'refuses', status: 'loading' }] });
    const armed = b.bg.armByUser(1);
    await b.clock.advance(1000);
    assert.equal(b.state.arming, true);
    await b.show(1, SHOP.url);
    await b.clock.advance(200);
    await armed;
    await b.hostStarts();
    assert.equal(b.state.armedTabId, 1);
    assert.equal(b.badges[1], 'ON');
});

// Pages that cannot be armed.

for (const page of ['refuses', 'pretends']) {
    test(`a page that ${page} to run scripts is not armed, and the user is told`, async () => {
        const b = await start({ tabs: [{ id: 1, url: page === 'refuses' ? 'https://docs.example/a.pdf' : 'about:support', page }] });
        b.bg.armByUser(1);
        await b.clock.advance(1000);
        assert.equal(b.state.armedTabId, null);
        assert.equal(b.ports.length, 0);
        assert.equal(b.notified('FetchGate - Cannot Arm This Tab'), 1);
    });

    test(`picking a page that ${page} to run scripts keeps the armed tab`, async () => {
        const b = await start({ tabs: [SHOP, { id: 2, url: page === 'refuses' ? 'https://docs.example/a.pdf' : 'about:support', page }] });
        await b.bg.armByUser(1);
        await b.hostStarts();
        await b.pressShortcut(2);
        assert.equal(b.state.armedTabId, 1);
        assert.equal(b.badges[1], 'ON');
        assert.equal(b.notified('FetchGate - Cannot Arm This Tab'), 1);
        assert.equal(b.notified('FetchGate Disarmed'), 0);
    });
}

test('auto-arm stays quiet about a page it cannot arm', async () => {
    const b = await start({ tabs: [{ ...SHOP }], storage: { autoArmUrl: 'https://shop.example', autoArmEnabled: true } });
    b.bg.disarm(1, null);
    await b.show(1, 'https://shop.example/manual.pdf', 'refuses');
    await b.clock.advance(1000);
    assert.equal(b.state.armedTabId, null);
    assert.equal(b.notified('FetchGate - Cannot Arm'), 0);
});

test('on a page that cannot be used the tab stays armed, and everybody is told', async () => {
    const b = await start({ tabs: [SHOP] });
    await b.bg.armByUser(1);
    await b.hostStarts();
    for (const url of ['https://shop.example/manual.pdf', 'https://down.example/', 'about:blank']) {
        await b.show(1, url, 'refuses');
        await b.clock.advance(200);
        assert.deepEqual([b.state.armedTabId, b.state.pageBlocked, b.badges[1]], [1, true, 'ERR'], url);
        await b.request(url);
        await b.clock.advance(200);
        assert.deepEqual(b.answer(url), { __fg_id: url, error: 'the browser does not let extensions work on the page in the armed tab' });
        await b.show(1, SHOP.url);
        assert.deepEqual([b.state.pageBlocked, b.badges[1]], [false, 'ON'], 'back on a normal page');
    }
    assert.deepEqual(b.reloaded, []);
    assert.equal(b.notified('FetchGate Disarmed'), 0);
});

test('the armed tab is disarmed when it goes to one of the browser\'s own pages', async () => {
    const b = await start({ tabs: [SHOP] });
    await b.bg.armByUser(1);
    await b.hostStarts();
    await b.show(1, 'about:support', 'pretends');
    await b.clock.advance(200);
    assert.equal(b.state.armedTabId, null);
    assert.ok(!b.badges[1]);
    assert.equal(b.notified('FetchGate Disarmed'), 1);
});

test('a tab that crashes in the background stays armed', async () => {
    const b = await start({ tabs: [SHOP] });
    await b.bg.armByUser(1);
    await b.hostStarts();
    // For a moment the tab claims to be on about:blank.
    await b.show(1, 'about:blank', 'pretends');
    await b.show(1, SHOP.url, 'crashed');
    await b.clock.advance(1000);
    assert.deepEqual([b.state.armedTabId, b.state.pageBlocked, b.badges[1]], [1, false, 'ON']);
    assert.deepEqual(b.reloaded, [], 'only a request may reload it: the page could crash again');
    await b.request(1);
    await b.clock.advance(1000);
    assert.equal(b.answer(1).status, 200);
});

test('what is found out about a page does not count for the next one', async () => {
    const b = await start({ tabs: [SHOP] });
    await b.bg.armByUser(1);
    await b.hostStarts();
    await b.show(1, 'https://shop.example/manual.pdf', 'refuses');
    // The verdict on the PDF is due after 200 ms, just when the next page is there.
    const get = b.bg.browser.tabs.get;
    await b.clock.advance(199);
    b.bg.browser.tabs.get = async id => { const tab = await get(id); await new Promise(resolve => b.clock.setTimeout(resolve, 50)); return tab; };
    await b.clock.advance(60);
    b.bg.browser.tabs.get = get;
    await b.show(1, SHOP.url);
    for (let i = 0; i < 20; i++) {
        await b.clock.advance(20);
        assert.deepEqual([b.state.pageBlocked, b.badges[1]], [false, 'ON']);
    }
});

// Why the host is not running. Firefox only reports an error if it could not start it.

test('a host that is not installed and a host that quits get different messages', async () => {
    for (const [error, title] of [['No such native application fetchgate', 'FetchGate - Host Not Found'], [null, 'FetchGate - Host Quit']]) {
        const b = await start({ tabs: [SHOP] });
        await b.bg.armByUser(1);
        await b.clock.advance(300);
        await b.hostDies(error);
        await b.clock.advance(400);
        assert.deepEqual(b.notices.map(n => n.split(':')[0]), [title]);
        if (error) assert.ok(b.notices[0].includes(`(${error})`), 'the browser knows best what is wrong');
        assert.equal(b.badges[1], 'ERR');
    }
});

test('auto-arm treats www. as the same site, and nothing else', async () => {
    const b = await start();
    const matches = (setting, url) => { b.bg.browser.storage.onChanged.fire({ autoArmUrl: { newValue: setting } }); return b.bg.matchesAutoArm(url); };
    assert.equal(matches('https://example.com', 'https://www.example.com/a'), true);
    assert.equal(matches('https://www.example.com/start', 'https://example.com/'), true);
    assert.equal(matches('https://example.com', 'https://example.com/a'), true);
    for (const other of ['http://example.com/', 'https://shop.example.com/', 'https://example.com:8443/', 'https://wwwexample.com/', 'https://example.com.evil.test/', 'about:blank', 'file:///tmp/x.html']) {
        assert.equal(matches('https://example.com', other), false, other);
    }
    assert.equal(matches('file:///tmp/x.html', 'file:///tmp/x.html'), false);
    assert.equal(matches(null, 'https://example.com/'), false);
});

// ─── popup.js ────────────────────────────────────────────────────────────────

class FakeElement {
    children = []; listeners = {}; className = '';
    constructor(tag) { this.tag = tag; }
    append(...nodes) { this.children.push(...nodes); }
    appendChild(node) { this.append(node); }
    get textContent() { return this.children.map(c => typeof c === 'string' ? c : c.tag === 'br' ? '\n' : c.textContent).join(''); }
    set textContent(text) { this.children = text ? [text] : []; }
    set innerHTML(html) { throw new Error('text from a web page could end up in here: use textContent'); }
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
    focus() { this.focused = true; }
    select() { this.selected = true; }
    find(className) { return this.children.flatMap(c => typeof c === 'string' ? [] : c.className === className ? [c] : c.find(className)); }
}

// Opens the popup of a window whose current tab is ownTab.
async function openPopup(state, ownTab, armedTab = {}) {
    const elements = {}, calls = [], ticks = [];
    const shown = { armedTabId: null, arming: false, pageBlocked: false, host: 'off', lastDisarmReason: null, lastDisarmedTabId: null, ...state };
    const popup = vm.createContext({
        URL, setTimeout() {}, clearTimeout() {}, setInterval(fn) { ticks.push(fn); }, close() { calls.push(['close']); },
        document: { getElementById: id => elements[id] ??= new FakeElement('div'), createElement: tag => new FakeElement(tag), addEventListener() {}, removeEventListener() {} },
        browser: {
            runtime: {
                getURL: p => p,
                getBackgroundPage: async () => null,   // so it is in a private window
                sendMessage: async ({ call, args }) => { if (call === 'getState') return { ...shown }; await settle(); calls.push([call, ...args]); },
            },
            tabs: {
                query: async q => { assert.deepEqual(viaJson(q), { active: true, currentWindow: true }); return [ownTab]; },
                get: async id => ({ id, url: `https://tab${id}.example/`, ...armedTab }),
                create: async ({ url }) => { calls.push(['open', url]); },
            },
            commands: { getAll: async () => [] },
            storage: { local: { get: async () => ({}), set: async saved => { calls.push(['save', viaJson(saved)]); } } },
        },
    });
    popup.window = popup;
    load('popup.js', popup);
    await settle();
    const $ = id => elements[id];
    return {
        popup, calls, shown, $, tick: async () => { for (const fn of ticks) fn(); await settle(); },
        press: async () => { await $('action-btn').onclick(); },
        get look() { return [$('dot').className, $('status-label').textContent, $('status-detail').textContent, $('action-btn').textContent]; },
    };
}

test('the popup shows what is going on, and its button does the right thing', async () => {
    const setup = 'Press ? for setup instructions.', disarm = ['disarm', 3, 'Tab has been disarmed.', true];
    for (const [state, look, call] of [
        [{}, ['dot-disarmed', 'Disarmed', 'No tab is currently armed.', 'Arm this tab'], ['armByUser', 3]],
        [{ lastDisarmedTabId: 3, lastDisarmReason: 'Why.' }, ['dot-disarmed', 'Disarmed', 'Why.', 'Arm this tab'], ['armByUser', 3]],
        [{ lastDisarmedTabId: 5, lastDisarmReason: 'Why.' }, ['dot-disarmed', 'Disarmed', 'No tab is currently armed.', 'Arm this tab'], ['armByUser', 3]],
        [{ armedTabId: 3, arming: true }, ['dot-disarmed', 'Arming…', 'tab3.example\nWaiting for the page to load.', 'Cancel'], ['disarm', 3, 'Arming was cancelled.', true]],
        [{ armedTabId: 3, host: 'starting' }, ['dot-disarmed', 'Armed', 'tab3.example\nHost: starting… ?', 'Disarm'], disarm],
        [{ armedTabId: 3, host: 'on' }, ['dot-armed', 'Armed', 'tab3.example\nHost: connected ?', 'Disarm'], disarm],
        [{ armedTabId: 3, host: 'on', pageBlocked: true }, ['dot-error', 'Armed', 'tab3.example\nFetchGate cannot work on this page.\nRequests fail until the tab leaves it.', 'Disarm'], disarm],
        [{ armedTabId: 3 }, ['dot-error', 'Armed - host disconnected', `tab3.example\nHost: not running ?\n${setup}`, 'Reconnect'], ['reconnect']],
        [{ armedTabId: 5, arming: true }, ['dot-disarmed', 'Arming… (other tab)', 'tab5.example\nWaiting for the page to load.', 'Arm this tab instead'], ['armByUser', 3]],
        [{ armedTabId: 5, host: 'on' }, ['dot-armed', 'Armed (other tab)', 'tab5.example\nHost: connected ?', 'Arm this tab instead'], ['armByUser', 3]],
        [{ armedTabId: 5 }, ['dot-error', 'Armed (other tab)', `tab5.example\nHost: not running ?\n${setup}`, 'Arm this tab instead'], ['armByUser', 3]],
    ]) {
        const p = await openPopup(state, { id: 3 });
        assert.deepEqual(p.look, look);
        await p.press();
        assert.deepEqual(p.calls, [call, ['close']], 'and only then it closes');
    }
});

test('the popup follows changes, and leaves everything alone while there are none', async () => {
    const p = await openPopup({ armedTabId: 3, host: 'starting' }, { id: 3 });
    const help = p.$('status-detail').find('host-help')[0];
    await p.tick();
    assert.equal(p.$('status-detail').find('host-help')[0], help, 'a new button would lose the keyboard focus');
    p.shown.host = 'on';
    await p.tick();
    assert.equal(p.look[2], 'tab3.example\nHost: connected ?');
    p.$('status-detail').find('host-help')[0].listeners.click[0]();
    assert.deepEqual(p.calls, [['open', 'help.html']]);
});

test('the title of a web page is shown as text', async () => {
    const title = '<img src=x onerror=alert(1)>';
    const p = await openPopup({ armedTabId: 3, host: 'on' }, { id: 3 }, { url: 'data:text/html,x', title });
    assert.equal(p.look[2], `${title}\nHost: connected ?`);
});

test('auto-arm: the popup suggests the site its tab is on, and saves what is confirmed', async () => {
    for (const [url, suggested, typed, saved] of [
        ['https://shop.example:8443/list?x=1#y', 'https://shop.example:8443', undefined, 'https://shop.example:8443'],
        ['http://shop.example/', 'http://shop.example', 'bank.example/start', 'https://bank.example/start'],
        ['about:addons', '', 'http://bank.example', 'http://bank.example'],
        [undefined, '', 'bank.example', 'https://bank.example'],
    ]) {
        const p = await openPopup({}, { id: 3, url });
        p.$('autoarm-right').find('aa-btn')[0].listeners.click[0]();
        const [input] = p.$('autoarm-under').children;
        assert.deepEqual([input.value, input.focused, input.selected ?? false], [suggested, true, suggested !== '']);
        input.value = typed ?? input.value;
        input.listeners.keydown[0]({ key: 'Enter', preventDefault() {} });
        await settle();
        assert.deepEqual(p.calls, [['save', { autoArmUrl: saved, autoArmEnabled: true }]]);
    }
});

test('background.js takes orders from the popup, but not from web pages', async () => {
    const b = await start({ tabs: [SHOP, BANK] });
    const [listener] = b.onMessage.listeners;
    // JS mode runs in the content script, which can send messages as well.
    assert.equal(listener({ call: 'armByUser', args: [2] }, { url: SHOP.url }), undefined);
    // And it can load the popup's page into a frame, and use the functions that page has.
    const popup = { url: 'moz-extension://fetchgate/popup.html' };
    assert.equal(listener({ call: 'armByUser', args: [2] }, { ...popup, tab: { id: 1 }, frameId: 7 }), undefined);
    await settle();
    assert.equal(b.state.armedTabId, null);
    await listener({ call: 'armByUser', args: [2] }, popup);
    assert.equal((await listener({ call: 'getState', args: [] }, popup)).armedTabId, 2);
});

test('no page of FetchGate can be shown in a frame', () => {
    // From there the code of callers could change the settings. Only the browser can prevent it.
    const { content_security_policy: policy } = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
    assert.deepEqual(policy.split('; '), ["script-src 'self'", "object-src 'none'", "frame-ancestors 'none'"]);
});

test('the shortcut recorder understands every keyboard layout', async () => {
    const { popup } = await openPopup({}, { id: 3 });
    const press = (key, code, mods = '') => popup.eventToShortcut({ key, code, ctrlKey: /C/.test(mods), altKey: /A/.test(mods), shiftKey: /S/.test(mods) });
    for (const [key, code, mods, expected] of [
        ['b', 'KeyB', 'CA', 'Ctrl+Alt+B'],
        ['B', 'KeyB', 'CS', 'Ctrl+Shift+B'],
        ['!', 'Digit1', 'CS', 'Ctrl+Shift+1'],
        ['ě', 'Digit2', 'CA', 'Ctrl+Alt+2'],          // Czech
        ['и', 'KeyB', 'CA', 'Ctrl+Alt+B'],            // Russian
        ['y', 'KeyZ', 'CA', 'Ctrl+Alt+Y'],            // German: the letter on the key counts
        ['<', 'Comma', 'CS', 'Ctrl+Shift+Comma'],
        ['.', 'Period', 'A', 'Alt+Period'],
        ['F9', 'F9', '', 'F9'],
        ['ArrowUp', 'ArrowUp', 'CA', 'Ctrl+Alt+Up'],
        ['b', 'KeyB', 'S', null],                     // needs Ctrl or Alt
        ['Shift', 'ShiftLeft', 'S', null],
        ['ů', 'Semicolon', 'CA', null],               // the browser has no name for this one
    ]) assert.equal(press(key, code, mods), expected, `${mods} ${key}`);
});

// ─── content_script.js ───────────────────────────────────────────────────────

// A page with the content script in it. There are two kinds of fetch(): ours, which may
// read everything, and the one of the page.
function openPage({ fetch: ours, pageFetch = () => assert.fail('not through the page'), origin = 'https://shop.example', ...globals } = {}) {
    const onMessage = new FakeEvent(), listeners = {};
    const page = vm.createContext({
        URL, TextEncoder, TextDecoder, Request, Response, Headers, setTimeout, origin,
        fetch: ours, content: { fetch: pageFetch },
        performance,
        location: { origin: 'https://shop.example', href: 'https://shop.example/list' },
        browser: { runtime: { onMessage } }, chrome: { runtime: { onMessage } },
        addEventListener: (type, fn) => { (listeners[type] ??= new Set()).add(fn); },
        removeEventListener: (type, fn) => { listeners[type].delete(fn); },
        ...globals,
    });
    page.window = page;
    const inject = () => load('content_script.js', page);
    return {
        run: code => vm.runInContext(code, page), inject, onMessage, origin: inject(), listeners,
        fire: (type, event) => { for (const fn of [...listeners[type] ?? []]) fn({ isTrusted: true, ...event }); },
        leave(isTrusted = true) { this.fire('pagehide', { isTrusted }); },
        // Every answer given to one request. There must be exactly one.
        request(request, maxReply = 1_000_000) { const answers = []; onMessage.fire({ request, maxReply }, {}, r => answers.push(viaJson(r))); return answers; },
        async ask(request) {
            const answers = this.request(request);
            for (let i = 0; i < 100 && answers.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 5));
            await settle();
            assert.equal(answers.length, 1, `${answers.length} answers to ${JSON.stringify(request)}`);
            return answers[0];
        },
    };
}

test('the content script reports where it runs, and installs itself only once', () => {
    const page = openPage();
    assert.equal(page.origin, 'https://shop.example');
    assert.equal(page.inject(), 'https://shop.example');
    assert.equal(page.onMessage.listeners.length, 1);
});

test('the code of callers cannot reach the functions of the extension', async () => {
    const page = openPage();
    const answers = page.request({ js: 'return [typeof browser, typeof chrome, typeof globalThis.browser, typeof globalThis.chrome]' });
    await settle();
    assert.deepEqual(answers, [{ result: JSON.stringify(Array(4).fill('undefined')) }]);
});

test('JS mode returns every kind of result', async () => {
    const page = openPage();
    for (const [js, expected] of [
        ['return "text"', { result: 'text' }],
        ['return {a: [1, null]}', { result: '{"a":[1,null]}' }],
        ['return 0', { result: '0' }],
        ['1 + 1', { result: '' }],
        ['return function () {}', { error: 'result could not be serialized: it is a function' }],
        ['return Symbol("x")', { error: 'result could not be serialized: it is a symbol' }],
        ['const a = {}; a.a = a; return a', { error: /^result could not be serialized: .*circular/i }],
    ]) {
        const answer = await page.ask({ js });
        if (expected.error instanceof RegExp) assert.match(answer.error, expected.error); else assert.deepEqual(answer, expected, js);
    }
});

test('JS mode says so if JSON would make nothing of the result', async () => {
    // Elements have all their properties on the prototype, so JSON makes {} of them.
    class HTMLLIElement { get nodeType() { return 1; } get textContent() { return 'x'; } get [Symbol.toStringTag]() { return 'HTMLLIElement'; } }
    class NodeList { constructor(n) { for (let i = 0; i < n; i++) this[i] = new HTMLLIElement(); } get [Symbol.toStringTag]() { return 'NodeList'; } }
    const page = openPage({ fetch: async () => new Response('{}'), li: new HTMLLIElement(), list: new NodeList(2), none: new NodeList(0), FormData, URLSearchParams, Blob });
    for (const [js, lost] of [
        ['return li', 'HTMLLIElement'], ['return [li, li]', 'HTMLLIElement'], ['return list', 'NodeList'], ['return none', 'NodeList'],
        ['return new Map([[1, 2]])', 'Map'], ['return new Set([1])', 'Set'], ['return new Error("x")', 'Error'], ['return await fetch("/x")', 'Response'],
        ['const r = await fetch("/x"); return {data: r.json()}', 'Promise'], ['return [[], {a: {b: new ArrayBuffer(2)}}]', 'ArrayBuffer'],
        ['return new Headers()', 'Headers'], ['return new FormData()', 'FormData'], ['return new URLSearchParams("a=1")', 'URLSearchParams'], ['return new Blob(["x"])', 'Blob'],
    ]) assert.deepEqual(await page.ask({ js }), { error: `result could not be serialized: JSON has no form for ${lost}` }, js);
    // Empty is not wrong. And a result with something in it is worth more than an error.
    for (const [js, result] of [
        ['return {}', '{}'], ['return []', '[]'], ['return [{}, {a: {}}]', '[{},{"a":{}}]'], ['return {a: undefined, b() {}}', '{}'], ['return Object.create(null)', '{}'],
        ['return new Uint8Array(0)', '{}'], ['return new (class Cart {})', '{}'], ['return {nodeType: 1, attributes: {}}', '{"nodeType":1,"attributes":{}}'], ['return {nodeType: {}}', '{"nodeType":{}}'],
        ['return {title: "x", li}', '{"title":"x","li":{}}'], ['return [li, null]', '[{},null]'], ['return {ok: false, m: new Map()}', '{"ok":false,"m":{}}'],
        ['return {at: new Date(0), li}', '{"at":"1970-01-01T00:00:00.000Z","li":{}}'],
    ]) assert.deepEqual(await page.ask({ js }), { result }, js);
});

test('JS mode names the line that an error comes from', async () => {
    // Firefox puts this into its errors. Two lines come before the code of the caller.
    const ours = 'moz-extension://f/content_script.js', code = `${ours} line 100 > AsyncFunction`, rest = `executeJs@${ours}:101:34\n@${ours}:30:45\n`;
    const page = openPage({ fail: fields => { throw Object.assign(new Error('boom'), fields); } });
    for (const [stack, line, why] of [
        [`f@${code}:4:9\nanonymous@${code}:5:1\n${rest}`, 2, 'where it happened, not where that was called'],
        [`send@${ours}:190:9\nanonymous@${code}:5:7\n${rest}`, 3, 'in something of ours that the code has called'],
        [`@${code} line 4 > eval:9:1\nanonymous@${code}:4:1\n${rest}`, 2, 'in a text that the code has run'],
        ['f@https://shop.example/app.js:7:1\n', undefined, 'in the page'],
        ['', undefined, 'the browser does not know'],
    ]) assert.deepEqual(await page.ask({ js: `1;\n2;\nfail(${JSON.stringify({ stack })})` }), { error: 'boom', ...line && { line } }, why);

    // It books mistakes in the code itself under the file that wanted to run it.
    page.run(`{
        const proto = Object.getPrototypeOf(async function () {}), Real = proto.constructor;
        Object.defineProperty(proto, 'constructor', { value: function (...args) {
            try { return new Real(...args); } catch (e) { throw Object.assign(e, { fileName: '${ours}', lineNumber: foundIn, stack: ${JSON.stringify(rest)} }); }
        } });
    }`);
    for (const [js, foundIn, line] of [['1;\nvar 5x;\n3;', 4, 2], ['return (', 4, 1]]) {
        page.run(`foundIn = ${foundIn}`);
        const answer = await page.ask({ js });
        assert.ok(answer.error.length > 5);
        assert.equal(answer.line, line, 'a missing bracket is noticed after the last line');
    }
});

test('JS mode reports an error whatever the code throws', async () => {
    const page = openPage();
    for (const [js, expected] of [
        ['throw new Error("boom")', 'boom'],
        ['throw "boom"', 'boom'],
        ['await Promise.reject("boom")', 'boom'],
        ['throw {code: 7}', '{"code":7}'],
        ['throw new Error()', 'Error'],
        ['throw undefined', 'undefined'],
        ['throw null', 'null'],
        ['throw ""', 'unknown error'],
        ['throw Object.create(null, {message: {get() { throw 1 }}})', 'unknown error'],
    ]) assert.deepEqual(await page.ask({ js }), { error: expected }, js);
});

test('requests still running when the page goes away are answered, once', async () => {
    let finish;
    const page = openPage({ fetch: () => new Promise(resolve => { finish = resolve; }) });
    const slowJs = page.request({ js: 'return await new Promise(r => setTimeout(() => r("late"), 20))' });
    const slowFetch = page.request({ url: '/slow' });
    const done = page.request({ js: 'return "done"' });
    await settle();
    page.leave(false);
    assert.deepEqual([slowJs, slowFetch], [[], []], 'an event faked by the page does not count');
    page.leave();
    const lost = [{ error: 'the tab navigated away before the request finished' }];
    assert.deepEqual([slowJs, slowFetch, done], [lost, lost, [{ result: 'done' }]]);
    // The browser can bring the page back from its cache, and the old work goes on.
    finish(new Response('late'));
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.deepEqual([slowJs, slowFetch], [lost, lost]);
    const after = page.request({ js: 'return "still works"' });
    await settle();
    assert.deepEqual(after, [{ result: 'still works' }]);
});

test('fetch mode returns text in the right encoding', async () => {
    const czech = Buffer.from([0x9e, 0x6c, 0x75, 0x9d, 0x6f, 0x75, 0xe8, 0x6b, 0xfd]); // "žluťoučký" in windows-1250
    for (const [type, bytes, body] of [
        ['text/html; charset=windows-1250', czech, 'žluťoučký'],
        ['text/html; Charset="windows-1250"; x=y', czech, 'žluťoučký'],
        ['application/json', Buffer.from('žluťoučký'), 'žluťoučký'],
        ['text/html; charset=iso-8859-1', Buffer.from('žluťoučký'), 'žluťoučký'],   // declared by mistake
        ['text/html; charset=nonsense', Buffer.from([0x61, 0xff]), 'a\ufffd'],
        ['image/png', Buffer.from([0x89, 0x50]), '\ufffdP'],
        [null, Buffer.alloc(0), ''],
    ]) {
        const page = openPage({ fetch: async () => new Response(bytes, { status: 201, statusText: 'Made', headers: type ? { 'content-type': type } : {} }) });
        const answers = page.request({ url: '/x' });
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.deepEqual(answers, [{ status: 201, statusText: 'Made', url: '', redirected: false, headers: type ? { 'content-type': type } : {}, body }], type);
    }
});

test('a reply that the host cannot take becomes an error, in both modes', async () => {
    const body = 'ž'.repeat(500);
    const page = openPage({ fetch: async () => new Response(body) });
    const size = (await ask({ url: '/x' }, 1e6)).size;
    async function ask(request, limit) {
        const [answer, ...more] = await new Promise(resolve => { const a = page.request(request, limit); setTimeout(resolve, 20, a); });
        assert.deepEqual(more, []);
        return { answer, size: Buffer.byteLength(JSON.stringify(answer)) };
    }
    assert.ok(size > 1000, 'two bytes for every ž');
    assert.equal((await ask({ url: '/x' }, size)).answer.body, body, 'exactly at the limit');
    assert.deepEqual((await ask({ url: '/x' }, size - 1)).answer, { error: `response too large (${size} bytes, the limit is ${size - 1})` });
    assert.match((await ask({ js: `return '"'.repeat(600)` }, 1000)).answer.error, /^response too large \(12\d\d bytes, the limit is 1000\)$/, 'escaping counts too');
});

test('fetch mode: what becomes of the request', async () => {
    const sent = [];
    const record = async (url, init) => { sent.push([url, viaJson(init)]); return new Response(''); };
    const page = openPage({ fetch: record });
    for (const [request, url, init] of [
        [{ url: '/a' }, 'https://shop.example/a', { method: 'GET', cache: 'no-cache' }],
        [{ url: 'b?x=1', method: 'get' }, 'https://shop.example/b?x=1', { method: 'GET', cache: 'no-cache' }],
        [{ url: '/c', method: 'head', headers: { A: '1' }, credentials: 'omit' }, 'https://shop.example/c', { method: 'HEAD', cache: 'no-cache', headers: { A: '1' }, credentials: 'omit' }],
        // The browser corrects only the most common methods by itself.
        [{ url: 'https://api.example/d', method: 'patch', body: '{}' }, 'https://api.example/d', { method: 'PATCH', body: '{}' }],
        [{ url: 'https://api.example/e', method: 'POST', body: '' }, 'https://api.example/e', { method: 'POST', body: '' }],
    ]) {
        sent.length = 0;
        assert.equal((await page.ask(request)).status, 200);
        assert.deepEqual(sent, [[url, init]]);
    }
    sent.length = 0;
    for (const [request, error] of [
        [{}, /^missing 'url'$/], [{ url: '' }, /^missing 'url'$/], [{ url: 'http://' }, /valid url/i],
        [{ url: '/a', method: 'POST', body: { a: 1 } }, /^'body' must be a string/], [{ url: '/a', method: 'POST', body: [1] }, /^'body' must be a string/],
    ]) assert.match((await page.ask(request)).error, error);
    assert.deepEqual(sent, [], 'nothing may be sent');
});

// The fetch() of the page. It alone sends Origin and Referer, but it has to follow the rules
// for web pages, and what it returns can hardly be used by our own code.

const described = (response, fields) => Object.defineProperties(response, Object.fromEntries(Object.entries(fields).map(([k, value]) => [k, { value }])));
const POST = { url: '/cart', method: 'POST', body: '{"a":1}', headers: { 'X-A': '1' } };

test('what changes something on the own site goes through the fetch() of the page, everything else through ours', async () => {
    for (const mode of ['fetch', 'js']) {
        for (const [method, url, origin, expected] of [
            ['POST', '/cart', undefined, 'page'], ['PUT', 'https://shop.example/cart', undefined, 'page'], ['DELETE', '/cart', undefined, 'page'], ['patch', '/cart', undefined, 'page'],
            ['GET', '/cart', undefined, 'ours'], ['get', '/cart', undefined, 'ours'], ['HEAD', '/cart', undefined, 'ours'],
            ['POST', 'https://api.shop.example/cart', undefined, 'ours'], ['POST', 'http://shop.example/cart', undefined, 'ours'],
            ['POST', '/cart', 'null', 'ours'],   // the page is in a sandbox
        ]) {
            const used = [];
            const by = name => async (resource, init) => { used.push([name, resource.url ?? resource, (init?.method ?? resource.method).toUpperCase()]); return new Response('ok'); };
            const page = openPage({ fetch: by('ours'), pageFetch: by('page'), ...origin && { origin } });
            const answer = await page.ask(mode === 'fetch' ? { url, method } : { js: `return (await fetch(${JSON.stringify(url)}, {method: '${method}'})).text()` });
            assert.deepEqual([answer.body ?? answer.result, used], ['ok', [[expected, new URL(url, 'https://shop.example').href, method.toUpperCase()]]], `${mode} ${method} ${url}`);
        }
    }
    const page = openPage({ fetch: async () => new Response('ours'), pageFetch: async () => new Response('page') });
    for (const [url, expected] of [['https://shop.example/cart', 'page'], ['https://api.shop.example/cart', 'ours']]) {
        assert.deepEqual(await page.ask({ js: `return (await fetch(new Request('${url}', {method: 'POST'}))).text()` }), { result: expected });
    }
});

test('the request and the answer of the page arrive complete', async () => {
    let got;
    const page = openPage({ pageFetch: async request => {
        got = [request.url, request.method, request.headers.get('x-a'), await request.text()];
        return described(new Response('{"ok":true}', { status: 201, statusText: 'Made', headers: { 'X-B': '2' } }), { url: 'https://shop.example/cart/7', redirected: true, type: 'basic' });
    } });
    const answer = { status: 201, statusText: 'Made', url: 'https://shop.example/cart/7', redirected: true, headers: { 'content-type': 'text/plain;charset=UTF-8', 'x-b': '2' }, body: '{"ok":true}' };
    assert.deepEqual(await page.ask(POST), answer);
    assert.deepEqual(got, ['https://shop.example/cart', 'POST', '1', '{"a":1}']);
    const js = `const r = await fetch('/cart', {method: 'POST', body: '{"a":1}', headers: {'X-A': '1'}});
        return [r.status, r.statusText, r.url, r.redirected, r.type, r.headers.get('x-b'), await r.clone().text(), await r.json()]`;
    assert.deepEqual(JSON.parse((await page.ask({ js })).result), [201, 'Made', answer.url, true, 'basic', '2', '{"ok":true}', { ok: true }]);
    assert.deepEqual(got, ['https://shop.example/cart', 'POST', '1', '{"a":1}']);
    // Other ways to say the same.
    for (const js of [`new Request('https://shop.example/cart', {method: 'POST', body: 'x'})`, `new Request('https://shop.example/a'), {method: 'POST', body: 'x'}`, `new URL('https://shop.example/cart'), {method: 'POST', body: 'x'}`]) {
        assert.deepEqual(await page.ask({ js: `return (await fetch(${js})).status` }), { result: '201' });
        assert.deepEqual([got[1], got[3]], ['POST', 'x'], js);
    }
});

test('answers that scripts cannot copy as they are', async () => {
    for (const [status, body, isCopy] of [[204, '', true], [304, '', true], [999, 'no', false], [0, '', false]]) {
        const page = openPage({ pageFetch: async () => isCopy
            ? described(new Response(null, { status }), { ofThePage: true, body: {} })   // Firefox has something there
            : described(new Response(body), { ofThePage: true, status }) });
        const answer = await page.ask(POST);
        assert.deepEqual([answer.status, answer.body], [status, body]);
        assert.deepEqual(await page.ask({ js: "const r = await fetch('/x', {method: 'POST'}); return [r.status, await r.text(), !r.ofThePage]" }), { result: JSON.stringify([status, body, isCopy]) });
    }
});

// A page that is not allowed to connect to its own site. What the browser does then was
// measured: the request fails, and just after that it reports what it has stopped.
function withPolicy({ stops, disposition = 'enforce' }) {
    const sent = [], probes = [];
    const page = openPage({
        fetch: async request => { sent.push(['ours', request.method, await request.text()]); return new Response('ok'); },
        pageFetch: async (resource, init) => {
            const probe = init?.cache === 'only-if-cached' && init.mode === 'same-origin';
            const url = resource.url ?? resource;
            if (probe) probes.push(url); else sent.push(['page', resource.method, await resource.text()]);
            if (stops === 'everything' || (stops === 'redirect' && !probe)) setImmediate(() => page.fire('securitypolicyviolation', { disposition, blockedURI: url }));
            throw new TypeError('NetworkError when attempting to fetch resource.');
        },
    });
    return { page, sent, probes };
}

test('if the policy of the page forbids the request, it goes out through our fetch()', async () => {
    const { page, sent } = withPolicy({ stops: 'everything' });
    assert.equal((await page.ask(POST)).body, 'ok');
    assert.deepEqual(sent, [['page', 'POST', '{"a":1}'], ['ours', 'POST', '{"a":1}']], 'complete, although the first attempt had the body already');
    assert.equal(page.listeners.securitypolicyviolation.size, 0);
});

test('a request that may have arrived is never sent again', async () => {
    const error = 'NetworkError when attempting to fetch resource. The request may still have arrived, for example if the site redirected it to another site.';
    for (const [why, options] of [
        ['the server is gone, or the site has redirected it to another one', { stops: 'nothing' }],
        ['the policy stops a redirect: the report looks the same', { stops: 'redirect' }],
        ['a policy that is only being tried out stops nothing', { stops: 'everything', disposition: 'report' }],
    ]) {
        const { page, sent } = withPolicy(options);
        assert.deepEqual(await page.ask(POST), { error }, why);
        assert.deepEqual(sent, [['page', 'POST', '{"a":1}']], why);
        assert.equal(page.listeners.securitypolicyviolation.size, 0);
    }
});

test('the page cannot fake the report of the browser', async () => {
    const { page, sent, probes } = withPolicy({ stops: 'nothing' });
    const answers = page.request(POST);
    while (probes.length === 0) await settle();
    page.fire('securitypolicyviolation', { disposition: 'enforce', blockedURI: probes[0], isTrusted: false });
    page.fire('securitypolicyviolation', { disposition: 'enforce', blockedURI: 'https://shop.example/cart' });   // real, but about some other request
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.deepEqual([answers.length, sent.length], [1, 1]);
});

test('a request that the code gives up is not an error of the network', async () => {
    let calls = 0;
    const page = openPage({ AbortController, pageFetch: request => { calls++; return new Promise((_, reject) => request.signal.addEventListener('abort', () => reject(new TypeError('of the page')))); } });
    const js = `const c = new AbortController(); setTimeout(() => c.abort(), 5);
        try { await fetch('/x', {method: 'POST', signal: c.signal}) } catch (e) { return e.name }`;
    assert.deepEqual(await page.ask({ js }), { result: 'AbortError' });
    assert.equal(calls, 1, 'no need to ask why');
});

test('code may use the name "content" for itself', async () => {
    const page = openPage({ pageFetch: async () => new Response('ok') });
    await page.ask({ js: 'content = "text of the page"; return content' });
    assert.equal((await page.ask(POST)).body, 'ok');
});

test('a page that is left while its request runs: the caller learns why', async () => {
    const page = openPage({ pageFetch: async () => { throw new TypeError('NetworkError when attempting to fetch resource.'); } });
    const answers = page.request(POST);
    await settle();
    page.leave();   // the browser has cancelled the request just before
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.deepEqual(answers, [{ error: 'the tab navigated away before the request finished' }]);
});

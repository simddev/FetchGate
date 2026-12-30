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

// How a page reacts to executeScript:
//   'ok'       runs it
//   'loading'  runs it once the page has loaded; the 'document_start' probe runs at once
//   'refuses'  rejects: PDFs, raw JSON, error pages, addons.mozilla.org, and any tab
//              whose server has not answered yet
//   'pretends' resolves with [null] and runs nothing: about:support, about:addons, and
//              in Firefox a page that is replaced by another one while still loading
class Browser {
    constructor({ tabs = [], storage = {} } = {}) {
        this.tabs = new Map(tabs.map(t => [t.id, { status: t.page === 'loading' ? 'loading' : 'complete', page: 'ok', ...t }]));
        this.storage = { ...storage };
        this.clock = new FakeClock();
        this.badges = {}; this.notices = []; this.ports = []; this.reloaded = []; this.active = null;
        this.onUpdated = new FakeEvent(); this.onRemoved = new FakeEvent(); this.onCommand = new FakeEvent();
        const get = async id => { if (!this.tabs.has(id)) throw new Error(`Invalid tab ID: ${id}`); return { ...this.tabs.get(id) }; };
        this.bg = vm.createContext({
            URL, setTimeout: this.clock.setTimeout, clearTimeout: this.clock.clearTimeout,
            console: { log() {}, error() {} },
            browser: {
                runtime: { onInstalled: new FakeEvent(), getURL: p => p, connectNative: () => this.newPort() },
                storage: {
                    onChanged: new FakeEvent(),
                    local: {
                        get: async keys => Object.fromEntries(keys.filter(k => k in this.storage).map(k => [k, this.storage[k]])),
                        set: async items => { Object.assign(this.storage, items); },
                        remove: async keys => { for (const k of [keys].flat()) delete this.storage[k]; },
                    },
                },
                tabs: {
                    onUpdated: this.onUpdated, onRemoved: this.onRemoved, onActivated: new FakeEvent(),
                    get,
                    query: async q => [...this.tabs.values()].filter(t => !q.active || t.id === this.active).map(t => ({ ...t })),
                    reload: async id => { this.reloaded.push(id); },
                    executeScript: (id, details) => this.executeScript(id, details),
                    sendMessage: async (id, request) => ({ status: 200, body: `tab ${id} got ${JSON.stringify(request)}` }),
                },
                browserAction: {
                    setBadgeText: async ({ text, tabId }) => { this.badges[tabId] = text; },
                    setBadgeBackgroundColor: async () => {},
                },
                notifications: { create: async n => { this.notices.push(`${n.title}: ${n.message}`); } },
                commands: { onCommand: this.onCommand },
            },
        });
        load('background.js', this.bg);
    }

    async executeScript(id, details) {
        const tab = this.tabs.get(id);
        if (!tab) throw new Error(`Invalid tab ID: ${id}`);
        const value = details.code ? true : new URL(tab.url).origin;
        if (tab.page === 'refuses') throw new Error('Missing host permission for the tab');
        if (tab.page === 'pretends') return [null];
        if (tab.page === 'loading' && details.runAt !== 'document_start') {
            return new Promise((resolve, reject) => { (tab.waiting ??= []).push({ resolve: () => resolve([value]), giveUp: () => resolve([null]), reject }); });
        }
        return [value];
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

    async hostDies(error = null) { this.port.error = error && { message: error }; this.port.onDisconnect.fire(this.port); await settle(); }

    // The page shown in a tab changes. Firefox clears the badge at that moment.
    async show(id, url, page = 'ok') {
        const tab = this.tabs.get(id);
        Object.assign(tab, { url, page, status: 'complete' });
        delete this.badges[id];
        this.onUpdated.fire(id, { status: 'complete' }, { ...tab });
        await settle();
    }

    // A page that was still loading is done.
    async finishLoading(id) {
        const tab = this.tabs.get(id), waiting = tab.waiting ?? [];
        Object.assign(tab, { page: 'ok', status: 'complete', waiting: [] });
        for (const w of waiting) w.resolve();
        await settle();
        this.onUpdated.fire(id, { status: 'complete' }, { ...tab });
        await settle();
    }

    async close(id) {
        const waiting = this.tabs.get(id).waiting ?? [];
        this.tabs.delete(id);
        for (const w of waiting) w.reject(new Error('An unexpected error occurred'));
        this.onRemoved.fire(id);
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
    assert.equal(b.badges[1], 'ON');
    await b.clock.advance(400);
    assert.equal(b.notified('FetchGate Armed'), 1);
    b.port.onMessage.fire({ __fg_id: 7, req: '{"url":"/x"}' });
    await settle();
    assert.deepEqual(b.port.sent, [{ __fg_id: 7, status: 200, body: 'tab 1 got {"url":"/x"}' }]);
});

test('a request while no tab is armed gets an error', async () => {
    const b = await start({ tabs: [SHOP] });
    await b.bg.armByUser(1);
    b.bg.disarm(1, 'test');
    b.port.onMessage.fire({ __fg_id: 1, req: '{"url":"/x"}' });
    await settle();
    assert.deepEqual(b.port.sent, [{ __fg_id: 1, error: 'no tab is armed' }]);
});

// Restarting. Tab IDs start from 1 again, so a saved ID can belong to any other tab.

test('restart: a saved ID that now belongs to another site is not armed', async () => {
    const b = await start({ tabs: [{ ...BANK, id: 1 }, { ...SHOP, id: 2 }], storage: { armedTabId: 1, armedSite: 'https://shop.example' } });
    assert.equal(b.state.armedTabId, null);
    assert.equal(b.ports.length, 0, 'the host must not be started');
    assert.deepEqual(b.storage, {});
    assert.equal(b.notified('FetchGate Disarmed'), 1, 'the user must be told');
});

test('restart: the same tab on the same site is armed again', async () => {
    const b = await start({ tabs: [SHOP, BANK], storage: { armedTabId: 1, armedSite: 'https://shop.example' } });
    assert.equal(b.state.armedTabId, 1);
    assert.equal(b.badges[1], 'ON');
    assert.equal(b.notified('FetchGate Disarmed'), 0);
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

test('the saved site follows the armed tab to another site', async () => {
    const b = await start({ tabs: [SHOP] });
    await b.bg.armByUser(1);
    assert.deepEqual(b.storage, { armedTabId: 1, armedSite: 'https://shop.example' });
    await b.show(1, 'https://pay.example/checkout');
    assert.deepEqual(b.storage, { armedTabId: 1, armedSite: 'https://pay.example' });
    b.bg.disarm(1, 'test');
    assert.deepEqual(b.storage, {});
});

// The badge.

test('a page load does not turn the badge green while the host is gone', async () => {
    const b = await start({ tabs: [SHOP] });
    await b.bg.armByUser(1);
    await b.clock.advance(400);
    await b.hostDies();
    assert.equal(b.badges[1], 'ERR');
    await b.show(1, 'https://shop.example/next');
    assert.equal(b.badges[1], 'ERR');
    b.bg.reconnect();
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
    assert.equal(b.state.armedTabId, 2);
    assert.equal(b.badges[2], 'ON');
    assert.notEqual(b.badges[1], 'ON');
    assert.deepEqual(b.storage, { armedTabId: 2, armedSite: 'https://bank.example' });
    await b.clock.advance(400);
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
    assert.equal(b.state.armedTabId, 1);
    assert.equal(b.badges[1], 'ON');
});

// Pages that cannot be armed.

for (const page of ['refuses', 'pretends']) {
    test(`a page that ${page} to run scripts is not armed, and the user is told`, async () => {
        const b = await start({ tabs: [{ id: 1, url: 'https://docs.example/a.pdf', page }] });
        await b.bg.armByUser(1);
        assert.equal(b.state.armedTabId, null);
        assert.equal(b.ports.length, 0);
        assert.equal(b.notified('FetchGate - Cannot Arm This Tab'), 1);
    });

    test(`picking a page that ${page} to run scripts keeps the armed tab`, async () => {
        const b = await start({ tabs: [SHOP, { id: 2, url: 'https://docs.example/a.pdf', page }] });
        await b.bg.armByUser(1);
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
    assert.equal(b.state.armedTabId, null);
    assert.equal(b.notified('FetchGate - Cannot Arm'), 0);
});

test('the armed tab is disarmed when it goes to a browser page, not when a site is down', async () => {
    const b = await start({ tabs: [SHOP] });
    await b.bg.armByUser(1);
    await b.show(1, 'https://shop.example/down', 'refuses');
    assert.equal(b.state.armedTabId, 1);
    await b.show(1, SHOP.url);
    assert.equal(b.badges[1], 'ON');
    await b.show(1, 'about:support', 'pretends');
    assert.equal(b.state.armedTabId, null);
    assert.notEqual(b.badges[1], 'ON');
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

// Opens the popup of a window whose current tab is ownTab.
async function openPopup(state, ownTab) {
    const elements = {}, calls = [];
    const element = () => ({ children: [], addEventListener() {}, append() {}, appendChild() {} });
    const popup = vm.createContext({
        URL, setTimeout() {}, clearTimeout() {}, setInterval() {}, close() {},
        document: { getElementById: id => elements[id] ??= element(), createElement: element, addEventListener() {}, removeEventListener() {} },
        browser: {
            runtime: {
                getURL: p => p,
                getBackgroundPage: async () => ({
                    getState: () => ({ armedTabId: null, arming: false, portConnected: false, lastDisarmReason: null, lastDisarmedTabId: null, ...state }),
                    getActiveTab: async () => ({ id: 99, url: 'https://other-window.example/' }),
                    arm: async id => { calls.push(['arm', id]); },
                    armByUser: async id => { calls.push(['armByUser', id]); },
                    disarm: (id) => { calls.push(['disarm', id]); },
                    reconnect: () => { calls.push(['reconnect']); },
                }),
            },
            tabs: {
                query: async q => { assert.deepEqual(viaJson(q), { active: true, currentWindow: true }); return [ownTab]; },
                get: async id => ({ id, url: `https://tab${id}.example/` }),
            },
            commands: { getAll: async () => [] },
            storage: { local: { get: async () => ({}) } },
        },
    });
    popup.window = popup;
    load('popup.js', popup);
    await settle();
    return { calls, label: elements['status-label'].textContent, detail: elements['status-detail'].innerHTML, button: elements['action-btn'].textContent, press: () => elements['action-btn'].onclick() };
}

test('the popup arms the tab of the window it was opened in', async () => {
    for (const armedTabId of [null, 50]) {
        const p = await openPopup({ armedTabId }, { id: 3 });
        await p.press();
        assert.deepEqual(p.calls, [['armByUser', 3]]);
    }
});

test('the popup says so while a tab is still being armed', async () => {
    const own = await openPopup({ armedTabId: 3, arming: true }, { id: 3 });
    assert.deepEqual([own.label, own.button], ['Arming…', 'Cancel']);
    await own.press();
    assert.deepEqual(own.calls, [['disarm', 3]]);

    const other = await openPopup({ armedTabId: 50, arming: true }, { id: 3 });
    assert.deepEqual([other.label, other.button], ['Arming… (other tab)', 'Arm this tab instead']);
    assert.doesNotMatch(other.detail, /not running/);
});

// ─── content_script.js ───────────────────────────────────────────────────────

function openPage({ fetch } = {}) {
    const onMessage = new FakeEvent(), pagehide = [];
    const page = vm.createContext({
        URL, TextEncoder, fetch, setTimeout,
        location: { origin: 'https://shop.example', href: 'https://shop.example/list' },
        browser: { runtime: { onMessage } },
        addEventListener: (type, fn) => { assert.equal(type, 'pagehide'); pagehide.push(fn); },
    });
    page.window = page;
    const inject = () => load('content_script.js', page);
    return {
        inject, onMessage, origin: inject(),
        leave: (isTrusted = true) => { for (const fn of pagehide) fn({ isTrusted }); },
        // Every answer given to one request. There must be exactly one.
        request(spec) { const answers = []; onMessage.fire(spec, {}, r => answers.push(viaJson(r))); return answers; },
    };
}

test('the content script reports where it runs, and installs itself only once', () => {
    const page = openPage();
    assert.equal(page.origin, 'https://shop.example');
    assert.equal(page.inject(), 'https://shop.example');
    assert.equal(page.onMessage.listeners.length, 1);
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
    ]) {
        const answers = page.request({ js });
        await settle();
        assert.deepEqual(answers, [expected], js);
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
    ]) {
        const answers = page.request({ js });
        await settle();
        assert.deepEqual(answers, [{ error: expected }], js);
    }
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
    finish({ status: 200, statusText: 'OK', headers: new Map(), text: async () => 'late' });
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.deepEqual([slowJs, slowFetch], [lost, lost]);
    const after = page.request({ js: 'return "still works"' });
    await settle();
    assert.deepEqual(after, [{ result: 'still works' }]);
});

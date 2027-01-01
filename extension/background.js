'use strict';

// Open the host setup page the first time the extension is installed.
browser.runtime.onInstalled.addListener(({ reason }) => {
    if (reason === 'install') {
        browser.tabs.create({ url: browser.runtime.getURL('help.html') });
    }
});

// The tab ID that is currently armed (null = no armed tab).
// This is the single source of truth.
let armedTabId = null;

// True while arm() has claimed a tab whose page is not ready for requests yet.
let arming = false;

// True while the armed tab is on a page that FetchGate cannot work on, such as a PDF.
// The tab stays armed: it works again as soon as it leaves that page.
let pageBlocked = false;

// Goes up with every arm() and disarm(). Injecting the content script can take as
// long as the page takes to load, so whoever waits for it compares this before and
// after: if it changed, the tab was disarmed or replaced and the result is outdated.
let armAttempt = 0;

// Set when the user explicitly disarms a tab (releaseHost=true).
// Auto-arm skips this tab until the user arms something else or the tab navigates
// away from the configured auto-arm URL.
let explicitlyDisarmedTabId = null;

// The Native Messaging port to the native host (null = not connected).
let port = null;

// Whether the current NM connection has been confirmed as working.
// Reset to false each time connect() opens a new port.
// Set to true either when the first NM message arrives (immediate confirmation)
// or when the timer below fires without a disconnect (fallback for silent hosts).
// Until then the badge does not say ON: the host may still be starting, or fail to.
// Checked by onDisconnect to distinguish "host not found" from "host stopped".
let hostConfirmed = false;

// Pending confirmation timer for the connection connect() most recently
// opened. Module-scoped so disarm() can cancel it: calling port.disconnect()
// ourselves does not fire our own onDisconnect, so a timer left running would
// outlive its connection and mark a later one as confirmed.
let confirmTimer = null;

// Whether the host says when it is ready, as it did the last time. The TCP hosts do since
// version 0.3.9: they send {"__fg_ready": true} as soon as their port is open. A host that
// does not is taken to be ready after 400 ms, which can be too early if it is slow to start,
// for example in Docker.
let hostSaysReady = false;

// The reason the tab was last disarmed, and which tab it was.
// Only shown in the popup when the popup is open on that same tab,
// so unrelated tabs see a neutral "No tab is currently armed." instead.
let lastDisarmReason  = null;
let lastDisarmedTabId = null;

// Auto-arm: site on which a tab is automatically armed when it loads.
// Kept in sync with storage so onUpdated can check without a storage round-trip.
let autoArmUrl     = null;
let autoArmEnabled = false;
let autoArmSite    = null; // cached siteKey() of autoArmUrl; null disables auto-arm

browser.storage.onChanged.addListener((changes) => {
    if ('autoArmUrl' in changes) {
        autoArmUrl = changes.autoArmUrl.newValue ?? null;
        syncAutoArmSite();
    }
    if ('autoArmEnabled' in changes) autoArmEnabled = changes.autoArmEnabled.newValue ?? false;
});

// What is stored about the armed tab, see saveArmedTab().
const ARMED_KEYS = ['armedTabId', 'armedSite', 'armedPage', 'armedContainer'];

// Restore armed state after an extension reload or browser restart, then run the
// auto-arm startup scan if no previously armed tab was restored.
browser.storage.local.get().then(async (saved) => {
    autoArmUrl = saved.autoArmUrl ?? null;
    syncAutoArmSite();
    autoArmEnabled = saved.autoArmEnabled ?? false;
    hostSaysReady  = saved.hostSaysReady ?? false;

    if (saved.armedTabId != null) {
        // Tab IDs only mean something until the browser closes: the next session hands
        // out the same numbers again. The saved ID may belong to some other tab now, and
        // arming that would open it up to callers. So only tabs on the site that was
        // armed count, in the same container, because in another one the user may be logged
        // in with another account. Of these, rather the ones on the same page. The ID
        // decides only between tabs on the same page. If it is still not clear which one it
        // was, the user has to say. (Version 0.3.7 did not save the page, and 0.3.8 not the
        // container. When they are updated, the browser keeps running, so the ID still holds.)
        const tabs   = await browser.tabs.query({});
        const onSite = tabs.filter(tab => saved.armedSite && originOf(tab.url) === saved.armedSite
                                       && tab.cookieStoreId === (saved.armedContainer ?? tab.cookieStoreId));
        const onPage = onSite.filter(tab => !saved.armedPage || tab.url === saved.armedPage);
        const left   = onPage.length > 0 ? onPage : onSite;
        const tab    = onPage.find(tab => tab.id === saved.armedTabId) ?? (left.length === 1 ? left[0] : null);
        if (tab && await arm(tab.id, true) !== false) return; // armed, or the user stepped in
        if (armedTabId !== null) return;
        browser.storage.local.remove(ARMED_KEYS);
    }

    if (autoArmSite && autoArmEnabled) {
        const tabs = await browser.tabs.query({});
        if (armedTabId !== null) return;
        const tab = tabs.find(tab => matchesAutoArm(tab.url));
        if (tab) {
            arm(tab.id);
            return;
        }
    }

    if (saved.armedTabId != null) {
        notify('FetchGate Disarmed',
               'FetchGate was restarted and could not find the tab that was armed. Arm it again to continue.');
    }
});

// ─── Notifications ───────────────────────────────────────────────────────────

function notify(title, message) {
    browser.notifications.create({
        type: 'basic',
        iconUrl: browser.runtime.getURL('icon.svg'),
        title,
        message,
    });
}

// ─── Native Messaging ────────────────────────────────────────────────────────

function connect() {
    // Capture this specific port object so the onDisconnect handler can guard against
    // stale callbacks: if disarm() eagerly cleared port and arm() already called connect()
    // again, the new port is a different object and this disconnect must be ignored.
    const thisPort = browser.runtime.connectNative('fetchgate');
    port = thisPort;

    // Reset confirmation state for this new connection.
    // Capture armedTabId now: if the user arms a different tab before the host is ready,
    // armedTabId will have changed and we must not fire a stale "Armed" notification.
    hostConfirmed = false;
    clearTimeout(confirmTimer);
    const armedTabAtConnect = armedTabId;
    const onReady = () => {
        clearTimeout(confirmTimer);
        confirmTimer = null;
        hostConfirmed = true;
        showBadge();
        if (armedTabId !== null && armedTabId === armedTabAtConnect && !pageBlocked) {
            notify('FetchGate Armed', 'Tab is ready - requests will be routed through this tab.');
        }
    };

    // Give the host some time to stay alive as a fallback: if the host binary is missing,
    // Firefox disconnects the port within milliseconds, and hostConfirmed will still be
    // false when onDisconnect fires. Wait longer if there should be a message from it.
    confirmTimer = setTimeout(() => {
        rememberHost(false);
        onReady();
    }, hostSaysReady ? 10_000 : 400);

    // Any message from the host proves that it works, be it a request or that it is ready.
    thisPort.onMessage.addListener(msg => {
        const isFirst = port === thisPort && confirmTimer !== null;
        if (isFirst || msg.__fg_ready) rememberHost(Boolean(msg.__fg_ready));
        if (isFirst) onReady();
        // The replies go to the port that brought the request. The global one may be a newer
        // connection by the time a slow request is done.
        if (!msg.__fg_ready) onRequestFromHost(msg, thisPort);
    });

    thisPort.onDisconnect.addListener((_) => {
        // Guard: if port was already replaced (by disarm() nulling it eagerly or by a
        // new connect() call), this is a stale callback from the old connection - ignore it.
        if (port !== thisPort) return;
        clearTimeout(confirmTimer);
        confirmTimer = null;
        const err = thisPort.error;
        console.log('[FetchGate] Native host disconnected.', err ? err.message : '');
        port = null;
        const reason = err ? ` (${err.message.replace(/\.$/, '')})` : '';
        if (armedTabId !== null) {
            showBadge();
            if (!hostConfirmed && err) {
                notify('FetchGate - Host Not Found',
                       `The browser could not use the native host${reason}. Open the popup and press ? for setup instructions.`);
            } else if (!hostConfirmed) {
                // No error means the browser did start the host, and it quit by itself.
                // The usual reason: another browser's host already has the port.
                notify('FetchGate - Host Quit',
                       'The native host started but quit right away. If a tab is armed in another browser, disarm it there first, then reconnect.');
            } else {
                notify('FetchGate - Native Host Disconnected',
                       `The host process has stopped${reason}. Click the toolbar button to reconnect.`);
            }
        }
    });

    console.log('[FetchGate] Connecting to native host...');
}

function rememberHost(saysReady) {
    if (saysReady === hostSaysReady) return;
    hostSaysReady = saysReady;
    browser.storage.local.set({ hostSaysReady });
}

// Replies may be this big. More would take the browser so long to pass on that the
// request times out: it needs about 7 s for 32 MB, but 20 s for 50 MB.
const MAX_REPLY = 32 * 1024 * 1024;

// The limit for a host that does not say how much it can take. Hosts up to version 0.3.7
// drop the connection at anything over 1 MB.
const MAX_REPLY_OLD_HOST = 1_000_100;

// Forward the request to the armed tab's content script, then send the
// response back to the host.
// The host sends an envelope: { __fg_id: N, max_reply: BYTES, req: "ESCAPED_JSON" }.
// __fg_id is echoed in every response so the host can match replies to
// requests and discard stale ones. req is parsed with JSON.parse() here,
// which validates JSON structure before anything reaches the content script.
async function onRequestFromHost(msg, replyPort) {
    let response;
    try {
        const request = JSON.parse(msg.req);
        // __fg_id is added below, so leave a little room for it.
        const maxReply = Math.min(msg.max_reply ?? MAX_REPLY_OLD_HOST, MAX_REPLY) - 100;
        response = await runInArmedTab(request, maxReply).catch(e => ({ error: e.message }));
    } catch (e) {
        response = { error: 'invalid request JSON: ' + e.message };
    }

    try {
        replyPort.postMessage({ __fg_id: msg.__fg_id, ...response });
    } catch (_) {
        console.error('[FetchGate] Cannot reply - port disconnected mid-request.');
    }
}

// How long a request waits for the page. Less than the 30 s after which the hosts give
// up: a request must not run when its caller has long been told that it failed.
const PAGE_TIMEOUT = 20_000;

async function runInArmedTab(request, maxReply) {
    if (armedTabId === null) return { error: 'no tab is armed' };
    const tabId = armedTabId;
    const attempt = armAttempt;
    let timedOut = false;
    let timer;
    const timeout = new Promise(resolve => {
        timer = setTimeout(() => { timedOut = true; resolve(); }, PAGE_TIMEOUT);
    });

    // First make sure that the content script is there. Usually it is. But the page may
    // still be loading, or the browser has unloaded the tab, or it has crashed.
    const site = await Promise.race([inject(tabId, () => attempt === armAttempt && !timedOut, true), timeout]);
    clearTimeout(timer);
    if (attempt !== armAttempt) return { error: 'the tab was disarmed before the request could run' };
    if (timedOut)      return { error: 'the page in the armed tab is still loading or busy' };
    if (site === null) return { error: 'the browser does not let extensions work on the page in the armed tab' };
    if (!site)         return { error: 'the page in the armed tab has crashed' };

    // Send the request only once, whatever happens. Even if this fails it may have run, and
    // running it twice could do damage. The browser saying that there was nobody to receive
    // it proves nothing: it says the same if the page crashes while it is at work.
    const left = { error: 'the tab navigated away before the request finished' };
    const loads = pageLoads;
    try {
        const reply = await browser.tabs.sendMessage(tabId, { request, maxReply });
        // As soon as a tab starts to go elsewhere, the browser cancels what its page is
        // requesting. The content script only sees a network error then, and if the new page
        // is slow to come, it answers before it finds out.
        if (loads !== pageLoads && reply?.error?.startsWith('NetworkError')) return left;
        return reply ?? { error: 'no response from content script' };
    } catch (e) {
        if (!e.message.includes('Receiving end does not exist')) throw e;
        return left;
    }
}

// ─── Tab arming ──────────────────────────────────────────────────────────────

// The armed tab's badge. Firefox clears it on every navigation, so it is set again for
// each new page. ON is a promise that requests work, so it takes a page that lets them
// run and a host that is up.
function showBadge() {
    if (armedTabId === null || arming) return;
    if (!port || pageBlocked) setBadge(armedTabId, 'ERR', '#cc0000');
    else if (hostConfirmed)   setBadge(armedTabId, 'ON',  '#00aa00');
    else                      setBadge(armedTabId, '…',   '#666666');
}

function setBadge(tabId, text, color) {
    // These fail if the tab has just been closed. Then there is no badge to set.
    browser.browserAction.setBadgeText({ text, tabId }).catch(() => {});
    if (color) browser.browserAction.setBadgeBackgroundColor({ color, tabId }).catch(() => {});
}

// Remember the armed tab, so that restarting the browser or updating the extension does
// not lose it. For a tab in a private window leave out where it is: nothing about the
// pages in there may be written to the disk. Such a tab has to be armed again by hand.
async function saveArmedTab(tabId) {
    const attempt = armAttempt;
    const tab = await browser.tabs.get(tabId).catch(() => null);
    if (!tab || attempt !== armAttempt) return;
    const where = tab.incognito ? null
                : { armedSite: originOf(tab.url), armedPage: tab.url, armedContainer: tab.cookieStoreId };
    browser.storage.local.set({ armedTabId: tabId, armedSite: null, armedPage: null, armedContainer: null, ...where });
}

// Put the content script into a tab. Resolves to the origin it runs on, to null if the
// page does not allow it, or to undefined if there is no page to put it into. Only the
// script's own return value proves that it ran: on some pages (about:support, about:addons)
// Firefox reports success without running it.
//
// A tab also refuses scripts while the server has not answered yet, or when one page
// replaces another before it has loaded. So a refusal only counts if the tab has finished
// loading and it is not the first one. Until then keep trying, as long as isWanted() says
// that somebody is waiting for the result.
//
// Some tabs have no page at all: the browser has unloaded it to save memory, or has not
// loaded it yet after a restart, or it has crashed. mayReload brings it back.
async function inject(tabId, isWanted, mayReload = false) {
    let patience = 1; // how many refusals in a row to put up with
    while (isWanted()) {
        const tab = await browser.tabs.get(tabId).catch(() => null);
        if (!tab) return;
        let problem = null;
        try {
            const [site] = await browser.tabs.executeScript(tabId, { file: 'content_script.js' });
            if (site) return site;
        } catch (e) {
            problem = e.message;
        }
        if (tab.status !== 'loading' && (tab.discarded || patience-- <= 0)) {
            // A crashed tab still has its address, but only pretends to run the script.
            const hasNoPage = tab.discarded || (!problem && /^https?:/.test(tab.url));
            if (!hasNoPage || !mayReload) {
                console.error('[FetchGate] Script injection failed:', problem ?? 'the page did not run the script');
                return hasNoPage ? undefined : null;
            }
            mayReload = false;
            patience = 15; // it takes a moment until the tab says that it is loading
            await browser.tabs.reload(tabId).catch(() => {});
        }
        await new Promise(resolve => setTimeout(resolve, 200));
    }
}

// Arm a tab while no other is armed. Resolves to true once it is armed, to false if its
// page cannot be used, and to undefined if another tab is armed or this was cancelled.
// A tab that wasArmed before a restart stays armed on such a page, as it would without
// the restart: perhaps there is just no network yet. See onNewPage().
async function arm(tabId, wasArmed = false) {
    if (armedTabId !== null) return;
    explicitlyDisarmedTabId = null;   // user is arming; lift the explicit-disarm suppression
    // Claim the slot synchronously before any await to prevent concurrent arm() calls
    // from both passing the armedTabId === null guard in onUpdated or the startup scan.
    // If injection fails, the slot is released so future auto-arm attempts can retry.
    armedTabId = tabId;
    arming = true;
    pageBlocked = false;
    const attempt = ++armAttempt;
    const site = await inject(tabId, () => attempt === armAttempt, true);
    if (attempt !== armAttempt) return; // disarmed meanwhile; the state is not ours any more
    arming = false;
    pageBlocked = site === null && wasArmed;
    if (!site && !pageBlocked) {
        armedTabId = null;
        return false; // leave badge unchanged; tab is not armed
    }

    lastDisarmReason = null;
    saveArmedTab(tabId);

    if (!port) {
        // connect() defers the "Armed" notification until the host has proved that it
        // works, so that if the host immediately fails, only one "host not found"
        // notification fires instead of "Armed" followed immediately by "disconnected".
        connect();
    } else {
        // Port already alive - host is confirmed running, notify immediately.
        notify('FetchGate Armed', 'Tab is ready - requests will be routed through this tab.');
    }
    showBadge();

    console.log('[FetchGate] Tab armed:', tabId);
    return true;
}

// Whether a tab can take over. Answers at once, even if the page is still loading.
async function canArm(tabId) {
    try {
        const [ran] = await browser.tabs.executeScript(tabId, { code: 'true', runAt: 'document_start' });
        if (ran) return true;
    } catch (_) {}
    // Refused. If the server has not answered yet there is nothing to judge: let arm() wait.
    const tab = await browser.tabs.get(tabId).catch(() => null);
    return tab?.status === 'loading';
}

// Arm the tab the user picked, by popup button or keyboard shortcut, taking over from
// the one that is armed now. Auto-arm calls arm() directly instead: it must never take
// over, and has no reason to complain about a page nobody asked it to arm.
async function armByUser(tabId) {
    // Check first: picking a page that cannot be armed must not cost the user the tab that works.
    let armed = armedTabId === null || armedTabId === tabId || await canArm(tabId);
    if (armed) {
        if (armedTabId !== null) {
            // Don't fire "switched" when reconnecting the same tab from ERR state.
            disarm(armedTabId, armedTabId === tabId ? null : 'Switched to a different tab.');
        }
        armed = await arm(tabId);
    }
    if (armed === false) {
        notify('FetchGate - Cannot Arm This Tab',
               'The browser does not let extensions work on this page. Its own pages, error pages, PDFs, raw JSON, audio, video and local files cannot be armed.');
    }
}

function disarm(tabId, reason, releaseHost = false) {
    release(tabId, reason, releaseHost);
    forgetArmedTab(reason);
}

function release(tabId, reason, releaseHost) {
    armedTabId        = null;
    arming            = false;
    pageBlocked       = false;
    armAttempt++;     // whoever still waits for this tab's page is outdated
    lastDisarmReason  = reason || null;
    lastDisarmedTabId = tabId;
    setBadge(tabId, '');
    if (releaseHost) {
        explicitlyDisarmedTabId = tabId;
        if (port) {
            // Cancel the pending confirmation for the connection being torn down.
            // disconnect() does not fire our own onDisconnect, so without this the
            // timer survives and later sets hostConfirmed for whatever connection
            // replaced it - making a host that never started report as "stopped".
            clearTimeout(confirmTimer);
            confirmTimer = null;
            // Null port eagerly so arm() called immediately after disarm() sees
            // port===null and calls connect() rather than skipping it.
            // The onDisconnect for the old port is suppressed by the thisPort guard
            // inside connect()'s closure.
            const oldPort = port;
            port = null;
            oldPort.disconnect();
        }
    }
    console.log('[FetchGate] Tab disarmed:', tabId);
}

function forgetArmedTab(reason) {
    browser.storage.local.remove(ARMED_KEYS);
    if (reason) notify('FetchGate Disarmed', reason);
}

function reconnect() {
    if (armedTabId === null || arming || port) return;
    connect();
    // Take ERR off the badge while the host starts. If it fails again, onDisconnect
    // puts it back.
    showBadge();
}

// ─── Popup ───────────────────────────────────────────────────────────────────

function getState() {
    const host = !port ? 'off' : hostConfirmed ? 'on' : 'starting';
    return { armedTabId, arming, pageBlocked, host, lastDisarmReason, lastDisarmedTabId };
}

// The popup sends messages instead of calling these functions on the background page:
// in a private window getBackgroundPage() returns null.
// Content scripts can send messages too, and they run code for callers, who must not be
// able to arm another tab. So listen to the popup only. It is not in a tab; if popup.html
// says that it is, somebody has opened it there.
const POPUP_CALLS = { getState, armByUser, disarm, reconnect, startShortcutVerification };
browser.runtime.onMessage.addListener(({ call, args }, sender) => {
    if (sender.tab || sender.url !== browser.runtime.getURL('popup.html')) return;
    return Promise.resolve(POPUP_CALLS[call](...args));
});

// ─── Keyboard shortcut ───────────────────────────────────────────────────────

// After popup.js sets a new shortcut it calls startShortcutVerification().
// The next onCommand fire within 10 s is treated as the confirmation press rather
// than an arm/disarm, so we know Firefox and the OS are actually passing the key
// through to the extension - something the commands API can't tell us directly.
let shortcutVerifyState = null;

function startShortcutVerification(shortcut) {
    if (shortcutVerifyState) clearTimeout(shortcutVerifyState.timeoutId);
    const timeoutId = setTimeout(() => {
        shortcutVerifyState = null;
        notify('FetchGate - Shortcut Warning',
               `"${shortcut}" didn't respond. It likely conflicts with Firefox or your OS. Open FetchGate to try another.`);
    }, 10000);
    shortcutVerifyState = { shortcut, timeoutId };
    notify('FetchGate - Shortcut Set', `Press ${shortcut} now to verify it works.`);
}

browser.commands.onCommand.addListener((command) => {
    if (command !== 'toggle-arm') return;

    if (shortcutVerifyState) {
        const { shortcut, timeoutId } = shortcutVerifyState;
        clearTimeout(timeoutId);
        shortcutVerifyState = null;
        notify('FetchGate - Shortcut Confirmed', `${shortcut} is working correctly.`);
        return;
    }

    browser.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
        if (!tab) return;
        if (armedTabId === tab.id && !arming && port !== null) {
            disarm(tab.id, 'Tab has been disarmed.', true);
        } else {
            armByUser(tab.id);
        }
    });
});

// ─── Tab lifecycle ───────────────────────────────────────────────────────────

// Scheme, host and port of a URL. null if it has none (about:, file:, not a URL).
function originOf(url) {
    try {
        const origin = new URL(url).origin;
        return origin !== 'null' ? origin : null;
    } catch (_) {
        return null;
    }
}

// What auto-arm compares: the origin without "www.", because example.com and
// www.example.com are the same site to whoever types the address in.
function siteKey(url) {
    return originOf(url)?.replace('://www.', '://') ?? null;
}

function syncAutoArmSite() {
    autoArmSite = siteKey(autoArmUrl);
}

function matchesAutoArm(tabUrl) {
    return autoArmSite !== null && siteKey(tabUrl) === autoArmSite;
}

// If the armed tab is closed, clear state.
browser.tabs.onRemoved.addListener((tabId, { isWindowClosing }) => {
    if (tabId !== armedTabId) return;
    const reason = 'The armed tab was closed.';
    if (!isWindowClosing) {
        disarm(tabId, reason, true);
        return;
    }
    // Perhaps the whole browser is quitting. Then the tab comes back with the next start
    // and is armed again, so it has to stay saved. Only forget it if the browser goes on.
    release(tabId, reason, true);
    const attempt = armAttempt;
    setTimeout(async () => {
        const windows = await browser.windows.getAll();
        if (windows.length > 0 && attempt === armAttempt) forgetArmedTab(reason);
    }, 3000);
});

let pageLoads = 0; // counts how often the armed tab starts to load a page
let newPages  = 0; // counts the pages it goes through

// The armed tab shows a new page. The content script went away with the old one, so put
// it into this one as well.
async function onNewPage(tabId) {
    const attempt = armAttempt;
    const page = ++newPages;
    // By the time the script is in place, the user may have disarmed the tab (or armed a
    // different one), or the tab may have moved on. Then this page does not matter any more.
    const isCurrent = () => attempt === armAttempt && page === newPages;
    const site = await inject(tabId, isCurrent);
    if (!isCurrent()) return;
    if (site === null) {
        // Disarm on the browser's own pages, where FetchGate can never work. Anything else
        // is temporary: the site is down, or the tab shows a PDF and will leave it again.
        // That goes for about:blank as well, and a tab that crashes claims to be on it for
        // a moment.
        const tab = await browser.tabs.get(tabId).catch(() => null);
        if (!isCurrent()) return;
        if (tab && /^(about:(?!blank$)|chrome:|moz-extension:|resource:|file:)/.test(tab.url)) {
            disarm(tabId, 'The tab navigated to a restricted page - re-arm to continue.');
            return;
        }
    }
    pageBlocked = site === null; // a crashed tab is not blocked: the next request reloads it
    showBadge();
}

// Takes care of the armed tab when it navigates. Also auto-arms any tab that finishes
// loading on the configured site when no tab is currently armed.
browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (tabId === armedTabId && changeInfo.status === 'loading') pageLoads++;

    // A new page announces itself with its address, long before all its pictures are there.
    // While the tab is still being armed, arm() itself waits for the page.
    if (tabId === armedTabId && !arming && (changeInfo.url || changeInfo.status === 'complete')) {
        if (changeInfo.url) saveArmedTab(tabId);
        onNewPage(tabId);
    }

    if (changeInfo.status === 'complete') {
        if (tabId === explicitlyDisarmedTabId && tab.url && !matchesAutoArm(tab.url)) {
            explicitlyDisarmedTabId = null;  // tab navigated away; lift suppression
        }

        if (armedTabId === null && autoArmEnabled && tab.url && matchesAutoArm(tab.url) &&
                tabId !== explicitlyDisarmedTabId) {
            arm(tabId);
        }
    }
});

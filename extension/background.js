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

// The site (origin) the armed tab is on. Saved along with its ID, see saveArmedTab().
let armedSite = null;

// True while arm() has claimed a tab whose page is not ready for requests yet.
let arming = false;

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
// or when the 400 ms timer fires without a disconnect (fallback for idle hosts).
// Checked by onDisconnect to distinguish "host not found" from "host stopped".
let hostConfirmed = false;

// Pending 400 ms confirmation timer for the connection connect() most recently
// opened. Module-scoped so disarm() can cancel it: calling port.disconnect()
// ourselves does not fire our own onDisconnect, so a timer left running would
// outlive its connection and mark a later one as confirmed.
let confirmTimer = null;

// The reason the tab was last disarmed, and which tab it was.
// Only shown in the popup when the popup is open on that same tab,
// so unrelated tabs see a neutral "No tab is currently armed." instead.
let lastDisarmReason  = null;
let lastDisarmedTabId = null;

// Auto-arm: site on which a tab is automatically armed when it loads.
// Kept in sync with storage so onUpdated can check without a storage round-trip.
let autoArmUrl      = null;
let autoArmEnabled  = false;
let autoArmHostname = null; // cached siteKey() of autoArmUrl; null disables auto-arm

browser.storage.onChanged.addListener((changes) => {
    if ('autoArmUrl' in changes) {
        autoArmUrl = changes.autoArmUrl.newValue ?? null;
        syncAutoArmHostname();
    }
    if ('autoArmEnabled' in changes) autoArmEnabled = changes.autoArmEnabled.newValue ?? false;
});

// Restore armed state after an extension reload or browser restart, then run the
// auto-arm startup scan if no previously armed tab was restored.
browser.storage.local.get(['armedTabId', 'armedSite', 'autoArmUrl', 'autoArmEnabled']).then(async ({ armedTabId: savedId, armedSite: savedSite, autoArmUrl: savedUrl, autoArmEnabled: savedEnabled }) => {
    autoArmUrl = savedUrl ?? null;
    syncAutoArmHostname();
    autoArmEnabled = savedEnabled ?? false;

    if (savedId != null) {
        // Tab IDs only mean something until the browser closes: the next session hands
        // out the same numbers again. If the tab is not on the site that was armed, the
        // ID belongs to some other tab now, and arming that would open it up to callers.
        const tab = await browser.tabs.get(savedId).catch(() => null);
        const found = tab && savedSite && originOf(tab.url) === savedSite;
        if (found && await arm(savedId) !== false) return; // armed, or the user stepped in
        if (armedTabId !== null) return;
        browser.storage.local.remove(['armedTabId', 'armedSite']);
    }

    if (autoArmHostname && autoArmEnabled) {
        const tabs = await browser.tabs.query({});
        if (armedTabId !== null) return;
        for (const tab of tabs) {
            if (!tab.url || !matchesAutoArm(tab.url)) continue;
            if (tab.discarded) {
                // Force the tab to load so onUpdated fires and arms it.
                browser.tabs.reload(tab.id).catch(() => {});
            } else if (tab.status === 'complete') {
                arm(tab.id);
            }
            // status === 'loading': onUpdated catches it when complete.
            return;
        }
    }

    if (savedId != null) {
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
    thisPort.onMessage.addListener(onRequestFromHost);

    // Reset confirmation state for this new connection.
    // Give the host 400 ms to stay alive as a fallback: if the host binary is
    // missing, Firefox disconnects the port within milliseconds, and hostConfirmed
    // will still be false when onDisconnect fires. For hosts that do receive
    // requests, onRequestFromHost sets hostConfirmed = true immediately on the
    // first message, before the timer fires.
    // Capture armedTabId now: if the user arms a different tab before the timer fires,
    // armedTabId will have changed and we must not fire a stale "Armed" notification.
    hostConfirmed = false;
    clearTimeout(confirmTimer);
    const armedTabAtConnect = armedTabId;
    confirmTimer = setTimeout(() => {
        confirmTimer = null;
        hostConfirmed = true;
        if (armedTabId !== null && armedTabId === armedTabAtConnect) {
            notify('FetchGate Armed', 'Tab is ready - requests will be routed through this tab.');
        }
    }, 400);

    thisPort.onDisconnect.addListener((_) => {
        // Guard: if port was already replaced (by disarm() nulling it eagerly or by a
        // new connect() call), this is a stale callback from the old connection - ignore it.
        if (port !== thisPort) return;
        clearTimeout(confirmTimer);
        confirmTimer = null;
        const err = thisPort.error;
        console.log('[FetchGate] Native host disconnected.', err ? err.message : '');
        port = null;
        if (armedTabId !== null) {
            showBadge(armedTabId);
            if (!hostConfirmed && err) {
                notify('FetchGate - Host Not Found',
                       'The native host could not be started. Open the popup and press ? for setup instructions.');
            } else if (!hostConfirmed) {
                // No error means the browser did start the host, and it quit by itself.
                // The usual reason: another browser's host already has the port.
                notify('FetchGate - Host Quit',
                       'The native host started but quit right away. If a tab is armed in another browser, disarm it there first, then reconnect.');
            } else {
                notify('FetchGate - Native Host Disconnected',
                       'The host process has stopped. Click the toolbar button to reconnect.');
            }
        }
    });

    console.log('[FetchGate] Connecting to native host...');
}

// Forward the request to the armed tab's content script, then send the
// response back to the host.
// The host sends an envelope: { __fg_id: N, req: "ESCAPED_JSON" }.
// __fg_id is echoed in every response so the host can match replies to
// requests and discard stale ones. req is parsed with JSON.parse() here,
// which validates JSON structure before anything reaches the content script.
async function onRequestFromHost(msg) {
    // A message from the host proves it started successfully.
    // Set now so onDisconnect doesn't misreport a fast-running host as "not found".
    hostConfirmed = true;

    const id        = msg.__fg_id;
    // Capture the port that delivered this request. The fetch() is async and may
    // outlive the current port (e.g. if the host disconnects and reconnects before
    // the fetch resolves). Replying to the originating port rather than the current
    // global port prevents late replies from leaking into a newer host session.
    const replyPort = port;

    function reply(r) {
        if (replyPort) {
            try { replyPort.postMessage(r); }
            catch (_) { console.error('[FetchGate] Cannot reply - port disconnected mid-request.'); }
        } else {
            console.error('[FetchGate] Cannot reply - originating port disconnected.');
        }
    }

    let request;
    try {
        request = JSON.parse(msg.req);
    } catch (e) {
        reply({ __fg_id: id, error: 'invalid request JSON: ' + e.message });
        return;
    }

    if (armedTabId === null) {
        reply({ __fg_id: id, error: 'no tab is armed' });
        return;
    }

    try {
        const response = await browser.tabs.sendMessage(armedTabId, request);
        reply({ __fg_id: id, ...(response ?? { error: 'no response from content script' }) });
    } catch (e) {
        reply({ __fg_id: id, error: e.message });
    }
}

// ─── Tab arming ──────────────────────────────────────────────────────────────

// The armed tab's badge. Firefox clears it on every navigation, so it is set again
// after each page load - by then the host may be gone, so never assume it is there.
function showBadge(tabId) {
    const connected = port !== null;
    browser.browserAction.setBadgeText({ text: connected ? 'ON' : 'ERR', tabId });
    browser.browserAction.setBadgeBackgroundColor({ color: connected ? '#00aa00' : '#cc0000', tabId });
}

// Remember the armed tab, so that reloading or updating the extension does not lose it.
function saveArmedTab(tabId, site) {
    armedSite = site;
    browser.storage.local.set({ armedTabId: tabId, armedSite: site });
}

// Put the content script into a tab. Resolves to the origin it runs on, or to null if
// the page does not allow it. Only the script's own return value proves that it ran:
// on some pages (about:support, about:addons) Firefox reports success without running it.
//
// A tab also refuses scripts while the server has not answered yet, or when one page
// replaces another before it has loaded. So a refusal only counts once the tab has
// finished loading; until then keep trying, unless the attempt is outdated.
async function inject(tabId, attempt) {
    while (attempt === armAttempt) {
        let loading = false;
        let problem = 'the page did not run the script';
        try {
            loading = (await browser.tabs.get(tabId)).status === 'loading';
            const [site] = await browser.tabs.executeScript(tabId, { file: 'content_script.js' });
            if (site) return site;
        } catch (e) {
            problem = e.message;
        }
        if (!loading) {
            console.error('[FetchGate] Script injection failed:', problem);
            return null;
        }
        await new Promise(resolve => setTimeout(resolve, 200));
    }
    return null;
}

// Arm a tab while no other is armed. Resolves to true once it is armed, to false if its
// page cannot be used, and to undefined if another tab is armed or this was cancelled.
async function arm(tabId) {
    if (armedTabId !== null) return;
    explicitlyDisarmedTabId = null;   // user is arming; lift the explicit-disarm suppression
    // Claim the slot synchronously before any await to prevent concurrent arm() calls
    // from both passing the armedTabId === null guard in onUpdated or the startup scan.
    // If injection fails, the slot is released so future auto-arm attempts can retry.
    armedTabId = tabId;
    arming = true;
    const attempt = ++armAttempt;
    const site = await inject(tabId, attempt);
    if (attempt !== armAttempt) return; // disarmed meanwhile; the state is not ours any more
    arming = false;
    if (!site) {
        armedTabId = null;
        return false; // leave badge unchanged; tab is not armed
    }

    lastDisarmReason = null;
    saveArmedTab(tabId, site);

    if (!port) {
        // connect() defers the "Armed" notification by 400 ms so that if the host
        // immediately fails, only one "host not found" notification fires instead of
        // "Armed" followed immediately by "disconnected".
        connect();
    } else {
        // Port already alive - host is confirmed running, notify immediately.
        notify('FetchGate Armed', 'Tab is ready - requests will be routed through this tab.');
    }
    showBadge(tabId);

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
               'The browser does not let extensions work on this page. Its own pages, PDFs, raw JSON and error pages cannot be armed.');
    }
}

function disarm(tabId, reason, releaseHost = false) {
    armedTabId        = null;
    arming            = false;
    armAttempt++;     // whoever still waits for this tab's page is outdated
    lastDisarmReason  = reason || null;
    lastDisarmedTabId = tabId;
    browser.storage.local.remove(['armedTabId', 'armedSite']);
    browser.browserAction.setBadgeText({ text: '', tabId });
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
    if (reason) notify('FetchGate Disarmed', reason);
    console.log('[FetchGate] Tab disarmed:', tabId);
}

function reconnect() {
    if (armedTabId === null || arming || port) return;
    connect();
    // connect() never touches the badge, so without this it stays ERR while the
    // popup reads port as live and reports "Host: connected".
    // If the host fails again, onDisconnect puts ERR back.
    showBadge(armedTabId);
}

// Called by popup.js - let variables are not properties of window,
// so bg.armedTabId / bg.port would return undefined.
function getState() {
    return { armedTabId, arming, portConnected: !!port, lastDisarmReason, lastDisarmedTabId };
}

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

function syncAutoArmHostname() {
    autoArmHostname = siteKey(autoArmUrl);
}

function matchesAutoArm(tabUrl) {
    return autoArmHostname !== null && siteKey(tabUrl) === autoArmHostname;
}

// If the armed tab is closed, clear state.
browser.tabs.onRemoved.addListener((tabId) => {
    if (tabId === armedTabId) {
        disarm(tabId, 'The armed tab was closed.', true);
    }
});

// If the armed tab navigates to a new page, re-inject the content script
// (the previous page's content script is destroyed on navigation).
// If re-injection fails (e.g. navigated to a privileged page), disarm so
// the badge does not falsely show ON for a tab that cannot serve requests.
// Also auto-arms any tab that finishes loading on the configured hostname
// when no tab is currently armed.
browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    // While the tab is still being armed, arm() itself waits for the page.
    if (tabId === armedTabId && !arming && changeInfo.status === 'complete') {
        const attempt = armAttempt;
        inject(tabId, attempt).then(site => {
            // Guard: the user may have disarmed (or armed a different tab) while the
            // script was being injected. Only act if this tab is still armed.
            if (attempt !== armAttempt) return;
            if (site) {
                if (site !== armedSite) saveArmedTab(tabId, site);
                // Re-apply the badge - Firefox resets per-tab badge text on navigation.
                showBadge(tabId);
                return;
            }
            // Only disarm when the tab is genuinely on a privileged page where
            // content-script injection is impossible (about:, chrome:, etc.).
            // For normal HTTPS pages, injection failures are transient (SPA
            // navigation mid-flight) and should not disrupt the armed state -
            // the existing content script usually still works.
            const url = tab.url || '';
            if (!url || /^(about:|chrome:|moz-extension:|resource:|file:)/.test(url)) {
                disarm(tabId, 'The tab navigated to a restricted page - re-arm to continue.');
            }
        });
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

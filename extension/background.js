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

// The last tab the user was on - updated by onActivated so the popup can
// find it even when opening a popup shifts the "current window" context.
let lastActiveTabId = null;
browser.tabs.query({ active: true, currentWindow: true }).then(([t]) => { if (t) lastActiveTabId = t.id; });
browser.tabs.onActivated.addListener(({ tabId }) => { lastActiveTabId = tabId; });

// Auto-arm: hostname from which a tab is automatically armed when it loads.
// Kept in sync with storage so onUpdated can check without a storage round-trip.
let autoArmUrl      = null;
let autoArmEnabled  = false;
let autoArmHostname = null; // cached hostname from autoArmUrl; null disables auto-arm

browser.storage.onChanged.addListener((changes) => {
    if ('autoArmUrl' in changes) {
        autoArmUrl = changes.autoArmUrl.newValue ?? null;
        syncAutoArmHostname();
    }
    if ('autoArmEnabled' in changes) autoArmEnabled = changes.autoArmEnabled.newValue ?? false;
});

// Restore armed state after an extension reload or browser restart, then run the
// auto-arm startup scan if no previously armed tab was restored.
browser.storage.local.get(['armedTabId', 'autoArmUrl', 'autoArmEnabled']).then(async ({ armedTabId: savedId, autoArmUrl: savedUrl, autoArmEnabled: savedEnabled }) => {
    autoArmUrl = savedUrl ?? null;
    syncAutoArmHostname();
    autoArmEnabled = savedEnabled ?? false;

    if (savedId != null) {
        try {
            await browser.tabs.get(savedId);
            await arm(savedId);
            if (armedTabId !== null) return;
        } catch (_) {
            browser.storage.local.remove('armedTabId');
        }
    }

    if (!autoArmHostname || !autoArmEnabled) return;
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
        break;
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
            browser.browserAction.setBadgeText({ text: 'ERR', tabId: armedTabId });
            browser.browserAction.setBadgeBackgroundColor({ color: '#cc0000', tabId: armedTabId });
            if (!hostConfirmed) {
                notify('FetchGate - Host Not Found',
                       'The native host could not be started. Open the popup and press ? for setup instructions.');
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

async function arm(tabId) {
    if (armedTabId !== null) return;
    explicitlyDisarmedTabId = null;   // user is arming; lift the explicit-disarm suppression
    // Claim the slot synchronously before any await to prevent concurrent arm() calls
    // from both passing the armedTabId === null guard in onUpdated or the startup scan.
    // If injection fails, the slot is released so future auto-arm attempts can retry.
    armedTabId = tabId;
    try {
        await browser.tabs.executeScript(tabId, { file: 'content_script.js' });
    } catch (e) {
        console.error('[FetchGate] Script injection failed:', e.message);
        armedTabId = null;
        return; // leave badge unchanged; tab is not armed
    }

    lastDisarmReason = null;
    browser.storage.local.set({ armedTabId: tabId });
    browser.browserAction.setBadgeText({ text: 'ON', tabId });
    browser.browserAction.setBadgeBackgroundColor({ color: '#00aa00', tabId });

    if (!port) {
        // connect() defers the "Armed" notification by 400 ms so that if the host
        // immediately fails, only one "host not found" notification fires instead of
        // "Armed" followed immediately by "disconnected".
        connect();
    } else {
        // Port already alive - host is confirmed running, notify immediately.
        notify('FetchGate Armed', 'Tab is ready - requests will be routed through this tab.');
    }

    console.log('[FetchGate] Tab armed:', tabId);
}

function disarm(tabId, reason, releaseHost = false) {
    armedTabId        = null;
    lastDisarmReason  = reason || null;
    lastDisarmedTabId = tabId;
    browser.storage.local.remove('armedTabId');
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
    if (armedTabId === null || port) return;
    // Restore the ON badge before reconnecting: onDisconnect set it to ERR and
    // connect() never touches the badge, so without this the badge stays ERR
    // while the popup reads port as live and reports "Host: connected".
    // If the host fails again, onDisconnect puts ERR back.
    browser.browserAction.setBadgeText({ text: 'ON', tabId: armedTabId });
    browser.browserAction.setBadgeBackgroundColor({ color: '#00aa00', tabId: armedTabId });
    connect();
}

// Called by popup.js - let variables are not properties of window,
// so bg.armedTabId / bg.port would return undefined.
function getState() {
    return { armedTabId, portConnected: !!port, lastDisarmReason, lastDisarmedTabId };
}

// Returns the tab the user was on when they opened the popup.
// popup.js cannot query this itself - opening the popup shifts the
// "current window" context so any query there returns the popup window (no tabs).
async function getActiveTab() {
    if (lastActiveTabId !== null) {
        try { return await browser.tabs.get(lastActiveTabId); } catch (_) {}
    }
    // Fallback: find the active tab in a focused normal browser window.
    const windows = await browser.windows.getAll({ populate: true, windowTypes: ['normal'] });
    const win = windows.find(w => w.focused) || windows[0];
    return win?.tabs?.find(t => t.active) || null;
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
        if (armedTabId === tab.id && port !== null) {
            disarm(tab.id, 'Tab has been disarmed.', true);
        } else {
            if (armedTabId !== null) {
                // Don't fire "switched" when reconnecting the same tab from ERR state.
                disarm(armedTabId, armedTabId === tab.id ? null : 'Switched to a different tab.');
            }
            arm(tab.id);
        }
    });
});

// ─── Tab lifecycle ───────────────────────────────────────────────────────────

function syncAutoArmHostname() {
    if (!autoArmUrl) { autoArmHostname = null; return; }
    try {
        const o = new URL(autoArmUrl).origin;
        autoArmHostname = o !== 'null' ? o : null;
    } catch (_) {
        autoArmHostname = null;
    }
}

function matchesAutoArm(tabUrl) {
    if (!autoArmHostname) return false;
    try {
        return new URL(tabUrl).origin === autoArmHostname;
    } catch (_) {
        return false;
    }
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
    if (tabId === armedTabId && changeInfo.status === 'complete') {
        browser.tabs.executeScript(tabId, { file: 'content_script.js' })
               .then(() => {
                   // Guard: the user may have disarmed (or armed a different tab) while
                   // executeScript was awaiting. Only act if this tab is still armed.
                   if (tabId !== armedTabId) return;
                   // Re-apply the badge - Firefox resets per-tab badge text on navigation.
                   browser.browserAction.setBadgeText({ text: 'ON', tabId });
                   browser.browserAction.setBadgeBackgroundColor({ color: '#00aa00', tabId });
               })
               .catch(e => {
                   console.error('[FetchGate] Re-inject after navigation failed:', e.message);
                   if (tabId !== armedTabId) return;
                   // Only disarm when the tab is genuinely on a privileged page where
                   // content-script injection is impossible (about:, chrome:, etc.).
                   // For normal HTTPS pages, injection failures are transient (SPA
                   // navigation mid-flight) and should not disrupt the armed state —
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

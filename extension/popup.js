'use strict';

const dot          = document.getElementById('dot');
const statusLabel  = document.getElementById('status-label');
const statusDetail = document.getElementById('status-detail');
const actionBtn    = document.getElementById('action-btn');
const shortcutVal  = document.getElementById('shortcut-val');
const shortcutRow  = document.getElementById('shortcut-row');
const autoarmRight = document.getElementById('autoarm-right');
const autoarmUnder = document.getElementById('autoarm-under');

let currentTab = null;

// Have background.js do something. By message, because in a private window the popup
// has no direct access to the background page.
const background = (call, ...args) => browser.runtime.sendMessage({ call, args });

async function init() {
    // The tab in the window this popup belongs to. Ask from here, not from the background
    // page: with several windows open, only the popup knows which one it is in.
    [currentTab] = await browser.tabs.query({ active: true, currentWindow: true });

    await renderStatus();

    // Refresh status while the popup is open - catches arm/disarm via keyboard shortcut.
    setInterval(renderStatus, 750);

    await refreshShortcut();
    shortcutRow.addEventListener('click', startRecording);
    await refreshAutoArm();
}

let shown = null; // what the popup shows, to leave it alone while nothing changes

async function renderStatus() {
    const state = await background('getState');
    const { armedTabId, arming, pageBlocked, host, lastDisarmReason, lastDisarmedTabId } = state;

    let armedTab = null;
    if (armedTabId !== null) {
        try { armedTab = await browser.tabs.get(armedTabId); } catch (_) {}
    }

    const now = JSON.stringify([state, domain(armedTab)]);
    if (now === shown) return;
    shown = now;

    const onThisTab = currentTab && armedTabId === currentTab.id;
    const other     = onThisTab ? '' : ' (other tab)';

    if (armedTabId === null) {
        const onDisarmedTab = currentTab && currentTab.id === lastDisarmedTabId;
        setStatus('disarmed', 'Disarmed', (onDisarmedTab && lastDisarmReason) || 'No tab is currently armed.');
        setBtn('arm', 'Arm this tab', armThisTab);
        return;
    }

    if (arming) {
        // The page is still loading.
        setStatus('disarmed', 'Arming…' + other, domain(armedTab), 'Waiting for the page to load.');
    } else if (host === 'off') {
        setStatus('error', onThisTab ? 'Armed - host disconnected' : 'Armed' + other,
                  domain(armedTab), hostLine('not running'), hint('Press ? for setup instructions.'));
    } else if (pageBlocked) {
        setStatus('error', 'Armed' + other,
                  domain(armedTab), 'FetchGate cannot work on this page.', hint('Requests fail until the tab leaves it.'));
    } else {
        setStatus(host === 'on' ? 'armed' : 'disarmed', 'Armed' + other,
                  domain(armedTab), hostLine(host === 'on' ? 'connected' : 'starting…'));
    }

    if (!onThisTab) {
        setBtn('switch', 'Arm this tab instead', armThisTab);
    } else if (arming) {
        setBtn('disarm', 'Cancel', () => background('disarm', armedTabId, 'Arming was cancelled.', true));
    } else if (host === 'off') {
        setBtn('reconnect', 'Reconnect', () => background('reconnect'));
    } else {
        setBtn('disarm', 'Disarm', () => background('disarm', armedTabId, 'Tab has been disarmed.', true));
    }
}

async function armThisTab() {
    if (currentTab) await background('armByUser', currentTab.id);
}

async function refreshShortcut() {
    const cmds = await browser.commands.getAll();
    const cmd  = cmds.find(c => c.name === 'toggle-arm');
    shortcutVal.textContent = cmd?.shortcut || 'Not set';
}

let recording      = false;
let autoarmEditing = false;
let recordingCancel = null;

function startRecording() {
    if (recording) return;
    recording = true;
    shortcutVal.textContent = 'Press keys…';
    shortcutVal.className = 'recording';

    // Auto-cancel after 8 s if the user walks away without pressing anything.
    let autoCancel = setTimeout(() => cancel(), 8000);

    function recordingError(msg) {
        shortcutVal.textContent = msg;
        shortcutVal.className = 'error';
        setTimeout(() => {
            if (recording) {
                shortcutVal.textContent = 'Press keys…';
                shortcutVal.className = 'recording';
            }
        }, 1200);
    }

    function onKey(e) {
        if (autoarmEditing) return;
        e.preventDefault();
        e.stopPropagation();

        if (e.key === 'Escape') { cancel(); return; }
        if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return;

        const shortcut = eventToShortcut(e);
        if (!shortcut)                      { recordingError('Key not supported'); return; }
        if (FIREFOX_RESERVED.has(shortcut)) { recordingError('Unavailable shortcut'); return; }

        // Pause input during async API call - keep recording=true so a concurrent
        // startRecording() call is still blocked, but remove the listener so
        // keypresses during the API round-trip don't queue up.
        document.removeEventListener('keydown', onKey, true);
        clearTimeout(autoCancel);

        shortcutVal.textContent = shortcut;

        browser.commands.update({ name: 'toggle-arm', shortcut })
            .then(async () => {
                const cmds   = await browser.commands.getAll();
                const actual = cmds.find(c => c.name === 'toggle-arm')?.shortcut;
                if (actual === shortcut) {
                    stop();
                    shortcutVal.className = 'success';
                    background('startShortcutVerification', shortcut);
                    setTimeout(() => window.close(), 800);
                } else {
                    resume();
                    recordingError('Unavailable shortcut');
                }
            })
            .catch(() => {
                resume();
                recordingError('Unavailable shortcut');
            });
    }

    function resume() {
        autoCancel = setTimeout(() => cancel(), 8000);
        document.addEventListener('keydown', onKey, true);
    }

    function cancel() { stop(); refreshShortcut(); }
    recordingCancel = cancel;

    function stop() {
        recording = false;
        recordingCancel = null;
        clearTimeout(autoCancel);
        shortcutVal.className = '';
        document.removeEventListener('keydown', onKey, true);
    }

    // No blur listener - browser action popups close on outside click (listeners
    // are GC'd automatically). A blur listener would cancel recording on every
    // desktop notification, making the feature unusable.
    document.addEventListener('keydown', onKey, true);
}

// First-pass filter for universally certain Firefox shortcuts.
// Kept intentionally small - Ctrl+Shift combos were removed because Firefox
// version differences caused too many false positives. Runtime verification
// (startShortcutVerification in background.js) catches everything else reliably.
const FIREFOX_RESERVED = new Set([
    'Ctrl+A','Ctrl+C','Ctrl+V','Ctrl+X','Ctrl+Z','Ctrl+Y',
    'Ctrl+N','Ctrl+T','Ctrl+W','Ctrl+L','Ctrl+R','Ctrl+F',
    'Ctrl+H','Ctrl+U','Ctrl+M',
    'Ctrl+Shift+N','Ctrl+Shift+T','Ctrl+Shift+W',
    'Ctrl+1','Ctrl+2','Ctrl+3','Ctrl+4','Ctrl+5',
    'Ctrl+6','Ctrl+7','Ctrl+8','Ctrl+9',
    'F1','F5','F11',
    'Alt+F4','Alt+Left','Alt+Right',
]);

function eventToShortcut(e) {
    if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return null;

    const parts = [];
    if (e.ctrlKey)  parts.push('Ctrl');
    if (e.altKey)   parts.push('Alt');
    if (e.shiftKey) parts.push('Shift');

    const special = {
        F1:'F1',F2:'F2',F3:'F3',F4:'F4',F5:'F5',F6:'F6',
        F7:'F7',F8:'F8',F9:'F9',F10:'F10',F11:'F11',F12:'F12',
        ' ':'Space',ArrowUp:'Up',ArrowDown:'Down',
        ArrowLeft:'Left',ArrowRight:'Right',
        Insert:'Insert',Delete:'Delete',
        Home:'Home',End:'End',PageUp:'PageUp',PageDown:'PageDown',
        ',':'Comma','.':'Period',
    };

    let main = special[e.key];
    if (!main && /^[a-zA-Z0-9]$/.test(e.key)) main = e.key.toUpperCase();
    // With Shift, or on a keyboard that is not English, the key gives another character:
    // "!" or "ě" instead of a digit. Shortcuts go by what is printed on an English one.
    if (!main) main = /^(?:Key|Digit)([A-Z0-9])$|^(Comma|Period)$/.exec(e.code)?.slice(1).find(Boolean);
    if (!main) return null;

    // Firefox requires Ctrl or Alt for letter/number keys (Shift alone is not enough)
    if (!e.ctrlKey && !e.altKey && !/^F\d+$/.test(main)) return null;

    parts.push(main);
    return parts.join('+');
}

// Page titles come from web pages, so everything here is added as text, never as HTML.
function domain(tab) {
    if (!tab) return ' - ';
    try {
        return new URL(tab.url).hostname || tab.title || ' - ';
    } catch (_) {
        return tab.title || ' - ';
    }
}

function element(tag, className, text) {
    const e = document.createElement(tag);
    e.className = className;
    e.textContent = text;
    return e;
}

function hint(text) { return element('span', 'hint', text); }

function hostLine(state) {
    const line = element('span', '', `Host: ${state} `);
    const help = element('button', 'host-help', '?');
    help.title = 'Setup instructions';
    help.addEventListener('click', () => browser.tabs.create({ url: browser.runtime.getURL('help.html') }));
    line.append(help);
    return line;
}

function setStatus(dotState, label, ...lines) {
    dot.className = `dot-${dotState}`;
    statusLabel.textContent = label;
    statusDetail.textContent = '';
    lines.forEach((line, i) => statusDetail.append(...(i ? [document.createElement('br')] : []), line));
}

function setBtn(style, label, action) {
    actionBtn.className = `btn-${style}`;
    actionBtn.textContent = label;
    // Wait for the answer before closing: closing at once could cut the message off.
    actionBtn.onclick = async () => { await action(); window.close(); };
}

// ── Auto-arm ─────────────────────────────────────────────────────────────────

async function refreshAutoArm() {
    if (autoarmEditing) return;
    const { autoArmUrl, autoArmEnabled } = await browser.storage.local.get(['autoArmUrl', 'autoArmEnabled']);
    renderAutoArm(autoArmUrl || null, !!autoArmEnabled);
}

// The label row holds only the controls; the URL (or the edit field) goes on
// the line beneath it, where it has the full popup width. Both containers must
// be cleared on every render or a stale URL survives under a fresh state.
function renderAutoArm(url, enabled) {
    autoarmRight.textContent = '';
    autoarmUnder.textContent = '';
    if (!url) {
        const btn = element('button', 'aa-btn', 'Set');
        // Suggest the site this tab is on. It gets selected, so typing replaces it.
        btn.addEventListener('click', () => startAutoArmEdit(/^https?:/.test(currentTab?.url) ? new URL(currentTab.url).origin : ''));
        autoarmRight.appendChild(btn);
        return;
    }

    const urlSpan = element('span', '', url);
    urlSpan.id = 'autoarm-url';
    urlSpan.title = url;

    const changeBtn = element('button', 'aa-btn', '✎');
    changeBtn.title = 'Change URL';
    changeBtn.addEventListener('click', () => startAutoArmEdit(url, enabled));

    const toggleBtn = element('button', enabled ? 'aa-btn on' : 'aa-btn', enabled ? 'on' : 'off');
    toggleBtn.title = enabled ? 'Auto-arm enabled – click to disable' : 'Auto-arm disabled – click to enable';
    toggleBtn.addEventListener('click', async () => {
        try {
            await browser.storage.local.set({ autoArmEnabled: !enabled });
        } finally {
            refreshAutoArm();
        }
    });

    autoarmRight.append(changeBtn, toggleBtn);
    autoarmUnder.appendChild(urlSpan);
}

function startAutoArmEdit(currentUrl, knownEnabled) {
    if (recordingCancel) recordingCancel();
    autoarmEditing = true;
    autoarmRight.textContent = '';
    autoarmUnder.textContent = '';

    const input = document.createElement('input');
    input.type = 'text';
    input.id = 'autoarm-input';
    input.value = currentUrl;
    input.placeholder = 'https://…';

    const saveBtn = element('button', 'aa-btn', '✓');
    saveBtn.title = 'Save';
    saveBtn.addEventListener('click', () => commitAutoArm(input.value.trim(), knownEnabled));

    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter')  { e.preventDefault(); commitAutoArm(input.value.trim(), knownEnabled); }
        if (e.key === 'Escape') { autoarmEditing = false; refreshAutoArm(); }
    });

    autoarmRight.appendChild(saveBtn);
    autoarmUnder.appendChild(input);
    input.focus();
    if (currentUrl) input.select();
}

async function commitAutoArm(raw, knownEnabled) {
    if (!raw) {
        try {
            await browser.storage.local.remove(['autoArmUrl', 'autoArmEnabled']);
        } catch (_) {}
        finally {
            autoarmEditing = false;
            refreshAutoArm();
        }
        return;
    }
    let url = raw;
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    try {
        new URL(url);
    } catch (_) {
        const input = document.getElementById('autoarm-input');
        if (input) {
            input.style.borderColor = '#cc3333';
            setTimeout(() => { if (input) input.style.borderColor = ''; }, 800);
        }
        return; // stay in edit mode on invalid URL
    }
    try {
        await browser.storage.local.set({ autoArmUrl: url, autoArmEnabled: knownEnabled ?? true });
    } catch (_) {}
    finally {
        autoarmEditing = false;
        refreshAutoArm();
    }
}

init();

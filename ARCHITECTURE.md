# Architecture

## Project Overview

FetchGate is a Firefox/LibreWolf WebExtension that bridges an external process to a live, logged-in browser tab. Two modes: execute authenticated `fetch()` calls (fetch mode) or run arbitrary JavaScript (JS mode) inside the tab, inheriting its full session state. Target platform: GNU/Linux only.

Use case: extracting your own data from websites that actively prevent it.

Three native host implementations are provided - Java, Python TCP, and Python embedded. All work with the same, unchanged extension.

## Architecture

### Java host

```
External Caller (any language)
    ↓ newline-delimited JSON over TCP localhost:9919
Java Native Host  (src/)
    ↓ browser.runtime.connectNative() - Firefox Native Messaging (stdin/stdout)
Background Script (background.js)
    ↓ browser.tabs.sendMessage()
Content Script (content_script.js)
    - executes fetch() or arbitrary JS in tab context, inherits session state
    ↑ returns result to background → native host → caller
```

The Java host is a TCP server on `localhost:9919`. Firefox launches it when a tab is armed. It runs until that tab is disarmed by the user or closed, or Firefox exits; switching to another tab keeps it running. Callers connect over TCP; one connection can send multiple requests.

Can also be run via Docker (no JDK required) - see `Dockerfile` and INSTALL.md.

### Python host (embedded)

```
Your Python Script  (host_py/)
    - the script IS the native host; Firefox launches it directly
    ↓ Firefox Native Messaging (stdin/stdout)
Background Script (background.js)
    ↓ browser.tabs.sendMessage()
Content Script (content_script.js)
    - executes fetch() or arbitrary JS in tab context
    ↑ returns result to background → script
```

Firefox launches the Python script when the tab is armed. The script calls `fg.fetch()` as many times as it needs (fetch mode or JS mode) and exits. No TCP port. The script IS the native host.

### Python TCP host

```
External Caller (any language)
    ↓ newline-delimited JSON over TCP  localhost:9919
fetchgate_tcp_host.py  (host_py/)
    - Firefox launches it directly; no JDK needed
    ↓ Firefox Native Messaging (stdin/stdout)
Background Script (background.js)
    ↓ browser.tabs.sendMessage()
Content Script (content_script.js)
    - executes fetch() or arbitrary JS in tab context
    ↑ returns result to background → native host → caller
```

Same TCP interface as the Java host, except that it closes the connection after each response: callers open a new one for every request. Firefox launches `fetchgate_tcp_host.py` as the NM host; it binds `localhost:9919` and proxies between TCP clients and the browser tab. Use this when Java is not available.

## IPC

Firefox Native Messaging - 4-byte little-endian length header + UTF-8 JSON payload over stdin/stdout. Firefox accepts at most 1 MB per message from the host. FetchGate limits replies in the other direction to the same size.

**Request envelope** (host → extension):
```json
{"__fg_id": 1, "req": "{\"method\":\"GET\",\"url\":\"/\"}"}
```
`__fg_id` is a per-request correlation ID. `req` is the caller's JSON serialised as a string so `background.js` can delegate structural validation to `JSON.parse()`. `background.js` echoes `__fg_id` in every reply so the host can match responses and discard stale ones. Both modes use the same envelope.

**Design constraint**: Keep the extension code minimal and dumb. Do not put validation or complex logic in JavaScript. Offload all of that to the native host.

## Message Format

### Fetch mode
Request (caller → extension via native host):
```json
{ "method": "GET", "url": "/api/v2/user/profile", "headers": {"Accept": "application/json"} }
```

Response:
```json
{ "status": 200, "statusText": "OK", "headers": {"content-type": "application/json"}, "body": "..." }
```

### JS mode
Request:
```json
{ "js": "const r = await fetch('/api/orders'); return r.json();" }
```

Response:
```json
{ "result": "..." }
```

Strings pass through as-is; all other values are JSON.stringify'd. Errors in both modes are returned as `{ "error": "..." }`.

## Extension UI

The toolbar popup and keyboard shortcut system have several non-obvious implementation details worth understanding.

### Tab detection in the popup

popup.js finds its tab with `browser.tabs.query({ active: true, currentWindow: true })`. The question has to be asked there and not in background.js: for the popup, `currentWindow` is the window it was opened in, while the background page belongs to no window. Up to 0.3.6 the background page answered with the tab that was activated last. With two windows open that could be a tab in the other one, and the popup armed it.

### Accessing background state from the popup

`browser.runtime.getBackgroundPage()` returns the background page's `window` object. Variables declared with `let` or `const` in background.js are **not** properties of `window` - they are module-level bindings invisible to the popup. Only `function` declarations (which are hoisted onto `window`) and `var` variables are accessible via `bg.functionName`.

This is why `getState()` and `armByUser()` in background.js are declared as `function`, not as arrow functions assigned to `const`. The popup reads armed state as `bg.getState()` - one call returns a plain object snapshot rather than exposing mutable variables directly.

### Live polling

The popup renders its state immediately on open, then calls `setInterval(renderStatus, 750)`. This makes it reflect arm/disarm triggered by keyboard shortcut while the popup is open - without any message-passing infrastructure. Button handlers are attached via `actionBtn.onclick = handler` (assignment, not `addEventListener`), so each 750 ms poll replaces the previous handler instead of stacking duplicates.

### Shortcut verification state machine

`browser.commands.update()` silently accepts some shortcuts that Firefox or the desktop environment ultimately blocks - the API call resolves successfully, but the key is never delivered to the extension. After setting a shortcut, `startShortcutVerification()` enters a 10-second verification window:

- The next `commands.onCommand` fire within 10 s → shortcut confirmed.
- No fire within 10 s → warning notification telling the user to try a different key.

This catches the gap between "API accepted it" and "the key actually works."

### Races while the content script is being injected

`executeScript` waits until the page has loaded, which can take seconds. Meanwhile the user may disarm the tab or arm another one, and the late result must not touch the new state. Comparing tab IDs is not enough, because the same tab can be disarmed and armed again. Instead, every `arm()` and `disarm()` increases `armAttempt`, and whoever has waited compares it:

```js
const attempt = ++armAttempt;
const site = await inject(tabId, attempt);
if (attempt !== armAttempt) return; // disarmed meanwhile; the state is not ours any more
```

`onUpdated` does the same when it re-injects the script after a navigation.

### Did the content script really run?

`executeScript` succeeding does not prove it. On some pages (`about:support`, `about:addons`), and in Firefox also when a page is replaced while it is still loading, it resolves to `[null]` although nothing ran. So `inject()` only believes the content script's own return value: the origin of the page. A refusal is final only once the tab has finished loading; until then `inject()` tries again.

### Restoring the armed tab

The armed tab is saved as an ID plus its site (origin), and restored only if the tab with that ID is on that site. The ID alone is not safe: each browser session counts tab IDs from 1 again, so after a crash the saved ID can belong to any other tab, which callers would then get access to.

### Requests on a page that goes away

A page that is left stops running its scripts, so its requests would never be answered. Since callers wait in line for the host, one missing answer would hold up all of them. The content script therefore answers whatever is still open with an error on `pagehide`.

## Components / Deliverables

- `extension/manifest.json` - WebExtension manifest (permissions: `nativeMessaging`, `notifications`, `storage`, `activeTab`, `tabs`, `<all_urls>`)
- `extension/background.js` - manages "armed tab" state, Native Messaging connection, routes messages to content script
- `extension/content_script.js` - executes `fetch()` or arbitrary JS in tab context, returns result
- `extension/popup.html` - toolbar popup markup
- `extension/popup.js` - popup logic: state display, button actions, inline shortcut recorder
- `src/` - Java native host: TCP server on `localhost:9919`, NM framing, request lifecycle
- `Dockerfile` - multi-stage build for Java host; no JDK needed on the host machine
- `host_py/fetchgate.py` - Python NM client library; import and call `FetchGate().fetch()`
- `host_py/example.py` - template Python script to copy and customise
- `host_py/fetchgate_tcp_host.py` - Python TCP host; replacement for the Java host, no JDK needed
- `fetchgate.json` - NM manifest template for Java host
- `fetchgate_py.json` - NM manifest template for embedded Python host
- `fetchgate_tcp_py.json` - NM manifest template for Python TCP host
- All three NM manifests install to `~/.mozilla/native-messaging-hosts/fetchgate.json` (mutually exclusive)

## Key Behaviours

- User arms a tab via the toolbar popup (**Arm this tab** button) or keyboard shortcut (default **Ctrl+Alt+B**, configurable) - badge shows ON (green) or ERR (red)
- Desktop notifications fire on arm, disarm, and native host disconnect
- Only one tab can be armed at a time; arming a second tab disarms the first
- Auto-arm: if a site is set in the popup, a tab that finishes loading on it is armed, unless another tab is armed or the user has just disarmed this one
- Request timeout: 30 seconds (Java host and Python TCP host; the Python library has none unless `fetch()` is given `timeout=`)
- A tab being "armed" is the single source of truth held by the background script
- Full serialized reply capped at 1 MB (UTF-8 bytes) - measured as JSON.stringify of the entire reply object

## Build & Run

```bash
# Java: compile directly
javac -d out src/*.java
# Java: run via Docker (no JDK required)
docker build -t fetchgate .

# Java: run tests (66 tests, no external dependencies)
javac -d out src/*.java tests/*.java
java  -cp out TestRunner

# Python: run tests (no external dependencies)
python3 host_py/test_fetchgate.py          # 37 tests - NM library, example
python3 host_py/test_fetchgate_tcp_host.py # 26 tests - Python TCP host

# Extension: run tests (29 tests, Node 18+, no external dependencies)
node --test tests/extension.test.mjs
```

`out/` is gitignored. Python 3.6+, JDK 21+.

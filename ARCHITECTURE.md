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

The Java host is a TCP server on `localhost:9919`. Firefox launches it when a tab is armed. It runs until that tab is disarmed by the user or closed, or Firefox exits; switching to another tab keeps it running. Callers connect over TCP; one connection can send multiple requests. Every caller has a thread of its own, but only one request at a time goes to Firefox; the others wait for their turn.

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

Firefox Native Messaging - 4-byte little-endian length header + UTF-8 JSON payload over stdin/stdout. Firefox accepts at most 1 MB per message from the host. In the other direction it would take up to 4 GB, but it gets slow: 7 s for 32 MB, 20 s for 50 MB. FetchGate limits replies to 32 MB.

**Request envelope** (host → extension):
```json
{"__fg_id": 1, "max_reply": 33554432, "req": "{\"method\":\"GET\",\"url\":\"/\"}"}
```
`__fg_id` is a per-request correlation ID, and always the first field: the Java host recognises its reply by the first characters. `max_reply` is the size of the largest reply the host can take, in bytes. The extension updates itself, a host does not, so it must not send more than 1 MB to a host that does not mention `max_reply`: hosts up to version 0.3.7 drop the connection at that. `req` is the caller's JSON serialised as a string so `background.js` can delegate structural validation to `JSON.parse()`. `background.js` echoes `__fg_id` in every reply so the host can match responses and discard stale ones. Both modes use the same envelope.

**Ready message** (host → extension):
```json
{"__fg_ready": true}
```
The TCP hosts send it once, when their port is open. The embedded host does not: it has nothing to wait for. Extensions up to version 0.3.8 take it for a broken request and answer with an error that has no ID, which every host discards.

**Design constraint**: Keep the extension code minimal and dumb. Do not put validation or complex logic in JavaScript. Offload all of that to the native host.

## Message Format

### Fetch mode
Request (caller → extension via native host):
```json
{ "method": "GET", "url": "/api/v2/user/profile", "headers": {"Accept": "application/json"} }
```

Response:
```json
{ "status": 200, "statusText": "OK", "url": "https://example.com/api/v2/user/profile", "redirected": false, "headers": {"content-type": "application/json"}, "body": "..." }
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

Strings pass through as-is; all other values are JSON.stringify'd. Errors in both modes are returned as `{ "error": "..." }`, in JS mode with the `line` of the code if the browser knows it.

## Extension UI

The toolbar popup and keyboard shortcut system have several non-obvious implementation details worth understanding.

### Tab detection in the popup

popup.js finds its tab with `browser.tabs.query({ active: true, currentWindow: true })`. The question has to be asked there and not in background.js: for the popup, `currentWindow` is the window it was opened in, while the background page belongs to no window. Up to 0.3.6 the background page answered with the tab that was activated last. With two windows open that could be a tab in the other one, and the popup armed it.

### How the popup talks to the background page

By message: `browser.runtime.sendMessage({ call: 'getState', args: [] })`. Up to 0.3.7 it called the functions of the background page directly, through `browser.runtime.getBackgroundPage()`. In a private window that returns `null`, and the popup stayed empty.

`background.js` answers only the calls listed in `POPUP_CALLS`, and only if `sender.url` is the popup and `sender.tab` is not set, which means that the popup is not open in a tab or in a frame of a page. Content scripts can send messages as well, and they run code for callers.

### Keeping callers away from the extension

The code of JS mode runs in the content script, which has `browser.storage` and `browser.runtime` like every part of an extension. With `browser.storage` a caller could change the auto-arm address and so get a tab on another site armed. `content_script.js` therefore deletes `browser` and `chrome` as soon as its listener is in place. Nothing that is added to it may need them later.

Every page of the extension has the same functions. Up to version 0.3.8 a caller could load `popup.html` into a frame of the armed tab and use them there, because a content script may reach into the frames of its own extension. `frame-ancestors 'none'` in the manifest's `content_security_policy` forbids to show any page of FetchGate in a frame.

### Live polling

The popup renders its state immediately on open, then calls `setInterval(renderStatus, 750)`. This makes it reflect arm/disarm triggered by keyboard shortcut while the popup is open. If nothing has changed since the last time, it leaves the page alone, so that the keyboard focus and a tooltip stay where they are. Button handlers are attached via `actionBtn.onclick = handler` (assignment, not `addEventListener`), so a new state replaces the previous handler instead of adding another one.

### Shortcut verification state machine

`browser.commands.update()` silently accepts some shortcuts that Firefox or the desktop environment ultimately blocks - the API call resolves successfully, but the key is never delivered to the extension. After setting a shortcut, `startShortcutVerification()` enters a 10-second verification window:

- The next `commands.onCommand` fire within 10 s → shortcut confirmed.
- No fire within 10 s → warning notification telling the user to try a different key.

This catches the gap between "API accepted it" and "the key actually works."

### Races while the content script is being injected

`executeScript` waits until the page has loaded, which can take seconds. Meanwhile the user may disarm the tab or arm another one, and the late result must not touch the new state. Comparing tab IDs is not enough, because the same tab can be disarmed and armed again. Instead, every `arm()` and `disarm()` increases `armAttempt`, and whoever has waited compares it:

```js
const attempt = ++armAttempt;
const site = await inject(tabId, () => attempt === armAttempt, true);
if (attempt !== armAttempt) return; // disarmed meanwhile; the state is not ours any more
```

`onNewPage()` does the same when it puts the script into the next page. There a second counter, `newPages`, makes sure that what was found out about one page is not applied to the one after it.

### When is the host ready?

If there is no host, Firefox closes the port within milliseconds. If there is one, nothing tells the extension that it has opened its TCP port, unless the host says so with its ready message. `connect()` takes any message as proof, also a request. Without one it assumes after a while that a silent host is fine: after 400 ms, or after 10 seconds if the host has sent its ready message the last time (`hostSaysReady`, which is saved). So a slow host, for example in Docker, does not get the green badge before it can be reached, and an old one does not have to wait for it.

A host that cannot get the port has to end within those 400 ms. `BIND_TIMEOUT` in the Python TCP host depends on that.

### Did the content script really run?

`executeScript` succeeding does not prove it. On some pages (`about:support`, `about:addons`), and in Firefox also when a page is replaced while it is still loading, it resolves to `[null]` although nothing ran. So `inject()` only believes the content script's own return value: the origin of the page. A refusal is final only once the tab has finished loading; until then `inject()` tries again.

A tab can also have no page at all: the browser has unloaded it, or has not loaded it yet after a restart, or it has crashed. A crashed tab keeps its address and only pretends to run the script. `inject()` tells these cases apart by its result (`null`: the page does not allow it, `undefined`: there is no page) and reloads such a tab once, if it is asked to. Arming and requests ask for that. `onNewPage()` does not, or a page that crashes on loading would be reloaded over and over.

### Each request is sent only once

The script goes away with every page, so it may be missing when a request arrives. `runInArmedTab()` therefore calls `inject()` before every request. Usually that only confirms that the script is there, which takes about 1 ms; otherwise it puts it back. After 20 seconds it gives up. That is less than the 30 of the hosts: a request must not run when its caller has long been told that it failed.

The request itself is sent only once, because running it twice could do damage. The error "Receiving end does not exist" does not prove that nobody has received it: the browser reports the same if the page crashes while it is working on the request.

### Two kinds of fetch()

A content script has its own `fetch()` and that of the page, `content.fetch()`. Its own may read every site, but the browser sends its requests without `Origin` and `Referer`. Many sites refuse a `POST` like that (Django does by default). The page's `fetch()` sends both, but has to follow the rules for web pages.

`send()` is the `fetch()` of both modes. It uses the page's for everything but `GET` and `HEAD` if it goes to the page's own site, and our own for the rest. With `GET` there is nothing to gain, and a service worker of the site could answer with an old copy.

- **The page's security policy** can forbid the page to send anything. Then the request goes out through our own `fetch()`. But the error does not tell whether it was stopped before or after it was sent: if the policy only stops a redirect, the browser reports the same, and the site has dealt with the request already. So `isForbidden()` asks again in a way that sends nothing (`only-if-cached`) and waits for the browser to report a violation. Only then does our own `fetch()` send the request.
- **A redirect to another site** ends in a `NetworkError`, as for the page itself. Nothing tells us about it reliably, so the error message mentions the possibility.
- **The answer** belongs to the page, and code outside the page can do little with such an object: it cannot even add something to the data in it. `ownCopy()` makes a response of our own from it.

### Restoring the armed tab

The armed tab is saved as an ID, its site (origin) and its address. The ID alone is not safe: each browser session counts tab IDs from 1 again, so after a restart the saved ID can belong to any other tab, which callers would then get access to. So only tabs on the saved site count, and of these rather the ones on the saved page. That is why the address is saved again for every page the armed tab goes to. They also have to be in the same container: the same page in another container can be logged in to a different account. The ID only decides between tabs on the same page. If it is still not clear which tab it was, none is armed and the user is asked.

If the tab is found but its page cannot be used, it stays armed, as it would without the restart (`wasArmed` in `arm()`). Perhaps there is just no network yet.

When a window is closed, `tabs.onRemoved` cannot tell whether the whole browser is quitting. The port is closed at once in any case, but the saved tab is forgotten only if the browser still has a window after 3 seconds. Otherwise a normal quit would lose the armed tab, which a crash does not.

For a tab in a private window only the ID is saved: nothing about private pages may be written to the disk.

### Requests on a page that goes away

A page that is left stops running its scripts, so its requests would never be answered. Since callers wait in line for the host, one missing answer would hold up all of them. The content script therefore answers whatever is still open with an error on `pagehide`.

The browser cancels the requests of the page even earlier, when the tab starts to load the next page. That can be a second before `pagehide`, and looks like a problem of the network. `background.js` counts these moments (`pageLoads`), so that the caller learns the real reason.

### The connection of the embedded host

Firefox talks to a host through its stdin and stdout. An embedded script shares them with its own `print()`, with libraries, and with every program it starts: one stray line breaks the connection, and a program that reads its input swallows replies. `FetchGate()` therefore moves the connection to file descriptors of its own, which other programs do not inherit, and puts stderr and `/dev/null` in the old places. The TCP host uses the same class.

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

- User arms a tab via the toolbar popup (**Arm this tab** button) or keyboard shortcut (default **Ctrl+Alt+B**, configurable) 
- The badge shows ON (green) only if requests can work: the host has proved that it runs, and the page lets the content script in. Otherwise it shows … (grey) while the host starts, or ERR (red)
- If the armed tab goes to a page that does not allow scripts (PDF, error page), it stays armed and works again after it. Only the browser's own pages and local files disarm it
- Desktop notifications fire on arm, disarm, and native host disconnect
- Only one tab can be armed at a time; arming a second tab disarms the first
- Auto-arm: if a site is set in the popup, a tab that finishes loading on it is armed, unless another tab is armed or the user has just disarmed this one
- Request timeout: 30 seconds (Java host and Python TCP host, can be changed with `FETCHGATE_TIMEOUT`; the Python library has none unless `fetch()` is given `timeout=`)
- A tab being "armed" is the single source of truth held by the background script
- Full serialized reply capped at 32 MB (UTF-8 bytes), or 1 MB for old hosts - measured as JSON.stringify of the entire reply object
- Text is decoded as UTF-8, or as declared in `Content-Type` if it is not valid UTF-8

## Build & Run

```bash
# Java: compile directly
javac -d out src/*.java
# Java: run via Docker (no JDK required)
docker build -t fetchgate .

# Java: run tests (no external dependencies)
javac -d out src/*.java tests/*.java
java  -cp out TestRunner

# Python: run tests (no external dependencies)
python3 host_py/test_fetchgate.py          # NM library, example
python3 host_py/test_fetchgate_tcp_host.py # Python TCP host

# Extension: run tests (Node 18+, no external dependencies)
node --test tests/extension.test.mjs
```

`out/` is gitignored. Python 3.6+, JDK 21+.

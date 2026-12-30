# FetchGate

<p align="center">
  <img src="docs/popup_states.png" alt="FetchGate popup states - disarmed, armed, armed on other tab" width="760">
</p>

A Firefox WebExtension that bridges an external process to a live,
logged-in browser tab - execute authenticated HTTP requests or run arbitrary
JavaScript inside the tab, inheriting its full session state.

## What it does

When you are logged into a website, the browser holds session state - cookies,
tokens, TLS client certificates - that is not directly accessible to an external
program. FetchGate bridges that gap by turning an armed browser tab into a
programmable endpoint for your code.

Two modes are supported:

**Fetch mode** - your code sends a request spec; the extension executes the
corresponding `fetch()` inside the active tab and returns the full HTTP response:
status code, headers, and body. Because the request runs inside the tab's
JavaScript context, it inherits all session state automatically. No credentials
need to be extracted or replayed.

**JS mode** - your code sends a JavaScript snippet; the extension executes it as
an `async` function body inside the tab and returns the result. This lets you do
anything the tab's JavaScript context can do: traverse the DOM, call internal
APIs that are not reachable from outside the browser, aggregate data across
multiple requests, or run logic that depends on live page state.

**Target use case:** extracting your own data from websites that have accounts
but no public API, or that actively block third-party HTTP clients.

**Platform:** GNU/Linux only.

## Choosing a host

FetchGate requires a *native host* - a process that Firefox launches to bridge
the extension and your code. Three implementations are provided:

| | Java host | Python TCP host | Python embedded host |
|---|---|---|---|
| Location | `src/` | `host_py/fetchgate_tcp_host.py` | `host_py/example.py` |
| Requires | JDK 21+, **or Docker** | Python 3.6+ | Python 3.6+ |
| How it works | Persistent TCP server on `localhost:9919`; any caller connects over TCP | Same TCP interface as the Java host; Firefox launches it directly - no JDK or Docker needed | Firefox launches your script directly; the script IS the host |
| Good for | Callers in any language, interactive use, multiple scripts | Callers in any language when Java is not available | A single Python script with a specific job |
| Start it | Firefox starts it automatically when you arm a tab | Firefox starts it automatically when you arm a tab | Firefox starts it automatically when you arm a tab |

All three hosts speak the same protocol to the extension. The extension code is
identical regardless of which host you use.

## Architecture

### Java host

```
Your code (any language)
    │
    │  newline-delimited JSON  ·  TCP localhost:9919
    │
    ▼
Java native host  (src/)
    │
    │  Firefox Native Messaging  ·  4-byte LE length-prefixed JSON on stdin/stdout
    │
    ▼
background.js
    │
    │  browser.tabs.sendMessage()
    │
    ▼
content_script.js
    └─ runs fetch() or arbitrary JS in the tab, returns result up the chain
```

Firefox launches the Java host automatically when you arm a tab. It runs as a
server on `localhost:9919` until you disarm or close that tab, or quit Firefox;
switching to another tab keeps it running. You connect to it from any language
over plain TCP. A single TCP connection supports multiple sequential requests -
connect, send as many requests as you need, then disconnect.

### Python TCP host

```
Your code (any language)
    │
    │  newline-delimited JSON  ·  TCP localhost:9919
    │
    ▼
fetchgate_tcp_host.py  (host_py/)  - Firefox launches this directly
    │
    │  Firefox Native Messaging  ·  4-byte LE length-prefixed JSON on stdin/stdout
    │
    ▼
background.js
    │
    │  browser.tabs.sendMessage()
    │
    ▼
content_script.js
    └─ runs fetch() or arbitrary JS in the tab, returns result up the chain
```

Python replacement for the Java host. Firefox launches `fetchgate_tcp_host.py`
when you arm a tab; it binds `localhost:9919` and proxies between TCP clients and
the browser. Callers that open a new connection for every request work with both
hosts. Multiple concurrent TCP connections are accepted and handled in threads;
NM access is serialised internally.

### Python embedded host

```
Your Python script  (host_py/)
    │
    │  Firefox Native Messaging  ·  stdin/stdout  (your script IS the host)
    │
    ▼
background.js
    │
    │  browser.tabs.sendMessage()
    │
    ▼
content_script.js
    └─ runs fetch() or arbitrary JS in the tab, returns result up the chain
```

Firefox launches your Python script when you arm a tab. The script calls
`fg.fetch()` as many times as it needs, then exits. Arming the tab is
the trigger that runs the script - there is no separate server to start.

## How it works internally

**Native Messaging protocol:** Firefox communicates with the native host using
its [Native Messaging][nm] protocol - each message is a 4-byte little-endian
unsigned integer (payload length in bytes) followed by a UTF-8 JSON payload,
sent over the process's stdin/stdout. Firefox accepts messages of up to 1 MB from
the host. FetchGate limits replies in the other direction to the same size.

**Request envelope:** every request the host sends to Firefox is wrapped in a
controlled outer object:

```json
{"__fg_id": 1, "req": "{\"method\":\"GET\",\"url\":\"/\"}"}
```

`__fg_id` is a per-request integer used for reply correlation. `req` is the
caller's JSON serialised as a string - `background.js` calls
`JSON.parse(msg.req)` to validate and unpack it. This keeps JSON structure
validation inside the JavaScript engine and ensures `__fg_id` appears only in
the outer layer, eliminating false-positive response matching. `background.js`
echoes `__fg_id` in every reply; the host matches by ID and discards stale
replies left over from timed-out requests. Both fetch mode and JS mode use this
same envelope - only the contents of `req` differ (`{"url":...}` vs `{"js":...}`).

**Extension permissions:**
- `nativeMessaging` - required to call `browser.runtime.connectNative()`.
- `activeTab` - grants script-injection rights on the tab the user just
  clicked. Sufficient for the initial arm, but expires after the click gesture.
- `<all_urls>` - required for re-injection when the armed tab navigates. The
  `tabs.onUpdated` listener calls `browser.tabs.executeScript` outside a user
  gesture, so `activeTab` no longer applies; a host permission is needed.
  Without it, navigation would silently leave the tab without a content script
  while the badge still shows ON.
- `tabs` - grants access to tab lifecycle events (`onUpdated`, `onRemoved`)
  and ensures `changeInfo.status` is populated in `onUpdated` callbacks, which
  FetchGate uses to detect when a navigation has completed and re-inject the
  content script.
- `notifications` - sends desktop notifications when a tab is armed or
  disarmed, and when the native host process disconnects unexpectedly.
- `storage` - persists the armed tab's ID and site in `browser.storage.local`, so
  that reloading or updating the extension does not lose the armed tab. After a
  browser crash the tab is armed again only if it is still on that site: a new
  browser session gives out the same tab IDs again, so the saved one may belong
  to a different tab by then. If so, a notification asks you to arm it again.

**Design constraint:** the extension is intentionally minimal. Its only job is
to execute what the native host asks - a `fetch()` call or a JavaScript snippet
 -  and return the result. Semantic validation, error handling, and business logic
belong in the native host or the caller.

## Message format

There are two request modes: **fetch** and **js**. The presence of `"js"` selects
JS mode; otherwise fetch mode is used.

### Fetch mode

Run a `fetch()` call inside the tab and return the full HTTP response.

```json
{ "method": "GET", "url": "/api/v2/user/profile", "headers": {"Accept": "application/json"} }
```

| Field | Required | Description |
|---|---|---|
| `url` | yes | Absolute URL, or relative to the page in the tab |
| `method` | no | HTTP method - defaults to `GET` |
| `headers` | no | Object of additional request headers |
| `body` | no | Request body string (for POST, PUT, etc.) |
| `credentials` | no | `"same-origin"` (default), `"include"`, or `"omit"` |

Response:

```json
{ "status": 200, "statusText": "OK", "headers": {"content-type": "application/json"}, "body": "..." }
```

`body` is always a string - parse it according to `content-type`.

### JS mode

Execute arbitrary JavaScript in the tab context and return the result.

```json
{ "js": "const r = await fetch('/api/orders'); const d = await r.json(); return d;" }
```

| Field | Required | Description |
|---|---|---|
| `js` | yes | JavaScript code to execute (function body - may use `await` and `return`) |

The code runs as the body of an `async` function. Use `return` to pass a value
back to the caller. Strings are returned as-is; all other values are
`JSON.stringify`'d. No `return` (or `return` with no value) yields an empty string.

Response:

```json
{ "result": "..." }
```

**Isolated world:** the code runs in the content script's sandbox. It has full
access to the DOM and `fetch()` (inheriting the tab's cookies and session state),
but cannot read JavaScript variables set by the page's own scripts
(e.g. `window.angular`, `window.__PRELOADED_STATE__`).

Errors are returned as `{ "error": "..." }` in both modes rather than thrown.

## Requirements

- GNU/Linux
- Firefox, Firefox Developer Edition, Firefox Nightly, or LibreWolf
- **Java host:** JDK 21+, **or Docker** (no JDK needed - the image compiles and runs the host)
- **Python TCP host:** Python 3.6+
- **Python embedded host:** Python 3.6+

## Installation

Full step-by-step instructions for all hosts are in **[INSTALL.md](INSTALL.md)**.

### Step 1 - Install the extension

Download **[fetchgate-0.3.7.xpi](https://github.com/simddev/FetchGate/releases/latest)** from the Releases page, then install it in Firefox or LibreWolf using either method:

- **Drag and drop:** drag the `.xpi` file into any browser window and click **Add** when prompted.
- **From the Add-ons Manager:** open `about:addons`, click the gear icon ⚙ → **Install Add-on From File**, and select the `.xpi`.

Then pin the FetchGate icon to the toolbar via the extensions (puzzle-piece) menu. The extension persists across browser restarts - no re-loading needed.

> The extension is also available on [Firefox Add-ons (AMO)](https://addons.mozilla.org/en-US/firefox/addon/fetchgate/) - search for **FetchGate** or install directly from the listing. Installing from AMO gives automatic updates.

> **Developers:** you can also load the extension without installing it by going to `about:debugging → This Firefox → Load Temporary Add-on` and selecting `extension/manifest.json`. Temporary add-ons do not survive browser restarts.

### Step 2 - Install a host

Choose one host and follow its quick summary below. Full instructions are in [INSTALL.md](INSTALL.md).

**Java host - quick summary (JDK):**
1. `javac -d out src/*.java`
2. Create `~/bin/fetchgate.sh` pointing at the compiled classes; `chmod +x` it
3. Copy `fetchgate.json` to `~/.mozilla/native-messaging-hosts/fetchgate.json`
   and set `"path"` to your launcher script

**Java host - quick summary (Docker, no JDK required):**
1. `docker build -t fetchgate .`
2. Create `~/bin/fetchgate.sh` containing `exec docker run --rm -i --network=host fetchgate`; `chmod +x` it
3. Copy `fetchgate.json` to `~/.mozilla/native-messaging-hosts/fetchgate.json`
   and set `"path"` to your launcher script

**Python TCP host - quick summary (Java-free, same TCP interface):**
1. `chmod +x host_py/fetchgate_tcp_host.py`
2. Copy `fetchgate_tcp_py.json` to `~/.mozilla/native-messaging-hosts/fetchgate.json`
   and set `"path"` to the absolute path of `host_py/fetchgate_tcp_host.py`
3. Arm a tab - Firefox launches the host automatically

**Python embedded host - quick summary:**
1. Copy `host_py/example.py` and `host_py/fetchgate.py` to the same permanent
   folder; `chmod +x` the example
2. Edit it with your fetch calls (keep the `from fetchgate import FetchGate` line)
3. Copy `fetchgate_py.json` to `~/.mozilla/native-messaging-hosts/fetchgate.json`
   and set `"path"` to your script

## Interface

FetchGate is controlled through a toolbar popup and a configurable keyboard shortcut.

### Toolbar popup

Click the FetchGate icon to open the popup. It shows the current state and
offers a single context-appropriate action:

| State | Badge | What you see | Action |
|---|---|---|---|
| Disarmed | *(none)* | No tab is armed | **Arm this tab** |
| Arming - page still loading | *(none)* | Domain · Waiting for the page to load. | **Cancel** |
| Armed - this tab | **ON** (green) | Domain · Host: connected | **Disarm** |
| Host disconnected | **ERR** (red) | Domain · Host: not running | **Reconnect** |
| Armed - other tab | **ON** or **ERR** | Other domain | **Arm this tab instead** |

The popup refreshes every 750 ms while it is open, so it always reflects the
latest state even if the tab was armed or disarmed via keyboard shortcut while
the popup was visible.

Some pages cannot be armed, because the browser does not let extensions work on
them: its own pages (`about:...`), PDFs, raw JSON, error pages and, in Firefox,
some Mozilla sites such as addons.mozilla.org. FetchGate tells you when you pick
one, and the tab that was armed before stays armed.

### Keyboard shortcut

The default shortcut is **Ctrl+Alt+B**. It toggles arm/disarm on the active tab
without opening the popup.

Up to version 0.3.5 the default was Ctrl+Shift+F. Firefox 159 and newer use that
combination to open the add-ons page, so it no longer reaches FetchGate. A
shortcut you have set yourself stays as it is when you update.

To change the shortcut: open the FetchGate popup → click the shortcut display
at the bottom → press the new key combination. After saving, FetchGate asks you
to press the shortcut once to verify it works - some combinations are silently
captured by Firefox or the desktop environment before the extension sees them,
and this step catches those conflicts.

### Auto-arm

FetchGate can arm a tab by itself. Open the popup, click **Set** next to
**Auto-arm this URL** and enter the address of a site. From then on, a tab that
loads this site is armed automatically, as long as no other tab is armed. This
also works for a tab that is restored when the browser starts.

- Only the site counts, not the page: `https://example.com/start` stands for all of
  `https://example.com` and `https://www.example.com`. Any other subdomain, `http`
  instead of `https`, and a different port count as a different site.
- A tab you have disarmed yourself stays disarmed until it leaves the site or you
  arm a tab again.
- Click **on** / **off** to pause it, or **✎** to change the address. To remove it,
  click **✎**, empty the field and confirm with **✓**.

## Usage

### Java host / Python TCP host

Both hosts expose the same `localhost:9919` TCP interface. Usage is identical:

1. Navigate to the site you want to query (log in if needed)
2. Click the **FetchGate** toolbar button and then **Arm this tab**, or press
   **Ctrl+Alt+B** - Firefox starts the host and the badge turns green **ON**
3. From any terminal or program, send a JSON line to `localhost:9919`:

```bash
echo '{"method":"GET","url":"/robots.txt"}' | timeout 3 nc localhost 9919
```

`timeout 3` is needed when testing against the **Java host** - it keeps the
connection open for persistent callers, so without it `nc` hangs after
receiving the response. The **Python TCP host** closes the connection after
each response, so `nc` exits cleanly without `timeout 3` (though using it is
harmless). `/robots.txt` is a safe test endpoint - it is always small. Avoid
`"url":"/"`: many homepages exceed FetchGate's 1 MB limit and will return an
error even on a healthy setup.

### Python embedded host

1. Navigate to the target site (log in if needed)
2. Click the **FetchGate** toolbar button and then **Arm this tab**, or press
   **Ctrl+Alt+B** - Firefox immediately launches your Python script; the
   badge turns green **ON** while it runs
3. Your script calls `fg.fetch()` and does whatever it needs with the results
4. When the script exits, the badge shows **ERR** - this is normal

```python
#!/usr/bin/env python3
from fetchgate import FetchGate  # fetchgate.py has to be in the same folder

fg = FetchGate()

# Save results to a file. The real stdout is the connection to Firefox: print() is
# redirected to stderr, but writing to sys.__stdout__ breaks the connection.
resp = fg.fetch({"method": "GET", "url": "/api/data"})
if "error" not in resp:
    with open("/home/you/data.json", "w", encoding="utf-8") as f:
        f.write(resp["body"])

# JS mode - run arbitrary JavaScript in the tab
resp = fg.fetch({"js": "const r = await fetch('/api/orders'); return r.json();"})
if "error" not in resp:
    with open("/home/you/orders.json", "w", encoding="utf-8") as f:
        f.write(resp["result"])
```

To run the script again, open the popup and click **Reconnect**, or press **Ctrl+Alt+B**.

## Building and testing

**Java host:**

```bash
# Compile Java source
javac -d out src/*.java

# Run the test suite (66 tests, no external dependencies)
javac -d out src/*.java tests/*.java
java  -cp out TestRunner
```

**Python hosts:**

```bash
# NM library and example (37 tests, no external dependencies)
python3 host_py/test_fetchgate.py

# Python TCP host (26 tests, no external dependencies)
python3 host_py/test_fetchgate_tcp_host.py
```

The Python hosts require no compilation. Python 3.6+ is the only requirement.

**Extension:**

```bash
# 29 tests, no external dependencies; only the tests need Node (18+)
node --test tests/extension.test.mjs
```

## Security model

**Java host / Python TCP host:** the TCP server binds exclusively to `localhost`
and is not reachable from other machines. However, **any local process that can
reach `localhost:9919`** - including other applications, scripts, and on a
multi-user system, other users - can send requests to the armed tab. There is
no authentication.

Web pages open in the browser can reach `localhost` too, but they cannot run
anything through it: both hosts close the connection as soon as they receive
something other than a JSON object, and that includes every HTTP request.

The port opens when you arm a tab. It closes when you disarm or close that tab, or
quit Firefox. Switching to another tab keeps it open. If the armed tab goes to a
page FetchGate cannot use, the tab is disarmed but the port stays open; requests
then get an error until you arm a tab again.

**Python embedded host:** there is no TCP port. Only the Python script
registered in the native messaging manifest can interact with the extension,
and only while Firefox has it running (i.e. while a tab is armed). This makes
the embedded Python host inherently more contained.

Both models are acceptable trade-offs for a personal tool on a single-user
machine. Do not run a TCP host on shared or multi-user infrastructure.

## Known limitations

- **Single caller at a time. *(Java host only)*** The host handles one TCP
  connection at a time. While a request is in flight - or while the current
  caller has the socket open without sending - no second caller can be served.
  For personal use this is fine; use short-lived connections (connect, request,
  read response, disconnect) if multiple callers need to share the service.

- **One request per connection. *(Python TCP host only)*** The Python TCP host
  closes the TCP connection after sending each response. Callers must open a
  new connection for every request. The Java host keeps connections open and
  supports multiple sequential requests per socket.

- **Single-line JSON only.** The TCP protocol is newline-delimited: each
  request must be compact JSON on a single line. Multi-line or pretty-printed
  JSON is not supported by either host. The Java host additionally requires the
  request to start with `{` and end with `}` (a JSON object, not an array or
  scalar). It answers anything else with an error and closes the connection.
  This is a security measure: a web page can make the browser send an HTTP
  request to the port, and no part of that may be executed.

- **30-second request timeout. *(Java host and Python TCP host)*** If the
  extension does not reply within 30 seconds, the host sends
  `{"error":"timeout: ..."}` and closes the connection. The in-tab `fetch()`
  continues running in the browser; the eventual late reply is discarded by ID
  matching. The limit of the Python TCP host can be changed, see
  [INSTALL.md](INSTALL.md#changing-the-port-or-the-timeout).

- **No request timeout by default. *(Python embedded host only)*** `fetch()` blocks
  until the extension replies or the Native Messaging connection closes. If the
  server being queried is slow or unresponsive, the script will block indefinitely.
  Pass `timeout=<seconds>` to get a `FetchGateTimeoutError` instead (not on Windows).

- **Leaving the page ends its requests.** If the armed tab is reloaded or goes to
  another page while a request is running, the caller gets
  `{"error":"the tab navigated away before the request finished"}`. The tab stays
  armed, and the next request runs on the new page.

- **One armed tab at a time.** The extension tracks a single armed tab. Arming
  a second tab automatically disarms the first. After a disconnect (ERR badge),
  open the popup and click **Reconnect** to restore the connection.

- **Extension reloads on browser restart - if loaded as a temporary add-on.**
  Temporary add-ons (loaded via `about:debugging`) do not survive browser
  restarts. Install the signed `.xpi` from the
  [Releases page](https://github.com/simddev/FetchGate/releases/latest) instead
  - it persists across restarts and works in Firefox and LibreWolf without any
  configuration changes.

- **Responses are limited to about 1 MB.** The content script measures the full
  serialized reply (status + headers + body, in UTF-8 JSON bytes) and returns
  `{"error":"response too large ..."}` if it exceeds 1 000 000 bytes. API responses
  are typically well under this limit; full HTML pages of content-heavy sites
  (e.g. YouTube) often exceed it.

- **Requests are not limited to the site in the armed tab.** The browser exempts
  extensions from the cross-origin rules (CORS), so a caller can read other sites
  as well. Firefox also sends the cookies it has for such a site, except those
  marked `SameSite=Lax` or `SameSite=Strict`; LibreWolf sends none. Set
  `"credentials":"omit"` if you do not want any cookies sent.

- **`Set-Cookie` response headers are never returned.** The browser hides them from
  scripts. The cookies themselves are stored as usual.

- **Response body is always decoded as UTF-8 text.** The content script reads
  the body with `response.text()`, which - per the WHATWG Fetch spec - always
  decodes using UTF-8, ignoring any charset declared in `Content-Type`. Binary
  payloads (images, PDFs, ZIPs, protobuf) will be corrupted. Pages encoded in
  non-UTF-8 charsets (Shift-JIS, Windows-1252, etc.) will also be corrupted,
  even if `Content-Type` correctly declares the encoding. The practical impact
  is low: the overwhelming majority of modern sites serve UTF-8.

- **Infinite loops in JS mode block the tab entirely.** JavaScript executed via JS mode runs on the browser's main thread inside the tab. If the code contains an infinite loop, the tab's main thread is blocked - subsequent requests to that tab, including fetch-mode requests, also hang until the user navigates away or closes the tab. The Java host and the Python TCP host return a timeout error after 30 seconds, but the loop keeps running; a script using the Python embedded host blocks indefinitely unless it passes a timeout. There is no way for the extension to interrupt running JavaScript.

- **Logs may contain sensitive data. *(Java host only)*** The Java host logs
  every request and response to stderr, truncated at 120 characters. On a
  multi-user system this output may be visible in terminal history or system
  journals. Run the host in a dedicated terminal; do not pipe stderr to
  persistent storage. The Python hosts perform no logging of request or
  response content.

## Project structure

```
src/                    Java native host (TCP bridge)
  Main.java             Entry point - redirects stdout to stderr to protect NM channel
  NativeMessaging.java  Firefox Native Messaging framing (length-prefixed JSON)
  NativeHost.java       TCP server, stdin-reader thread, full request lifecycle

host_py/                Python native hosts
  fetchgate.py          Native Messaging library; import this in your script
  example.py            Working example script to copy and customise (embedded host)
  fetchgate_tcp_host.py Python TCP host - replacement for the Java host, no JDK needed
  test_fetchgate.py     Python test suite - NM library, example (37 tests, no external framework)
  test_fetchgate_tcp_host.py  Python test suite - TCP host (26 tests, no external framework)

extension/              WebExtension - the same for every host
  manifest.json         MV2 manifest; extension ID: fetchgate@localhost
  background.js         Armed-tab state, connectNative(), message routing
  content_script.js     Executes fetch() or arbitrary JS in the tab, returns the result
  popup.html            Toolbar popup markup
  popup.js              Popup logic - state display, button actions, shortcut recorder

tests/                  Java and extension test suites (no external framework)
  TestRunner.java       Runner and output harness
  Assert.java           Assertion helpers
  NativeMessagingTest.java  NM framing protocol tests
  NativeHostTest.java       TCP↔NM bridge and request lifecycle tests
  extension.test.mjs        Extension tests - arming, restoring, popup, content script (29 tests)

ARCHITECTURE.md         Project architecture, IPC protocol, build commands, design constraints
Dockerfile              Multi-stage build for the Java host (no JDK required)
fetchgate.json          Native Messaging manifest template - Java host
fetchgate_py.json       Native Messaging manifest template - Python embedded host
fetchgate_tcp_py.json   Native Messaging manifest template - Python TCP host
INSTALL.md              Step-by-step installation guide
```

## License
  
GNU General Public License v3 - see [LICENSE](LICENSE).  
  
[nm]: https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Native_messaging  

## Contact
Any inquiries, please write to:  
simon.d.dev@proton.me  

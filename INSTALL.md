# FetchGate - Installation

## Install the extension

The extension is the same regardless of which host you use. Install it first.

Download **[fetchgate-0.3.9.xpi](https://github.com/simddev/FetchGate/releases/latest)**
from the Releases page, then install it using either method:

- **Drag and drop:** drag the `.xpi` file into any Firefox or LibreWolf window
  and click **Add** when prompted.
- **From the Add-ons Manager:** open `about:addons`, click the gear icon ⚙ →
  **Install Add-on From File**, and select the `.xpi`.

The FetchGate icon then appears in the toolbar. If it does not, pin it there via the
extensions (puzzle-piece) menu.
The extension is Mozilla-signed and persists across browser restarts - no
`about:config` changes needed, no re-loading after restarts.

> **Developers:** to load without installing, go to
> `about:debugging → This Firefox → Load Temporary Add-on` and select
> `extension/manifest.json`. Temporary add-ons do not survive browser restarts.

---

## Choose your host

FetchGate also requires a *native host* - a process that Firefox launches to
bridge the extension and your code. Pick one based on how you want to call it:

| | Java host | Python TCP host | Python embedded host |
|---|---|---|---|
| Requires | JDK 21+, **or Docker** | Python 3.6+ | Python 3.6+ |
| How your code calls it | Connect to `localhost:9919` from any language | Connect to `localhost:9919` from any language | Your Python script IS the host; Firefox launches it |
| Persistent server | Yes - runs while a tab is armed | Yes - runs while a tab is armed | No - script runs once and exits |
| Good for | Multi-script workflows, any language, interactive use | Same as Java host, when Java is not available | A single Python script with a specific job |

**Only one host can be active at a time.** All three install their configuration
to the same file: `~/.mozilla/native-messaging-hosts/fetchgate.json`. To
switch hosts, see [Switching between hosts](#troubleshooting).

---

## Java host

You can run the Java host either directly (requires JDK 21+) or via Docker
(no JDK needed).

---

### Option A - Run directly (JDK required)

#### 1. Compile

From the project root:

```bash
javac -d out src/*.java
```

Class files land in `out/`. Requires JDK 21+.

#### 2. Create the launcher script

Firefox cannot invoke `.class` files directly - the native messaging manifest
must point to an executable. Create a small shell wrapper (anywhere permanent,
e.g. `~/bin/fetchgate.sh`):

```bash
#!/bin/bash
exec java -cp "/absolute/path/to/FetchGate/out" Main
```

Replace the path with the real absolute path to your project directory. Then
make it executable:

```bash
chmod +x ~/bin/fetchgate.sh
```

The `exec` replaces the shell with the Java process so no lingering wrapper
process is left behind.

---

### Option B - Run via Docker (no JDK required)

Docker handles compilation and the Java runtime. The container shares the
host's network stack (`--network=host`) so the TCP server on `localhost:9919`
is reachable exactly like the direct installation. Linux only (matches this
project's target platform).

#### 1. Build the image

From the project root:

```bash
docker build -t fetchgate .
```

This compiles the Java source inside the build stage and produces a lean JRE
image. You only need to re-run this if the source files change.

#### 2. Create the launcher script

Create `~/bin/fetchgate.sh`:

```bash
#!/bin/bash
exec docker run --rm -i --network=host fetchgate
```

Then make it executable:

```bash
chmod +x ~/bin/fetchgate.sh
```

`--rm` removes the container automatically when Firefox closes the Native
Messaging connection. `-i` keeps stdin open for the NM framing. `--network=host`
makes `localhost:9919` inside the container identical to the host's loopback.

---

### 3. Register the native host (same for both options)

Create the directory if it does not exist:

```bash
mkdir -p ~/.mozilla/native-messaging-hosts
```

Copy the template manifest:

```bash
cp fetchgate.json ~/.mozilla/native-messaging-hosts/fetchgate.json
```

Open `~/.mozilla/native-messaging-hosts/fetchgate.json` and replace the
placeholder `path` value with the absolute path to your launcher script:

```json
"path": "/home/you/bin/fetchgate.sh"
```

Do not change the `"name"` field - it must stay `"fetchgate"` to match what
the extension asks for.

### 4. Smoke test

Install the extension first (see [Install the extension](#install-the-extension)
above),
then:

1. Open any website you are logged into
2. Click the **FetchGate** toolbar button, then **Arm this tab** - the badge turns
   green **ON**
3. In a terminal:

```bash
echo '{"method":"GET","url":"/robots.txt"}' | timeout 3 nc localhost 9919
```

You should get back a single JSON line with `status`, `headers`, and `body`.
`timeout 3` is needed because the host keeps connections open for persistent
callers - without it, `nc` hangs waiting for more data after the response.
`/robots.txt` is a good first test, because the answer is short.

---

## Python TCP host

A pure-Python replacement for the Java host. Firefox launches it as the native
host; it then opens `localhost:9919` and proxies between TCP callers and the
browser tab. It speaks the same protocol as the Java host, with one difference:
it closes the connection after each response, so a caller has to open a new one
for every request. Requires Python 3.6+ only - no Java needed.

### 1. Get the files

Clone or download the FetchGate repository. You need three files from it:

- `host_py/fetchgate_tcp_host.py` - the Python script Firefox will launch as the host
- `host_py/fetchgate.py` - the library that script uses
- `fetchgate_tcp_py.json` - a manifest template that tells Firefox where to find it

Place the two Python files in the same folder, somewhere permanent on your
machine, for example:

```
/home/you/fetchgate/fetchgate_tcp_host.py
/home/you/fetchgate/fetchgate.py
```

Make sure the first one is executable:

```bash
chmod +x /home/you/fetchgate/fetchgate_tcp_host.py
```

### 2. Register the native host

Firefox needs a manifest file that tells it where `fetchgate_tcp_host.py` lives.
Create the directory if it does not exist:

```bash
mkdir -p ~/.mozilla/native-messaging-hosts
```

Copy the template and rename it - the browser only looks for the exact filename `fetchgate.json`:

```bash
cp fetchgate_tcp_py.json ~/.mozilla/native-messaging-hosts/fetchgate.json
```

Open `~/.mozilla/native-messaging-hosts/fetchgate.json` in a text editor.
You will see a line like:

```json
"path": "/REPLACE/WITH/ABSOLUTE/PATH/TO/host_py/fetchgate_tcp_host.py"
```

Replace that placeholder with the full path to `fetchgate_tcp_host.py` - the
file you placed in step 1. For example:

```json
"path": "/home/you/fetchgate/fetchgate_tcp_host.py"
```

This is the only line you need to change. Do not rename or move `fetchgate.json`
itself - it must stay at `~/.mozilla/native-messaging-hosts/fetchgate.json`.

Firefox reads this manifest when you arm a tab and launches the script
automatically - you never need to start it manually.

### 3. Smoke test

Ensure the extension is installed (see [Install the extension](#install-the-extension)
above), then:

1. Open any website you are logged into
2. Click the **FetchGate** toolbar button, then **Arm this tab** - the badge turns
   green **ON**
3. In a terminal:

```bash
echo '{"method":"GET","url":"/robots.txt"}' | nc localhost 9919
```

You should get back a single JSON line with `status`, `headers`, and `body`.

---

## Python embedded host

### 1. Write your script

Copy the example script to a permanent location, together with the library it
uses:

```bash
mkdir -p ~/bin
cp host_py/example.py ~/bin/my_scraper.py
cp host_py/fetchgate.py ~/bin/
chmod +x ~/bin/my_scraper.py
```

Open `~/bin/my_scraper.py` and replace the `fg.fetch(...)` calls with
your own requests. The important lines to keep are:

```python
#!/usr/bin/env python3
from fetchgate import FetchGate, FetchGateError

fg = FetchGate()
```

`fetchgate.py` has to be in the same folder as your script. To use it from
somewhere else, put this above the import:
`import sys; sys.path.insert(0, "/absolute/path/to/FetchGate/host_py")`

Everything after `fg = FetchGate()` is your code. Use `fg.fetch(spec)` to
send requests and get responses. Two modes are available:

```python
# Fetch mode - run an authenticated HTTP request and get the response
resp = fg.fetch({"method": "GET", "url": "/api/data"})
print(resp["status"], resp["body"])

# JS mode - run arbitrary JavaScript in the tab and get the return value
resp = fg.fetch({"js": "return document.title"})
print(resp["result"])
```

> **Create `FetchGate()` before anything else.** Firefox talks to the script through
> stdin and stdout, and `FetchGate()` takes both for itself. From then on, whatever
> your script or a program started by it prints goes to stderr, which Firefox shows
> in the Browser Console (Ctrl+Shift+J). Save your results to a file:
>
> ```python
> with open("/home/you/result.txt", "w", encoding="utf-8") as f:
>     f.write(resp["body"])
> ```

### 2. Register the native host

```bash
mkdir -p ~/.mozilla/native-messaging-hosts
cp fetchgate_py.json ~/.mozilla/native-messaging-hosts/fetchgate.json
```

Open `~/.mozilla/native-messaging-hosts/fetchgate.json` and replace the
placeholder `path` with the absolute path to your script:

```json
"path": "/home/you/bin/my_scraper.py"
```

The script must be executable (`chmod +x`) and must have a shebang line
(`#!/usr/bin/env python3`) - Firefox uses the shebang to launch it.

### 3. Run it

1. Navigate to the target website in Firefox (log in if needed)
2. Click the **FetchGate** toolbar button, then **Arm this tab**

Firefox launches your script immediately when the tab is armed. The badge turns
green **ON** while the script runs, then **ERR** when it exits. The ERR badge
after the script exits is expected - it means the Native Messaging connection
closed because your script finished.

To run the script again, open the popup and click **Reconnect**, or press the
keyboard shortcut (**Ctrl+Alt+B** by default).

> **Firefox starts the script, not you.** There is no process to launch
> manually. Just arm the tab.

---

## Changing the port or the timeout

This applies to the Java host and the Python TCP host.

They listen on port `9919`, because that is the port every caller expects. If
something else on your machine already uses it, set the environment variable
`FETCHGATE_TCP_PORT` and point your callers at the same value.

`FETCHGATE_TIMEOUT` is the number of seconds the host waits for the browser to
answer a request before it returns an error. The default is 30.

The manifest has no place for environment variables, so set them in the script that
starts the host:

- **Java host:** add a line to `fetchgate.sh`, above the one that starts with `exec`:

  ```bash
  export FETCHGATE_TCP_PORT=9920
  ```

- **Java host with Docker:** add the setting to the command in `fetchgate.sh`:

  ```bash
  exec docker run --rm -i --network=host -e FETCHGATE_TCP_PORT=9920 fetchgate
  ```

- **Python TCP host:** write a small script like this one, make it executable
  (`chmod +x`) and set `path` in the manifest to it:

  ```bash
  #!/bin/bash
  export FETCHGATE_TCP_PORT=9920
  exec /home/you/fetchgate/fetchgate_tcp_host.py
  ```

Then disarm the tab and arm it again.

---

## Updating

The extension and the host are two separate parts. The browser takes care of the
extension if you installed it from Firefox Add-ons, but not of the host:

1. Get the new files, for example with `git pull`.
2. Java host: compile them again (`javac -d out src/*.java`, or
   `docker build -t fetchgate .`). Python hosts: if you use copies of the files in
   another folder, replace them.
3. Disarm the tab and arm it again. This starts the new host.

An old host works with a new extension and the other way round. But replies are limited
to 1 MB if one of the two is older than version 0.3.8.

---

## Troubleshooting

**A notification says "Host Not Found":**

Firefox could not start the host. Check that:
- `~/.mozilla/native-messaging-hosts/fetchgate.json` exists
- The `"path"` in that file is an absolute path to an existing file
- That file is executable (`chmod +x`)
- Firefox is not the Flatpak or Snap version: these run in a sandbox and may not be able
  to start a host

**A notification says "Host Quit", or the badge shows ERR right after arming:**

Firefox started the host, but it ended right away. Check that:
- No tab is armed in another browser - only one host can have the port
- Java host: `out/` exists and contains `.class` files (run
  `javac -d out src/*.java`), and the path in `fetchgate.sh` is correct
- Python hosts: `fetchgate.py` is in the same folder as the script, and the script
  starts with `#!/usr/bin/env python3`
- `FETCHGATE_TCP_PORT` and `FETCHGATE_TIMEOUT` are numbers, if you have set them

The Browser Console (Ctrl+Shift+J) shows what the host printed before it ended.
A script used as the embedded host can also be started in a terminal, for example
with `python3 ~/bin/my_scraper.py`. There it waits for a browser that is not there
(stop it with Ctrl+C), but import and syntax errors show up.

**The badge shows ERR, but the host is running:**

Open the popup. If it says "FetchGate cannot work on this page", the armed tab shows a
page where the browser does not let extensions work, such as a PDF, or an error page
because the site is down. FetchGate works again as soon as the tab leaves that page.

**The connection to port 9919 is refused, or nothing comes back:**

The port is only open while a tab is armed: the badge on that tab has to show **ON**.
If your program cannot connect to `localhost` although `nc` can, use `127.0.0.1`: the
hosts do not listen on IPv6.

If the badge shows **ON** and you still get no answer, open the extension's console:
`about:debugging` → **This Firefox** → find FetchGate → click **Inspect** →
**Console** tab. After arming a tab you should see:
```
[FetchGate] Connecting to native host...
[FetchGate] Tab armed: 42
```

**Requests return `{"error":"no tab is armed"}`:**

The host is running, but the tab was disarmed because it went to one of the browser's
own pages, such as `about:config`. Arm a tab again. The README explains
[the other errors](README.md#errors).

**Using two browsers (e.g. Firefox and LibreWolf):**

Both browsers can have FetchGate installed, but only one host can hold port 9919
at a time, so only one armed tab is live. Disarming in one browser shuts its host
down and frees the port, and the next browser to arm picks it up.

Arm one, disarm it, then arm the other - that works. Arming the second while the
first is still armed does not: the second host cannot get the port and exits, and
that browser shows **ERR** and a "Host Quit" notification. Disarm the first, then
click **Reconnect** in the second.

Both browsers read the same manifest at
`~/.mozilla/native-messaging-hosts/fetchgate.json`, so there is nothing to
configure separately for each.

**Switching between hosts:**

Only one host can be active at a time - all three use the filename
`~/.mozilla/native-messaging-hosts/fetchgate.json`. To switch, from the project root:

```bash
# Switch to Java host
cp fetchgate.json ~/.mozilla/native-messaging-hosts/fetchgate.json
# (edit "path" to point to fetchgate.sh)

# Switch to Python TCP host
cp fetchgate_tcp_py.json ~/.mozilla/native-messaging-hosts/fetchgate.json
# (edit "path" to point to fetchgate_tcp_host.py)

# Switch to Python embedded host
cp fetchgate_py.json ~/.mozilla/native-messaging-hosts/fetchgate.json
# (edit "path" to point to your script)
```

Then disarm the tab and arm it again. The extension does not have to be reloaded.

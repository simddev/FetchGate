#!/usr/bin/env python3
"""FetchGate Python TCP host.

A pure-Python replacement for the Java host. This script runs as the Firefox
Native Messaging host while simultaneously exposing the same TCP interface on
localhost:9919 that the Java host provides. The one difference: it closes the
connection after each response, so callers open a new one for every request.

Architecture
------------

    Caller script
        ↓ newline-delimited JSON over TCP  localhost:9919
    This script  (fetchgate_tcp_host.py)
        ↓ Firefox Native Messaging  stdin/stdout  (launched by Firefox)
    Background script → content script → fetch() / JS in the tab

Setup
-----
1. Make this file executable. If you copy it elsewhere, copy fetchgate.py to the
   same folder:
       chmod +x host_py/fetchgate_tcp_host.py

2. Edit fetchgate_tcp_py.json (project root): set "path" to the absolute path
   of this file.

3. Install the manifest - mutually exclusive with fetchgate.json (Java) and
   fetchgate_py.json (embedded Python):
       cp fetchgate_tcp_py.json ~/.mozilla/native-messaging-hosts/fetchgate.json

4. Arm a tab in Firefox - click the toolbar button, then "Arm this tab". Firefox
   launches this script, which prints "Listening on 127.0.0.1:9919" to stderr
   (visible in the Firefox Browser Console) and waits for TCP connections.

Notes
-----
- Only one NM request is in flight at a time - NM is serial by design.
  Concurrent TCP clients are accepted and handled in threads; each waits for
  the lock before forwarding to the browser.
- When Firefox closes the NM connection the process exits promptly: the
  _monitor_nm_pipe thread detects stdin EOF, sets nm_dead and closes the
  server socket, and the accept loop - which polls with select() rather than
  blocking - sees nm_dead and returns. Polling is required: closing a socket
  does not reliably wake a thread already blocked in accept().
  If a request is in flight, handle_client detects the broken pipe via
  FetchGateError and sets nm_dead; the monitor notices within POLL_INTERVAL.
- Do not write to sys.stdout after constructing FetchGate() - it is redirected
  to sys.stderr to protect the NM binary stream. All print() calls here go to
  stderr, which is what the Firefox Browser Console shows.
- A request that gets no reply within 30 seconds is answered with an error, as
  in the Java host. Without that limit it would hold the lock for good and block
  every later caller. To change it, set the environment variable
  FETCHGATE_TIMEOUT (in seconds), see "Changing the port or the timeout" in
  INSTALL.md.
"""

import json
import os
import select
import socket
import sys
import threading
import time
from pathlib import Path

# Allow importing fetchgate.py from the same directory, regardless of cwd.
sys.path.insert(0, str(Path(__file__).parent))
from fetchgate import FetchGate, FetchGateError, FetchGateSizeError, FetchGateTimeoutError


def _setting(name: str, default: float, maximum: float) -> float:
    """Read a number from the environment. End the host if it makes no sense.

    A timeout of 0 would make every request fail, and one of "inf" would break them.
    """
    text = os.environ.get(name) or str(default)
    try:
        value = float(text)
    except ValueError:
        value = 0
    if not 0 < value <= maximum:
        sys.exit(f"{name} must be a number above 0 and up to {maximum}, not {text!r}")
    return value


TCP_HOST = "127.0.0.1"
# 9919 is the port every caller expects. FETCHGATE_TCP_PORT overrides it so the
# process-level tests can run against a real host without colliding with a live
# browser session, and so a user with a port conflict has a way out.
TCP_PORT = int(_setting("FETCHGATE_TCP_PORT", 9919, 65535))
REQUEST_TIMEOUT = _setting("FETCHGATE_TIMEOUT", 30, 86400)  # seconds; same as the Java host
RECV_SIZE = 65536
MAX_RECV_BYTES = 1_048_576  # reject before calling fg.fetch() to avoid false nm_dead
POLL_INTERVAL = 0.05        # stdin-EOF and accept() tick; sets how fast we release the port
BIND_TIMEOUT = 0.15         # keep retrying the bind this long before giving up
                            # (~3x the measured release latency, and short enough that
                            #  a doomed host dies well inside the extension's 400 ms
                            #  confirmation timer)
BIND_RETRY_INTERVAL = 0.02  # gap between bind attempts


def _send(conn: socket.socket, obj: dict) -> None:
    """Write a JSON object as a newline-terminated frame to the TCP socket.

    Silently ignores OSError - the client may have disconnected before the
    response arrived, and there is nothing useful to do in that case.
    """
    try:
        conn.sendall((json.dumps(obj) + "\n").encode())
    except OSError:
        pass


def handle_client(
    conn: socket.socket,
    fg: FetchGate,
    lock: threading.Lock,
    nm_dead: threading.Event,
) -> None:
    """Serve one TCP connection: read a JSON request, proxy it via NM, reply.

    Called in a daemon thread per connection. The lock serialises access to the
    NM channel - only one fetch() runs at a time. nm_dead is set permanently
    once the NM connection to Firefox is lost so subsequent requests fail fast
    without attempting a broken fetch().
    """
    try:
        # Read bytes until a newline arrives - same framing the Java host uses.
        # bytearray.extend() is O(chunk) rather than O(total), and find() stops
        # at the first newline so a pipelined second request is not consumed.
        buf = bytearray()
        line = None
        while True:
            chunk = conn.recv(RECV_SIZE)
            if not chunk:
                if not buf:
                    return  # client disconnected without a request
                line = bytes(buf)  # the last line may come without a newline
                break
            buf.extend(chunk)
            if len(buf) > MAX_RECV_BYTES:
                _send(conn, {"error": "Request too large (exceeds 1 MB)"})
                return
            nl = buf.find(b"\n")
            if nl >= 0:
                line = bytes(buf[:nl])
                break

        try:
            req = json.loads(line.decode())
        except (ValueError, RecursionError) as exc:  # not JSON, not UTF-8, or absurd
            _send(conn, {"error": f"Malformed request: {exc}"})
            return
        if not isinstance(req, dict):
            _send(conn, {"error": "invalid request: expected a complete JSON object"})
            return

        with lock:
            if nm_dead.is_set():
                _send(conn, {"error": "NM connection to Firefox is gone"})
                return
            try:
                resp = fg.fetch(req, timeout=REQUEST_TIMEOUT)
            except FetchGateSizeError as exc:
                # Request too large for NM - connection is alive, do NOT set nm_dead.
                _send(conn, {"error": str(exc)})
                return
            except FetchGateTimeoutError as exc:
                # The browser did not answer this one - connection is alive, do NOT set nm_dead.
                _send(conn, {"error": f"{exc} after {REQUEST_TIMEOUT:g} s"})
                return
            except FetchGateError as exc:
                # NM pipe is broken - mark it so future clients fail fast.
                nm_dead.set()
                _send(conn, {"error": str(exc)})
                return

        _send(conn, resp)
    except OSError:
        pass
    finally:
        conn.close()


def _monitor_nm_pipe(
    nm_dead: threading.Event,
    lock: threading.Lock,
    srv: socket.socket,
    in_fd: int,
    discard_late_replies=None,
) -> None:
    """Set nm_dead and close srv when the NM stdin pipe reaches EOF.

    EOF is taken from POLLHUP, which a pipe reports only once every write end is
    closed. Response data reports POLLIN instead, so a reply in flight can never
    be mistaken for a disconnect.

    This used to infer EOF from "stdin is readable while no request holds the
    lock". That inference is unsound: at the tail of a normal request the reply
    still makes stdin readable just as fetch() releases the lock, so the monitor
    would declare EOF and shut down a perfectly healthy host mid-session. It fired
    after anywhere from 3 to 24 requests depending on timing.

    lock plays no part in detecting EOF. It only tells whose data is waiting: while
    a request holds it, its reply; otherwise a reply that came after its request had
    timed out, which nobody will read any more. Those go to discard_late_replies(),
    or they would stay in the pipe and keep this loop spinning until the next request.

    Closing srv makes the accept loop in serve() return, letting the process exit
    promptly so a fresh NM host instance can bind port 9919 on reconnect.
    """
    try:
        poller = select.poll()
        poller.register(in_fd, select.POLLIN | select.POLLHUP | select.POLLERR)
    except (OSError, ValueError):
        nm_dead.set()  # fd is invalid; the pipe is already gone
    else:
        while not nm_dead.is_set():
            try:
                events = poller.poll(POLL_INTERVAL * 1000)
            except (OSError, ValueError):
                nm_dead.set()
                break
            if not events:
                continue
            _, ev = events[0]
            if ev & (select.POLLHUP | select.POLLERR | select.POLLNVAL):
                nm_dead.set()
                break
            # POLLIN only: a Firefox response. If a request is in flight, fg._read()
            # owns those bytes; pause briefly so we don't spin until it drains them.
            if discard_late_replies is not None and lock.acquire(blocking=False):
                try:
                    discard_late_replies()
                finally:
                    lock.release()
            time.sleep(0.005)
    try:
        srv.close()
    except OSError:
        pass


def serve(fg: FetchGate) -> None:
    """Bind the TCP server and dispatch each incoming connection to a thread."""
    lock = threading.Lock()
    nm_dead = threading.Event()

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as srv:
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        # Retry briefly rather than exiting on the first failure. When the port is
        # handed from one browser to another the previous host can still hold it for
        # a moment - it needs one POLL_INTERVAL tick to notice its closed NM pipe and
        # another for its accept loop to return. Exiting immediately turned that short
        # overlap into "Native host disconnected" with an empty error.
        #
        # BIND_TIMEOUT must stay below the extension's 400 ms confirmation timer: a
        # host that cannot get the port has to die before the extension concludes it
        # is healthy, otherwise the badge sits on ON while nothing is listening.
        # Keeping it short also means a real conflict - the other browser still armed -
        # fails fast instead of stalling the UI.
        deadline = time.monotonic() + BIND_TIMEOUT
        while True:
            try:
                srv.bind((TCP_HOST, TCP_PORT))
                break
            except OSError as exc:
                if time.monotonic() >= deadline:
                    print(
                        f"Cannot bind to {TCP_HOST}:{TCP_PORT}: {exc}\n"
                        "  → Is the Java host or another instance already running?",
                        file=sys.stderr,
                    )
                    sys.exit(1)
                time.sleep(BIND_RETRY_INTERVAL)
        srv.listen()
        print(f"Listening on {TCP_HOST}:{TCP_PORT}", file=sys.stderr, flush=True)

        threading.Thread(
            target=_monitor_nm_pipe,
            args=(nm_dead, lock, srv, fg._in.fileno(), fg._discard_late_replies),
            daemon=True,
        ).start()

        # Poll rather than block in accept(): closing srv from the monitor thread
        # does not reliably wake a thread already blocked in accept() on Linux, so
        # the process stayed alive holding port 9919 after the NM pipe closed.
        while not nm_dead.is_set():
            try:
                readable, _, _ = select.select([srv], [], [], POLL_INTERVAL)
            except (OSError, ValueError):
                break
            if not readable:
                continue
            try:
                conn, _ = srv.accept()
            except OSError:
                break
            threading.Thread(
                target=handle_client,
                args=(conn, fg, lock, nm_dead),
                daemon=True,
            ).start()


if __name__ == "__main__":
    fg = FetchGate()
    # FetchGate() redirects sys.stdout → sys.stderr. All print() calls below
    # this point go to stderr - the Firefox Browser Console shows them.
    serve(fg)

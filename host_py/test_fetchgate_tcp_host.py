#!/usr/bin/env python3
"""Tests for host_py/fetchgate_tcp_host.py

Run from the project root:
    python3 host_py/test_fetchgate_tcp_host.py

No external dependencies - standard library only.
"""

import json
import os
import socket
import struct
import subprocess
import sys
import threading
import time
import unittest
from typing import Optional

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fetchgate import FetchGateError, FetchGateSizeError, FetchGateTimeoutError
from fetchgate_tcp_host import REQUEST_TIMEOUT, _monitor_nm_pipe, _send, handle_client


# ── Helpers ───────────────────────────────────────────────────────────────────


class MockFetchGate:
    """Minimal FetchGate stand-in that returns pre-configured responses."""

    def __init__(self, responses: list):
        self._responses = list(responses)
        self.calls = []
        self.timeouts = []

    def fetch(self, spec: dict, timeout: Optional[float] = None) -> dict:
        self.calls.append(spec)
        self.timeouts.append(timeout)
        if not self._responses:
            raise FetchGateError("no responses configured")
        r = self._responses.pop(0)
        if isinstance(r, Exception):
            raise r
        return r


def run_handle_client(
    raw_request: bytes,
    fg: MockFetchGate,
    nm_dead: Optional[threading.Event] = None,
    end_input: bool = False,
) -> Optional[dict]:
    """Send raw_request to handle_client in a thread; return parsed response.

    Uses socket.socketpair() so no network port is needed. Returns None if
    handle_client closed the connection without sending any data. end_input
    tells the host that nothing more will come, like nc -N does.
    """
    if nm_dead is None:
        nm_dead = threading.Event()
    lock = threading.Lock()
    server_sock, client_sock = socket.socketpair()
    try:
        t = threading.Thread(
            target=handle_client,
            args=(server_sock, fg, lock, nm_dead),
        )
        t.start()
        client_sock.sendall(raw_request)
        if end_input:
            client_sock.shutdown(socket.SHUT_WR)

        buf = b""
        while True:
            chunk = client_sock.recv(65536)
            if not chunk:
                break  # server closed connection
            buf += chunk
            if b"\n" in buf:
                break
        t.join(timeout=2)
        return json.loads(buf.decode().strip()) if buf.strip() else None
    finally:
        client_sock.close()


def req(obj: dict) -> bytes:
    """Encode a dict as a newline-terminated TCP request frame."""
    return (json.dumps(obj) + "\n").encode()


# ── _send ─────────────────────────────────────────────────────────────────────


class TestSend(unittest.TestCase):

    def test_writes_json_with_newline(self):
        a, b = socket.socketpair()
        try:
            _send(a, {"status": 200, "body": "ok"})
            a.close()
            data = b.recv(1024)
            self.assertTrue(data.endswith(b"\n"))
            self.assertEqual(json.loads(data.decode().strip()), {"status": 200, "body": "ok"})
        finally:
            b.close()

    def test_closed_socket_does_not_raise(self):
        a, b = socket.socketpair()
        b.close()
        _send(a, {"k": "v"})  # must not raise
        a.close()

    def test_non_ascii_encoded_correctly(self):
        a, b = socket.socketpair()
        try:
            _send(a, {"name": "Mléčné"})
            a.close()
            data = b.recv(1024)
            parsed = json.loads(data.decode().strip())
            self.assertEqual(parsed["name"], "Mléčné")
        finally:
            b.close()


# ── handle_client: happy path ─────────────────────────────────────────────────


class TestHandleClientHappyPath(unittest.TestCase):

    def test_valid_request_is_forwarded_and_response_returned(self):
        fg = MockFetchGate([{"status": 200, "body": "hello"}])
        resp = run_handle_client(req({"method": "GET", "url": "/"}), fg)
        self.assertEqual(resp, {"status": 200, "body": "hello"})

    def test_request_spec_passed_to_fg_fetch_unchanged(self):
        spec = {"method": "POST", "url": "/api", "body": "data"}
        fg = MockFetchGate([{"status": 201, "body": ""}])
        run_handle_client(req(spec), fg)
        self.assertEqual(fg.calls[0], spec)

    def test_error_response_from_fg_passed_through_as_is(self):
        """FetchGate returns {"error": "..."} for browser-side errors - pass it through."""
        fg = MockFetchGate([{"error": "no tab is armed"}])
        resp = run_handle_client(req({"url": "/"}), fg)
        self.assertEqual(resp, {"error": "no tab is armed"})

    def test_non_ascii_response_preserved(self):
        fg = MockFetchGate([{"status": 200, "body": "Mléčné a chlazené"}])
        resp = run_handle_client(req({"url": "/"}), fg)
        self.assertEqual(resp["body"], "Mléčné a chlazené")

    def test_js_mode_spec_forwarded(self):
        fg = MockFetchGate([{"result": "page title"}])
        resp = run_handle_client(req({"js": "return document.title"}), fg)
        self.assertEqual(resp, {"result": "page title"})


# ── handle_client: bad requests ───────────────────────────────────────────────


class TestHandleClientBadRequests(unittest.TestCase):

    def test_malformed_json_returns_error(self):
        fg = MockFetchGate([])
        resp = run_handle_client(b"not json at all\n", fg)
        self.assertIn("error", resp)
        self.assertIn("Malformed", resp["error"])
        self.assertEqual(fg.calls, [])  # fetch() never called

    def test_invalid_utf8_returns_error(self):
        fg = MockFetchGate([])
        resp = run_handle_client(b"\xff\xfe\n", fg)
        self.assertIn("error", resp)
        self.assertEqual(fg.calls, [])

    def test_json_that_is_not_an_object_returns_error(self):
        for raw in (b"42", b"null", b"[1]", b'"text"', b"true"):
            fg = MockFetchGate([])
            resp = run_handle_client(raw + b"\n", fg)
            self.assertEqual(resp, {"error": "invalid request: expected a complete JSON object"}, raw)
            self.assertEqual(fg.calls, [])

    def test_absurdly_nested_json_returns_error(self):
        fg = MockFetchGate([])
        resp = run_handle_client(b'{"a":' + b"[" * 200000 + b"]" * 200000 + b"}\n", fg)
        self.assertIn("Malformed", resp["error"])
        self.assertEqual(fg.calls, [])

    def test_last_line_without_newline_is_answered(self):
        # printf '{"url":"/"}' | nc -N 127.0.0.1 9919
        for raw, calls in ((b'{"url": "/"}', [{"url": "/"}]), (b'{"url": "/', [])):
            fg = MockFetchGate([{"status": 200}])
            resp = run_handle_client(raw, fg, end_input=True)
            self.assertEqual(fg.calls, calls)
            self.assertIn("status" if calls else "error", resp)

    def test_oversized_request_returns_error_without_setting_nm_dead(self):
        # A request that exceeds the 1 MB limit must be rejected before fg.fetch()
        # is called. If it reached fg.fetch(), _write() would raise FetchGateError
        # and handle_client would set nm_dead, killing the host for all future clients
        # even though the NM connection to Firefox is perfectly alive.
        nm_dead = threading.Event()
        lock = threading.Lock()
        fg = MockFetchGate([{"status": 200, "body": "should not reach"}])
        server_sock, client_sock = socket.socketpair()

        t = threading.Thread(
            target=handle_client,
            args=(server_sock, fg, lock, nm_dead),
        )
        t.start()

        # 1 MB + 1 byte of data followed by a newline.
        try:
            client_sock.sendall(b"x" * (1_048_576 + 1) + b"\n")
        except OSError:
            pass  # server may close the socket before all bytes are consumed

        buf = b""
        client_sock.settimeout(2.0)
        try:
            while True:
                chunk = client_sock.recv(65536)
                if not chunk:
                    break
                buf += chunk
                if b"\n" in buf:
                    break
        except OSError:
            pass
        finally:
            client_sock.close()

        t.join(timeout=2)

        self.assertTrue(buf.strip(), "server must send an error response")
        resp = json.loads(buf.decode().strip())
        self.assertIn("error", resp)
        self.assertFalse(nm_dead.is_set(), "nm_dead must NOT be set for an oversized request")
        self.assertEqual(fg.calls, [])

    def test_client_disconnect_before_newline_returns_nothing(self):
        """Connection closed before a complete request - no response expected."""
        fg = MockFetchGate([])
        nm_dead = threading.Event()
        lock = threading.Lock()
        server_sock, client_sock = socket.socketpair()
        try:
            # Close without sending anything - server gets immediate EOF.
            client_sock.close()
            t = threading.Thread(
                target=handle_client,
                args=(server_sock, fg, lock, nm_dead),
            )
            t.start()
            t.join(timeout=2)
            self.assertFalse(t.is_alive())
            self.assertEqual(fg.calls, [])
        except OSError:
            pass


# ── handle_client: NM failure ─────────────────────────────────────────────────


class TestHandleClientNMFailure(unittest.TestCase):

    def test_fetchgate_size_error_returns_error_without_setting_nm_dead(self):
        # FetchGateSizeError means the envelope was too large for NM - the
        # connection to Firefox is still alive. nm_dead must NOT be set.
        fg = MockFetchGate([FetchGateSizeError("Outgoing message too large: 1048700 bytes")])
        nm_dead = threading.Event()
        resp = run_handle_client(req({"url": "/"}), fg, nm_dead=nm_dead)
        self.assertIn("error", resp)
        self.assertFalse(nm_dead.is_set())

    def test_timeout_returns_error_without_setting_nm_dead(self):
        # The browser did not answer one request. The next one may well work.
        fg = MockFetchGate([FetchGateTimeoutError("timeout: no response from extension")])
        nm_dead = threading.Event()
        resp = run_handle_client(req({"url": "/"}), fg, nm_dead=nm_dead)
        self.assertIn("timeout", resp["error"])
        self.assertFalse(nm_dead.is_set())
        self.assertEqual(fg.timeouts, [REQUEST_TIMEOUT])

    def test_fetchgate_error_sets_nm_dead_and_returns_error(self):
        fg = MockFetchGate([FetchGateError("NM pipe closed")])
        nm_dead = threading.Event()
        resp = run_handle_client(req({"url": "/"}), fg, nm_dead=nm_dead)
        self.assertIn("error", resp)
        self.assertTrue(nm_dead.is_set())

    def test_nm_dead_already_set_returns_error_without_calling_fetch(self):
        fg = MockFetchGate([{"status": 200, "body": "should not reach"}])
        nm_dead = threading.Event()
        nm_dead.set()
        resp = run_handle_client(req({"url": "/"}), fg, nm_dead=nm_dead)
        self.assertIn("error", resp)
        self.assertIn("gone", resp["error"])
        self.assertEqual(fg.calls, [])  # fetch() never called

    def test_nm_dead_set_by_first_request_reported_on_second(self):
        nm_dead = threading.Event()
        lock = threading.Lock()

        fg1 = MockFetchGate([FetchGateError("NM gone")])
        fg2 = MockFetchGate([{"status": 200, "body": "should not reach"}])

        # First request kills the NM connection.
        a1, b1 = socket.socketpair()
        b1.sendall(req({"url": "/first"}))
        t1 = threading.Thread(target=handle_client, args=(a1, fg1, lock, nm_dead))
        t1.start()
        buf = b""
        while True:
            chunk = b1.recv(1024)
            if not chunk: break
            buf += chunk
            if b"\n" in buf: break
        t1.join(timeout=2)
        b1.close()
        resp1 = json.loads(buf.decode().strip())
        self.assertIn("error", resp1)
        self.assertTrue(nm_dead.is_set())

        # Second request should fail fast without touching fg2.
        a2, b2 = socket.socketpair()
        b2.sendall(req({"url": "/second"}))
        t2 = threading.Thread(target=handle_client, args=(a2, fg2, lock, nm_dead))
        t2.start()
        buf = b""
        while True:
            chunk = b2.recv(1024)
            if not chunk: break
            buf += chunk
            if b"\n" in buf: break
        t2.join(timeout=2)
        b2.close()
        resp2 = json.loads(buf.decode().strip())
        self.assertIn("error", resp2)
        self.assertEqual(fg2.calls, [])


# ── _monitor_nm_pipe ──────────────────────────────────────────────────────────


class TestMonitorNmPipe(unittest.TestCase):

    def test_eof_sets_nm_dead_and_closes_server(self):
        """Closing the write end (Firefox disconnects) → nm_dead set + srv closed."""
        r_fd, w_fd = os.pipe()
        nm_dead = threading.Event()
        lock = threading.Lock()
        srv_a, srv_b = socket.socketpair()
        try:
            t = threading.Thread(
                target=_monitor_nm_pipe,
                args=(nm_dead, lock, srv_a, r_fd),
                daemon=True,
            )
            t.start()
            os.close(w_fd)  # EOF on the read end
            t.join(timeout=3.0)
            self.assertFalse(t.is_alive(), "monitor must exit after EOF")
            self.assertTrue(nm_dead.is_set())
            self.assertEqual(srv_a.fileno(), -1, "srv must be closed by monitor")
        finally:
            try:
                os.close(r_fd)
            except OSError:
                pass
            try:
                srv_a.close()
            except OSError:
                pass
            srv_b.close()

    def test_data_while_lock_held_does_not_set_nm_dead(self):
        """Response data arriving while a request is in flight must not trigger EOF logic."""
        r_fd, w_fd = os.pipe()
        nm_dead = threading.Event()
        lock = threading.Lock()
        srv_a, srv_b = socket.socketpair()
        lock.acquire()  # simulate an in-flight request
        try:
            t = threading.Thread(
                target=_monitor_nm_pipe,
                args=(nm_dead, lock, srv_a, r_fd),
                daemon=True,
            )
            t.start()
            os.write(w_fd, b"\x04\x00\x00\x00")  # simulate Firefox response arriving
            # Monitor must not set nm_dead while lock is held.
            self.assertFalse(nm_dead.wait(timeout=0.3), "response data must not be treated as EOF")
        finally:
            # Signal the monitor to stop: set nm_dead, release lock, close pipe.
            nm_dead.set()
            lock.release()
            try:
                os.close(r_fd)
            except OSError:
                pass
            try:
                os.close(w_fd)
            except OSError:
                pass
            t.join(timeout=2.0)
            try:
                srv_a.close()
            except OSError:
                pass
            srv_b.close()

    def test_invalid_fd_sets_nm_dead_and_closes_server(self):
        """select() raising ValueError on invalid fd → nm_dead set + srv closed."""
        nm_dead = threading.Event()
        lock = threading.Lock()
        srv_a, srv_b = socket.socketpair()
        try:
            t = threading.Thread(
                target=_monitor_nm_pipe,
                args=(nm_dead, lock, srv_a, -1),  # -1 is always invalid
                daemon=True,
            )
            t.start()
            t.join(timeout=3.0)
            self.assertFalse(t.is_alive(), "monitor must exit after invalid fd")
            self.assertTrue(nm_dead.is_set())
            self.assertEqual(srv_a.fileno(), -1, "srv must be closed by monitor")
        finally:
            try:
                srv_a.close()
            except OSError:
                pass
            srv_b.close()

    def test_exits_promptly_when_nm_dead_already_set(self):
        """If nm_dead is already set before start, monitor exits without waiting on stdin."""
        r_fd, w_fd = os.pipe()
        nm_dead = threading.Event()
        nm_dead.set()
        lock = threading.Lock()
        srv_a, srv_b = socket.socketpair()
        try:
            t = threading.Thread(
                target=_monitor_nm_pipe,
                args=(nm_dead, lock, srv_a, r_fd),
                daemon=True,
            )
            t.start()
            t.join(timeout=2.0)
            self.assertFalse(t.is_alive(), "monitor must exit promptly when nm_dead already set")
        finally:
            os.close(r_fd)
            os.close(w_fd)
            try:
                srv_a.close()
            except OSError:
                pass
            srv_b.close()


# ── Process-level regression tests ────────────────────────────────────────────
#
# The two bugs these cover both shipped with the unit suite fully green, because
# every other test exercises _monitor_nm_pipe in isolation and never observes the
# real process. Both run the actual script as a subprocess on a scratch port.


HOST_SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                           "fetchgate_tcp_host.py")


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _port_listening(port: int) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.5):
            return True
    except OSError:
        return False


def _port_bindable(port: int) -> bool:
    """True if nothing holds the port. Binds instead of connecting."""
    try:
        with socket.socket() as s:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            s.bind(("127.0.0.1", port))
            return True
    except OSError:
        return False


def _wait_for_listening(p: subprocess.Popen, timeout: float = 5.0) -> bool:
    """Wait for the host's startup banner on stderr.

    Deliberately does NOT connect to the port. A connection would return from
    srv.accept(), and a thread sitting blocked in accept() is the precise state
    the zombie regression below needs to observe - probing with connect() makes
    that test pass against the very bug it exists to catch.
    """
    seen = threading.Event()

    def reader():
        assert p.stderr is not None
        for line in p.stderr:
            if b"Listening on" in line:
                seen.set()
                return

    threading.Thread(target=reader, daemon=True).start()
    return seen.wait(timeout)


def _wait_until(predicate, timeout: float, interval: float = 0.02) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(interval)
    return predicate()


def _spawn_host(port: int, **extra_env: str) -> subprocess.Popen:
    env = {**os.environ, "FETCHGATE_TCP_PORT": str(port), **extra_env}
    p = subprocess.Popen(
        [sys.executable, HOST_SCRIPT],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        env=env,
    )
    assert p.stdin and p.stdout and p.stderr  # all three are PIPEs
    # If a bug is back, a test may wait for a message that never comes. Killing the host
    # turns that into a failure instead of a suite that hangs.
    p.watchdog = threading.Timer(20, p.kill)
    p.watchdog.start()
    return p


def _next_message(p: subprocess.Popen) -> dict:
    """The next message from the host to the browser."""
    (length,) = struct.unpack("<I", p.stdout.read(4))
    return json.loads(p.stdout.read(length).decode())


def _reap(p: subprocess.Popen) -> None:
    """Kill if still running, then close every pipe so no ResourceWarning leaks."""
    p.watchdog.cancel()
    if p.poll() is None:
        p.kill()
    p.wait(timeout=5)
    for stream in (p.stdin, p.stdout, p.stderr):
        if stream is not None:
            try:
                stream.close()
            except OSError:
                pass


class TestProcessLifecycle(unittest.TestCase):
    """The host process itself must exit when the browser closes the NM pipe.

    Regression: srv.close() from the monitor thread does not wake a thread already
    blocked in accept(), so the process stayed alive holding the port. That shipped
    in v0.3.1 and again in v0.3.2 while every unit test passed, because the unit
    tests only assert on nm_dead and srv.fileno().
    """

    # Whether closing the socket happens to wake a blocked accept() is a kernel
    # race: measured against the old blocking-accept code it hung on roughly a
    # quarter to two fifths of runs. A single trial would therefore miss the
    # regression more often than it caught it, so the cycle is repeated. At 15
    # trials a buggy build gets through under ~1% of the time, and the test still
    # finishes in about two seconds.
    TRIALS = 15

    def test_process_exits_and_frees_port_on_nm_eof(self):
        for trial in range(1, self.TRIALS + 1):
            port = _free_port()
            p = _spawn_host(port)
            try:
                self.assertTrue(_wait_for_listening(p),
                                f"trial {trial}: host never started listening")
                assert p.stdin is not None
                p.stdin.close()  # the browser disconnecting the NM port

                # No connection is opened from here on. accept() must stay blocked
                # so the host has to notice the closed pipe by itself; a probe
                # connection would wake accept() and hide the bug.
                self.assertTrue(
                    _wait_until(lambda: p.poll() is not None, 5.0),
                    f"trial {trial}: host process must exit after the NM pipe "
                    f"closes - it is still running and holding port {port}",
                )
                self.assertTrue(_port_bindable(port),
                                f"trial {trial}: host must release the TCP port")
            finally:
                _reap(p)


class TestNoFalseEofUnderLoad(unittest.TestCase):
    """Response traffic must never be mistaken for an NM disconnect.

    Regression: the monitor inferred EOF from "stdin readable while no request
    holds the lock". At the tail of a request the reply still makes stdin readable
    exactly as fetch() releases the lock, so the host declared EOF and stopped
    serving mid-session - after 3 to 24 requests depending on timing.
    """

    # The false-EOF window opens for an instant at the tail of each request, when
    # the reply still makes stdin readable and fetch() has just dropped the lock.
    # Hammering with no pause actually hides it - the lock is then held almost
    # continuously, so the monitor rarely samples while it is free. Spacing
    # requests near the monitor's own tick is what lands in the window: measured
    # against the old code this reproduced within 3 to 24 requests.
    REQUESTS = 60
    GAP = 0.03

    def test_sustained_requests_do_not_trigger_false_eof(self):
        port = _free_port()
        p = _spawn_host(port)
        served = []

        def browser():
            """Answer NM requests the way the extension does."""
            try:
                _next_message(p)  # that the host is ready
                while True:
                    header = p.stdout.read(4)
                    if len(header) < 4:
                        return
                    (length,) = struct.unpack("<I", header)
                    msg = json.loads(p.stdout.read(length).decode())
                    reply = json.dumps(
                        {"__fg_id": msg["__fg_id"], "status": 200, "body": "{}"}
                    ).encode()
                    p.stdin.write(struct.pack("<I", len(reply)) + reply)
                    p.stdin.flush()
                    served.append(msg["__fg_id"])
            except Exception:
                return

        try:
            self.assertTrue(_wait_until(lambda: _port_listening(port), 5.0),
                            "host never started listening")
            threading.Thread(target=browser, daemon=True).start()

            for i in range(1, self.REQUESTS + 1):
                self.assertIsNone(
                    p.poll(),
                    f"host died after serving {len(served)} requests "
                    f"(attempt {i}) - false EOF regression",
                )
                with socket.create_connection(("127.0.0.1", port), timeout=5) as s:
                    s.sendall((json.dumps({"method": "GET", "url": "/x"}) + "\n").encode())
                    buf = b""
                    while not buf.endswith(b"\n"):
                        chunk = s.recv(65536)
                        if not chunk:
                            break
                        buf += chunk
                self.assertTrue(
                    buf.endswith(b"\n"),
                    f"request {i} got no reply - host stopped serving after "
                    f"{len(served)} requests",
                )
                time.sleep(self.GAP)

            self.assertIsNone(p.poll(), "host must survive sustained traffic")
            self.assertEqual(len(served), self.REQUESTS)
        finally:
            _reap(p)


class TestUnansweredRequest(unittest.TestCase):
    """A request the browser never answers must not block the callers after it.

    Regression: fetch() waited forever while holding the lock. One lost reply - the
    armed tab navigating mid-request was enough - and every later caller hung as well.
    """

    def setUp(self):
        self.port = _free_port()
        self.p = _spawn_host(self.port, FETCHGATE_TIMEOUT="0.4")
        self.addCleanup(_reap, self.p)
        self.assertTrue(_wait_for_listening(self.p), "host never started listening")
        self.assertEqual(_next_message(self.p), {"__fg_ready": True})

    def call(self, url: str) -> dict:
        with socket.create_connection(("127.0.0.1", self.port), timeout=5) as s:
            s.sendall(req({"url": url}))
            return json.loads(s.makefile("rb").readline())

    def next_request(self) -> dict:
        return _next_message(self.p)

    def reply(self, fg_id: int, body: str) -> None:
        data = json.dumps({"__fg_id": fg_id, "body": body}).encode()
        self.p.stdin.write(struct.pack("<I", len(data)) + data)
        self.p.stdin.flush()

    def test_caller_gets_an_error_and_the_next_one_gets_through(self):
        answers = {}
        callers = [threading.Thread(target=lambda u=u: answers.update({u: self.call(u)})) for u in ("/lost", "/next")]
        callers[0].start()
        self.assertIn("/lost", self.next_request()["req"])
        callers[1].start()  # has to wait in line behind /lost
        second = self.next_request()
        self.assertIn("/next", second["req"])
        self.reply(second["__fg_id"], "ok")
        for t in callers:
            t.join(timeout=5)
        self.assertEqual(answers, {
            "/lost": {"error": "timeout: no response from extension after 0.4 s"},
            "/next": {"body": "ok"},
        })

    def test_late_reply_is_cleared_away_while_the_host_is_idle(self):
        self.assertIn("timeout", self.call("/slow")["error"])
        lost = self.next_request()
        # Far more than fits in a pipe: writing it only ends if the host is reading,
        # although no request is waiting for anything.
        writer = threading.Thread(target=self.reply, args=(lost["__fg_id"], "x" * 900_000), daemon=True)
        writer.start()
        writer.join(timeout=5)
        self.assertFalse(writer.is_alive(), "the late reply is stuck in the pipe")

        answer = []
        caller = threading.Thread(target=lambda: answer.append(self.call("/next")))
        caller.start()
        self.reply(self.next_request()["__fg_id"], "ok")
        caller.join(timeout=5)
        self.assertEqual(answer, [{"body": "ok"}])


class TestReady(unittest.TestCase):
    """The badge shows ON when the host says that it is ready: not before its port is open."""

    def test_first_message_arrives_when_the_port_is_open_and_only_then(self):
        port = _free_port()
        with socket.socket() as other:  # has the port for a moment, like the host of another browser
            other.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            other.bind(("127.0.0.1", port))
            other.listen()
            refused = _spawn_host(port)
            self.addCleanup(_reap, refused)
            self.assertEqual(refused.wait(timeout=10), 1)
            self.assertEqual(refused.stdout.read(), b"", "it must not claim to be ready")
        p = _spawn_host(port)
        self.addCleanup(_reap, p)
        self.assertEqual(_next_message(p), {"__fg_ready": True})
        socket.create_connection(("127.0.0.1", port), timeout=1).close()

    def test_browser_that_is_gone_already(self):
        port = _free_port()
        p = _spawn_host(port)
        self.addCleanup(_reap, p)
        p.stdout.close()
        p.stdin.close()
        self.assertEqual(p.wait(timeout=10), 0)
        self.assertNotIn("Traceback", p.stderr.read().decode())


class TestSettings(unittest.TestCase):

    def test_nonsense_ends_the_host_with_a_clear_message(self):
        # Without the check, a timeout of 0 fails every request, "inf" breaks them, and
        # a port that is no number gives a traceback.
        hosts = [
            (name, value, maximum, _spawn_host(_free_port(), **{name: value}))
            for name, maximum in (("FETCHGATE_TIMEOUT", 86400), ("FETCHGATE_TCP_PORT", 65535))
            for value in ("0", "-1", "abc", "inf", "nan", "1e12")
        ]
        for _, _, _, p in hosts:
            self.addCleanup(_reap, p)
        for name, value, maximum, p in hosts:
            self.assertEqual(p.wait(timeout=10), 1, (name, value))
            self.assertEqual(
                p.stderr.read().decode().strip(),
                f"{name} must be a number above 0 and up to {maximum}, not '{value}'",
            )

    def test_empty_means_default(self):
        port = _free_port()
        p = _spawn_host(port, FETCHGATE_TIMEOUT="")
        self.addCleanup(_reap, p)
        self.assertTrue(_wait_for_listening(p), "host never started listening")


class TestLoopbackOnly(unittest.TestCase):

    def test_port_is_closed_on_the_network_address(self):
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            try:
                s.connect(("192.0.2.1", 9))  # sends nothing, only picks the outgoing address
                address = s.getsockname()[0]
            except OSError:
                self.skipTest("this machine has no network address")
        port = _free_port()
        p = _spawn_host(port)
        self.addCleanup(_reap, p)
        self.assertTrue(_wait_for_listening(p), "host never started listening")
        with self.assertRaises(OSError):
            socket.create_connection((address, port), timeout=1).close()


# ── Entry point ───────────────────────────────────────────────────────────────


if __name__ == "__main__":
    loader = unittest.TestLoader()
    suite = loader.loadTestsFromModule(sys.modules[__name__])
    runner = unittest.TextTestRunner(verbosity=2)
    result = runner.run(suite)
    sys.exit(0 if result.wasSuccessful() else 1)

"""FetchGate Python native host library.

Your Python script IS the native host process - Firefox launches it via the
native messaging manifest when you arm a tab. Import this module, create a
FetchGate instance, and call fetch() to send authenticated requests through
the armed tab.

Usage
-----
    #!/usr/bin/env python3
    from fetchgate import FetchGate

    fg = FetchGate()
    resp = fg.fetch({"method": "GET", "url": "/api/data"})
    with open("/home/you/data.json", "w", encoding="utf-8") as f:
        f.write(resp["body"])

Then point ~/.mozilla/native-messaging-hosts/fetchgate.json at your script.
See fetchgate_py.json in the project root for the manifest template.

Notes
-----
- Firefox talks to the script through stdin and stdout. FetchGate() takes both
  for itself, so create it before anything else. From then on, whatever the
  script or a program started by it prints goes to stderr, which Firefox shows
  in the Browser Console, and their input is empty. Save results to a file.
- Firefox launches (and owns) the process lifetime. The script runs once
  and exits; to run it again, click "Reconnect" in the popup.
- Responses with {"error": "..."} are returned normally, not raised.
  FetchGateError is raised if the NM connection is lost. FetchGateSizeError
  (a subclass) is raised if a request exceeds the 1 MB NM limit - the
  connection remains alive in that case. Replies can be up to 32 MB.
- By default there is no request timeout: fetch() blocks until the extension
  replies or the NM connection is closed. If the browser network request hangs
  (e.g. a slow or unresponsive server), the script will block indefinitely.
  Pass timeout=<seconds> to raise FetchGateTimeoutError instead. The connection
  remains alive in that case too. Not available on Windows, where select()
  does not work on pipes.
"""

import json
import os
import select
import struct
import sys
import time
from typing import Optional


class FetchGateError(Exception):
    """Raised when the Native Messaging connection to Firefox is lost."""


class FetchGateSizeError(FetchGateError):
    """Raised when a request exceeds the 1 MB Native Messaging limit.

    A subclass of FetchGateError, but does NOT indicate a broken NM connection  - 
    the connection remains alive and subsequent requests can succeed.
    """


class FetchGateTimeoutError(FetchGateError):
    """Raised when fetch(timeout=...) gets no reply in time.

    A subclass of FetchGateError, but does NOT indicate a broken NM connection:
    subsequent requests can succeed. If the reply still arrives later, it is
    recognised by its ID and discarded.
    """


class FetchGate:
    """Send fetch() requests through the armed Firefox tab.

    Speaks Firefox's Native Messaging protocol (4-byte little-endian length
    header + UTF-8 JSON payload) directly on stdin/stdout.
    """

    _MAX_BYTES = 1_048_576         # Firefox's hard cap for messages from the host
    _MAX_REPLY_BYTES = 33_554_432  # 32 MB; the other direction has no such cap
    _buf = b""                     # received, but not yet returned by _read()

    def __init__(self) -> None:
        # Nobody else may use the connection to Firefox: a single stray line breaks it.
        # Programs started by the script would inherit stdin and stdout, print into the
        # connection, read replies from it, and keep it open after the script has ended.
        # So move it to descriptors of our own, which are not inherited.
        self._in  = os.fdopen(os.dup(0), "rb")
        self._out = os.fdopen(os.dup(1), "wb")
        self._seq = 0

        # In its place: nothing to read, and everything printed goes to stderr.
        nothing = os.open(os.devnull, os.O_RDONLY)
        os.dup2(nothing, 0)
        os.close(nothing)
        os.dup2(2, 1)
        sys.stdout = sys.stderr  # type: ignore[assignment]  # shows up at once

    def fetch(self, spec: dict, timeout: Optional[float] = None) -> dict:
        """Send a request through the armed tab and return the response.

        timeout is the number of seconds to wait for the reply; None waits forever.

        Two modes, selected by which key is present in spec:

        Fetch mode - run fetch() in the tab and return the HTTP response:
            spec = {
                "url":         "/api/data",          # required; absolute or relative
                "method":      "GET",                # optional, default GET
                "headers":     {"Accept": "..."},    # optional
                "body":        "...",                # optional, for POST/PUT
                "credentials": "same-origin",        # optional
            }
            Returns: {"status": 200, "statusText": "OK", "url": "...", "redirected": False,
                      "headers": {...}, "body": "..."}
            body is always a string, in both directions: use json.loads() and json.dumps().
            redirected is True if the site sent the request on, for example to its login
            page; url is the address that answered.

        JS mode - execute arbitrary JavaScript and return the result:
            spec = {"js": "return document.title"}
            spec = {"js": "const r = await fetch('/api'); return await r.json();"}
            Returns: {"result": "..."}
            Strings pass through as-is; all other values are JSON.stringify'd.
            Code with no return (or bare return) yields {"result": ""}.
            Runs in the content script's isolated world: full DOM and fetch()
            access (tab cookies/session inherited), but cannot read page-level
            JS variables set by the site's own scripts.

        Both modes return {"error": "..."} on failure rather than raising. In JS mode
        "line" says where in the code it happened, if the browser knows it.

        Raises
        ------
        FetchGateSizeError
            If the serialised request exceeds the 1 MB Native Messaging limit.
            The NM connection remains alive; subsequent calls can succeed.
        FetchGateTimeoutError
            If no reply arrives within timeout seconds.
            The NM connection remains alive; subsequent calls can succeed.
        FetchGateError
            If the Native Messaging connection to Firefox is lost.
        """
        self._seq += 1
        req_id = self._seq
        deadline = None if timeout is None else time.monotonic() + timeout

        # max_reply is for the extension. It sends at most 1 MB to a host that does not
        # say how much it can take, because hosts up to version 0.3.7 cannot take more.
        self._write({"__fg_id": req_id, "max_reply": self._MAX_REPLY_BYTES, "req": json.dumps(spec)})

        while True:
            msg = self._read(deadline)
            if msg is None:
                raise FetchGateError("Native Messaging connection closed by Firefox")
            if msg.get("__fg_id") == req_id:
                del msg["__fg_id"]
                return msg
            # Wrong ID - stale reply from a previous request; discard.

    # ── Internal NM framing ───────────────────────────────────────────────────

    def _write(self, obj: dict) -> None:
        data = json.dumps(obj).encode("utf-8")
        if len(data) > self._MAX_BYTES:
            raise FetchGateSizeError(f"Outgoing message too large: {len(data)} bytes")
        try:
            self._out.write(struct.pack("<I", len(data)))
            self._out.write(data)
            self._out.flush()
        except OSError as e:
            raise FetchGateError(f"NM write failed: {e}") from e

    def _fill(self, size: int, deadline: Optional[float]) -> bool:
        """Receive until _buf holds at least size bytes. False on EOF.

        Raises FetchGateTimeoutError at the deadline. What has arrived by then stays
        in _buf, so the next read continues in the middle of the frame if need be.
        """
        self._buf = bytearray(self._buf)  # grows without being copied for every chunk
        while len(self._buf) < size:
            if deadline is not None:
                left = deadline - time.monotonic()
                if left <= 0 or not select.select([self._in], [], [], left)[0]:
                    raise FetchGateTimeoutError("timeout: no response from extension")
            # read1() returns what is there instead of blocking for more, and leaves
            # nothing behind in Python's own buffer, where select() would not see it.
            chunk = self._in.read1(65536)
            if not chunk:
                return False
            self._buf += chunk
        return True

    def _read(self, deadline: Optional[float] = None) -> Optional[dict]:
        if not self._fill(4, deadline):
            return None  # EOF - Firefox closed the connection
        length = struct.unpack("<I", self._buf[:4])[0]
        if length > self._MAX_REPLY_BYTES:
            return None  # malformed / oversized frame
        if not self._fill(4 + length, deadline):
            return None  # truncated frame
        payload = self._buf[4:4 + length]
        self._buf = self._buf[4 + length:]
        try:
            return json.loads(payload.decode("utf-8"))
        except (json.JSONDecodeError, UnicodeDecodeError):
            return None  # malformed frame - treat as lost connection

    def _discard_late_replies(self) -> None:
        """Read and drop replies to requests that have already timed out.

        Must not run at the same time as fetch(), or it would take fetch()'s reply.
        """
        while self._buf or select.select([self._in], [], [], 0)[0]:
            if self._read() is None:
                return

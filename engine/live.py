"""
A running engine, reached from another program on this machine: the MCP
server's way in (engine/running.py says which engines there are).

It connects as any console does -- the same WebSocket, the same token, the
same commands, each one checked and applied at a frame boundary -- so there is
no second door into the show. One connection per piece of work, opened and
closed: a console is sent the whole state ten times a second, and a tool that
sat connected between questions would be a client that had stopped reading.
"""

from __future__ import annotations

import base64
import json
import os
import socket
import struct
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Optional

from . import running as runningmod
from . import websocket as wsmod

CONNECT_S = 3.0
REPLY_S = 20.0


class LiveError(RuntimeError):
    """The engine refused, or went away; the message says which."""


def _same(a: Optional[Path], b: Optional[Path]) -> bool:
    if a is None or b is None:
        return a is b
    try:
        return Path(a).resolve() == Path(b).resolve()
    except OSError:
        return False


def engine(show_dir: Optional[Path] = None,
           event_dir: Optional[Path] = None) -> Optional[runningmod.Running]:
    """The engine running this show folder and this event -- whichever are
    given -- or the one started last. None when there is none. A record left
    by an engine that is gone is removed on the way past."""
    for run in runningmod.found():
        if show_dir is not None and not _same(run.show_dir, show_dir):
            continue
        if event_dir is not None and not _same(run.event_dir, event_dir):
            continue
        try:
            socket.create_connection((run.host, run.port), timeout=CONNECT_S).close()
        except ConnectionRefusedError:
            runningmod.withdraw(run.path)
            continue
        except OSError:
            continue
        return run
    return None


class Live:
    """One connection. `state` is the snapshot the engine sent as it opened."""

    def __init__(self, run: runningmod.Running, name: str):
        self.run = run
        self._buf = b""
        self._next = 0
        self.state: dict = {}
        try:
            self.sock = socket.create_connection((run.host, run.port), timeout=CONNECT_S)
        except OSError as exc:
            raise LiveError(f"the engine on port {run.port} does not answer: {exc}") from exc
        try:
            self.sock.settimeout(REPLY_S)
            key = base64.b64encode(os.urandom(16)).decode()
            path = f"/ws?token={urllib.parse.quote(run.token)}" if run.token else "/ws"
            self.sock.sendall((f"GET {path} HTTP/1.1\r\nHost: {run.host}:{run.port}\r\n"
                               f"Upgrade: websocket\r\nConnection: Upgrade\r\n"
                               f"Sec-WebSocket-Key: {key}\r\n"
                               f"Sec-WebSocket-Version: 13\r\n\r\n").encode("ascii"))
            while b"\r\n\r\n" not in self._buf:
                self._more()
            head, self._buf = self._buf.split(b"\r\n\r\n", 1)
            if b" 101 " not in head.split(b"\r\n", 1)[0] + b" ":
                raise LiveError(f"port {run.port} is not a kLights engine")
            self._send({"type": "hello", "name": name})
            while not self.state:
                message = self._receive()
                if message.get("type") == "state":
                    self.state = message
        except (OSError, wsmod.WebSocketError) as exc:
            self.close()
            raise LiveError(f"the engine on port {run.port} did not answer: {exc}") from exc
        except LiveError:
            self.close()
            raise

    def __enter__(self) -> "Live":
        return self

    def __exit__(self, *_: Any) -> None:
        self.close()

    def close(self) -> None:
        # Unread snapshots are thrown away with the socket, and closing over
        # them can reset the connection: every command here is answered before
        # this, so nothing sent is lost by it.
        try:
            self.sock.close()
        except OSError:
            pass

    # -- the wire --------------------------------------------------------------

    def _more(self) -> None:
        chunk = self.sock.recv(65536)
        if not chunk:
            raise wsmod.WebSocketClosed("the engine closed the connection")
        self._buf += chunk

    def _take(self, n: int) -> bytes:
        while len(self._buf) < n:
            self._more()
        out, self._buf = self._buf[:n], self._buf[n:]
        return out

    def _receive(self) -> dict:
        """The next message. The engine sends whole, unmasked text frames."""
        while True:
            first, length = self._take(2)
            if length == 126:
                (length,) = struct.unpack(">H", self._take(2))
            elif length == 127:
                (length,) = struct.unpack(">Q", self._take(8))
            payload = self._take(length)
            opcode = first & 0x0F
            if opcode == wsmod.OP_CLOSE:
                raise wsmod.WebSocketClosed("the engine closed the connection")
            if opcode == wsmod.OP_TEXT:
                return json.loads(payload)

    def _send(self, message: dict) -> None:
        payload = json.dumps(message).encode("utf-8")
        size = len(payload)
        if size > wsmod.MAX_PAYLOAD:
            raise LiveError("that document is too big to send to the engine")
        head = bytes([0x80 | wsmod.OP_TEXT])
        if size < 126:
            head += bytes([0x80 | size])
        elif size < 1 << 16:
            head += bytes([0x80 | 126]) + struct.pack(">H", size)
        else:
            head += bytes([0x80 | 127]) + struct.pack(">Q", size)
        mask = os.urandom(4)
        # As one big number: a byte at a time takes a tenth of a second on a
        # long timeline.
        pad = (mask * (size // 4 + 1))[:size]
        masked = (int.from_bytes(payload, "big") ^ int.from_bytes(pad, "big")
                  ).to_bytes(size, "big")
        self.sock.sendall(head + mask + masked)

    # -- asking ----------------------------------------------------------------

    def request(self, kind: str, /, **args: Any) -> Any:
        """Send a command and return what it answers with."""
        self._next += 1
        rid = f"m{self._next}"
        deadline = time.monotonic() + REPLY_S
        try:
            self._send({"type": kind, **args, "id": rid})
            while time.monotonic() < deadline:
                message = self._receive()
                if message.get("type") == "reply" and message.get("id") == rid:
                    if not message.get("ok"):
                        raise LiveError(message.get("error") or f"{kind} was refused")
                    return message.get("data")
        except (OSError, wsmod.WebSocketError) as exc:
            raise LiveError(f"the engine went away during {kind}: {exc}") from exc
        raise LiveError(f"the engine did not answer {kind}")

    def get(self, path: str) -> Optional[dict]:
        """GET one of its /api documents; None where there is none."""
        req = urllib.request.Request(f"http://{self.run.host}:{self.run.port}{path}",
                                     headers={"X-Klights-Token": self.run.token or ""})
        # No proxy: this is always an address on this machine or its network.
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(req, timeout=REPLY_S) as res:
                return json.load(res)
        except urllib.error.HTTPError as exc:
            if exc.code == 404:
                return None
            raise LiveError(f"{path}: HTTP {exc.code}") from exc
        except (OSError, ValueError) as exc:
            raise LiveError(f"{path}: {exc}") from exc

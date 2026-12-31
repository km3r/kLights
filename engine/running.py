"""
Which engines are running on this machine, and how to reach them.

An engine makes a fresh token every start, so a tool on the same machine -- the
MCP server -- cannot talk to it without being told. Each engine writes one
small file as it starts and removes it as it stops:

    ~/.klights/engines/<port>.json

In the person's home folder, not beside the event: the event may be in another
checkout than the tool's, or in a synced folder, and the token must not leave
this machine. It is readable by the person who started the engine and grants
what that person already has -- they can edit the show's files directly.

A file whose engine is gone (killed, a power cut) is found out by nothing
answering on its port, and removed then.
"""

from __future__ import annotations

import json
import os
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

ENV_VAR = "KLIGHTS_RUN_DIR"             # the tests' own place for these


@dataclass(frozen=True)
class Running:
    host: str
    port: int
    token: Optional[str]
    event_dir: Path
    show_dir: Optional[Path]
    started: float
    path: Path


def folder() -> Path:
    named = os.environ.get(ENV_VAR)
    return Path(named) if named else Path.home() / ".klights" / "engines"


def advertise(*, port: int, bind: str, token: Optional[str], event_dir: Path,
              show_dir: Optional[Path]) -> Optional[Path]:
    """Say this engine is running. None if it could not be written: a tool
    then works on the files alone, and the show is no worse for it."""
    path = folder() / f"{port}.json"
    body = {"host": "127.0.0.1" if bind in ("", "0.0.0.0") else bind,
            "port": port, "token": token,
            "event_dir": str(Path(event_dir).resolve()),
            "show_dir": str(Path(show_dir).resolve()) if show_dir is not None else None,
            "started": time.time()}
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.unlink(missing_ok=True)
        # Made for its owner alone, rather than made and then restricted.
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(body, fh)
    except OSError:
        return None
    return path


def withdraw(path: Optional[Path]) -> None:
    if path is None:
        return
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass


def found() -> list[Running]:
    """Every engine that says it is running, the latest started first. Whether
    one still answers is for whoever connects to find out."""
    out = []
    for path in sorted(folder().glob("*.json")):
        try:
            d = json.loads(path.read_text(encoding="utf-8"))
            out.append(Running(str(d["host"]), int(d["port"]), d.get("token"),
                               Path(d["event_dir"]),
                               Path(d["show_dir"]) if d.get("show_dir") else None,
                               float(d["started"]), path))
        except (OSError, ValueError, KeyError, TypeError):
            continue
    return sorted(out, key=lambda r: r.started, reverse=True)

"""
Studio as an assistant works with it: what is open there, saved or not, and
how to change it, save it or point it at something.

The show-folder tools (`showtools`) edit files. That is the whole story while
nobody has the document open; when somebody does, and has changes in it that
are not saved, the file is not what they are looking at. `Studio` is what
those tools ask: it finds the unsaved working copy, if there is one
(engine/desk.py), and puts a change into it instead -- where it appears on the
person's screen, and is theirs to undo or save.

With no engine running every method says "nothing open", and the tools are
exactly what they are on files alone.
"""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any, Mapping, Optional

from . import desk as deskmod
from . import live as livemod
from . import running as runningmod
from . import showfiles

# How a working copy's number is told from a file's rev (`r:...`), so one
# base_rev argument quotes either.
OPEN = "open:"

EDITORS = {"timeline": "track", "routine": "routine", "template_set": "templates"}


class Studio:
    """The engine running this show folder, if there is one."""

    def __init__(self, show_dir: Optional[str] = None, name: str = "MCP"):
        root = showfiles.resolve_show_dir(show_dir)
        self.name = name
        self.run: Optional[runningmod.Running] = (
            livemod.engine(show_dir=root) if root is not None else None)

    def _live(self) -> livemod.Live:
        if self.run is None:
            raise livemod.LiveError("no engine is running this show folder, so Studio "
                                    "is not open on it: start kLights first")
        return livemod.Live(self.run, self.name)

    def unsaved(self, kind: str, ident: Optional[str]) -> Optional[dict]:
        """The working copy of a document someone has open with changes the
        file does not have: {doc, n, rev, by, ...}. None otherwise."""
        if self.run is None or kind not in deskmod.KINDS or not ident:
            return None
        with self._live() as live:
            if not any(d["kind"] == kind and d["ident"] == ident and d["dirty"]
                       for d in (live.state.get("desk") or {}).get("docs", ())):
                return None
            copy = live.get(f"/api/desk/{kind}/{ident}")
        return copy if copy and copy["dirty"] else None

    def put(self, kind: str, ident: str, doc: Mapping, copy: Mapping, said: str) -> Optional[str]:
        """Put a change into the working copy `copy` was read as. Its new rev,
        or None if the copy moved on first."""
        with self._live() as live:
            answer = live.request("desk_put", kind=kind, ident=ident, doc=doc,
                                  rev=copy["rev"], dirty=True, seen=copy["n"], said=said)
        return f"{OPEN}{answer['n']}" if answer["taken"] else None

    def reload(self, command: str = "show_reload") -> None:
        """Have the engine read what was just written now, not at its next
        look. Only a nudge: it watches the files, so a failure is a delay."""
        if self.run is None:
            return
        try:
            with self._live() as live:
                live.request(command)
        except livemod.LiveError as exc:
            print(f"klights: {exc}", file=sys.stderr, flush=True)

    def command(self, kind: str, /, **args: Any) -> Any:
        with self._live() as live:
            return live.request(kind, **args)


def rev_of(copy: Mapping) -> str:
    return f"{OPEN}{copy['n']}"


def status(studio: Studio) -> dict:
    """What is open in Studio and where, and what has the rig."""
    if studio.run is None:
        return {"ok": True, "running": False,
                "note": "no engine is running this show folder. The show tools still work "
                        "on its files; Studio needs the engine"}
    with studio._live() as live:
        state = live.state
    desk = state.get("desk") or {"docs": [], "pages": []}
    track, program = state.get("track") or {}, state.get("program") or {}
    preview = state.get("preview")
    return {
        "ok": True, "running": True, "event": state.get("event"),
        "event_dir": str(studio.run.event_dir), "show_dir": str(studio.run.show_dir),
        "pages": desk["pages"],
        "open": [{"kind": d["kind"], "id": d["ident"], "unsaved": d["dirty"],
                  "rev": rev_of({"n": d["n"]}) if d["dirty"] else d["rev"],
                  "last_change_by": d["by"], **({"last_change": d["said"]} if d["said"] else {})}
                 for d in desk["docs"]],
        "rig": {"driven_by": (f"Studio ({preview['name']}), on {preview['track_id']}"
                              if preview else "the live show"),
                "follow_armed": program.get("armed"),
                "template_set": program.get("set")},
        "deck": {"state": track.get("state"), "title": track.get("title"),
                 "artist": track.get("artist"),
                 "track": (track.get("match") or {}).get("track_id")},
        "notices": (state.get("notices") or [])[-3:]}


def ask(studio: Studio, do: str, **args: Any) -> dict:
    """Have a Studio page open something, or select, seek, play or pause."""
    try:
        answer = studio.command("studio_ask", do=do,
                                **{k: v for k, v in args.items() if v is not None})
    except livemod.LiveError as exc:
        return {"ok": False, "errors": [str(exc)]}
    return {"ok": True, "asked": answer["name"], "client": answer["client"]}


def save_open(studio: Studio, kind: str, ident: str, base_rev: Optional[str] = None,
              write: bool = False, show_dir: Optional[str] = None) -> dict:
    """Save a document's working copy as it is on screen: pressing Save there."""
    root = showfiles.resolve_show_dir(show_dir)
    if kind not in deskmod.KINDS:
        return {"ok": False, "errors": [f"kind must be one of {', '.join(deskmod.KINDS)}"]}
    copy = studio.unsaved(kind, ident)
    if copy is None or root is None:
        return {"ok": False, "errors": [f"{kind} {ident!r} has nothing unsaved in Studio"]}
    result = showfiles.validate(kind, copy["doc"])
    out: dict[str, Any] = {"ok": result.ok, "errors": result.errors,
                           "warnings": result.warnings, "current_rev": rev_of(copy),
                           "last_change_by": copy["by"], "dry_run": not write,
                           "written": False}
    if not result.ok:
        return out
    if not write:
        return {**out, "hint": f'call again with write=true and base_rev="{rev_of(copy)}"'}
    if base_rev != rev_of(copy):
        return {**out, "ok": False, "errors": [
            f"base_rev must be {rev_of(copy)!r}, the working copy as it is now: read it "
            f"again before saving it, since it may have changed"]}
    try:
        out["rev"] = showfiles.write_doc(showfiles.path_for(Path(root), kind, ident),
                                         copy["doc"], kind, copy["rev"])
    except ValueError as exc:
        return {**out, "ok": False, "errors": [str(exc)]}
    studio.reload()
    return {**out, "written": True}

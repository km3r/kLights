"""
Studio's working copies, shared (engine/desk.py), and where each Studio page
is: what makes it possible to edit a show from Studio and from an assistant in
turn, or at once, and to ask a page to open or play something.

Nothing here is saved and nothing here lights the rig. A page that is driving
the rig goes on doing so by its own transport; asking it to play is pressing
Play on it.
"""

from __future__ import annotations

import time
from typing import Optional

from .. import desk as deskmod
from .. import showfiles
from ..commands import CONFIGURE, command
from .common import N, S, _DOC, _NAME

_KIND = S(str, required=True, choices=deskmod.KINDS)
_VIEWS = ("tracks", "routines", "templates", "palettes", "looks", "cues", "show",
          "rekordbox", "track", "routine")
# The page a document is edited on, by its kind.
_PAGE = {"timeline": "track", "routine": "routine", "template_set": "templates"}
SAID_MAX = 400


class DeskPart:
    """What is open in Studio, and where."""

    def _init_desk(self) -> None:
        self.desk = deskmod.Desk()
        # Each Studio page's place, by client id. Rebound, never edited: the
        # snapshot reads it from the broadcast thread.
        self.studio_pages: dict[str, dict] = {}

    def _who(self) -> tuple[str, str]:
        client = self._sender()
        if client is not None and client.id not in self.clients:
            # Sent as its connection was dropped, and reached here after
            # `desk_gone`: what it opened now nobody would ever close.
            raise ValueError("this console is no longer connected")
        return (client.id, client.name) if client is not None else ("local", "the engine")

    @command("desk_put", tier=CONFIGURE,
             reply={"n": S(int, required=True, fix="the working copy's number now"),
                    "taken": S(bool, required=True,
                               fix="false: the copy moved on. Read /api/desk, put the "
                                   "change on top of it and send it again")},
             args={
        "kind": _KIND, "ident": _NAME, "doc": _DOC,
        "rev": S(str, required=True, fix='the file\'s rev it is an edit of, "" for a new file'),
        "dirty": S(bool, required=True, fix="whether it holds anything unsaved"),
        "seen": S(int, required=True, min=0,
                  fix="the number of the copy this was made on; 0 on opening"),
        "hold": S(bool, fix="a page that has it open, and will close it"),
        "said": S(str, fix="what the change was, for whoever else has it open")})
    def _cmd_desk_put(self, m: dict, now: float) -> dict:
        """Share a document's working copy: a Studio page opening or changing
        it, or an assistant changing one a page has open. Not a save."""
        kind, ident, doc = m["kind"], m["ident"], m["doc"]
        if showfiles.doc_ident(kind, doc) != ident:
            raise ValueError(f"that document is {showfiles.doc_ident(kind, doc)!r}, "
                             f"not {ident!r}")
        cid, name = self._who()
        entry, taken = self.desk.put(
            kind, ident, doc, rev=m["rev"], dirty=m["dirty"], seen=m["seen"],
            client=cid, by=name, hold=bool(m.get("hold")),
            said=(m.get("said") or "")[:SAID_MAX])
        return {"n": entry.n, "taken": taken}

    @command("desk_close", tier=CONFIGURE, args={"kind": _KIND, "ident": _NAME})
    def _cmd_desk_close(self, m: dict, now: float) -> None:
        """A Studio page has closed a document."""
        self.desk.close(m["kind"], m["ident"], self._who()[0])

    @command("studio_view", tier=CONFIGURE, args={
        "view": S(str, choices=_VIEWS, fix="absent: this page has left Studio"),
        "ident": S(str, fix="which track, routine or set"),
        "selected": S(str, fix="the clip or lane selected in the editor"),
        "beat": S(N, fix="where its playhead is"),
        "playing": S(bool)})
    def _cmd_studio_view(self, m: dict, now: float) -> None:
        """Where a Studio page is, so an assistant can be told "this clip"."""
        cid, _ = self._who()
        pages = {k: v for k, v in self.studio_pages.items() if k != cid}
        if m.get("view"):
            pages[cid] = {k: m[k] for k in ("view", "ident", "selected", "beat", "playing")
                          if k in m} | {"at": time.time()}
        self.studio_pages = pages

    @command("studio_ask", tier=CONFIGURE,
             reply={"client": S(str, required=True, fix="the page asked"),
                    "name": S(str, required=True)},
             args={
        "do": S(str, required=True, choices=("open", "select", "seek", "play", "pause")),
        "view": S(str, choices=_VIEWS, fix="the page to open"),
        "ident": S(str, fix="which track, routine or set to open"),
        "item": S(str, fix="the clip, hit or lane to select"),
        "beat": S(N, min=0, fix="where to put the playhead"),
        "client": S(str, fix="which Studio page; the one used last if absent")})
    def _cmd_studio_ask(self, m: dict, now: float) -> dict:
        """Ask a Studio page to open something, or to select, seek, play or
        pause in the editor it is on. Refused where the page would leave an
        unsaved document, and where there is no page to ask."""
        cid = self._page_to_ask(m.get("client"))
        page = self.studio_pages[cid]
        do = m["do"]
        need = {"open": "view", "select": "item", "seek": "beat"}.get(do)
        if need is not None and need not in m:
            raise ValueError(f"studio_ask {do} needs {need}")
        if do == "open":
            if m["view"] in ("track", "routine") and not m.get("ident"):
                raise ValueError(f"opening a {m['view']} needs ident: which one")
            there = (page["view"], page.get("ident")) == (m["view"], m.get("ident"))
            unsaved = [e for e in self.desk.docs.values() if e.dirty and cid in e.holders]
            if unsaved and not there:
                raise ValueError(f"that page has unsaved changes to {unsaved[0].ident!r}: "
                                 f"save them first, or leave it where it is")
        elif page["view"] not in ("track", "routine"):
            raise ValueError("that page is not on a timeline or a routine: open one first")
        ask = {"type": "ask", **{k: m[k] for k in ("do", "view", "ident", "item", "beat")
                                 if k in m}}
        if self.reply_to is not None:
            self.reply_to(cid, ask)
        client = self.clients.get(cid)
        return {"client": cid, "name": client.name if client is not None else cid}

    def _page_to_ask(self, wanted: Optional[str]) -> str:
        pages = self.studio_pages
        if wanted is not None:
            if wanted not in pages:
                raise ValueError(f"no Studio page {wanted!r} is open")
            return wanted
        if not pages:
            raise ValueError("Studio is not open anywhere: open it from the launcher or "
                             "the console first")
        return max(pages, key=lambda cid: pages[cid]["at"])

    def desk_gone(self, cid: str) -> None:
        """A console went away: what it had open, and where it was."""
        self.desk.gone(cid)
        if cid in self.studio_pages:
            self.studio_pages = {k: v for k, v in self.studio_pages.items() if k != cid}

    def desk_doc(self, kind: str, ident: str) -> Optional[dict]:
        """One working copy in full, for GET /api/desk. Called on an HTTP
        thread: one reference read of a copy nobody edits."""
        entry = self.desk.get(kind, ident)
        return None if entry is None else {**entry.public(), "doc": entry.doc}

    def _public_desk(self) -> dict:
        """What is open in Studio, a line each: never the documents."""
        clients = self.clients
        return {"desk": {
            "docs": [e.public() for e in self.desk.docs.values()],
            "pages": [{"client": cid, "name": clients[cid].name,
                       **{k: v for k, v in page.items() if k != "at"},
                       "ago": round(time.time() - page["at"], 1)}
                      for cid, page in self.studio_pages.items() if cid in clients]}}

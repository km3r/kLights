"""
The desk: the documents open in Studio right now, as they are being edited.

A timeline, routine or template set open in Studio is a working copy: what is
on screen, saved or not. It used to live in that one browser tab, so nothing
else could see it -- an assistant editing the same timeline over MCP read the
file, not the screen, and the first of the two to save refused the other. The
desk is where the working copy is shared. Whoever holds it -- a Studio page, a
second one, an assistant -- puts each change here and is told of everyone
else's, so either can drive and the other follows.

**One copy per document, numbered.** Every change gives the copy a new number
(`n`), and a change says which number it was made on (`seen`). One made on an
older copy is not taken: the sender fetches the newer copy, puts its own change
on top and sends again. Nobody's edit is lost by arriving second.

**The desk is not the show folder.** Nothing here is written to disk and
nothing here plays: a save is still a save, quoting the file's rev. A document
leaves the desk when the last page holding it does, and that page's browser
keeps its own recovery copy.

Written on the output thread only, by command; read from the broadcast and
HTTP threads. So everything is replaced, never edited in place.
"""

from __future__ import annotations

from dataclasses import dataclass, replace
from types import MappingProxyType
from typing import Mapping, Optional

# The documents Studio opens in an editor, by the show folder's names for them.
KINDS = ("timeline", "routine", "template_set")

Key = tuple[str, str]


@dataclass(frozen=True)
class OpenDoc:
    """One document's working copy. Its `doc` is never edited, only replaced."""
    kind: str
    ident: str
    doc: Mapping
    rev: str                    # the file's rev it is an edit of; "" for a new file
    dirty: bool                 # it holds something the file does not
    n: int
    by: str                     # who made the last change, by name
    client: str                 # and which connection that was
    said: str = ""              # what the change was, in words, if they said
    holders: tuple[str, ...] = ()

    def public(self) -> dict:
        """Its line in the snapshot: everything but the document."""
        return {"kind": self.kind, "ident": self.ident, "n": self.n,
                "rev": self.rev, "dirty": self.dirty, "by": self.by,
                "client": self.client, "said": self.said}


class Desk:
    def __init__(self) -> None:
        self.docs: Mapping[Key, OpenDoc] = MappingProxyType({})
        self._n = 0

    def get(self, kind: str, ident: str) -> Optional[OpenDoc]:
        return self.docs.get((kind, ident))

    def _set(self, key: Key, entry: Optional[OpenDoc]) -> None:
        docs = {k: v for k, v in self.docs.items() if k != key}
        if entry is not None:
            docs[key] = entry
        self.docs = MappingProxyType(docs)

    def put(self, kind: str, ident: str, doc: Mapping, *, rev: str, dirty: bool,
            seen: int, client: str, by: str, hold: bool,
            said: str = "") -> tuple[OpenDoc, bool]:
        """A change to a working copy, or (`hold`) a page opening one. Returns
        the copy as it is now, and whether this change is in it."""
        key = (kind, ident)
        now = self.docs.get(key)
        if now is None:
            if not hold:
                raise ValueError(f"{kind} {ident!r} is not open in Studio any more")
        elif hold and client not in now.holders:
            now = replace(now, holders=(*now.holders, client))
            self._set(key, now)
        if now is not None:
            if seen != now.n:
                return now, False
            if now.doc == doc and now.rev == rev and now.dirty == dirty:
                # Nothing new: a page that has just taken this copy says so by
                # putting it back. Numbering that would send it round for ever.
                return now, True
        self._n += 1
        entry = OpenDoc(kind, ident, doc, rev, dirty, self._n, by, client, said,
                        now.holders if now is not None else (client,))
        self._set(key, entry)
        return entry, True

    def close(self, kind: str, ident: str, client: str) -> None:
        """A page has closed a document; the last one takes the copy with it."""
        now = self.docs.get((kind, ident))
        if now is None or client not in now.holders:
            return
        holders = tuple(h for h in now.holders if h != client)
        self._set((kind, ident), replace(now, holders=holders) if holders else None)

    def gone(self, client: str) -> None:
        """A page went away with whatever it had open."""
        for kind, ident in list(self.docs):
            self.close(kind, ident, client)

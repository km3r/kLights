"""
Studio and an assistant on one show at once: the real MCP server on a pipe, a
real engine on a socket, and a Studio page played by a second connection.

What has to hold, whichever of the two is driving:

  * an edit by one is in front of the other, and says who made it;
  * a change made on an older copy is not taken, so nobody's work is lost by
    arriving second;
  * what is unsaved in Studio is what the assistant reads, and its edit goes
    on top of that, unsaved -- never quietly into the file;
  * a file the assistant writes is loaded at once, not at the next poll;
  * with no engine, or a record left by a dead one, the tools work on files.

Run: python engine/tests/test_desk.py
"""

import copy
import json
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent.parent
sys.path.insert(0, str(REPO))
from engine.tests.harness import (check, finish, isolated_event, show_copy,  # noqa: E402
                                  tmpdir)

from engine import desk as deskmod  # noqa: E402
from engine import live as livemod  # noqa: E402
from engine import running as runningmod  # noqa: E402
from engine.server import Client, ShowController, ShowServer  # noqa: E402


print("\n1. the desk: one copy, numbered")
d = deskmod.Desk()
a, took = d.put("routine", "r", {"x": 1}, rev="r:1", dirty=False, seen=0,
                client="A", by="Ann", hold=True)
check("a page opening a document puts it on the desk", took and a.n == 1)
b, took = d.put("routine", "r", {"x": 0}, rev="r:1", dirty=False, seen=0,
                client="B", by="Bo", hold=True)
check("a second page is given the copy already there, not its own",
      not took and b.doc == {"x": 1} and b.holders == ("A", "B"))
c, took = d.put("routine", "r", {"x": 2}, rev="r:1", dirty=True, seen=1,
                client="B", by="Bo", hold=True)
check("a change made on the copy as it is, is taken", took and c.n == 2 and c.by == "Bo")
late, took = d.put("routine", "r", {"x": 3}, rev="r:1", dirty=True, seen=1,
                   client="A", by="Ann", hold=True)
check("one made on an older copy is not", not took and late.doc == {"x": 2})
same, took = d.put("routine", "r", {"x": 2}, rev="r:1", dirty=True, seen=2,
                   client="A", by="Ann", hold=True)
check("putting back what was just read is not a change, so pages do not echo",
      took and same.n == 2 and same.by == "Bo")
d.close("routine", "r", "B")
check("it stays while anyone has it open", d.get("routine", "r") is not None)
d.gone("A")
check("and goes with the last page", d.get("routine", "r") is None)
try:
    d.put("routine", "r", {}, rev="", dirty=True, seen=2, client="M", by="M", hold=False)
    refused = False
except ValueError as exc:
    refused = "not open" in str(exc)
check("an assistant cannot edit a copy nobody has open", refused)


print("\n2. an engine is found, and a dead one is not")
root = tmpdir("klights-desk-")
event, shows = isolated_event(under=root), show_copy(root / "shows")
check("nothing is found before one runs", livemod.engine() is None)
probe = socket.socket()
probe.bind(("127.0.0.1", 0))
dead_port = probe.getsockname()[1]
probe.close()
stale = runningmod.advertise(port=dead_port, bind="0.0.0.0", token="t",
                             event_dir=event, show_dir=shows)
check("a record left by an engine that is gone is passed over and removed",
      livemod.engine() is None and not stale.exists())


class Mcp:
    def __init__(self):
        self.proc = subprocess.Popen([sys.executable, str(REPO / "mcp" / "klights_mcp.py")],
                                     cwd=REPO, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     text=True, bufsize=1)
        self.n = 0
        self.hello = self.rpc("initialize", {"protocolVersion": "2024-11-05", "capabilities": {},
                                             "clientInfo": {"name": "tester"}})["result"]

    def rpc(self, method, params):
        self.n += 1
        self.proc.stdin.write(json.dumps({"jsonrpc": "2.0", "id": self.n, "method": method,
                                          "params": params}) + "\n")
        self.proc.stdin.flush()
        return json.loads(self.proc.stdout.readline())

    def tool(self, name, /, **args):
        r = self.rpc("tools/call", {"name": name, "arguments": args})["result"]
        return json.loads(r["content"][0]["text"]), r["isError"]


mcp = Mcp()
check("the MCP server tells its client how to work beside Studio",
      "studio_status" in mcp.hello["instructions"])
off, err = mcp.tool("studio_status", show_dir=str(shows))
check("with no engine, studio_status says so and is not an error",
      not err and off["running"] is False, off)

controller = ShowController(event, show_dir=shows)
# A poll far apart: what arrives quickly below arrived because it was told.
controller.watcher.interval = controller.look_watcher.interval = 60
controller.cue_watcher.interval = 60
server = ShowServer(controller, port=0, token="secret", bind="127.0.0.1")
server.start()
port = server.httpd.server_address[1]
controller.start()
advert = runningmod.advertise(port=port, bind="127.0.0.1", token="secret",
                              event_dir=event, show_dir=shows)
run = livemod.engine(show_dir=shows)
check("a running one is found by its show folder", run is not None and run.port == port)


def until(what, seconds=6.0):
    """`what()` once it is truthy, or its last answer."""
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        got = what()
        if got:
            return got
        time.sleep(0.02)
    return what()


print("\n3. nothing unsaved in Studio: an assistant edits the file, and it is loaded at once")
page = livemod.Live(run, "laptop")
tl = page.get("/api/timelines/synth-128")
base_doc, base_rev = tl["doc"], tl["rev"]
n = page.request("desk_put", kind="timeline", ident="synth-128", doc=base_doc, rev=base_rev,
                 dirty=False, seen=0, hold=True)["n"]
page.request("studio_view", view="track", ident="synth-128", selected="chorus1", beat=160)
st, err = mcp.tool("studio_status")
check("studio_status needs no folder named: it finds what Studio is on",
      not err and st["running"] and Path(st["show_dir"]) == shows.resolve(), st)
check("and says where the page is, what is selected, and where its playhead is",
      [(p["name"], p["view"], p["ident"], p["selected"], p["beat"]) for p in st["pages"]]
      == [("laptop", "track", "synth-128", "chorus1", 160)], st["pages"])
check("with nothing unsaved", [o["unsaved"] for o in st["open"]] == [False], st["open"])
got, _ = mcp.tool("get_timeline", track="synth-128")
check("an open document with nothing unsaved is read from the file",
      got["rev"] == base_rev and "unsaved" not in got)
before = controller.show_library.rev
done, err = mcp.tool("edit_timeline", track="synth-128", base_rev=base_rev, write=True,
                     ops=[{"op": "update_item", "id": "chorus1", "set": {"fade": 2}}])
check("so the edit is written to the file", not err and done["saved"], done)
until(lambda: controller.show_library.rev != before, 3)
check("and the engine has it long before it would have looked",
      page.get("/api/timelines/synth-128")["rev"] == done["rev"])


print("\n4. unsaved in Studio: an assistant reads the screen and edits that")
file = shows / "timelines" / "synth-128.json"
on_disk = file.read_bytes()
mine = copy.deepcopy(page.get("/api/timelines/synth-128")["doc"])


def item(doc, iid):
    return next(i for r in doc["rows"] for i in r.get("items") or () if i["id"] == iid)


item(mine, "chorus1")["at"] += 4
item(mine, "chorus1")["len"] -= 4
n = page.request("desk_put", kind="timeline", ident="synth-128", doc=mine, rev=done["rev"],
                 dirty=True, seen=n, hold=True)["n"]
got, _ = mcp.tool("get_timeline", track="synth-128")
check("get_timeline gives the unsaved copy, and says that it is one",
      got["doc"] == mine and got["unsaved"] and got["rev"] == f"open:{n}"
      and got["last_change_by"] == "laptop", got.get("rev"))
over, err = mcp.tool("edit_timeline", track="synth-128", base_rev=done["rev"], write=True,
                     ops=[{"op": "update_item", "id": "chorus1", "set": {"fade": 8}}])
check("a write quoting the file's rev is refused: it has not seen the changes",
      err and "being edited in Studio" in over["errors"][0], over.get("errors"))
put, err = mcp.tool("edit_timeline", track="synth-128", base_rev=got["rev"], write=True,
                    ops=[{"op": "update_item", "id": "chorus1", "set": {"fade": 8}}])
check("one quoting the copy goes into it, and says it is not saved",
      not err and put["written"] and put["saved"] is False, put)
check("the file is untouched", file.read_bytes() == on_disk)
shared = page.get("/api/desk/timeline/synth-128")
check("the page has both changes to take, who made the last, and what it was",
      item(shared["doc"], "chorus1")["fade"] == 8
      and item(shared["doc"], "chorus1")["at"] == item(mine, "chorus1")["at"]
      and shared["by"] == "tester (MCP)" and "chorus1" in shared["said"], shared["by"])
late = page.request("desk_put", kind="timeline", ident="synth-128", doc=mine, rev=done["rev"],
                    dirty=True, seen=n, hold=True)
check("and a change it made meanwhile is not taken over the assistant's",
      late == {"n": shared["n"], "taken": False}, late)
stale_put, err = mcp.tool("edit_timeline", track="synth-128", base_rev=got["rev"], write=True,
                          ops=[{"op": "update_item", "id": "chorus1", "set": {"fade": 1}}])
check("nor the assistant's over the page's", err and "moved on" in stale_put["errors"][0])
at, err = mcp.tool("explain_position", track="synth-128", beat=170)
check("explain_position explains what is on screen", not err and at["unsaved"] is True)
gone, err = mcp.tool("delete_timeline", track="synth-128", write=True, base_rev=done["rev"])
check("a document with unsaved changes is not deleted from under them",
      err and "unsaved changes" in gone["errors"][0] and file.exists())
no, err = mcp.tool("save_open_document", kind="timeline", id="synth-128", write=True,
                   base_rev=got["rev"])
check("saving what is on screen quotes the copy too", err and "base_rev" in no["errors"][0])
saved, err = mcp.tool("save_open_document", kind="timeline", id="synth-128", write=True,
                      base_rev=put["rev"])
check("and then writes exactly that",
      not err and json.loads(file.read_text(encoding="utf-8")) == shared["doc"], saved)


print("\n5. pointing Studio at something")


def asked(kind="ask"):
    while True:
        m = page._receive()
        if m.get("type") == kind:
            return m


answer, err = mcp.tool("studio_ask", do="open", view="routine", ident="fan-drop")
check("a page with unsaved changes is not taken away from them",
      err and "unsaved changes" in answer["errors"][0], answer)
page.request("desk_put", kind="timeline", ident="synth-128", doc=shared["doc"],
             rev=saved["rev"], dirty=False, seen=shared["n"], hold=True)
answer, err = mcp.tool("studio_ask", do="seek", beat=64)
check("seek reaches the page", not err and asked() == {"type": "ask", "do": "seek", "beat": 64},
      answer)
answer, err = mcp.tool("studio_ask", do="open", view="routine", ident="fan-drop")
check("and open, once it is saved", not err and asked()["ident"] == "fan-drop", answer)
answer, err = mcp.tool("studio_ask", do="seek")
check("an ask that does not say what is refused with what it needs",
      err and "needs beat" in answer["errors"][0])
view = livemod.Live(runningmod.Running(run.host, run.port, "wrong", event, shows, 0, advert),
                    "guest")
try:
    view.request("desk_put", kind="routine", ident="fan-drop", doc={"id": "fan-drop"}, rev="",
                 dirty=True, seen=0, hold=True)
    refused = False
except livemod.LiveError as exc:
    refused = "configure" in str(exc)
view.close()
check("someone only watching cannot touch the desk", refused)

broken = copy.deepcopy(shared["doc"])
item(broken, "chorus1")["at"] = "soon"
page.request("desk_put", kind="timeline", ident="synth-128", doc=broken, rev=saved["rev"],
             dirty=True, seen=controller.desk.get("timeline", "synth-128").n, hold=True)
at, err = mcp.tool("explain_position", track="synth-128", beat=170)
check("a copy halfway through a change is not explained, and says what is wrong with it",
      err and "not valid as it is on screen" in at.get("errors", [""])[0], at)
page.close()
check("a page that goes takes its documents and its place with it",
      until(lambda: not controller.desk.docs and not controller.studio_pages))
gone_client = Client(id="ghost", name="ghost", tier="configure")
controller.submit({"type": "desk_put", "kind": "routine", "ident": "fan-drop",
                   "doc": {"id": "fan-drop"}, "rev": "", "dirty": True, "seen": 0,
                   "hold": True}, gone_client)
controller.submit({"type": "studio_view", "view": "looks"}, gone_client)
until(controller.commands.empty)
time.sleep(0.1)
check("and what it sent as it went opens nothing nobody would close",
      not controller.desk.docs and not controller.studio_pages)


print("\n6. the rest of Studio, from an assistant")
pal = {"kind": "klights.palette", "version": 1, "id": "ember", "name": "Ember",
       "primary": "#ff5500", "secondary": "#220000", "accent": "#ffffff"}
made, err = mcp.tool("put_palette", doc=pal, base_rev="", write=True)
check("a palette is added to the library", not err and made["written"], made)
twin, err = mcp.tool("put_palette", doc={**pal, "id": "ember-2"}, base_rev="", write=True)
check("a second of the same name is refused, as Studio refuses it",
      err and "already has a palette" in twin["errors"][0])
tl, _ = mcp.tool("get_timeline", track="synth-128")
other = {**{k: pal[k] for k in ("primary", "secondary")}, "accent": "#00ff00"}
mcp.tool("edit_timeline", track="synth-128", base_rev=tl["rev"], write=True, ops=[
    {"op": "set", "key": "palettes", "value": {**tl["doc"].get("palettes", {}), "Ember": other}}])
listed, _ = mcp.tool("list_palettes")
ember = next(p for p in listed["palettes"] if p["id"] == "ember")
check("list_palettes says which copies differ",
      ember["copies"] == [{"file": "timelines/synth-128.json", "same": False}], ember)
synced, err = mcp.tool("sync_palette", id="ember", write=True)
check("and sync_palette gives them the library's colors",
      not err and synced["files"] == ["timelines/synth-128.json"], synced)

used, err = mcp.tool("delete_routine", id="fan-drop")
check("a routine in use is not deleted, and says where it is used",
      err and "timelines/synth-128.json" in used["errors"][0])
r, _ = mcp.tool("get_routine", id="fan-drop")
dry, err = mcp.tool("rename_routine", id="fan-drop", to="fan-big")
check("a rename is a dry run first, saying what else changes",
      not err and not dry["written"] and any("synth-128" in u for u in dry["also_changes"]))
named, err = mcp.tool("rename_routine", id="fan-drop", to="fan-big", write=True,
                      base_rev=r["rev"])
check("then moves everything that names it", not err and "timelines/synth-128.json"
      in named["files"] and not (shows / "routines" / "fan-drop.json").exists(), named)
show, _ = mcp.tool("get_show")
show["doc"].setdefault("pause", {})["grace_s"] = 6
put, err = mcp.tool("put_show", doc=show["doc"], base_rev=show["rev"], write=True)
check("show.json is edited the same way, and the engine applies it", not err and until(
    lambda: (controller.show_library.folder.show.get("pause") or {}).get("grace_s") == 6, 3))

looks, _ = mcp.tool("list_looks")
(event / ".engine.lock").write_text("engine", encoding="utf-8")
lazy = next(l for l in looks["looks"] if l["name"] == "Lazy Orbit")
moved, err = mcp.tool("put_look", was="Lazy Orbit", base_rev=looks["rev"], write=True, look={
    "name": "Slow Orbit", "block": lazy["block"], "args": lazy["args"], "groups": lazy["groups"]})
check("a look is renamed while the engine runs, by the engine",
      not err and "Slow Orbit" in controller.by_name and "Lazy Orbit" not in controller.by_name,
      moved.get("errors"))

track, _ = mcp.tool("get_track", id="synth-128")
dry, _ = mcp.tool("delete_track", track="synth-128")
out, err = mcp.tool("delete_track", track="synth-128", base_rev=track["rev"],
                    timeline_rev=dry["timeline_rev"], write=True)
check("a track is taken out of the show with its timeline",
      not err and not (shows / "tracks" / "synth-128.json").exists() and not file.exists(), out)

mcp.proc.stdin.close()
mcp.proc.wait(10)
runningmod.withdraw(advert)
server.stop()
controller.stop()
finish("desk")

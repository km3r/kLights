"""
Tests for looks over a routine pad: a look picked by hand takes only its own
lanes, and the routine carries on in the rest (review item 3, after moods).

A real ShowController over the despacio rig and a copy of the example show
folder, driven frame by frame on the engine's own clock, as test_moods does.
Checked by name: a color pick over a pad leaves its movement running; a
movement pick stills only the movement; a level pick takes the routine's
master and hits off the operator's level; pressing the pad again hands its
lanes back on the next downbeat and carries on rather than starting over; a
look picked while the pad waits for its downbeat survives the landing; once
every lane is taken the pad is done; a pad of looks, or another routine pad,
still replaces it whole.

Run: python engine/tests/test_pad_layers.py
"""

import json
import shutil
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent.parent
sys.path.insert(0, str(REPO))
from engine.tests.harness import check, finish  # noqa: E402

from engine import server as servermod  # noqa: E402
from engine import state as statemod  # noqa: E402
from engine import templates as templatesmod  # noqa: E402

tmp = Path(tempfile.mkdtemp(prefix="klights-padlayers-"))
shows = tmp / "shows"
shutil.copytree(REPO / "shared" / "show-example", shows)
# A routine that says something in every lane it can: the movers orbit in
# green, a master holds them at a quarter, and a strobe runs the whole bar.
(shows / "routines" / "pad-full.json").write_text(json.dumps({
    "kind": "klights.routine", "version": 1, "id": "pad-full",
    "name": "Pad full", "bars": 2, "loop": True,
    "roles": {"movers": {"default": "movers"}},
    "rows": [
        {"id": "m", "type": "clips", "target": "movement", "role": "movers",
         "items": [{"id": "o", "at": 0, "len": 8, "block": "orbit",
                    "args": {"radius": 30, "bars": 1}}]},
        {"id": "c", "type": "clips", "target": "color", "role": "movers",
         "items": [{"id": "g", "at": 0, "len": 8, "block": "solid",
                    "args": {"color": "#00ff00"}}]},
        {"id": "mm", "type": "automation", "target": "master",
         "points": [[0, 0.25]]},
        {"id": "h", "type": "hits", "items": [
            {"id": "s", "hit": "strobe", "at": 0, "len": 8, "role": "movers",
             "level": 0.7}]},
    ]}, indent=2))

event = tmp / "despacio"
shutil.copytree(REPO / "events" / "despacio", event)
sc = servermod.ShowController(event, show_dir=shows)
sc.worker.start()
MOVERS = [f for f in sc.rig.fixtures if f.head is not None]
t = 100.0


def settle():
    for _ in range(4):
        assert sc.worker.wait_idle(5.0)
        sc._drain()


def frame(at):
    sc.ctx.time = at
    sc._before_frame()
    sc.runner.sync_clock()
    return statemod.evaluate_stack(sc.ctx, sc.runner.show)


def run(seconds, hz=25):
    global t
    states = None
    for _ in range(int(seconds * hz)):
        states = frame(t)
        t += 1.0 / hz
    return states


def until_downbeat():
    """Frames until just past the next bar line on the clock."""
    global t
    target = templatesmod.next_downbeat(sc.clock.beat(t) + 1e-6)
    while sc.clock.beat(t) < target + 0.05:
        frame(t)
        t += 0.02
    return frame(t)


def mid_bar():
    """Frames until the clock is well inside a bar, away from its line."""
    global t
    while not 1.0 < sc.clock.beat(t) % 4 < 2.5:
        frame(t)
        t += 0.02


def pick(name):
    sc.apply({"type": "select_look", "name": name}, None, t)


def no_level():
    """An empty level slot: the movers at their plain intensity, steady,
    which is what a master is easiest to measure against."""
    sc.apply({"type": "clear_slot", "slot": "level"}, None, t)


def press(name):
    sc.apply({"type": "preset_apply", "name": name}, None, t)


def pad():
    return sc.snapshot()["pad"]


def color(states, rgb):
    return all(all(abs(states[f.fid].color[i] - rgb[i]) < 0.02 for i in range(3))
               for f in MOVERS)


def moving():
    a = run(0.04)
    b = run(0.2)
    return any(a[f.fid].aim != b[f.fid].aim for f in MOVERS)


def intensity(states):
    return states[MOVERS[0].fid].intensity


def strobe(states):
    return max(states[f.fid].strobe for f in MOVERS)


try:
    settle()
    run(0.2)
    # The pad's own picture: red, at the ball, no level look.
    pick("MH Red")
    pick("Heads - Ball")
    no_level()
    plain = run(0.2)
    full = intensity(plain)
    sc.apply({"type": "preset_save", "name": "Green orbit",
              "routine": {"id": "pad-full"}}, None, t)
    sc.apply({"type": "preset_save", "name": "Plain red", "routine": None}, None, t)
    settle()
    check("the movers are lit, to measure the master against",
          full > 0.1, f"{full}")

    print("\n1. the pad alone")
    press("Green orbit")
    on = until_downbeat()
    on = run(0.1)
    start = sc.pad and sc.pad["start"]
    check("the pad lands on the downbeat, green and orbiting, nothing on top",
          pad() == {"name": "Green orbit", "routine": "pad-full", "waiting": False,
                    "layered": [], "handing_back": False}
          and color(on, (0, 1, 0)) and moving(), f"{pad()}")
    check("its master holds the movers at a quarter, and its strobe runs",
          abs(intensity(on) - 0.25 * full) < 1e-6 and strobe(on) > 0.5,
          f"{intensity(on)} vs {full} strobe {strobe(on)}")

    print("\n2. a color on top")
    pick("MH Blue")
    s = run(0.1)
    check("a color picked over the pad takes only the color: the pad still plays",
          sc.pad is not None and pad()["layered"] == ["color"]
          and color(s, (0, 0, 1)), f"{pad()} {s[MOVERS[0].fid].color}")
    check("and the routine's movement carries on under it", moving())
    check("its master and strobe still own the level, which nobody took",
          abs(intensity(s) - 0.25 * full) < 1e-6 and strobe(s) > 0.5)

    print("\n3. a position on top as well")
    pick("Heads - Ball")
    run(0.1)
    check("a position picked over it takes the movement too: the heads hold",
          pad()["layered"] == ["color", "movement"] and not moving(), f"{pad()}")
    check("the pad is still up, so pressing it can hand the lanes back",
          sc.pad is not None and sc.pad["start"] == start)

    print("\n4. pressing the pad again")
    mid_bar()
    press("Green orbit")
    s = run(0.1)
    check("pressed again, it says it is handing back and waits for the downbeat",
          pad()["handing_back"] is True and pad()["layered"] == ["color", "movement"]
          and color(s, (0, 0, 1)), f"{pad()}")
    s = until_downbeat()
    s = run(0.1)
    check("on the downbeat its lanes come back: green, orbiting, nothing on top",
          pad()["layered"] == [] and pad()["handing_back"] is False
          and color(s, (0, 1, 0)) and moving(), f"{pad()}")
    check("it carried on rather than starting over", sc.pad["start"] == start,
          f"{sc.pad['start']} vs {start}")
    check("and its own looks are back under it, where it says nothing",
          set(sc.slots["color"].values()) == {"MH Red"}, f"{sc.slots['color']}")

    print("\n5. a level on top")
    no_level()
    s = run(0.1)
    check("the level slot taken over the pad (here, cleared by hand) takes the "
          "routine's master off it",
          pad()["layered"] == ["level"] and abs(intensity(s) - full) < 1e-6,
          f"{intensity(s)} vs {full}")
    check("and its strobe", strobe(s) == 0.0, f"{strobe(s)}")
    check("while its color and movement carry on", color(s, (0, 1, 0)) and moving())

    print("\n6. every lane taken")
    pick("MH Blue")
    pick("Heads - Ball")
    run(0.1)
    check("with all three lanes taken nothing of the routine shows: the pad is done",
          sc.pad is None and pad() is None and not moving(), f"{pad()}")

    print("\n7. a look picked while the pad waits")
    mid_bar()
    press("Green orbit")
    pick("MH Blue")
    s = run(0.1)
    check("picked before the downbeat, the look is on at once and the pad still "
          "waits, keeping that lane", pad()["waiting"] is True
          and pad()["layered"] == ["color"] and color(s, (0, 0, 1)), f"{pad()}")
    until_downbeat()
    s = run(0.1)
    check("the pad lands around it: blue stays, the routine moves",
          sc.pad is not None and pad()["layered"] == ["color"]
          and color(s, (0, 0, 1)) and moving(), f"{pad()} {s[MOVERS[0].fid].color}")
    check("its own color look did not land over the operator's",
          set(sc.slots["color"].values()) == {"MH Blue"}, f"{sc.slots['color']}")

    print("\n8. what still replaces a pad whole")
    press("Plain red")
    s = run(0.1)
    check("a pad of looks puts the routine pad away", sc.pad is None
          and pad() is None and color(s, (1, 0, 0)) and not moving())
    press("Green orbit")
    until_downbeat()
    run(0.1)
    first = sc.pad["start"]
    mid_bar()
    press("Green orbit")
    run(0.1)
    check("pressed again with nothing on top, a routine pad starts over on the "
          "next downbeat, as before", sc.pad is None and pad()["waiting"] is True)
    until_downbeat()
    run(0.1)
    check("from that downbeat", sc.pad is not None and sc.pad["start"] > first,
          f"{sc.pad and sc.pad['start']} vs {first}")

finally:
    sc.worker.stop()
    shutil.rmtree(tmp, ignore_errors=True)

finish("pad layers")

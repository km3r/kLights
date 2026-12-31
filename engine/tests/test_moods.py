"""
Tests for moods: the operator naming the phrase by hand, so a template set's
routines play with no DJ and no Follow -- a semi-manual night run off a row of
mood buttons (chill, peak, drop, breakdown).

A real ShowController over the despacio rig and a copy of the example show
folder, driven frame by frame on the engine's own clock, as test_playback
does. Checked by name: the moods are the set's labels in its own order; a
press lands on the next downbeat; changing mood crossfades over the pick's
own fade, else the set's; landing takes lanes back from hand-picked looks and
stops a routine pad; off returns the operator's show; with Follow driving, the
mood stands in for the music's phrase.

Run: python engine/tests/test_moods.py
"""

import json
import shutil
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent.parent
sys.path.insert(0, str(REPO))
from engine.tests.harness import check, finish  # noqa: E402

from engine import blocks as blocksmod  # noqa: E402
from engine import server as servermod  # noqa: E402
from engine import showfiles as sf  # noqa: E402
from engine import state as statemod  # noqa: E402
from engine import templates as templatesmod  # noqa: E402

tmp = Path(tempfile.mkdtemp(prefix="klights-moods-"))
shows = tmp / "shows"
shutil.copytree(REPO / "shared" / "show-example", shows)
# A set written the way a mood night is: chill to peak, the drop a cut.
(shows / "templates" / "night.json").write_text(json.dumps({
    "kind": "klights.template_set", "version": 1, "id": "night", "name": "Night",
    "palettes": {"Cool": {"primary": "#3b82f6", "secondary": "#14b8a6",
                          "accent": "#e2e8f0"},
                 "Hot": {"primary": "#ff2d6f", "secondary": "#ff8a00",
                         "accent": "#ffffff"}},
    "palette": "Cool",
    "phrases": {
        "Chill": {"routine": "idle-orbit"},
        "Build": {"routine": "build-rise"},
        "Peak": {"routine": "verse-sweep", "variation": "wide"},
        "Drop": {"routine": "fan-drop", "palette": "Hot", "fade": 0},
        "Breakdown": {"routine": "idle-orbit", "params": {"color": "@secondary"}},
    },
    "transition": {"fade_beats": 8},
}, indent=2))
(shows / "routines" / "move-only.json").write_text(json.dumps({
    "kind": "klights.routine", "version": 1, "id": "move-only",
    "name": "Move only", "bars": 2, "loop": True,
    "roles": {"movers": {"default": "movers"}},
    "rows": [{"id": "m", "type": "clips", "target": "movement", "role": "movers",
              "items": [{"id": "o", "at": 0, "len": 8, "block": "orbit",
                         "args": {"radius": 30, "bars": 1}}]}]}, indent=2))
show = json.loads((shows / "show.json").read_text())
show["template_set"] = "night"
(shows / "show.json").write_text(json.dumps(show, indent=2))

event = tmp / "despacio"
shutil.copytree(REPO / "events" / "despacio", event)
sc = servermod.ShowController(event, show_dir=shows)
sc.worker.start()
HOT = blocksmod.parse_hex("#ff2d6f")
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


BEAT_S = 60.0 / 128.0
_deck_beat = [10.0]


def deck(seconds, hz=25):
    """A guest's deck playing (no grid, so the show runs on the clock)."""
    global t
    for _ in range(int(seconds * hz)):
        sc.apply({"type": "sync", "source": "blt", "deck": "1",
                  "track_time": _deck_beat[0] * BEAT_S, "playing": True,
                  "pitch": 1.0, "beat_number": int(_deck_beat[0]) + 1}, None, t)
        frame(t)
        t += 1.0 / hz
        _deck_beat[0] += (1.0 / hz) / BEAT_S


def status():
    return sc.snapshot()["program"]


def refused(message, words):
    try:
        sc.apply(message, None, t)
    except ValueError as exc:
        return words in str(exc)
    return False


def is_hot(states):
    return all(abs(states[f.fid].color[0] - HOT[0]) < 0.05
               and abs(states[f.fid].color[2] - HOT[2]) < 0.05 for f in MOVERS)


try:
    settle()
    run(0.2)
    settle()

    # -- 1. what there is to pick ----------------------------------------------
    print("\n1. the moods are the active set's labels")
    st = status()
    moods = st["mood"]["moods"]
    check("in the set's own order, chill to peak, with what each plays",
          [m["label"] for m in moods] == ["Chill", "Build", "Peak", "Drop", "Breakdown"]
          and moods[3]["routine"] == "fan-drop", f"{moods}")
    check("each built for this rig", all(m["ready"] for m in moods), f"{moods}")
    check("nothing playing, nothing waiting, Follow safe",
          st["mood"]["current"] is None and st["mood"]["pending"] is None
          and not st["armed"] and st["mode"] == "fallback", f"{st}")

    # -- 2. a press, by hand, no DJ ---------------------------------------------
    print("\n2. a mood pressed with Follow safe and no DJ")
    until_downbeat()                     # just past a bar line: a bar to go
    reply = sc.apply({"type": "mood", "label": "Drop"}, None, t)
    run(0.04)
    st = status()
    check("waits for the next downbeat, and says so",
          reply == {"pending": "Drop"} and st["mood"]["pending"] == "Drop"
          and st["mood"]["current"] is None, f"{st['mood']} {reply}")
    check("before it: the operator's show, with the reason",
          status()["mode"] == "fallback"
          and status()["reason"] == "mood: next downbeat", f"{status()}")
    landed = until_downbeat()
    st = status()
    check("on it: the set's pick for Drop plays, on the clock",
          st["mode"] == "template" and st["template"]["label"] == "Drop"
          and st["template"]["routine"] == "fan-drop"
          and st["mood"]["current"] == "Drop" and st["mood"]["pending"] is None,
          f"{st}")
    check("from the bar line, so the routine's first bar is the music's",
          st["template"]["start"] % 4 == 0, f"{st['template']}")
    check("with the pick's palette (Hot) on the movers", is_hot(landed),
          f"{landed[MOVERS[0].fid].color}")
    check("and every lane says the template has it",
          set(st["lanes"].values()) == {"template"}, f"{st['lanes']}")

    # -- 3. changing mood: fades ----------------------------------------------
    print("\n3. changing mood")
    sc.apply({"type": "mood", "label": "Peak"}, None, t)
    until_downbeat()
    check("crossfades over the set's 8 beats",
          sc.player.template.outgoing is not None
          and status()["template"]["fading"], f"{status()['template']}")
    run(5.0)
    check("and then plays Peak alone", sc.player.template.outgoing is None
          and status()["template"]["label"] == "Peak", f"{status()['template']}")
    sc.apply({"type": "mood", "label": "Drop"}, None, t)
    dropped = until_downbeat()
    check("but Drop states fade 0, so it cuts", sc.player.template.outgoing is None
          and status()["template"]["label"] == "Drop" and is_hot(dropped),
          f"{status()['template']}")
    sc.apply({"type": "mood", "label": "Drop"}, None, t)
    start = status()["template"]["start"]
    until_downbeat()
    check("the same mood again carries on rather than restarting",
          status()["template"]["start"] == start, f"{status()['template']}")

    # -- 4. the operator's hand over a mood -------------------------------------
    print("\n4. a look picked over a mood")
    sc.apply({"type": "select_look", "name": "MH Blue"}, None, t)
    blue = run(0.1)
    st = status()
    check("takes only its lane: color is the operator's, the rest the mood's",
          st["lanes"]["color"] == "operator" and st["lanes"]["movement"] == "template",
          f"{st['lanes']}")
    check("and the blue shows over the mood's red",
          all(blue[f.fid].color[2] > 0.9 and blue[f.fid].color[0] < 0.1
              for f in MOVERS), f"{blue[MOVERS[0].fid].color}")
    check("the mood keeps running underneath", st["mood"]["current"] == "Drop")
    sc.apply({"type": "mood", "label": "Drop"}, None, t)
    back = until_downbeat()
    check("pressing the mood again gives the lanes back to it on the downbeat",
          set(status()["lanes"].values()) == {"template"} and is_hot(back),
          f"{status()['lanes']}")

    # -- 5. a routine pad, then a mood -------------------------------------------
    print("\n5. a routine pad, then a mood")
    sc.apply({"type": "preset_save", "name": "Orbit pad",
              "routine": {"id": "move-only"}}, None, t)
    settle()
    sc.apply({"type": "preset_apply", "name": "Orbit pad"}, None, t)
    until_downbeat()
    check("the pad lands and takes every lane", sc.pad is not None
          and set(status()["lanes"].values()) == {"operator"}, f"{status()['lanes']}")
    sc.apply({"type": "mood", "label": "Chill"}, None, t)
    until_downbeat()
    check("a mood landing stops the pad and has every lane",
          sc.pad is None and set(status()["lanes"].values()) == {"template"}
          and status()["template"]["label"] == "Chill", f"{status()}")
    sc.apply({"type": "preset_delete", "name": "Orbit pad"}, None, t)

    # -- 6. off --------------------------------------------------------------------
    print("\n6. off")
    until_downbeat()
    reply = sc.apply({"type": "mood", "label": None}, None, t)
    run(0.04)
    check("off waits for the downbeat too", status()["mood"]["pending"] == "off"
          and status()["mood"]["current"] == "Chill", f"{status()['mood']} {reply}")
    until_downbeat()
    st = status()
    check("then the operator's show again, Follow still safe",
          st["mode"] == "fallback" and st["reason"] == "disarmed"
          and st["mood"]["current"] is None and st["mood"]["pending"] is None,
          f"{st}")
    sc.apply({"type": "mood", "label": None}, None, t)
    check("off when already off is nothing at all",
          status()["mood"]["pending"] is None)

    # -- 7. refusals ----------------------------------------------------------------
    print("\n7. refused")
    check("a label the set does not have, naming the ones it does",
          refused({"type": "mood", "label": "Verse"}, "has no mood 'Verse'")
          and refused({"type": "mood", "label": "Verse"}, "Chill, Build"))
    check("'*', which is a fallback, not a mood",
          refused({"type": "mood", "label": "*"}, "has no mood"))
    check("a mood with no label key at all, rather than read as off",
          refused({"type": "mood"}, "needs label"))
    sc.apply({"type": "template_set", "set": None}, None, t)
    run(0.1)
    check("any mood with no template set on",
          refused({"type": "mood", "label": "Chill"}, "pick a set first"))
    sc.apply({"type": "template_set", "set": "night"}, None, t)
    settle()
    check("but a set waiting to switch in offers its moods already",
          sc.apply({"type": "mood", "label": "Chill"}, None, t) == {"pending": "Chill"})
    until_downbeat()
    settle()
    until_downbeat()
    check("and both land", status()["set"] == "night"
          and status()["mood"]["current"] == "Chill", f"{status()}")

    sc.apply({"type": "template_set", "set": "club"}, None, t)
    settle()
    until_downbeat()
    settle()
    until_downbeat()
    st = status()
    check("a set switch to one without the playing mood ends it, and says so",
          st["set"] == "club" and st["mood"]["current"] is None
          and st["mode"] == "fallback"
          and any("not in the new template set" in n for n in sc.notices)
          and [m["label"] for m in st["mood"]["moods"]][:2] == ["Intro", "Verse"],
          f"{st['set']} {st['mood']['current']} {sc.notices[-2:]}")
    sc.apply({"type": "template_set", "set": "night"}, None, t)
    settle()
    until_downbeat()
    settle()
    sc.apply({"type": "mood", "label": "Chill"}, None, t)
    until_downbeat()

    # -- 8. with Follow driving -----------------------------------------------------
    print("\n8. with Follow armed and a DJ playing")
    sc.apply({"type": "follow", "armed": True}, None, t)
    sc.apply({"type": "sync", "source": "blt", "deck": "1", "title": "A Guest Tune",
              "artist": "Guest DJ", "album": "", "duration": 200.0,
              "rekordbox_id": 9}, None, t)
    t += 0.01
    sc.apply({"type": "sync", "source": "rkbx", "phrase_label": "Drop",
              "phrase_ends_in": 32}, None, t)
    deck(0.5)
    st = status()
    check("the mood stands in for the deck's phrase", st["mode"] == "template"
          and st["template"]["label"] == "Chill", f"{st}")
    sc.apply({"type": "mood", "label": None}, None, t)
    deck(2.5)
    st = status()
    check("and off hands the choice back to the music's phrase",
          st["mode"] == "template" and st["template"]["label"] == "Drop", f"{st}")
    sc.apply({"type": "follow", "armed": False}, None, t)

    # -- 9. the file ---------------------------------------------------------------
    print("\n9. a pick's fade in the file")
    night = json.loads((shows / "templates" / "night.json").read_text())
    check("is valid", sf.validate("template_set", night).errors == [])
    night["phrases"]["Drop"]["fade"] = -1
    check("and a negative one is not",
          any("fade" in e for e in sf.validate("template_set", night).errors),
          f"{sf.validate('template_set', night).errors}")
    check("a pick with no fade of its own uses the set's",
          templatesmod.pick_fade({"routine": "x"}) is None
          and templatesmod.pick_fade({"routine": "x", "fade": 4}) == 4.0
          and templatesmod.pick_fade({"routine": "x", "fade": True}) is None)
finally:
    sc.worker.stop()
    shutil.rmtree(tmp, ignore_errors=True)

finish("moods")

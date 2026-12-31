"""
The show folder: tracks, timelines, routines and template sets, and the one
authoring API every surface goes through.

A show folder is the part of a timecoded show that outlives an event and moves
between machines -- the operator designs on a desktop and plays on the show
laptop, and the two share a Dropbox/OneDrive/NAS folder. So it lives OUTSIDE the
repo and the event directory, and the engine is pointed at it:

    <show-dir>/show.json               which template set, pause policy, sources
    <show-dir>/tracks/<id>.json        one prepped track: identity, grid, phrases
    <show-dir>/waveforms/<id>.json     its waveform, read on demand, never pushed
                                       -- and what a lane follows when its row
                                       carries `audio` (`bands.py`)
    <show-dir>/timelines/<track>.json  the hand-built show for one track
    <show-dir>/routines/<id>.json      reusable routines
    <show-dir>/templates/<id>.json     template sets: rekordbox phrase -> routine
    <show-dir>/schemas/*.schema.json   written by `init`, for editor completion

**One API, every surface.** The designer, the MCP server and the prep tool all
validate and write through this module, the way the patch editor, the CLI and
MCP all go through `patch.py`. Two copies of "what is a valid timeline" would
agree on the day they were written and not afterwards.

**Reject what is impossible, warn about what is suspicious.** A grid that runs
backwards, a clip with a fade longer than itself, a `$param` the routine never
declared: errors, and the file is not loaded or written. An item past the end of
the track, two clips overlapping on one lane, a timeline drawn on a grid that
has since changed: warnings, because each has a legitimate reason and refusing
it would make the designer fight the operator.

**One file per thing.** A shared folder syncs files, and two machines editing
the same file is how sync services make "conflicted copy" files. Keeping every
track and timeline in its own file makes that rare and small; when it happens,
the copy is never loaded, and the notice says what it is.

**Nothing here is authored in milliseconds.** Positions are beats on the track's
grid (`tracktime.py`); only physical durations -- a pause grace, a latency --
are in seconds. That is the engine's rule since F6 and it is why a timeline
survives the DJ's pitch fader.

Pure except for the file functions at the bottom, which do plain I/O on the
calling thread. The engine calls them from its worker, never the output thread.
"""

from __future__ import annotations

import hashlib
import ipaddress
import json
import os
import re
import shutil
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping, Optional

from . import bands as bandsmod
from . import blocks as blocksmod
from . import config as configmod
from . import timeline as timelinemod
from . import tracktime
from . import waves

REPO = Path(__file__).resolve().parent.parent
LOCAL_CONFIG = REPO / "klights.local.json"
ENV_VAR = "KLIGHTS_SHOW_DIR"

S = configmod.Spec
N = configmod.Number

# Every kind has its own format version. See config.validate: a timeline change
# must not force a version bump on every venue.json in every checkout.
KINDS = ("show", "track", "timeline", "routine", "template_set", "waveform", "palette")
FORMAT_VERSION = {k: 1 for k in KINDS}

SUBDIR = {"track": "tracks", "timeline": "timelines", "routine": "routines",
          "template_set": "templates", "waveform": "waveforms", "palette": "palettes"}

# File names are ids. Lower case, so two machines with different
# case-sensitivity cannot disagree about whether "Fan-Drop" and "fan-drop" are
# one routine or two.
# `\Z`, not `$`: `$` also matches before a trailing newline, and "fan\n" would
# pass as an id -- and become a file name with a newline in it. The pattern
# alone is what the console checks a new id against (showfiles.generated.ts),
# anchored there with JavaScript's own `^` and `$`.
ID_PATTERN = r"[a-z0-9][a-z0-9_-]{0,63}"
ID_RE = re.compile(rf"^{ID_PATTERN}\Z")
ID_FIX = ("lower-case letters, digits, '-' and '_', starting with a letter or "
          "digit, at most 64 characters. It is also the file name")

PALETTE_ROLES = ("primary", "secondary", "accent")
HITS = ("flash", "strobe", "blackout")
CURVES = timelinemod.CURVES
PARAM_TYPES = ("color", "number", "rate", "look")
SLOTS = ("movement", "color", "level")

# What a timeline lane can hold. `scene` takes whole routines and snapshots,
# which fill all three slots; the slot lanes take one slot each; `palette` is
# where the palette changes.
CLIP_TARGETS = ("scene",) + SLOTS + ("palette",)


def timeline_channels(row: Mapping) -> tuple[str, ...]:
    """The channels a timeline clips row drives, for `timeline.Timeline`: a
    scene lane drives all three slots, any other lane its own target. With the
    higher lane winning, a movement lane ABOVE a scene lane overrides the
    scene's movement and leaves its color and level alone; below it, it only
    shows where the scene lane has nothing."""
    target = row["target"]
    return SLOTS if target == "scene" else (target,)

# Continuous values a timeline can automate, and their ranges. Size and spread
# are the ranges `ShowController._cmd_macro` clamps to, and rate is
# SlotPhases' 0-8 -- a curve that asks for more would be clamped at run time,
# so it is refused at authoring time instead.
#
# The CENTRE ranges are the portable fallback (`params.CENTER_*`), not the
# run-time clamp. At run time the centre is bounded by the playing rig's reach
# (`controller.core.rig_reach`), which on a real rig is often wider on one side and
# narrower on the other. A show folder does not know which rig will play it, so
# it is authored against the range every rig can be expected to understand.
#
# Besides these, `param.<name>` drives a routine's open parameter. It has no
# range here because each routine declares its own: a routine's lane is held to
# its declaration (`_check_points`), a timeline's to the declarations of the
# routines it places (`param_lane_problems`).
AUTOMATION_RANGES: dict[str, tuple[float, float]] = {
    "master": (0.0, 1.0),
    "size": (0.0, 3.0),
    "spread": (-1.0, 1.0),
    "center.bearing": (-180.0, 180.0),
    "center.elevation": (-90.0, 90.0),
    "rate.movement": (0.0, 8.0),
    "rate.color": (0.0, 8.0),
    "rate.level": (0.0, 8.0),
}

# The building blocks a routine's rows are made of: exactly the ones
# `engine/blocks.py` (F19h) builds. `look` and `snapshot` are the rig-bound
# adapters -- a routine using either must name its rig, which is what "this rig
# only" means.
BLOCK_NAMES = blocksmod.BLOCKS
RIG_BOUND_BLOCKS = blocksmod.RIG_BOUND

COLOR_FIX = ('a palette role ("@primary", "@secondary", "@accent"), a hex '
             'color like "#ff2d6f", [r, g, b] from 0 to 1, or a color look '
             'name')

_SIGNATURE_RE = re.compile(r"^[0-9a-f]{40}\Z")
_HEX_RE = re.compile(r"^#[0-9a-fA-F]{6}\Z")


def _kind(k: str) -> S:
    return S(str, required=True, choices=(f"klights.{k}",),
             fix=f'"klights.{k}" -- it says which format the file is')


# -- the formats --------------------------------------------------------------

SHOW = {
    "kind": _kind("show"),
    "template_set": S(str, fix="the id of a file in templates/"),
    "fallback": S(str, choices=("auto", "operator"),
                  fix="what runs when a track has no timeline, no phrases and "
                      "no grid: today's auto mode, or nothing but the operator"),
    "pause": S(dict, of={
        "policy": S(str, choices=("idle", "freeze", "continue"),
                    fix="idle: hand over to idle_routine after grace_s. freeze: "
                        "hold still. continue: keep moving at the last tempo"),
        "grace_s": S(N, min=0, max=60, fix="seconds of silence before a deck "
                                           "counts as paused"),
        "idle_routine": S(str, fix="the id of a file in routines/"),
        "fade_beats": S(N, min=0, max=64),
    }),
    "sources": S(dict, fix='per source, e.g. {"rkbx": {"latency_ms": -15}}'),
    "follow": S(dict, of={
        "default": S(str, choices=("disarmed", "armed"),
                     fix="disarmed: the DJ feed shows but drives nothing until "
                         "someone arms it"),
        "min_track_change_s": S(N, min=0, max=60),
    }),
    # Where the other outputs go (milestone 3). klights.local.json's own
    # "outputs" overrides this per machine -- the VJ laptop's address is the
    # venue's business, not the show's.
    "outputs": S(dict, of={
        "osc": S(dict, of={
            "host": S(str, non_empty=True, fix="the VJ machine, e.g. 127.0.0.1"),
            "port": S(int, required=True, min=1, max=65535,
                      fix="the port the VJ app listens on (Resolume: 7000)"),
        }),
        # The MIDI sidecar (bridges/midi/), which owns the MIDI port. {} is
        # the default: the sidecar on this machine at its default port.
        "midi": S(dict, of={
            "host": S(str, non_empty=True, fix="default 127.0.0.1, this machine"),
            "port": S(int, min=1, max=65535,
                      fix="the sidecar's --port; default 9123"),
        }),
        # Art-Net ArtTimeCode: the matched track's position, for a VJ app
        # with its own per-track timeline. {} turns it on with the defaults.
        "timecode": S(dict, of={
            "host": S(str, non_empty=True,
                      fix="where to send it; default 255.255.255.255, everyone"),
            "port": S(int, min=1, max=65535, fix="default 6454, Art-Net's"),
            "fps": S(N, choices=(24, 25, 29.97, 30),
                     fix="24 film, 25 EBU, 29.97 drop-frame, 30 SMPTE (default)"),
        }),
    }),
}

TRACK = {
    "kind": _kind("track"),
    "id": S(str, required=True, non_empty=True, fix=ID_FIX),
    "identity": S(dict, required=True, of={
        "title": S(str, required=True, non_empty=True),
        "artist": S(str), "album": S(str),
        "duration_s": S(N, min=0, max=14400),
        "bpm": S(N, min=20, max=400, fix="the track's own tempo, before pitch"),
    }),
    "ids": S(dict, of={
        "rekordbox": S(list, each=S(dict, of={
            "db": S(str, required=True, non_empty=True,
                    fix='where the id is valid, e.g. "usb:SANDISK" -- a '
                        'rekordbox id means nothing outside its database'),
            "id": S(int, required=True, min=0)})),
        "blt_signatures": S(list, each=S(str)),
    }),
    "aliases": S(list, each=S(dict, of={
        "title": S(str, required=True, non_empty=True),
        "artist": S(str), "album": S(str), "via": S(str), "added": S(str)})),
    "grid": S(dict, required=True, of={
        "rev": S(str),
        "segments": S(list, required=True, non_empty=True,
                      fix="[[beat, time_ms, bpm], ...]; beat 0 is the first "
                          "downbeat"),
    }),
    "phrases": S(dict, of={
        "mood": S(str, choices=("low", "mid", "high")),
        "items": S(list, required=True,
                   fix='[[start_beat, end_beat, "Label"], ...] with '
                       "rekordbox's labels as it shows them"),
    }),
    "cues": S(list, each=S(dict, of={
        "beat": S(N, required=True), "name": S(str),
        "kind": S(str, choices=("hot", "memory", "loop")), "slot": S(str)})),
    "audio": S(list, each=S(dict, of={
        "host": S(str), "path": S(str, required=True, non_empty=True),
        "size": S(int, min=0)})),
    "source": S(dict),
}

# The longest a timeline reaches, in beats: nine hours at 120 bpm. No track is
# that long; the bound is there so a typo ("len": 3200000) is refused with a
# reason instead of asking the compiler to build a clip that long.
MAX_BEATS = 65536

_ITEM = {
    "id": S(str, required=True, non_empty=True),
    "at": S(N, required=True, min=-64, max=MAX_BEATS,
            fix="beats from the track's first downbeat, not seconds"),
    "len": S(N, required=True, min=0, max=MAX_BEATS, fix="length in beats"),
    "fade": S(N, min=0, max=MAX_BEATS, fix="beats to fade in over, not seconds"),
}

_CLIP = S(dict, of=_ITEM, variants=("kind", {
    "routine": {"routine": S(str, required=True, non_empty=True),
                "variation": S(str), "params": S(dict), "bind": S(dict)},
    "look": {"look": S(str, required=True, non_empty=True),
             "groups": S(list, each=S(str))},
    "snapshot": {"preset": S(str), "movement": S(dict), "color": S(dict),
                 "level": S(dict)},
    "palette": {"palette": S(str, required=True, non_empty=True)},
}), fix="an item on a lane: a routine, a look, a snapshot or a palette change")

_HIT = S(dict, of={
    **_ITEM,
    "hit": S(str, required=True, choices=HITS),
    "role": S(str, fix="which fixtures; none means all of them"),
    "level": S(N, min=0, max=1),
    "envelope": S(str, choices=("hold", "decay")),
})

_ROW_COMMON = {"id": S(str, required=True, non_empty=True), "label": S(str)}

# `external` rows belong to outputs other than the lights (milestone 3): OSC to
# a VJ app or anything else, MIDI through the sidecar, the built-in visuals.
# Items are windows like hits; a row may also carry a curve (`points`). An
# output this engine does not know is a warning, not an error, and the row is
# kept untouched -- a timeline from a newer designer still loads and saves.
OUTPUTS = ("osc", "midi", "visuals")
OUTPUT_ALIASES = {"vj": "visuals"}      # the name milestone 1's example used
# What an OSC argument may say instead of a literal, filled in as it is sent.
ARG_TOKENS = ("$beat", "$bar", "$phase", "$progress", "$value")

_OSC_MESSAGE = S(dict, of={
    "address": S(str, required=True, non_empty=True,
                 fix='an OSC address, e.g. "/composition/layers/1/clips/2/connect"'),
    "args": S(list, fix='numbers and text, or "$beat", "$bar", "$phase" (0-1 '
                        'through the bar), "$progress" (0-1 through the item) '
                        'or "$value" (the row\'s curve)'),
})

# The built-in visuals (milestone 3): what a #visuals page can draw, and the
# parameters each scene reads. "color" is @primary, @secondary, @accent or
# #rrggbb; "file" is a video in the show folder's media/; a pair is a range.
VISUAL_SCENES = ("wash", "bars", "tunnel", "particles", "strobe", "video")
_COMMON_VISUAL = {"opacity": (0, 1)}
VISUAL_PARAMS: dict[str, dict[str, Any]] = {
    "wash": {"color": "color", "pulse": (0, 1)},
    "bars": {"color": "color", "count": (1, 64), "speed": (0, 8)},
    "tunnel": {"color": "color", "speed": (0, 8), "depth": (2, 40)},
    "particles": {"color": "color", "count": (1, 2000), "burst": (0, 1)},
    "strobe": {"color": "color", "rate": (0.25, 16)},
    "video": {"file": "file", "loop": "bool", "rate": ("beat", "normal"),
              "bpm": (20, 400)},
}
MEDIA_DIR = "media"
MEDIA_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\Z")
VIDEO_EXTENSIONS = (".mp4", ".m4v", ".webm", ".mov")

_MIDI_7BIT = dict(min=0, max=127)
_MIDI_CHANNEL = S(int, min=1, max=16, fix="a MIDI channel, 1-16")

_EXTERNAL_ITEM = S(dict, of={
    **_ITEM,
    "on": _OSC_MESSAGE,          # OSC: sent when the item comes on
    "off": _OSC_MESSAGE,         # ... when it goes off
    "while": _OSC_MESSAGE,       # ... while it is on, when it changes, <= 30 Hz
    # MIDI (through the sidecar): one of a note, a CC or a program change.
    "channel": _MIDI_CHANNEL,
    "note": S(int, **_MIDI_7BIT, fix="a note number, 0-127 (60 is middle C)"),
    "velocity": S(int, min=1, max=127, fix="1-127; default 100"),
    "cc": S(int, **_MIDI_7BIT, fix="a controller number, 0-127"),
    "value": S(int, **_MIDI_7BIT, fix="the CC value at the start, 0-127; "
                                      "default 127"),
    "off_value": S(int, **_MIDI_7BIT, fix="the CC value at the end, if any"),
    "pc": S(int, **_MIDI_7BIT, fix="a program number, 0-127"),
    # Visuals: a scene and its parameters.
    "scene": S(str, choices=VISUAL_SCENES),
    "params": S(dict, fix="the scene's parameters, e.g. {\"color\": \"@primary\"}"),
})

_EXTERNAL_ROW = {
    "output": S(str, required=True, non_empty=True,
                fix="osc, midi or visuals"),
    "items": S(list, each=_EXTERNAL_ITEM),
    "points": S(list, fix='[[beat, value], [beat, value, "ease"], ...] -- sent '
                          'as $value (OSC) or as a CC, 0-1 scaled to 0-127 (MIDI)'),
    "address": S(str, fix="OSC: where a curve's value is sent"),
    "args": S(list, fix='OSC: what a curve sends; default ["$value"]'),
    "channel": _MIDI_CHANNEL,
    "cc": S(int, **_MIDI_7BIT, fix="MIDI: the controller a curve drives"),
}

# A musical shape added on top of an automation row's points (`waves.Wave`).
# What `depth` and `toward` must be depends on the lane -- a number or a color
# -- so that is checked in meaning, by `_check_wave`.
_WAVE = S(dict, of={
    "shape": S(str, required=True, choices=waves.SHAPES),
    "bars": S(N, required=True, min=0.25, max=256,
              fix="one cycle, in bars -- musical, so right at any tempo"),
    "depth": S(N, fix="how far above the points it swings, in the lane's own "
                      "units; negative swings below. On a color lane, 0-1: "
                      "how far toward `toward`"),
    "phase": S(N, min=0, max=1, fix="where in its cycle it starts, in cycles"),
    "seed": S(int, fix="which run of levels a hold wave picks"),
    "toward": S(fix="a color lane's wave: the color it swings toward"),
}, fix='{"shape": "sine", "bars": 4, "depth": 0.5}')

# One frequency band of the track's own audio, added on top of an automation
# row's points (`bands.Follow`): rekordbox's analysis, so as repeatable as a
# point. A timeline's rows only -- a routine plays on any track.
_AUDIO = S(dict, of={
    "band": S(str, required=True, choices=bandsmod.BANDS,
              fix="low (the kick and bass), mid, high (hats and cymbals), or "
                  "all: the track's overall level"),
    "depth": S(N, fix="how far above the points the lane goes at the band's "
                      "loudest, in the lane's own units; negative goes below"),
    "floor": S(N, min=0, max=1, fix="levels under this count as silence, "
                                    "0-1 of the band's loudest; default 0"),
    "ceiling": S(N, min=0, max=1, fix="the level that is all the way there, "
                                      "0-1 of the band's loudest; default 1"),
    "release": S(N, min=0, max=bandsmod.RELEASE_MAX,
                 fix="beats a full level takes to fall away; 0 follows every "
                     "transient"),
}, fix='{"band": "low", "depth": 0.5, "release": 0.5}')

_ROW = S(dict, of=_ROW_COMMON, variants=("type", {
    "clips": {"target": S(str, required=True, choices=CLIP_TARGETS),
              "gap": S(str, choices=("fill", "exclusive"),
                       fix="fill: lanes below, then the template, show "
                           "through gaps. exclusive: this lane owns the track "
                           "-- in its gaps nothing drives it"),
              "role": S(str),
              "items": S(list, required=True, each=_CLIP)},
    "hits": {"items": S(list, required=True, each=_HIT)},
    "automation": {"target": S(str, required=True, non_empty=True),
                   "points": S(list, required=True,
                               fix='[[beat, value], [beat, value, "ease"], ...]'),
                   "wave": _WAVE, "audio": _AUDIO,
                   "lane": S(str, non_empty=True,
                             fix="the id of the clips lane this row drives "
                                 "alone; leave it out to drive the whole "
                                 "track")},
    "external": _EXTERNAL_ROW,
}))

_PALETTES = S(dict, fix='{"Cool": {"primary": "#3b82f6", "secondary": ..., '
                        '"accent": ...}}')

TIMELINE = {
    "kind": _kind("timeline"),
    "track": S(str, required=True, non_empty=True,
               fix="the id of the track in tracks/ this timeline belongs to"),
    "grid_rev": S(str, fix="the grid rev it was drawn on; set by the designer"),
    "palettes": _PALETTES,
    "palette": S(str, fix="the palette in force wherever no palette clip is"),
    "rows": S(list, required=True, each=_ROW),
}

_BLOCK_ITEM = S(dict, of={
    **_ITEM,
    "at": S(N, required=True, min=0, fix="beats from the routine's start"),
    "block": S(str, required=True, choices=BLOCK_NAMES),
    "args": S(dict, fix='arguments, and "$name" for an open parameter'),
})

_ROUTINE_ROW = S(dict, of=_ROW_COMMON, variants=("type", {
    "clips": {"target": S(str, required=True, choices=SLOTS),
              "role": S(str, required=True, non_empty=True,
                        fix="one of this routine's roles"),
              "items": S(list, required=True, each=_BLOCK_ITEM)},
    "hits": {"items": S(list, required=True, each=_HIT)},
    "automation": {"target": S(str, required=True, non_empty=True),
                   "points": S(list, required=True), "wave": _WAVE},
    "external": _EXTERNAL_ROW,
}))

ROUTINE = {
    "kind": _kind("routine"),
    "id": S(str, required=True, non_empty=True, fix=ID_FIX),
    "name": S(str),
    "bars": S(N, required=True, min=0.25, max=256),
    "loop": S(bool),
    "rig": S(str, fix="the event a rig-bound routine was built for -- set when "
                      "any row uses a look or snapshot"),
    "roles": S(dict, required=True, non_empty=True,
               fix='{"movers": {"default": "movers"}} -- a role binds to a '
                   'rig tag unless the use site says otherwise'),
    "params": S(dict),
    "variations": S(dict),
    "rows": S(list, required=True, each=_ROUTINE_ROW),
    "folder": S(str, fix='where Studio files it, e.g. "Drops"; it changes '
                         'nothing about how it plays'),
}

# One open parameter of a routine. `default` is checked against `type` in
# meaning, since what it may be depends on the type.
_PARAM = S(dict, of={"type": S(str, required=True, choices=PARAM_TYPES,
                               fix="what kind of value the parameter takes"),
                     "min": S(N), "max": S(N), "unit": S(str)})

_PICK = S(dict, of={"routine": S(str, required=True, non_empty=True),
                    "variation": S(str), "params": S(dict),
                    # which tag (or fixture) a role plays on, as a clip's bind
                    "bind": S(dict),
                    "palette": S(str),
                    # its own transition: a drop that cuts in a set that fades
                    "fade": S(N, min=0, max=64,
                              fix="beats to crossfade into this pick; absent "
                                  "uses the set's transition.fade_beats"),
                    # what the built-in visuals show for this pick (milestone 3)
                    "visuals": S(dict, of={
                        "scene": S(str, required=True, choices=VISUAL_SCENES),
                        "params": S(dict)})})

TEMPLATE_SET = {
    "kind": _kind("template_set"),
    "id": S(str, required=True, non_empty=True, fix=ID_FIX),
    "name": S(str),
    "palettes": _PALETTES,
    "palette": S(str),
    "phrases": S(dict, required=True, non_empty=True,
                 fix='rekordbox label -> {"routine": id}. "Up" covers "Up 1" '
                     'and "Up 2"; "*" covers anything not listed'),
    "bars": S(dict, of={
        "every": S(N, required=True, min=1, max=256,
                   fix="bars per change when a track has a grid and no phrases"),
        "cycle": S(list, required=True, non_empty=True, each=_PICK),
    }),
    "transition": S(dict, of={"fade_beats": S(N, min=0, max=64)}),
}

WAVEFORM = {
    "kind": _kind("waveform"),
    "track": S(str, required=True, non_empty=True),
    "preview": S(str, fix="base64 of rekordbox's PWAV preview"),
    "detail": S(dict, of={"format": S(str, required=True), "rate": S(N, min=1),
                          "data": S(str, required=True)}),
    # rekordbox's three-band analysis (PWV7): low, mid and high per column.
    "bands": S(dict, of={"format": S(str, required=True), "rate": S(N, min=1),
                         "data": S(str, required=True)}),
}

# The show's palette library: one palette a file, `palettes/<id>.json`.
#
# A library palette is a SOURCE, not a link. Timelines and template sets keep
# their own copies, by name, exactly as before -- so each still describes its
# whole show, the compiler reads only the file it compiles, and nothing
# recolors a track behind anyone's back. Studio shows every copy of a library
# palette and updates them on request (`sync_palette`).
PALETTE = {
    "kind": _kind("palette"),
    "id": S(str, required=True, non_empty=True, fix=ID_FIX),
    "name": S(str, required=True, non_empty=True,
              fix='the name timelines and template sets know it by, e.g. "Hot"'),
    "primary": S(str, required=True, fix="#rrggbb"),
    "secondary": S(str, required=True, fix="#rrggbb"),
    "accent": S(str, required=True, fix="#rrggbb"),
}

SCHEMAS: dict[str, dict[str, S]] = {
    "show": SHOW, "track": TRACK, "timeline": TIMELINE, "routine": ROUTINE,
    "template_set": TEMPLATE_SET, "waveform": WAVEFORM, "palette": PALETTE,
}


# -- validation -----------------------------------------------------------------

@dataclass
class Result:
    """What validation found. `doc` is returned untouched: unknown keys, a
    `_comment`, a field a newer designer added -- all survive a round trip,
    because nothing here rebuilds a document from a model."""
    kind: str
    doc: Any
    errors: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return not self.errors


def kind_of(doc: Any) -> Optional[str]:
    """The kind a document says it is, or None."""
    if isinstance(doc, dict):
        k = doc.get("kind")
        if isinstance(k, str) and k.startswith("klights."):
            k = k[len("klights."):]
            return k if k in KINDS else None
    return None


def validate(kind: str, doc: Any, where: str = "") -> Result:
    """Shape, then meaning. Never raises for a bad document."""
    if kind not in SCHEMAS:
        raise ValueError(f"unknown kind {kind!r}")
    result = Result(kind, doc)
    try:
        configmod.validate(doc, SCHEMAS[kind], Path(where or f"{kind}.json"),
                           current=FORMAT_VERSION[kind])
    except configmod.ConfigError as exc:
        result.errors.extend(exc.problems)
        return result                  # meaning checks assume the shape holds
    _SEMANTIC[kind](doc, result)
    return result


def color_problem(value: Any) -> Optional[str]:
    """Why `value` is not a color, or None if it is one."""
    if isinstance(value, str):
        if value.startswith("@"):
            if value[1:] not in PALETTE_ROLES:
                return (f"{value!r} is not a palette role; use @"
                        + ", @".join(PALETTE_ROLES))
            return None
        if value.startswith("#"):
            return None if _HEX_RE.match(value) else f"{value!r} is not #rrggbb"
        return None if value else "an empty color"
    if (isinstance(value, list) and len(value) == 3
            and all(_num(v) and 0.0 <= v <= 1.0 for v in value)):
        return None
    return f"{value!r} is not a color: {COLOR_FIX}"


def _num(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _param_refs(value: Any) -> Iterable[str]:
    """Every "$name" inside an args value, however deeply nested."""
    if isinstance(value, str) and value.startswith("$") and len(value) > 1:
        yield value[1:]
    elif isinstance(value, list):
        for v in value:
            yield from _param_refs(v)
    elif isinstance(value, dict):
        for v in value.values():
            yield from _param_refs(v)


def _unique_ids(rows: list, result: Result, what: str) -> None:
    seen_rows: set = set()
    seen_items: set = set()
    for row in rows:
        if row["id"] in seen_rows:
            result.errors.append(f"two {what} rows share the id {row['id']!r}")
        seen_rows.add(row["id"])
        for item in row.get("items") or []:
            if item["id"] in seen_items:
                result.errors.append(
                    f"two items share the id {item['id']!r}; ids are how the "
                    f"designer and MCP address an item, so they must be unique")
            seen_items.add(item["id"])


def _shadowed_automation(rows: list, result: Result) -> None:
    """Two automation rows for one target (on one lane, or the whole track):
    legal, but only the higher one is ever heard, which is worth saying."""
    first: dict[tuple, str] = {}
    for row in rows:
        if row["type"] != "automation" or not isinstance(row.get("target"), str):
            continue
        target = row["target"]
        key = (row.get("lane"), target)
        if key in first:
            on = f" on lane {key[0]!r}" if key[0] is not None else ""
            result.warnings.append(
                f"row {row['id']!r} automates {target}{on}, as {first[key]!r} "
                f"above it already does; the higher row wins, so this one is "
                f"never heard")
        else:
            first[key] = row["id"]


def lane_slot(target: str) -> Optional[str]:
    """The slot a lane's own automation of `target` acts on, or None for one
    that acts on whatever its routines do (`param.<name>`)."""
    if target == "master":
        return "level"
    if target.startswith("rate."):
        return target[len("rate."):]
    if target in AUTOMATION_RANGES:
        return "movement"                # size, spread, centre
    return None


def _check_lane(row: dict, rows: list, result: Result, where: str) -> None:
    """An automation row attached to one lane: the lane is a clips lane here,
    and drives what the row's target acts on -- a master on a color lane, or
    a param lane on the palette lane, would draw a curve and change nothing."""
    lane = row["lane"]
    target = row["target"]
    other = next((r for r in rows if r.get("id") == lane), None)
    if other is None or other.get("type") != "clips":
        what = "no row" if other is None else f"a {other.get('type')} row"
        result.errors.append(f"{where} is attached to lane {lane!r}, which is "
                             f"{what} here; it must name a clips lane")
        return
    channels = timeline_channels(other)
    slot = lane_slot(target)
    if slot is None and "palette" in channels:
        result.errors.append(f"{where}: lane {lane!r} holds palette changes, "
                             f"which have no {target}")
    elif slot is not None and slot not in channels:
        result.errors.append(f"{where}: {target} acts on {slot}, and lane "
                             f"{lane!r} drives only {', '.join(channels)}; "
                             f"attach it to a {slot} or scene lane")


def _check_items(row: dict, result: Result, where: str) -> None:
    """Length, fade, and overlap within one row of items."""
    spans = []
    for item in row.get("items") or []:
        at = f"{where} item {item['id']!r}"
        if item["len"] <= 0:
            result.errors.append(f"{at} has length {item['len']}; it must be "
                                 f"longer than nothing")
        if (item.get("fade") or 0) > item["len"]:
            result.errors.append(f"{at} fades in over {item['fade']} beats but "
                                 f"is only {item['len']} long")
        spans.append((item["at"], item["at"] + item["len"], item["id"]))
    spans.sort()
    for (a0, a1, aid), (b0, b1, bid) in zip(spans, spans[1:]):
        if b0 < a1:
            result.warnings.append(
                f"{where}: {aid!r} and {bid!r} overlap from beat {b0:g}; the "
                f"earlier one wins until it ends")


def output_name(row: dict) -> str:
    """An external row's output, aliases resolved."""
    output = row.get("output") or ""
    return OUTPUT_ALIASES.get(output, output)


def _check_external(row: dict, result: Result, where: str) -> None:
    """An external row: its items' windows, its curve, and -- for an output
    this engine plays -- what each item says."""
    output = output_name(row)
    items = row.get("items") or []
    points = row.get("points")
    # Windows and a curve every output shares -- the timeline core builds them
    # whatever the output, so they must be sound even for one not played here.
    _check_items(row, result, where)
    if points is not None:
        _check_curve(points, result, where)
    if output not in OUTPUTS:
        result.warnings.append(f"{where}: this engine does not play output "
                               f"{row['output']!r} (only {', '.join(OUTPUTS)}); "
                               f"the row is kept as it is")
        return
    if not items and not points:
        result.warnings.append(f"{where} has no items and no points, so it "
                               f"sends nothing")
    if output == "osc":
        for item in items:
            at = f"{where} item {item['id']!r}"
            if not any(item.get(k) for k in ("on", "off", "while")):
                result.errors.append(f"{at} says nothing: give it an on, off or "
                                     f"while message")
            for key in ("on", "off", "while"):
                if item.get(key):
                    _check_osc(item[key], result, f"{at} {key}")
        if points is not None:
            if not row.get("address"):
                result.errors.append(f"{where} has points but no address to "
                                     f"send their value to")
            else:
                _check_osc({"address": row["address"],
                            "args": row.get("args", ["$value"])}, result, where)
    elif output == "visuals":
        for item in items:
            at = f"{where} item {item['id']!r}"
            if not item.get("scene"):
                result.errors.append(f"{at} needs a scene: "
                                     + ", ".join(VISUAL_SCENES))
                continue
            _check_visual(item["scene"], item.get("params") or {}, result, at)
        if points is not None:
            result.warnings.append(f"{where}: a visuals row plays its items; its "
                                   f"points are not used")
    elif output == "midi":
        for item in items:
            at = f"{where} item {item['id']!r}"
            kinds = [k for k in ("note", "cc", "pc") if item.get(k) is not None]
            if len(kinds) != 1:
                result.errors.append(
                    f"{at} must be exactly one of a note, a cc or a pc"
                    + (f", not {' and '.join(kinds)}" if kinds else ""))
            stray = [k for k, kind in (("velocity", "note"), ("value", "cc"),
                                       ("off_value", "cc")) if k in item
                     and kind not in kinds]
            if stray:
                result.warnings.append(f"{at}: {', '.join(stray)} means nothing "
                                       f"without a {kinds[0] if kinds else 'note or cc'}")
        if points is not None:
            if row.get("cc") is None:
                result.errors.append(f"{where} has points but no cc for them to "
                                     f"drive")
            for i, point in enumerate(points):
                if (isinstance(point, list) and len(point) >= 2 and _num(point[1])
                        and not 0 <= point[1] <= 1):
                    result.errors.append(f"{where} point {i}: a MIDI curve runs "
                                         f"0-1 (sent as 0-127), got {point[1]}")


def _check_visual(scene: str, params: dict, result: Result, where: str) -> None:
    """A visuals scene's parameters: known ones in range, and a video's file
    a plain name with a video extension."""
    known = {**_COMMON_VISUAL, **VISUAL_PARAMS.get(scene, {})}
    for name, value in params.items():
        rule = known.get(name)
        at = f"{where} param {name}"
        if rule is None:
            result.warnings.append(f"{at}: the {scene} scene does not use it "
                                   f"(it reads {', '.join(sorted(known))})")
        elif rule == "color":
            if not (isinstance(value, str) and value[:1] in ("@", "#")):
                result.errors.append(f"{at}: {value!r} -- a visuals color is "
                                     f"@primary, @secondary, @accent or #rrggbb")
            elif color_problem(value):
                result.errors.append(f"{at}: {color_problem(value)}")
        elif rule == "file":
            if not (isinstance(value, str) and MEDIA_NAME_RE.match(value)
                    and value.lower().endswith(VIDEO_EXTENSIONS)):
                result.errors.append(
                    f"{at}: {value!r} must be a file name in media/ -- letters, "
                    f"digits, . _ -, no folders -- ending "
                    + ", ".join(VIDEO_EXTENSIONS))
        elif rule == "bool":
            if not isinstance(value, bool):
                result.errors.append(f"{at} must be true or false, got {value!r}")
        elif isinstance(rule, tuple) and all(isinstance(r, str) for r in rule):
            if value not in rule:
                result.errors.append(f"{at} must be one of {', '.join(rule)}, "
                                     f"got {value!r}")
        elif not _num(value) or not rule[0] <= value <= rule[1]:
            result.errors.append(f"{at} must be a number from {rule[0]} to "
                                 f"{rule[1]}, got {value!r}")
    if scene == "video" and not params.get("file"):
        result.errors.append(f"{where}: a video scene needs a file")


def _check_osc(message: dict, result: Result, where: str) -> None:
    address = message.get("address") or ""
    if not address.startswith("/") or any(c in address for c in " #*,?[]{}"):
        result.errors.append(f"{where}: {address!r} is not an OSC address -- it "
                             f"starts with / and has no spaces or # * , ? [ ] {{ }}")
    for n, arg in enumerate(message.get("args") or []):
        if isinstance(arg, str) and arg.startswith("$") and arg not in ARG_TOKENS:
            result.errors.append(f"{where} arg {n}: {arg!r} is not one of "
                                 + ", ".join(ARG_TOKENS))
        elif isinstance(arg, bool) or not isinstance(arg, (int, float, str)):
            result.errors.append(f"{where} arg {n}: {arg!r} -- OSC arguments here "
                                 f"are numbers or text")


def _check_curve(points: list, result: Result, where: str) -> None:
    prev = None
    for i, point in enumerate(points):
        at = f"{where} point {i}"
        if (not isinstance(point, list) or len(point) not in (2, 3)
                or not _num(point[0]) or not _num(point[1])):
            result.errors.append(f"{at} must be [beat, value] or [beat, value, "
                                 f"curve] with numbers, got {point!r}")
            continue
        if len(point) == 3 and point[2] not in CURVES:
            result.errors.append(f"{at} curve {point[2]!r} must be one of "
                                 + ", ".join(CURVES))
        if prev is not None and point[0] <= prev:
            result.errors.append(f"{at} is not after the point before it")
        prev = point[0]

PARAM_PREFIX = "param."


def param_name(target: Any) -> Optional[str]:
    """The parameter a `param.<name>` automation target drives, or None."""
    if (isinstance(target, str) and target.startswith(PARAM_PREFIX)
            and len(target) > len(PARAM_PREFIX)):
        return target[len(PARAM_PREFIX):]
    return None


# A look parameter names a library entry, and `blocks._look` reads it once,
# when the routine is bound to a rig -- not per frame, the way a number or a
# color is read. A lane for one would draw a curve and change nothing, so it
# is refused rather than accepted and ignored. Switching looks over time is two
# items on a lane.
LOOK_NOT_AUTOMATABLE = ("is a look, which is chosen once when the routine is "
                        "built, not per frame, so a lane cannot change it; put "
                        "two items on the lane to switch looks")


ARG_PREFIX = blocksmod.ARG_PREFIX

# The kinds of block argument a lane can move. Each is read per frame (inside
# the block's layer, through `Env`), and each has a halfway between two values;
# a choice, a switch or a list of points has neither.
LANE_ARG_KINDS = ("number", "integer", "color")


def arg_target(target: Any) -> Optional[tuple[str, str]]:
    """(item id, argument) for an `arg.<item>.<arg>` target, or None. Split at
    the LAST dot: an argument's name is an identifier, an item's id is free
    text and may hold dots of its own."""
    if not isinstance(target, str) or not target.startswith(ARG_PREFIX):
        return None
    item, sep, arg = target[len(ARG_PREFIX):].rpartition(".")
    return (item, arg) if sep and item and arg else None


def arg_declaration(item_id: str, arg: str, rows: Iterable[Mapping]
                    ) -> tuple[Optional[str], Optional[dict], Any]:
    """What a routine's `arg.<item>.<arg>` lane drives: (why it cannot, None,
    None), or (None, a declaration its values are held to, the block's `Param`).

    The declaration is the one `blocks.PARAMS` makes for the argument, put in
    the shape a routine param has, so a lane on `orbit.radius` and a lane on a
    `$radius` that feeds it are held to their ranges by the same code."""
    item = next((i for r in rows if r.get("type") == "clips"
                 for i in r.get("items") or [] if i.get("id") == item_id), None)
    if item is None:
        return f"there is no item {item_id!r} in this routine", None, None
    block = item.get("block")
    if block in RIG_BOUND_BLOCKS:
        return (f"item {item_id!r} is a {block}, which plays a stored look and "
                f"has no arguments a lane can move"), None, None
    declared = blocksmod.PARAMS.get(block, ())
    spec = next((p for p in declared if p.name == arg), None)
    if spec is None:
        return (f"{block} has no argument {arg!r}; one of "
                + ", ".join(p.name for p in declared)), None, None
    if spec.kind not in LANE_ARG_KINDS:
        return (f"{block}'s {arg} is a {spec.kind}, which a lane cannot move: "
                f"there is no halfway between two of them"), None, None
    literal = (item.get("args") or {}).get(arg)
    if isinstance(literal, str) and literal.startswith("$"):
        return (f"item {item_id!r} takes its {arg} from {literal}; automate "
                f"param.{literal[1:]} instead, or give it a value"), None, None
    if spec.kind == "color":
        return None, {"type": "color"}, spec
    return None, {"type": "number", "min": spec.min, "max": spec.max}, spec


def _check_points(row: dict, result: Result, where: str,
                  params: Optional[Mapping],
                  rows: Optional[list] = None) -> None:
    """One automation row. In a routine, `params` is its declarations and
    `rows` its rows (for `arg.` lanes); in a timeline both are None -- its
    `param.<name>` lanes reach routines in OTHER files and are checked against
    them by `param_lane_problems`, where both halves are in hand."""
    target = row["target"]
    rng = AUTOMATION_RANGES.get(target)
    name = param_name(target)
    arg = arg_target(target)
    if rng is None and name is None and arg is None:
        allowed = ", ".join(AUTOMATION_RANGES) + ", param.<name>" + (
            ", arg.<item>.<argument>" if rows is not None else "")
        result.errors.append(f"{where}: {target!r} is not something that can be "
                             f"automated; one of {allowed}")
        return
    # How a value is checked: `check(value)` says why it cannot be, under
    # `label`; `kind` is number or color once known; `soft` reports as a
    # warning (an absolute angle, whose real bound is the rig's reach).
    check: Optional[Callable[[Any], Optional[str]]] = None
    label, kind, soft = target, None, False
    if rng is not None:
        lo, hi = rng

        def check(v: Any) -> Optional[str]:
            if _num(v) and lo <= v <= hi:
                return None
            return f"must be a number from {lo:g} to {hi:g}, got {v!r}"
        kind = "number"
    elif arg is not None:
        if rows is None:
            result.errors.append(
                f"{where}: {target} drives one block's argument, and a "
                f"timeline has no blocks -- automate the routine's param.<name>, "
                f"or put this lane in the routine")
            return
        why, decl, spec = arg_declaration(arg[0], arg[1], rows)
        if why:
            result.errors.append(f"{where}: {target}: {why}")
            return

        def check(v: Any, decl: dict = decl) -> Optional[str]:
            return _param_value_problem(decl, v)
        label = f"{arg[0]}'s {arg[1]}"
        kind = "color" if decl["type"] == "color" else "number"
        soft = spec.reach is not None
        if spec.name == "bars":
            # A cycle length moved under a running block re-times the cycle
            # it is part-way through: phase is position / bars, so the heads
            # jump. Speed belongs on rate.<slot>, which integrates.
            result.warnings.append(
                f"{where}: {target} changes a cycle length while it runs, which "
                f"makes the block jump; automate rate.<slot> to change speed "
                f"smoothly")
    elif params is not None:
        param = params.get(name)
        if param is None:
            result.errors.append(f"{where}: {target} automates ${name}, which "
                                 f"this routine does not declare in params")
            return
        if isinstance(param, dict) and param.get("type") == "look":
            result.errors.append(f"{where}: ${name} {LOOK_NOT_AUTOMATABLE}")
            return
        if isinstance(param, dict) and param.get("type") in PARAM_TYPES:
            def check(v: Any, param: dict = param) -> Optional[str]:
                return _param_value_problem(param, v)
            kind = "color" if param["type"] == "color" else "number"
        label = f"${name}"
    report = result.warnings.append if soft else result.errors.append
    kinds: set[str] = set()
    prev = None
    for i, point in enumerate(row["points"]):
        at = f"{where} point {i}"
        if (not isinstance(point, list) or len(point) not in (2, 3)
                or not _num(point[0])):
            result.errors.append(f"{at} must be [beat, value] or [beat, value, "
                                 f"curve], got {point!r}")
            continue
        beat, value = point[0], point[1]
        if len(point) == 3 and point[2] not in CURVES:
            result.errors.append(f"{at} curve {point[2]!r} must be one of "
                                 + ", ".join(CURVES))
        if prev is not None and beat <= prev:
            result.errors.append(f"{at} is at beat {beat:g}, not after the "
                                 f"previous point at {prev:g}")
        prev = beat
        if check is not None:
            problem = check(value)
            if problem:
                report(f"{at} {label} {problem}")
        elif _num(value):
            kinds.add("number")
        elif color_problem(value) is None:
            kinds.add("color")
        else:
            result.errors.append(f"{at} must be a number or a color, got "
                                 f"{value!r}")
    # A curve from a number to a color means nothing: `timeline.Curve` would
    # hand the block a blend of the two, which is neither.
    if len(kinds) > 1:
        result.errors.append(f"{where}: {target} mixes numbers and colors; one "
                             f"lane drives one parameter, which is one or the "
                             f"other")
    if kind is None and len(kinds) == 1:
        kind = next(iter(kinds))
    if row.get("wave") is not None:
        _check_wave(row, kind, check, label, report, result, where)
    if row.get("audio") is not None:
        if params is not None:
            result.errors.append(
                f"{where} audio: a routine plays on any track, so it has no "
                f"audio of its own to follow; put the band on the track's "
                f"timeline -- a param.<name> lane there drives this routine's "
                f"parameter")
        else:
            _check_audio(row, kind, check, label, report, result, where)


def _check_wave(row: dict, kind: Optional[str],
                check: Optional[Callable[[Any], Optional[str]]], label: str,
                report: Callable[[str], None], result: Result,
                where: str) -> None:
    """A row's wave, against what its lane is. The swing is checked at every
    point: between points a lane's resting value stays between theirs, so if
    each point plus `depth` is in range, the whole swing is -- exactly, not
    sampled, which is what lets a rate lane's wave keep its phase without a
    clamp breaking `Curve.integral`."""
    wave = row["wave"]
    at = f"{where} wave"
    toward = wave.get("toward")
    depth = wave.get("depth")
    if kind == "color":
        if toward is None:
            result.errors.append(f"{at} on a color lane needs toward: the "
                                 f"color it swings to")
        else:
            problem = color_problem(toward)
            if problem:
                result.errors.append(f"{at} toward: {problem}")
        if depth is not None and not 0.0 <= depth <= 1.0:
            result.errors.append(f"{at} depth on a color lane is how far toward "
                                 f"{toward!r} it goes, 0 to 1, got {depth!r}")
        return
    if toward is not None:
        result.errors.append(f"{at} has a toward color, but this lane is a "
                             f"number: it swings by depth")
    if depth is None:
        result.errors.append(f"{at} needs a depth: how far above its points it "
                             f"swings (negative for below)")
        return
    if check is None:
        return                       # a timeline's param lane: see below
    for i, point in enumerate(row["points"]):
        if not isinstance(point, list) or len(point) < 2 or not _num(point[1]):
            continue
        top = point[1] + depth
        problem = check(top)
        if problem:
            report(f"{at}: at point {i} it reaches {top:g}, and {label} "
                   f"{problem}")
            return


def swing(row: Mapping) -> tuple[float, float]:
    """How far a row's wave and audio band can lower its points, and how far
    they can lift them: (down, up), down <= 0 <= up. Each is one-sided -- it
    adds between nothing and its depth -- so together they reach the sum of
    the depths on each side."""
    down = up = 0.0
    for key in ("wave", "audio"):
        part = row.get(key)
        depth = part.get("depth") if isinstance(part, dict) else None
        if _num(depth):
            down, up = down + min(0.0, depth), up + max(0.0, depth)
    return down, up


def _check_audio(row: dict, kind: Optional[str],
                 check: Optional[Callable[[Any], Optional[str]]], label: str,
                 report: Callable[[str], None], result: Result,
                 where: str) -> None:
    """A row's audio band, against what its lane is. As for a wave, the swing
    is checked at every point, exactly -- with the wave's on top when the row
    has both, since both can be all the way out on the same beat."""
    audio = row["audio"]
    at = f"{where} audio"
    if kind == "color":
        result.errors.append(f"{at}: a band moves a number, and this lane is a "
                             f"color")
        return
    depth = audio.get("depth")
    if depth is None:
        result.errors.append(f"{at} needs a depth: how far above its points the "
                             f"lane goes at the band's loudest (negative for "
                             f"below)")
        return
    floor, ceiling = audio.get("floor", 0.0), audio.get("ceiling", 1.0)
    if floor >= ceiling:
        result.errors.append(f"{at}: its floor ({floor:g}) must be under its "
                             f"ceiling ({ceiling:g}) -- between them is what "
                             f"the lane listens to")
    if check is None:
        return                       # a timeline's param lane: see below
    waved = isinstance(row.get("wave"), dict) and _num(row["wave"].get("depth"))
    for i, point in enumerate(row["points"]):
        if not isinstance(point, list) or len(point) < 2 or not _num(point[1]):
            continue
        for reach in swing(row):
            problem = check(point[1] + reach) if reach else None
            if problem:
                report(f"{at}: at point {i} it reaches {point[1] + reach:g}"
                       f"{' with the wave' if waved else ''}, and {label} "
                       f"{problem}")
                return


def param_lane_problems(timeline: Mapping,
                        routines: Mapping[str, Mapping]) -> list[str]:
    """A timeline's `param.<name>` lanes against the routines it places: each
    point checked against every one of them that declares the parameter, as
    that routine declares it -- its range, color or number, look or not.

    WARNINGS, although the same value in the routine's own lane is an error.
    The two halves are separate files in a folder that syncs one file at a
    time -- the routine may be mid-edit, its new range not yet arrived -- and
    refusing the timeline over it would make one file's save hang on another's
    (the rule `load_folder` states for every cross-file problem). A lane that
    reaches no routine is said too: it does nothing, which is nearly always a
    typo or a routine since taken off the timeline."""
    rows = timeline.get("rows") or []

    def placed(lane: Optional[str]) -> list[str]:
        """The routines on the timeline, or on one lane of it."""
        return sorted({item.get("routine") for row in rows
                       if row.get("type") == "clips"
                       and (lane is None or row.get("id") == lane)
                       for item in row.get("items") or []
                       if item.get("kind") == "routine"
                       and isinstance(item.get("routine"), str)})
    out: list[str] = []
    for row in rows:
        if row.get("type") != "automation":
            continue
        name = param_name(row.get("target"))
        if name is None:
            continue
        where = f"row {row.get('id')!r}"
        lane = row.get("lane") if isinstance(row.get("lane"), str) else None
        decls = [(rid, ((routines.get(rid) or {}).get("params") or {}).get(name))
                 for rid in placed(lane)]
        decls = [(rid, p) for rid, p in decls if isinstance(p, dict)]
        if not decls:
            on = f"lane {lane!r}" if lane is not None else "this timeline"
            out.append(f"{where}: no routine on {on} has ${name}, so its lane "
                       f"does nothing")
            continue
        for rid, param in decls:
            if param.get("type") == "look":
                out.append(f"{where}: ${name} in routine {rid!r} "
                           f"{LOOK_NOT_AUTOMATABLE}")
                continue
            wave = row.get("wave") if isinstance(row.get("wave"), dict) else {}
            audio = isinstance(row.get("audio"), dict)
            # What swings it, for the message: the wave, the band, or both.
            what = ("wave and audio" if audio and wave else
                    "audio" if audio else "wave")
            for i, point in enumerate(row.get("points") or []):
                if not isinstance(point, list) or len(point) < 2:
                    continue
                problem = _param_value_problem(param, point[1])
                if problem:
                    out.append(f"{where} point {i}: routine {rid!r} ${name} "
                               f"{problem}")
                elif param.get("type") != "color" and _num(point[1]):
                    # The swing, as `_check_wave` and `_check_audio` check a
                    # lane whose range is in the same file.
                    for reach in swing(row):
                        problem = (_param_value_problem(param, point[1] + reach)
                                   if reach else None)
                        if problem:
                            out.append(f"{where} {what}: at point {i} it reaches "
                                       f"{point[1] + reach:g}, and routine "
                                       f"{rid!r} ${name} {problem}")
                            break
            if param.get("type") == "color" and audio:
                out.append(f"{where} audio: ${name} in routine {rid!r} is a "
                           f"color, and a band moves a number")
            if param.get("type") == "color" and wave and wave.get("toward") is None:
                out.append(f"{where} wave: ${name} in routine {rid!r} is a "
                           f"color, so the wave needs toward: the color it "
                           f"swings to")
    return out


def _automated_params(rows: list) -> dict[str, str]:
    """A routine's own param lanes: param name -> the row automating it."""
    out: dict[str, str] = {}
    for row in rows:
        if row.get("type") != "automation":
            continue
        name = param_name(row.get("target"))
        if name is not None:
            out.setdefault(name, row["id"])
    return out


def _check_palettes(doc: dict, result: Result) -> None:
    palettes = doc.get("palettes") or {}
    for name, pal in palettes.items():
        if not isinstance(pal, dict):
            result.errors.append(f"palette {name!r} must be an object of "
                                 f"primary, secondary and accent")
            continue
        for role in PALETTE_ROLES:
            if role not in pal:
                result.errors.append(f"palette {name!r} has no {role}")
                continue
            problem = color_problem(pal[role])
            if problem:
                result.errors.append(f"palette {name!r} {role}: {problem}")
            elif isinstance(pal[role], str) and pal[role].startswith("@"):
                result.errors.append(f"palette {name!r} {role} is {pal[role]!r}; "
                                     f"a palette is where roles get their "
                                     f"color, so it cannot name one")
    default = doc.get("palette")
    if default is not None and default not in palettes:
        result.errors.append(f"palette {default!r} is not one of this file's "
                             f"palettes ({', '.join(palettes) or 'none'})")


def host_problem(host: Any) -> Optional[str]:
    """Why an output cannot be sent to `host`, or None. An IPv4 address (or
    "localhost") only: resolving a name could block the output thread."""
    if host == "localhost":
        return None
    try:
        if isinstance(host, str) and ipaddress.ip_address(host).version == 4:
            return None
    except ValueError:
        pass
    return (f"{host!r} is not an IPv4 address -- give the machine's address "
            f"(e.g. 192.168.1.20), not its name")


def _semantic_show(doc: dict, result: Result) -> None:
    for name, conf in (doc.get("outputs") or {}).items():
        if isinstance(conf, dict) and "host" in conf:
            problem = host_problem(conf["host"])
            if problem:
                result.errors.append(f"outputs.{name}.host: {problem}")
    for name, src in (doc.get("sources") or {}).items():
        if not isinstance(src, dict):
            result.errors.append(f"sources.{name} must be an object")
            continue
        lat = src.get("latency_ms")
        if lat is not None and (not _num(lat) or not -2000 <= lat <= 2000):
            result.errors.append(f"sources.{name}.latency_ms must be a number "
                                 f"from -2000 to 2000, got {lat!r}")


def _semantic_track(doc: dict, result: Result) -> None:
    if not ID_RE.match(doc["id"]):
        result.errors.append(f"id {doc['id']!r} is not usable: {ID_FIX}")
    segments = doc["grid"]["segments"]
    problems = tracktime.grid_problems(segments)
    result.errors.extend(f"grid: {p}" for p in problems)
    if not problems:
        grid = tracktime.Grid.from_segments(segments)
        result.warnings.extend(f"grid: {w}" for w in grid.warnings())
        stated = doc["grid"].get("rev")
        if stated is not None and stated != grid.rev:
            result.warnings.append(
                f"grid.rev says {stated} but the segments are {grid.rev}; it was "
                f"hand-edited or re-gridded. Timelines drawn on {stated} will be "
                f"flagged")
    phrases = doc.get("phrases")
    if phrases is not None:
        result.errors.extend(f"phrases: {p}" for p in
                             tracktime.phrase_problems(phrases["items"]))
    for sig in (doc.get("ids") or {}).get("blt_signatures") or []:
        if not _SIGNATURE_RE.match(sig):
            result.errors.append(f"blt signature {sig!r} is not 40 lower-case "
                                 f"hex characters")


def _semantic_timeline(doc: dict, result: Result) -> None:
    _check_palettes(doc, result)
    palettes = doc.get("palettes") or {}
    rows = doc["rows"]
    _unique_ids(rows, result, "timeline")
    _shadowed_automation(rows, result)
    for row in rows:
        where = f"row {row['id']!r}"
        kind = row["type"]
        if kind == "external":
            _check_external(row, result, where)
            continue
        if kind == "automation":
            _check_points(row, result, where, None)
            if row.get("lane") is not None:
                _check_lane(row, rows, result, where)
            continue
        _check_items(row, result, where)
        if kind == "hits":
            continue
        target = row["target"]
        for item in row["items"]:
            at = f"{where} item {item['id']!r}"
            ik = item["kind"]
            if (target == "palette") != (ik == "palette"):
                result.errors.append(
                    f"{at}: a {ik} cannot go on the {target} lane"
                    + (" -- palette changes live on the palette lane"
                       if ik == "palette" else
                       " -- the palette lane holds only palette changes"))
            if ik == "snapshot" and target != "scene":
                result.errors.append(f"{at}: a snapshot sets all three slots, so "
                                     f"it belongs on the scene lane")
            if ik == "snapshot" and not any(
                    item.get(k) for k in ("preset",) + SLOTS):
                result.errors.append(f"{at}: a snapshot needs a preset or at "
                                     f"least one of {', '.join(SLOTS)}")
            if ik == "palette" and item["palette"] not in palettes:
                result.errors.append(f"{at}: palette {item['palette']!r} is not "
                                     f"defined in this timeline's palettes")
            if ik == "routine":
                for name, value in (item.get("params") or {}).items():
                    if isinstance(value, str) and value.startswith("@"):
                        problem = color_problem(value)
                        if problem:
                            result.errors.append(f"{at} param {name}: {problem}")


def _semantic_routine(doc: dict, result: Result) -> None:
    if not ID_RE.match(doc["id"]):
        result.errors.append(f"id {doc['id']!r} is not usable: {ID_FIX}")
    roles = doc["roles"]
    for name, role in roles.items():
        if not isinstance(role, dict) or not isinstance(role.get("default"), str) \
                or not role.get("default"):
            result.errors.append(f"role {name!r} needs a default tag, e.g. "
                                 f'{{"default": "movers"}}')
    params = doc.get("params") or {}
    usable: dict = {}
    for name, p in params.items():
        where = f"param {name!r}"
        if name.startswith(ARG_PREFIX):
            # The engine plays an `arg.<item>.<arg>` lane as a hidden
            # parameter of that very name (`routines.instantiate`), so a
            # declared one would be shadowed by it.
            result.errors.append(f"{where}: names starting {ARG_PREFIX!r} are "
                                 f"kept for argument lanes; rename it")
            continue
        if not isinstance(p, dict) or p.get("type") not in PARAM_TYPES:
            result.errors.append(f"{where} needs a type: "
                                 + ", ".join(PARAM_TYPES))
            continue
        problems: list[str] = []
        configmod._check(p, _PARAM, where, problems)
        if problems:
            result.errors.extend(problems)
            continue
        usable[name] = p
        if "default" in p and p["default"] is not None:
            problem = _param_value_problem(p, p["default"])
            if problem:
                result.errors.append(f"{where} default: {problem}")
    for vname, values in (doc.get("variations") or {}).items():
        if not isinstance(values, dict):
            result.errors.append(f"variation {vname!r} must be an object of "
                                 f"param values")
            continue
        for pname, value in values.items():
            if pname not in params:
                result.errors.append(f"variation {vname!r} sets {pname!r}, which "
                                     f"is not one of this routine's params")
                continue
            problem = _param_value_problem(usable.get(pname), value)
            if problem:
                result.errors.append(f"variation {vname!r} {pname}: {problem}")

    rows = doc["rows"]
    _unique_ids(rows, result, "routine")
    _shadowed_automation(rows, result)
    # The routine's own lane is the parameter's value wherever the routine is,
    # so a fixed value for it -- from a variation here, or a use site
    # (`_check_use`) -- is never heard. Legal, and worth saying.
    automated = _automated_params(rows)
    for vname, values in (doc.get("variations") or {}).items():
        for pname in (values if isinstance(values, dict) else {}):
            if pname in automated:
                result.warnings.append(
                    f"variation {vname!r} sets {pname!r}, which row "
                    f"{automated[pname]!r} automates; the lane wins, so the "
                    f"variation's value is never heard")
    length = doc["bars"] * tracktime.BEATS_PER_BAR
    rig_bound = False
    for row in rows:
        where = f"row {row['id']!r}"
        if row["type"] == "automation":
            _check_points(row, result, where, params, rows)
            if row.get("lane") is not None:
                result.errors.append(
                    f"{where} is attached to lane {row['lane']!r}: a routine's "
                    f"automation drives all of it -- attach the lane on the "
                    f"track's timeline, where the routine is placed")
            continue
        if row["type"] == "external":
            _check_external(row, result, where)
            continue
        _check_items(row, result, where)
        role = row.get("role")
        if role is not None and role not in roles:
            result.errors.append(f"{where} uses role {role!r}, which this "
                                 f"routine does not declare")
        for item in row["items"]:
            at = f"{where} item {item['id']!r}"
            if item.get("role") is not None and item["role"] not in roles:
                result.errors.append(f"{at} uses role {item['role']!r}, which "
                                     f"this routine does not declare")
            if item["at"] + item["len"] > length + 1e-9:
                result.warnings.append(f"{at} runs to beat "
                                       f"{item['at'] + item['len']:g}, past the "
                                       f"routine's {length:g}")
            if item.get("block") in RIG_BOUND_BLOCKS:
                rig_bound = True
            for ref in _param_refs(item.get("args") or {}):
                if ref not in params:
                    result.errors.append(f"{at} refers to ${ref}, which this "
                                         f"routine does not declare in params")
    if doc.get("loop", True):
        for row in rows:
            wave = row.get("wave") if row["type"] == "automation" else None
            bars = wave.get("bars") if isinstance(wave, dict) else None
            # A looping routine reads its lanes in its own beats, wrapped, so
            # its waves restart every pass. Unless a whole number of cycles
            # fits, that restart is a jump, once per loop.
            if _num(bars) and bars > 0 and abs(
                    doc["bars"] / bars - round(doc["bars"] / bars)) > 1e-6:
                result.warnings.append(
                    f"row {row['id']!r}: its wave's {bars:g}-bar cycle does not "
                    f"fit the routine's {doc['bars']:g} bars a whole number of "
                    f"times, so it jumps back to the start of its cycle every "
                    f"pass")
    if rig_bound and not doc.get("rig"):
        result.errors.append(
            "this routine uses a look or snapshot, which only exist on one rig; "
            'say which with "rig": "<event>" so it is shown as this-rig-only')


def _param_value_problem(param: Any, value: Any) -> Optional[str]:
    """Why `value` cannot be given to `param`, or None. A param whose own
    definition is broken is reported where it is defined; here it accepts
    anything, so one mistake is not reported at every place it is used -- and
    so `validate` keeps its promise never to raise."""
    if not isinstance(param, dict) or param.get("type") not in PARAM_TYPES:
        return None
    kind = param["type"]
    if kind == "color":
        return color_problem(value)
    if kind == "look":
        return None if isinstance(value, str) and value else "must be a look name"
    if not _num(value):
        return f"must be a number, got {value!r}"
    lo = param.get("min")
    hi = param.get("max")
    lo = lo if _num(lo) else (0.0 if kind == "rate" else None)
    hi = hi if _num(hi) else (8.0 if kind == "rate" else None)
    if lo is not None and value < lo:
        return f"{value} is below the minimum {lo}"
    if hi is not None and value > hi:
        return f"{value} is above the maximum {hi}"
    return None


def _semantic_template_set(doc: dict, result: Result) -> None:
    if not ID_RE.match(doc["id"]):
        result.errors.append(f"id {doc['id']!r} is not usable: {ID_FIX}")
    _check_palettes(doc, result)
    palettes = doc.get("palettes") or {}
    picks = [(f"phrase {label!r}", pick)
             for label, pick in doc["phrases"].items()]
    picks += [(f"bars.cycle[{i}]", pick)
              for i, pick in enumerate((doc.get("bars") or {}).get("cycle") or [])]
    for where, pick in picks:
        problems: list[str] = []
        configmod._check(pick, _PICK, where, problems)
        result.errors.extend(problems)
        if problems:
            continue
        if pick.get("palette") is not None and pick["palette"] not in palettes:
            result.errors.append(f"{where}: palette {pick['palette']!r} is not "
                                 f"defined in this template set")
        if pick.get("visuals"):
            _check_visual(pick["visuals"]["scene"], pick["visuals"].get("params") or {},
                          result, f"{where} visuals")


def _semantic_waveform(doc: dict, result: Result) -> None:
    pass


def _semantic_palette(doc: dict, result: Result) -> None:
    if not ID_RE.match(doc["id"]):
        result.errors.append(f"id {doc['id']!r} is not usable: {ID_FIX}")
    for role in PALETTE_ROLES:
        value = doc[role]
        if not _HEX_RE.match(value):
            result.errors.append(f"{role} {value!r} is not #rrggbb: a library "
                                 f"palette is plain colors")


_SEMANTIC = {"show": _semantic_show, "track": _semantic_track,
             "timeline": _semantic_timeline, "routine": _semantic_routine,
             "template_set": _semantic_template_set,
             "waveform": _semantic_waveform, "palette": _semantic_palette}


# -- a whole folder -----------------------------------------------------------

@dataclass
class Folder:
    """Everything valid in a show folder, plus what was wrong with the rest.

    A snapshot: built in one pass and never mutated afterwards, so it can be
    handed to the output thread by assigning one reference.
    """
    root: Path
    show: Optional[dict] = None
    tracks: dict[str, dict] = field(default_factory=dict)
    timelines: dict[str, dict] = field(default_factory=dict)   # by track id
    routines: dict[str, dict] = field(default_factory=dict)
    templates: dict[str, dict] = field(default_factory=dict)
    palettes: dict[str, dict] = field(default_factory=dict)     # the library
    waveforms: set[str] = field(default_factory=set)            # ids only
    revs: dict[str, str] = field(default_factory=dict)          # rel path -> rev
    errors: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    # rel path -> why, for files that failed and are running on their last good
    # version instead (see load_folder's `previous`)
    failed: dict[str, str] = field(default_factory=dict)


_CONFLICT_RE = re.compile(
    r"conflicted copy|case conflict|\.sync-conflict-|\(\d+\)$", re.IGNORECASE)


def is_conflict_copy(stem: str) -> bool:
    """A duplicate a sync service made when two machines edited one file:
    Dropbox's "(conflicted copy ...)", Syncthing's ".sync-conflict-", or a
    numbered "name (1)". Never loaded -- which of the two is right is a
    decision for a person, and loading either would make it silently."""
    return bool(_CONFLICT_RE.search(stem))


def rev_of(data: bytes) -> str:
    """A file revision: a hash of its bytes, not its mtime. Sync services touch
    mtimes on files they did not change, and a rev that moved on its own would
    refuse a perfectly good save."""
    return "r:" + hashlib.sha1(data).hexdigest()[:12]


def doc_rev(path: Path) -> Optional[str]:
    try:
        return rev_of(Path(path).read_bytes())
    except FileNotFoundError:
        return None


def path_for(root: Path, kind: str, ident: str) -> Path:
    """Where a document of this kind and id lives. Refuses an id that is not a
    plain file name, so no caller can be talked into writing outside the
    folder."""
    if kind == "show":
        return Path(root) / "show.json"
    if not ID_RE.match(ident or ""):
        raise ValueError(f"{ident!r} is not a usable id: {ID_FIX}")
    return Path(root) / SUBDIR[kind] / f"{ident}.json"


def doc_ident(kind: str, doc: dict) -> Optional[str]:
    """The id a document's file is named after. A timeline is named after its
    track, because there is one per track."""
    if kind == "timeline":
        return doc.get("track")
    if kind == "waveform":
        return doc.get("track")
    return doc.get("id")


def read_doc(path: Path, kind: str) -> tuple[Result, Optional[str]]:
    """Read, parse and validate one file. Returns (result, rev)."""
    path = Path(path)
    try:
        data = path.read_bytes()
    except OSError as exc:
        return Result(kind, None, [f"{path.name}: cannot read: {exc}"]), None
    try:
        doc = json.loads(data.decode("utf-8"))
    except UnicodeDecodeError:
        return Result(kind, None, [f"{path.name}: is not UTF-8 text"]), None
    except json.JSONDecodeError as exc:
        return Result(kind, None, [
            f"{path.name}: is not valid JSON: {exc.msg} at line {exc.lineno}, "
            f"column {exc.colno}"]), None
    result = validate(kind, doc, path.name)
    result.errors = [f"{path.name}: {e}" for e in result.errors]
    result.warnings = [f"{path.name}: {w}" for w in result.warnings]
    if result.ok and kind != "show":
        ident = doc_ident(kind, doc)
        if ident != path.stem:
            result.errors.append(
                f"{path.name}: says it is {ident!r} but is named {path.stem!r}; "
                f"the file name is the id")
    return result, rev_of(data)


def load_folder(root: Path, previous: Optional[Folder] = None) -> Folder:
    """Read a whole show folder. Invalid files are reported and left out;
    nothing is raised for a bad file, because one bad timeline must not stop
    the other forty loading.

    Given the `previous` load, a file that WAS good and now is not keeps its
    last good version, and `failed` says so. That is a reload during a show: a
    timeline half-written by a sync, or saved mid-edit with a stray comma, must
    not make the track it belongs to go dark. A file that was never good has
    nothing to keep and is simply left out, as on a first load.

    Cross-file problems -- a timeline for a track not in the library, a routine
    clip naming a routine that is not there -- are warnings: in a folder that
    syncs one file at a time, the other half of a pair can simply not have
    arrived yet.
    """
    root = Path(root)
    folder = Folder(root=root)
    before = _by_rel(previous) if previous is not None else {}
    if not root.is_dir():
        folder.errors.append(f"show folder {root} does not exist; create it "
                             f"with `python -m engine.showfiles init {root}`")
        return folder

    show_path = root / "show.json"
    if show_path.exists():
        result, rev = read_doc(show_path, "show")
        folder.errors.extend(result.errors)
        folder.warnings.extend(result.warnings)
        if result.ok:
            folder.show = result.doc
            folder.revs["show.json"] = rev
        elif "show.json" in before:
            folder.show = before["show.json"][0]
            _kept(folder, "show.json", before["show.json"][1], result)

    targets = {"track": folder.tracks, "timeline": folder.timelines,
               "routine": folder.routines, "template_set": folder.templates,
               "palette": folder.palettes}
    for kind, sub in SUBDIR.items():
        directory = root / sub
        if not directory.is_dir():
            continue
        for path in sorted(directory.glob("*.json")):
            rel = f"{sub}/{path.name}"
            if is_conflict_copy(path.stem):
                folder.warnings.append(
                    f"{rel} looks like a sync conflict copy and is not loaded; "
                    f"merge it into the original by hand and delete it")
                continue
            if not ID_RE.match(path.stem):
                folder.warnings.append(f"{rel} is not loaded: file names are "
                                       f"ids -- {ID_FIX}")
                continue
            if kind == "waveform":
                folder.waveforms.add(path.stem)     # read on demand, never here
                continue
            result, rev = read_doc(path, kind)
            folder.errors.extend(f"{sub}/{e}" for e in result.errors)
            folder.warnings.extend(f"{sub}/{w}" for w in result.warnings)
            if result.ok:
                targets[kind][path.stem] = result.doc
                folder.revs[rel] = rev
            elif rel in before:
                targets[kind][path.stem] = before[rel][0]
                _kept(folder, rel, before[rel][1], result)

    _cross_check(folder)
    return folder


def _by_rel(folder: Folder) -> dict[str, tuple[dict, str]]:
    """A loaded folder's documents by relative path, with their revs."""
    out: dict[str, tuple[dict, str]] = {}
    if folder.show is not None and "show.json" in folder.revs:
        out["show.json"] = (folder.show, folder.revs["show.json"])
    for kind, docs in (("track", folder.tracks), ("timeline", folder.timelines),
                       ("routine", folder.routines),
                       ("template_set", folder.templates),
                       ("palette", folder.palettes)):
        for ident, doc in docs.items():
            rel = f"{SUBDIR[kind]}/{ident}.json"
            if rel in folder.revs:
                out[rel] = (doc, folder.revs[rel])
    return out


def _kept(folder: Folder, rel: str, rev: str, result: Result) -> None:
    why = result.errors[0] if result.errors else "could not be read"
    folder.failed[rel] = why
    folder.revs[rel] = rev
    folder.warnings.append(f"{rel}: kept the last good version until the "
                           f"file is fixed")


def _cross_check(folder: Folder) -> None:
    warn = folder.warnings.append
    for track_id, tl in folder.timelines.items():
        track = folder.tracks.get(track_id)
        if track is None:
            warn(f"timelines/{track_id}.json: track {track_id!r} is not in "
                 f"tracks/ -- prep it, or it can never match")
            continue
        grid = tracktime.Grid.from_segments(track["grid"]["segments"])
        if tl.get("grid_rev") and tl["grid_rev"] != grid.rev:
            warn(f"timelines/{track_id}.json was drawn on grid {tl['grid_rev']} "
                 f"and the track is now {grid.rev}: it was re-gridded since, "
                 f"so every item may be off. Re-anchor it in the designer")
        duration = track["identity"].get("duration_s")
        end_beat = grid.beat_at(duration) if duration else None
        for row in tl["rows"]:
            for item in row.get("items") or []:
                _check_media(folder, f"timelines/{track_id}.json item "
                                     f"{item['id']!r}", item)
                if end_beat is not None and item["at"] >= end_beat:
                    warn(f"timelines/{track_id}.json item {item['id']!r} starts "
                         f"at beat {item['at']:g}, after the track ends "
                         f"(beat {end_beat:.0f})")
                if item.get("kind") == "routine":
                    _check_use(folder, f"timelines/{track_id}.json item "
                                       f"{item['id']!r}", item)
        for problem in param_lane_problems(tl, folder.routines):
            warn(f"timelines/{track_id}.json {problem}")
    for set_id, ts in folder.templates.items():
        picks = list(ts["phrases"].values()) + list(
            (ts.get("bars") or {}).get("cycle") or [])
        for pick in picks:
            _check_use(folder, f"templates/{set_id}.json", pick)
            _check_media(folder, f"templates/{set_id}.json", pick.get("visuals") or {})
    for rid, routine in folder.routines.items():
        for row in routine["rows"]:
            for item in row.get("items") or []:
                _check_media(folder, f"routines/{rid}.json item {item['id']!r}", item)
    if folder.show:
        ts = folder.show.get("template_set")
        if ts and ts not in folder.templates:
            warn(f"show.json names template set {ts!r}, which is not in "
                 f"templates/")
        idle = (folder.show.get("pause") or {}).get("idle_routine")
        if idle and idle not in folder.routines:
            warn(f"show.json names idle routine {idle!r}, which is not in "
                 f"routines/")


def _check_media(folder: Folder, where: str, item: dict) -> None:
    """A video scene's file: that it is in media/."""
    if item.get("scene") != "video":
        return
    name = (item.get("params") or {}).get("file")
    if isinstance(name, str) and MEDIA_NAME_RE.match(name) \
            and not (folder.root / MEDIA_DIR / name).is_file():
        folder.warnings.append(f"{where} plays media/{name}, which is not in the "
                               f"show folder")


def _check_use(folder: Folder, where: str, use: dict) -> None:
    """A routine used somewhere: that it exists, and that what the use site
    sets is something the routine actually has."""
    routine = folder.routines.get(use["routine"])
    if routine is None:
        folder.warnings.append(f"{where} uses routine {use['routine']!r}, which "
                               f"is not in routines/")
        return
    variation = use.get("variation")
    if variation and variation not in (routine.get("variations") or {}):
        folder.warnings.append(f"{where}: routine {use['routine']!r} has no "
                               f"variation {variation!r}")
    params = routine.get("params") or {}
    automated = _automated_params(routine["rows"])
    for name, value in (use.get("params") or {}).items():
        if name not in params:
            folder.warnings.append(f"{where} sets {name!r}, which routine "
                                   f"{use['routine']!r} does not have")
            continue
        if name in automated:
            folder.warnings.append(
                f"{where} sets {name!r}, which routine {use['routine']!r} "
                f"automates on its own lane {automated[name]!r}; the lane wins, "
                f"so this value is never heard")
        problem = _param_value_problem(params[name], value)
        if problem:
            folder.warnings.append(f"{where} {name}: {problem}")
    for role in (use.get("bind") or {}):
        if role not in routine["roles"]:
            folder.warnings.append(f"{where} binds role {role!r}, which routine "
                                   f"{use['routine']!r} does not have")


# -- a track's audio ----------------------------------------------------------

def audio_rows(doc: Mapping) -> list[Mapping]:
    """A timeline's rows that follow a band of the track's audio."""
    return [r for r in doc.get("rows") or ()
            if isinstance(r, Mapping) and r.get("type") == "automation"
            and isinstance(r.get("audio"), Mapping)]


# A waveform decoded and laid on its track's beats, kept for as long as its
# file and the track's grid stay as they were. A folder reload rebuilds every
# timeline, and a draft is checked on every edit; neither should decode the
# same hundred kilobytes again to find the same levels.
_AUDIO_CACHE: dict[tuple, bandsmod.Audio] = {}
_AUDIO_CACHE_MAX = 64


def timeline_audio(root: Path, doc: Mapping, track: Optional[Mapping]
                   ) -> tuple[Optional[bandsmod.Audio], list[str]]:
    """The audio a timeline's lanes follow -- for `Timeline.from_doc` -- and
    what stands in the way, in words.

    None, without touching the disk, unless a row carries `audio`. What
    stands in the way is a WARNING for whoever loads the timeline, never an
    error: the waveform is another file, in a folder that syncs one file at a
    time, and a lane whose band is not there yet plays its points alone.

    Reads and decodes the waveform the first time: call it on the worker."""
    rows = audio_rows(doc)
    if not rows or not isinstance(track, Mapping):
        return None, []
    ids = ", ".join(repr(r.get("id")) for r in rows)
    lanes = f"row {ids} follows" if len(rows) == 1 else f"rows {ids} follow"
    path = path_for(Path(root), "waveform", str(track.get("id")))
    alone = "until then the lane plays its points alone"
    try:
        grid = tracktime.Grid.from_segments(track["grid"]["segments"])
        st = path.stat()
    except (tracktime.GridError, KeyError, TypeError):
        return None, []                 # a broken track is said where it is read
    except OSError:
        return None, [f"{lanes} the track's audio, but there is no "
                      f"{SUBDIR['waveform']}/{path.name} to read it from -- prep "
                      f"the track from rekordbox; {alone}"]
    key = (str(path), st.st_mtime_ns, st.st_size, grid.rev)
    audio = _AUDIO_CACHE.get(key)
    if audio is None:
        result, _ = read_doc(path, "waveform")
        levels = bandsmod.decode(result.doc) if result.ok else None
        if levels is None:
            return None, [f"{lanes} the track's audio, but "
                          f"{SUBDIR['waveform']}/{path.name} "
                          + (f"does not load ({result.errors[0]})"
                             if result.errors else
                             "has only the overview, too coarse to follow")
                          + f" -- prep the track from rekordbox again; {alone}"]
        audio = bandsmod.Audio(levels, grid.time_at, grid.beat_at)
        while len(_AUDIO_CACHE) >= _AUDIO_CACHE_MAX:
            _AUDIO_CACHE.pop(next(iter(_AUDIO_CACHE)))
        _AUDIO_CACHE[key] = audio
    problems = [
        f"row {r.get('id')!r} follows the {r['audio'].get('band')} band, but "
        f"this track's analysis has only its overall level -- follow \"all\", "
        f"or analyse it in rekordbox with the color waveform and prep it "
        f"again; {alone}"
        for r in rows
        if r["audio"].get("band") in bandsmod.BANDS
        and r["audio"].get("band") not in audio.bands]
    return audio, problems


# -- writing ------------------------------------------------------------------

# -- where a routine is used, and renaming one everywhere ---------------------

def routine_usage(folder: "Folder") -> dict[str, dict]:
    """Every place each routine is used, by routine id: the timelines that
    place it (with how many clips, and which variations), the template sets
    that pick it (and for which phrases), and show.json's idle routine.
    A routine with no entry is used nowhere."""
    out: dict[str, dict] = {}

    def entry(rid: str) -> dict:
        return out.setdefault(rid, {"timelines": [], "templates": [], "show": []})

    for track_id, tl in sorted(folder.timelines.items()):
        found: dict[str, dict] = {}
        for row in tl.get("rows") or ():
            for item in (row.get("items") or ()) if isinstance(row, dict) else ():
                rid = item.get("routine") if item.get("kind") == "routine" else None
                if not isinstance(rid, str):
                    continue
                use = found.setdefault(rid, {"clips": 0, "variations": set()})
                use["clips"] += 1
                if isinstance(item.get("variation"), str):
                    use["variations"].add(item["variation"])
        title = ((folder.tracks.get(track_id) or {}).get("identity") or {}).get("title")
        for rid, use in found.items():
            entry(rid)["timelines"].append({"track": track_id, "title": title,
                                            "clips": use["clips"],
                                            "variations": sorted(use["variations"])})
    for set_id, ts in sorted(folder.templates.items()):
        where: dict[str, list[str]] = {}
        for label, pick in (ts.get("phrases") or {}).items():
            if isinstance(pick, dict) and isinstance(pick.get("routine"), str):
                where.setdefault(pick["routine"], []).append(
                    "anything else" if label == "*" else label)
        for i, pick in enumerate((ts.get("bars") or {}).get("cycle") or ()):
            if isinstance(pick, dict) and isinstance(pick.get("routine"), str):
                where.setdefault(pick["routine"], []).append(f"bar cycle step {i + 1}")
        for rid, labels in where.items():
            entry(rid)["templates"].append({"id": set_id, "name": ts.get("name"),
                                            "where": labels})
    idle = ((folder.show or {}).get("pause") or {}).get("idle_routine")
    if isinstance(idle, str) and idle:
        entry(idle)["show"].append("the idle routine, when the decks pause")
    return out


def routine_uses(folder: "Folder", rid: str) -> list[str]:
    """Where a routine is used, as the files that name it, in words."""
    use = routine_usage(folder).get(rid)
    if use is None:
        return []
    return ([f"timelines/{t['track']}.json ({t['clips']} clip{'s' if t['clips'] != 1 else ''})"
             for t in use["timelines"]]
            + [f"templates/{t['id']}.json ({', '.join(t['where'])})" for t in use["templates"]]
            + (["show.json (idle routine)"] if use["show"] else []))


def _renamed(doc: dict, kind: str, old: str, new: str) -> Optional[dict]:
    """A copy of `doc` with routine `old` called `new` wherever it is named,
    or None if it never names it."""
    copy = json.loads(json.dumps(doc))
    hits = 0
    if kind == "timeline":
        for row in copy.get("rows") or ():
            for item in (row.get("items") or ()) if isinstance(row, dict) else ():
                if item.get("kind") == "routine" and item.get("routine") == old:
                    item["routine"] = new
                    hits += 1
    elif kind == "template_set":
        picks = list((copy.get("phrases") or {}).values()) + list(
            (copy.get("bars") or {}).get("cycle") or ())
        for pick in picks:
            if isinstance(pick, dict) and pick.get("routine") == old:
                pick["routine"] = new
                hits += 1
    elif kind == "show":
        pause = copy.get("pause") or {}
        if pause.get("idle_routine") == old:
            pause["idle_routine"] = new
            hits += 1
    return copy if hits else None


def rename_routine(root: Path, folder: "Folder", old: str, new: str,
                   base_rev: str) -> list[str]:
    """Rename a routine, and every reference to it: the timelines that place
    it, the template sets that pick it, show.json's idle routine. Returns the
    files written, the new routine's first.

    A folder of files has no transaction, so the order is what keeps it whole
    at every step: the routine is written under its new name FIRST, then each
    reference is moved over, and the old file goes LAST. Stopped anywhere --
    a file someone else changed meanwhile, a disk error -- every reference
    still names a routine that exists, and the error says what was done.
    Each write quotes the rev the folder was read at, so nothing changed since
    is overwritten."""
    if not ID_RE.match(new or ""):
        raise ValueError(f"{new!r} is not a usable id: {ID_FIX}")
    if new == old:
        raise ValueError("that is its name already")
    doc = folder.routines.get(old)
    if doc is None:
        raise ValueError(f"no routine {old!r}")
    if new in folder.routines:
        raise ValueError(f"there is already a routine {new!r}")
    old_path = path_for(root, "routine", old)
    if doc_rev(old_path) != base_rev:
        raise StaleEdit(f"{old_path.name} changed since you opened it (another "
                        f"machine, MCP, or another tab saved it). Reload and "
                        f"rename it again")
    renamed = json.loads(json.dumps(doc))
    renamed["id"] = new
    if renamed.get("name") in (None, "", old):
        renamed["name"] = new
    write_doc(path_for(root, "routine", new), renamed, "routine", "")
    written = [f"{SUBDIR['routine']}/{new}.json"]
    try:
        for kind, docs in (("timeline", folder.timelines), ("template_set", folder.templates)):
            for ident, ref in sorted(docs.items()):
                changed = _renamed(ref, kind, old, new)
                if changed is None:
                    continue
                rel = f"{SUBDIR[kind]}/{ident}.json"
                write_doc(path_for(root, kind, ident), changed, kind,
                          folder.revs.get(rel, ""))
                written.append(rel)
        if folder.show is not None:
            changed = _renamed(folder.show, "show", old, new)
            if changed is not None:
                write_doc(path_for(root, "show", ""), changed, "show",
                          folder.revs.get("show.json", ""))
                written.append("show.json")
    except (ValueError, OSError, configmod.ConfigError) as exc:
        raise ValueError(f"renamed as far as {', '.join(written)}, then stopped: {exc}. "
                         f"{old!r} is still there, so nothing names a routine "
                         f"that is gone; finish by hand or rename again") from exc
    old_path.unlink()
    return written


# -- the palette library and its copies ---------------------------------------

def hex_color(value: Any) -> Optional[str]:
    """A palette color as lower-case #rrggbb, for comparing copies: a hex
    string as it is, an [r, g, b] of 0..1 converted. None if neither."""
    if isinstance(value, str) and _HEX_RE.match(value):
        return value.lower()
    if (isinstance(value, list) and len(value) == 3
            and all(_num(v) and 0.0 <= v <= 1.0 for v in value)):
        return "#%02x%02x%02x" % tuple(round(v * 255) for v in value)
    return None


def _same_colors(a: Mapping, b: Mapping) -> bool:
    return all(hex_color(a.get(r)) == hex_color(b.get(r)) and hex_color(a.get(r))
               for r in PALETTE_ROLES)


def palette_places(folder: "Folder") -> dict[str, list[dict]]:
    """Every palette a timeline or template set carries, by name: where, and
    its colors there. A library palette's copies are the entries under its
    name; anything else is a palette that lives only in those files."""
    out: dict[str, list[dict]] = {}
    for kind, docs in (("timeline", folder.timelines), ("template_set", folder.templates)):
        for ident, doc in sorted(docs.items()):
            for name, pal in (doc.get("palettes") or {}).items():
                if not isinstance(pal, Mapping):
                    continue
                title = None
                if kind == "timeline":
                    title = ((folder.tracks.get(ident) or {}).get("identity") or {}).get("title")
                else:
                    title = doc.get("name")
                out.setdefault(name, []).append({
                    "file": f"{SUBDIR[kind]}/{ident}.json", "kind": kind, "id": ident,
                    "title": title,
                    "colors": {r: hex_color(pal.get(r)) for r in PALETTE_ROLES}})
    return out


def palette_name_problem(folder: "Folder", doc: Mapping) -> Optional[str]:
    """Why a library palette cannot have this name, or None. Copies are found
    by name, so two library palettes of one name would both claim them."""
    for other_id, other in folder.palettes.items():
        if other_id != doc.get("id") and other.get("name") == doc.get("name"):
            return (f"the library already has a palette called {doc.get('name')!r} "
                    f"(palettes/{other_id}.json): copies are found by name, so each "
                    f"needs its own")
    return None


def palette_copies(folder: "Folder", pid: str) -> list[dict]:
    """A library palette's copies: each file that carries a palette of its
    name, and whether that copy's colors are the library's."""
    lib = folder.palettes.get(pid)
    if lib is None:
        return []
    return [{**place, "same": _same_colors(place["colors"], lib)}
            for place in palette_places(folder).get(lib["name"], [])]


def sync_palette(root: Path, folder: "Folder", pid: str, files: Iterable[str]) -> list[str]:
    """Give the named copies the library palette's colors. Each file is
    written quoting the rev the folder was read at, so a file changed since is
    refused rather than overwritten; what was written before that is said."""
    lib = folder.palettes.get(pid)
    if lib is None:
        raise ValueError(f"no library palette {pid!r}")
    name = lib["name"]
    colors = {r: lib[r] for r in PALETTE_ROLES}
    by_rel = {f"{SUBDIR['timeline']}/{i}.json": ("timeline", i, d)
              for i, d in folder.timelines.items()}
    by_rel.update({f"{SUBDIR['template_set']}/{i}.json": ("template_set", i, d)
                   for i, d in folder.templates.items()})
    written: list[str] = []
    for rel in files:
        if rel not in by_rel:
            raise ValueError(f"{rel} is not a timeline or template set in this folder")
        kind, ident, doc = by_rel[rel]
        if name not in (doc.get("palettes") or {}):
            raise ValueError(f"{rel} has no palette {name!r} to update")
        changed = json.loads(json.dumps(doc))
        changed["palettes"][name] = dict(colors)
        try:
            write_doc(path_for(root, kind, ident), changed, kind, folder.revs.get(rel, ""))
        except (ValueError, OSError, configmod.ConfigError) as exc:
            done = f" after {', '.join(written)}" if written else ""
            raise ValueError(f"stopped at {rel}{done}: {exc}") from exc
        written.append(rel)
    return written


def template_set_problems(folder: "Folder", doc: dict) -> list[str]:
    """What a template set asks of the folder's routines that they do not
    have: a routine that is not there, a variation or a parameter it lacks.
    The same check the folder load makes, for a set not saved yet."""
    probe = Folder(root=folder.root, routines=folder.routines)
    ident = doc.get("id") or "draft"
    for label, pick in (doc.get("phrases") or {}).items():
        if isinstance(pick, dict) and isinstance(pick.get("routine"), str):
            _check_use(probe, f"templates/{ident}.json phrase {label!r}", pick)
    for i, pick in enumerate((doc.get("bars") or {}).get("cycle") or ()):
        if isinstance(pick, dict) and isinstance(pick.get("routine"), str):
            _check_use(probe, f"templates/{ident}.json bar cycle step {i + 1}", pick)
    return probe.warnings


def template_set_uses(folder: "Folder", tid: str) -> list[str]:
    """What names a template set: only show.json, as the show's set."""
    return (["show.json (the show's template set)"]
            if (folder.show or {}).get("template_set") == tid else [])


def rename_template_set(root: Path, folder: "Folder", old: str, new: str,
                        base_rev: str) -> list[str]:
    """Rename a template set, and show.json with it if it is the show's set.
    The same order as a routine rename: new file, reference, old file last."""
    if not ID_RE.match(new or ""):
        raise ValueError(f"{new!r} is not a usable id: {ID_FIX}")
    if new == old:
        raise ValueError("that is its name already")
    doc = folder.templates.get(old)
    if doc is None:
        raise ValueError(f"no template set {old!r}")
    if new in folder.templates:
        raise ValueError(f"there is already a template set {new!r}")
    old_path = path_for(root, "template_set", old)
    if doc_rev(old_path) != base_rev:
        raise StaleEdit(f"{old_path.name} changed since you opened it (another "
                        f"machine, MCP, or another tab saved it). Reload and "
                        f"rename it again")
    renamed = json.loads(json.dumps(doc))
    renamed["id"] = new
    write_doc(path_for(root, "template_set", new), renamed, "template_set", "")
    written = [f"{SUBDIR['template_set']}/{new}.json"]
    if (folder.show or {}).get("template_set") == old:
        show = json.loads(json.dumps(folder.show))
        show["template_set"] = new
        try:
            write_doc(path_for(root, "show", ""), show, "show",
                      folder.revs.get("show.json", ""))
        except (ValueError, OSError, configmod.ConfigError) as exc:
            raise ValueError(f"wrote {written[0]}, then show.json could not be "
                             f"changed: {exc}. {old!r} is still there") from exc
        written.append("show.json")
    old_path.unlink()
    return written


def delete_doc(path: Path, base_rev: str) -> None:
    """Remove one document, refused if it changed since `base_rev` -- the
    same rule as a save, for the same reason."""
    current = doc_rev(path)
    if current is None:
        raise ValueError(f"{path.name} is not there")
    if current != base_rev:
        raise StaleEdit(f"{path.name} changed since you opened it (another "
                        f"machine, MCP, or another tab saved it). Reload it, "
                        f"and delete it then if you still mean to")
    path.unlink()


# The files a track has in the folder, by kind, in the order a removal takes
# them: the track's own goes last.
TRACK_FILES = ("timeline", "waveform", "track")


def remove_track(root: Path, track_id: str, base_rev: str,
                 timeline_rev: str = "") -> list[str]:
    """Take a track out of the show: its timeline and its waveform, then
    tracks/<id>.json. Returns the files removed, in that order.

    Refused if the track changed since `base_rev`, and if its timeline is not
    the one the caller saw (`timeline_rev`, "" for none): a timeline is the
    hand-built part, and one saved or synced in a moment ago must not go with
    the track unseen. The waveform is rekordbox's and comes back with a prep,
    so it is not asked about. Nothing is removed until both are checked.

    The track's own file goes LAST, for the reason a rename writes the new
    file first: stopped anywhere, the folder still has the track, nothing in
    it is a timeline for a track that is gone, and removing it again finishes.
    The audio it names is somewhere else and is never touched; nor is the one
    `.bak` a save leaves beside a file, as with every delete here."""
    root = Path(root)
    track_path = path_for(root, "track", track_id)
    current = doc_rev(track_path)
    where = f"{SUBDIR['track']}/{track_id}.json"
    if current is None:
        raise ValueError(f"{where} is not there")
    again = "Reload, and remove the track then if you still mean to"
    if current != base_rev:
        raise StaleEdit(f"{where} changed since you opened it (another machine, "
                        f"MCP, or another tab saved it). {again}")
    timeline = doc_rev(path_for(root, "timeline", track_id))
    if timeline is not None and timeline != timeline_rev:
        rel = f"{SUBDIR['timeline']}/{track_id}.json"
        raise StaleEdit(
            (f"its timeline ({rel}) changed since you opened it" if timeline_rev
             else f"it has a timeline ({rel}) that was not there when you looked")
            + f" (another machine, MCP, or another tab saved it), and removing "
              f"the track deletes it. {again}")
    removed: list[str] = []
    for kind in TRACK_FILES:
        path = path_for(root, kind, track_id)
        try:
            path.unlink()
        except FileNotFoundError:
            continue
        except OSError as exc:
            done = f"removed {', '.join(removed)}, then " if removed else ""
            raise ValueError(f"{done}could not remove {SUBDIR[kind]}/{path.name}: "
                             f"{exc}. {where} is still there; remove the track "
                             f"again to finish") from exc
        removed.append(f"{SUBDIR[kind]}/{path.name}")
    return removed


class StaleEdit(ValueError):
    """The file changed after the editor read it -- a sync from another machine,
    an MCP write, another designer tab. Refused, because saving over it would
    silently throw that change away."""


def write_doc(path: Path, doc: dict, kind: Optional[str] = None,
              base_rev: Optional[str] = None) -> str:
    """Validate and write one document atomically. Returns its new rev.

    `base_rev` is the rev the editor read: the write is refused with StaleEdit
    if the file has changed since. `""` means "this is new; refuse if a file is
    already there". `None` skips the check, for tools that own the file (the
    prep tool rewriting a track's analysis).

    The check and the write are not one atomic step -- a sync landing between
    them is possible, and a filesystem gives no compare-and-swap to close it.
    The window is the time to write one small file.
    """
    path = Path(path)
    kind = kind or kind_of(doc)
    if kind is None:
        raise configmod.ConfigError(path, ['kind must be "klights.<format>"'])
    result = validate(kind, doc, path.name)
    if result.errors:
        raise configmod.ConfigError(path, result.errors)
    if kind != "show":
        ident = doc_ident(kind, doc)
        if ident != path.stem:
            raise configmod.ConfigError(path, [
                f"says it is {ident!r} but would be written as {path.stem!r}; "
                f"the file name is the id"])
    current = doc_rev(path)
    if base_rev is not None:
        if base_rev == "" and current is not None:
            raise StaleEdit(f"{path.name} already exists; open it and edit it "
                            f"rather than creating it again")
        if base_rev != "" and base_rev != current:
            raise StaleEdit(f"{path.name} changed since you opened it (another "
                            f"machine, MCP, or another tab saved it). Reload it "
                            f"and make the change again")
    configmod.write_json_atomic(path, doc)
    rev = doc_rev(path)
    assert rev is not None
    return rev


def schema_ref(kind: str) -> str:
    """The `$schema` a new document gets, relative to where it is written."""
    name = f"{kind}.schema.json"
    return f"schemas/{name}" if kind == "show" else f"../schemas/{name}"


def new_doc(kind: str, **fields: Any) -> dict:
    """A document with its `$schema`, kind and version filled in."""
    doc: dict = {"$schema": schema_ref(kind), "kind": f"klights.{kind}",
                 "version": FORMAT_VERSION[kind]}
    doc.update(fields)
    return doc


DEFAULT_SHOW = {
    "fallback": "auto",
    "pause": {"policy": "idle", "grace_s": 4, "fade_beats": 4},
    "sources": {"rkbx": {"latency_ms": 0}, "blt": {"latency_ms": 0},
                "designer": {"latency_ms": 0}},
    "follow": {"default": "disarmed", "min_track_change_s": 2},
}


def init(root: Path) -> list[str]:
    """Create or complete a show folder. Never overwrites a document; refreshes
    the schema copies, which are generated and belong to the engine."""
    root = Path(root)
    done: list[str] = []
    for sub in SUBDIR.values():
        d = root / sub
        if not d.is_dir():
            d.mkdir(parents=True)
            done.append(f"created {sub}/")
    schemas = root / "schemas"
    schemas.mkdir(parents=True, exist_ok=True)
    for kind in KINDS:
        src = REPO / "schemas" / f"{kind}.schema.json"
        if src.exists():
            shutil.copyfile(src, schemas / src.name)
    done.append("refreshed schemas/")
    show = root / "show.json"
    if not show.exists():
        write_doc(show, new_doc("show", **json.loads(json.dumps(DEFAULT_SHOW))),
                  "show", base_rev="")
        done.append("wrote show.json")
    return done


# -- where the folder is ------------------------------------------------------

def read_local_config(path: Path = LOCAL_CONFIG) -> dict:
    """`klights.local.json` at the repo root: per-machine settings that must
    not be committed, because a Dropbox path on the desktop is not the Dropbox
    path on the show laptop. Missing or unreadable means no settings."""
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def resolve_show_dir(cli: Optional[str] = None,
                     env: Optional[Mapping[str, str]] = None,
                     local: Optional[Path] = None) -> Optional[Path]:
    """Where the show folder is: `--show-dir`, then $KLIGHTS_SHOW_DIR, then
    `klights.local.json`'s "show_dir". None when nothing says -- a show without
    timecode is still a show, and the engine runs exactly as it did."""
    if cli:
        return Path(cli).expanduser()
    env = os.environ if env is None else env
    if env.get(ENV_VAR):
        return Path(env[ENV_VAR]).expanduser()
    configured = read_local_config(local or LOCAL_CONFIG).get("show_dir")
    if isinstance(configured, str) and configured:
        return Path(configured).expanduser()
    return None


# -- command line -------------------------------------------------------------

def main(argv: Optional[list[str]] = None) -> int:
    import argparse
    parser = argparse.ArgumentParser(
        prog="python -m engine.showfiles",
        description="Create or check a show folder.")
    sub = parser.add_subparsers(dest="cmd", required=True)
    p_init = sub.add_parser("init", help="create or complete a show folder")
    p_init.add_argument("dir")
    p_check = sub.add_parser("check", help="validate every file in a folder")
    p_check.add_argument("dir", nargs="?",
                         help="defaults to the configured show folder")
    p_explain = sub.add_parser(
        "explain", help="what a track's timeline says at a beat")
    p_explain.add_argument("track", help="the track id")
    p_explain.add_argument("beat", type=float,
                           help="beats from the first downbeat (bar n starts "
                                "at beat 4*(n-1))")
    p_explain.add_argument("--dir", help="defaults to the configured show "
                                         "folder")
    args = parser.parse_args(argv)

    if args.cmd == "init":
        for line in init(Path(args.dir)):
            print(f"  {line}")
        return 0

    root = resolve_show_dir(args.dir)
    if root is None:
        print("no show folder: pass one, set KLIGHTS_SHOW_DIR, or set "
              "show_dir in klights.local.json", file=sys.stderr)
        return 2
    folder = load_folder(root)
    if args.cmd == "explain":
        doc = folder.timelines.get(args.track)
        if doc is None:
            print(f"no valid timeline for {args.track!r} in {root}/timelines",
                  file=sys.stderr)
            for e in folder.errors:
                print(f"  ERROR  {e}", file=sys.stderr)
            return 1
        audio, missing = timeline_audio(root, doc, folder.tracks.get(args.track))
        for m in missing:
            print(f"  warn   {m}", file=sys.stderr)
        timeline = timelinemod.Timeline.from_doc(doc, timeline_channels, audio)
        print(json.dumps(timeline.explain(args.beat), indent=2))
        return 0
    print(f"{root}: {len(folder.tracks)} tracks, {len(folder.timelines)} "
          f"timelines, {len(folder.routines)} routines, "
          f"{len(folder.templates)} template sets")
    for e in folder.errors:
        print(f"  ERROR  {e}")
    for w in folder.warnings:
        print(f"  warn   {w}")
    return 1 if folder.errors else 0


if __name__ == "__main__":
    raise SystemExit(main())

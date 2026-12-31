"""An MCP server for the rig and the show, so both can be worked on in
conversation.

    python mcp/klights_mcp.py

Speaks MCP over stdio: JSON-RPC 2.0, one object per line, on stdin and stdout.
Written against the protocol directly rather than against an SDK, because the
whole engine is standard library only and a tool for editing the show's config
is a poor place to introduce the first dependency. The protocol surface actually
needed is three methods.

**It works beside Studio.** With an engine running, a document someone has open
in Studio with unsaved changes is read and edited as it is on their screen
(`engine.studiotools`), and a file written here is on their screen within a
moment. So the person and the assistant can take turns, or work at once, on
one show. With no engine it is the same tools on the files alone.

**Everything it can change goes through `engine.patch`** (the rig),
**`engine.showtools`** (the show folder: tracks, timelines, routines, template
sets), **`engine.looktools`** (an event's looks) **or `engine.cuetools`** (its
cue list). This file is a
translation layer and nothing else: no validation rules live here, so the answer
to "is this patch legal" cannot drift between saying it in chat, typing it at
the CLI, and tapping it in the UI.

Two deliberate restrictions:

  * **Writes are opt-in per call.** Every editing tool takes `write`, defaulting
    to false, and a dry run reports exactly what would change. Describing a rig
    out loud is a lossy process and the first attempt is usually wrong.
  * **It refuses to write the RIG while a show is running.** The engine does
    not watch rig.json -- it reloads it only when its own Setup tab applies an
    edit -- so an edit from here mid-show leaves the file saying one thing and
    the rig doing another, with nothing on screen to explain it.
    The SHOW FOLDER is different: the engine reloads it, a playing track keeps
    its version until its next play, and every write quotes the rev it read, so
    a change made elsewhere is refused rather than overwritten.
    An event's LOOKS are like the show folder: the engine watches the look
    files and reads an edit by itself. A rename mid-show is handed to the
    engine -- it has presets and a cue list to move that it holds in memory.
    An event's CUE LIST is watched too, and nothing about it is refused
    mid-show: the engine reads the edit and keeps its place in the list.

Stdout is the transport, so nothing may print to it. Diagnostics go to stderr.
"""

from __future__ import annotations

import json
import sys
import traceback
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO))

from engine import cuetools                                # noqa: E402
from engine import live                                    # noqa: E402
from engine import looktools                               # noqa: E402
from engine import patch                                   # noqa: E402
from engine import showfiles                               # noqa: E402
from engine import showtools                               # noqa: E402
from engine import studiotools                             # noqa: E402

PROTOCOL_VERSION = "2024-11-05"

_STR = {"type": "string"}
_INT = {"type": "integer"}
_NUM = {"type": "number"}
_BOOL = {"type": "boolean"}


def _schema(properties: dict, required: list[str]) -> dict:
    return {"type": "object", "properties": properties, "required": required}


_EVENT = {"event": {**_STR, "description":
                    "event name under events/, or a path. Default: the "
                    "event the running engine is on, else 'despacio'."}}
_WRITE = {"write": {**_BOOL, "description":
                    "save the change. Default false, which reports what would "
                    "happen without touching anything."}}

_SHOW = {"show_dir": {**_STR, "description":
                      "the show folder. Default: the running engine's (what "
                      "Studio shows), then KLIGHTS_SHOW_DIR, then show_dir in "
                      "klights.local.json."}}
_REV = {"base_rev": {**_STR, "description":
                     "the rev you read (from a get_ tool), so a change made "
                     "elsewhere since is refused rather than overwritten. \"\" "
                     "for a new file. \"open:<n>\" when the document is open "
                     "in Studio with unsaved changes: the write then goes into "
                     "that working copy, unsaved. Required to write."}}
_DOC = {"doc": {"type": "object", "description": "the whole document"}}
_BEAT = {"beat": {**_NUM, "description":
                  "beats from the track's first downbeat; bar n starts at "
                  "beat 4*(n-1)"}}

SHOW_TOOLS = [
    {"name": "show_status",
     "description": "The show folder: which tracks, timelines, routines and "
                    "template sets it holds, show.json, and every error and "
                    "warning in it.",
     "inputSchema": _schema({**_SHOW}, [])},
    {"name": "list_tracks",
     "description": "Prepped tracks: title, artist, length, bpm, rekordbox's "
                    "phrases with their beats, and whether each has a timeline.",
     "inputSchema": _schema({**_SHOW}, [])},
    {"name": "get_track",
     "description": "One prepped track's document (identity, grid, phrases, "
                    "cues) and its rev.",
     "inputSchema": _schema({**_SHOW, "id": _STR}, ["id"])},
    {"name": "list_routines",
     "description": "Routines: bars, roles, open params, variations, and "
                    "whether one is rig-bound.",
     "inputSchema": _schema({**_SHOW}, [])},
    {"name": "get_routine",
     "description": "One routine's document and its rev.",
     "inputSchema": _schema({**_SHOW, "id": _STR}, ["id"])},
    {"name": "put_routine",
     "description": "Validate a whole routine and, with write=true and "
                    "base_rev, save it.",
     "inputSchema": _schema({**_SHOW, **_DOC, **_REV, **_WRITE}, ["doc"])},
    {"name": "get_timeline",
     "description": "A track's timeline document and its rev.",
     "inputSchema": _schema({**_SHOW, "track": _STR}, ["track"])},
    {"name": "put_timeline",
     "description": "Validate a whole timeline and, with write=true and "
                    "base_rev, save it. It applies to a playing track from "
                    "its next play.",
     "inputSchema": _schema({**_SHOW, **_DOC, **_REV, **_WRITE}, ["doc"])},
    {"name": "edit_timeline",
     "description": "Apply small edits to a track's timeline (creating it if "
                    "there is none), validate, and with write=true save. ops: "
                    "add_row {row, index?}, remove_row {row}, add_item {row, "
                    "item}, update_item {id, set}, remove_item {id}, "
                    "set_points {row, points}, set_wave {row, wave: {shape: "
                    "sine|triangle|ramp|saw|square|hold, bars, depth, phase?, "
                    "seed?, toward? (color lanes)} or null -- a wave added on "
                    "top of the points}, set_audio {row, audio: {band: "
                    "low|mid|high|all, depth, floor?, ceiling?, release? "
                    "(beats)} or null -- a frequency band of the track's own "
                    "audio added on top of a number lane's points; the track "
                    "needs a waveform}, set_lane {row, lane: a clips row's id "
                    "or null} -- the automation row then drives only that "
                    "lane's clips (master/size/spread/center/rate on top of "
                    "the track's; param.<name> instead of the track's), set "
                    "{key: palette|palettes|grid_rev, value}. remove_row on a "
                    "clips lane removes the automation attached to it. Rows "
                    "are lanes, top first; the higher lane wins.",
     "inputSchema": _schema({**_SHOW, "track": _STR,
                             "ops": {"type": "array", "items": {"type": "object"}},
                             **_REV, **_WRITE}, ["track", "ops"])},
    {"name": "link_track",
     "description": "Make a prepped track answer to another description -- a "
                    "guest's copy with different tags. Applies from its next "
                    "play.",
     "inputSchema": _schema({**_SHOW, "track": _STR, "title": _STR,
                             "artist": _STR, "album": _STR, "signature": _STR,
                             **_WRITE}, ["track", "title"])},
    {"name": "lint_show",
     "description": "Everything wrong in the show folder; given an event, also "
                    "everything in its timelines that will not work on that "
                    "rig (looks it does not have, roles with no fixtures).",
     "inputSchema": _schema({**_SHOW, **_EVENT}, [])},
    {"name": "explain_position",
     "description": "What a track's timeline says at a beat: each lane's clips "
                    "and weights, automation, hits. Given an event, also what "
                    "every fixture does there.",
     "inputSchema": _schema({**_SHOW, "track": _STR, **_BEAT, **_EVENT},
                            ["track", "beat"])},
    {"name": "list_template_sets",
     "description": "Template sets: rekordbox phrase -> routine mappings.",
     "inputSchema": _schema({**_SHOW}, [])},
    {"name": "get_template_set",
     "description": "One template set's document and its rev.",
     "inputSchema": _schema({**_SHOW, "id": _STR}, ["id"])},
    {"name": "put_template_set",
     "description": "Validate a whole template set and, with write=true and "
                    "base_rev, save it.",
     "inputSchema": _schema({**_SHOW, **_DOC, **_REV, **_WRITE}, ["doc"])},
    {"name": "rename_routine",
     "description": "Rename a routine and every timeline, template set and "
                    "setting that names it.",
     "inputSchema": _schema({**_SHOW, "id": _STR, "to": _STR, **_REV, **_WRITE},
                            ["id", "to"])},
    {"name": "delete_routine",
     "description": "Delete a routine nothing names; refused, with where, while "
                    "something does.",
     "inputSchema": _schema({**_SHOW, "id": _STR, **_REV, **_WRITE}, ["id"])},
    {"name": "rename_template_set",
     "description": "Rename a template set, and show.json with it if it is the "
                    "show's.",
     "inputSchema": _schema({**_SHOW, "id": _STR, "to": _STR, **_REV, **_WRITE},
                            ["id", "to"])},
    {"name": "delete_template_set",
     "description": "Delete a template set that is not the show's.",
     "inputSchema": _schema({**_SHOW, "id": _STR, **_REV, **_WRITE}, ["id"])},
    {"name": "delete_timeline",
     "description": "Delete a track's timeline and keep the track: the template "
                    "set lights it again.",
     "inputSchema": _schema({**_SHOW, "track": _STR, **_REV, **_WRITE}, ["track"])},
    {"name": "delete_track",
     "description": "Take a track out of the show with its timeline and "
                    "waveform. The audio is not touched. Refused while it is "
                    "playing. Quote the track's rev as base_rev and its "
                    "timeline's as timeline_rev (\"\" for none).",
     "inputSchema": _schema({**_SHOW, "track": _STR, "timeline_rev": _STR,
                             **_REV, **_WRITE}, ["track"])},
    {"name": "list_palettes",
     "description": "The palette library: each palette's colors, its rev, and "
                    "the timelines and sets that carry a copy, with whether "
                    "the copy is the same. A library palette is a source: "
                    "files keep their own copies until sync_palette.",
     "inputSchema": _schema({**_SHOW}, [])},
    {"name": "get_palette",
     "description": "One library palette's document and its rev.",
     "inputSchema": _schema({**_SHOW, "id": _STR}, ["id"])},
    {"name": "put_palette",
     "description": "Validate a library palette {kind: \"klights.palette\", "
                    "version: 1, id, name, primary, secondary, accent (hex)} "
                    "and, with write=true and base_rev, save it. Copies are "
                    "not changed.",
     "inputSchema": _schema({**_SHOW, **_DOC, **_REV, **_WRITE}, ["doc"])},
    {"name": "delete_palette",
     "description": "Delete a library palette. Its copies stay in their files.",
     "inputSchema": _schema({**_SHOW, "id": _STR, **_REV, **_WRITE}, ["id"])},
    {"name": "sync_palette",
     "description": "Give copies of a library palette its colors: the files "
                    "named, or every copy that differs.",
     "inputSchema": _schema({**_SHOW, "id": _STR,
                             "files": {"type": "array", "items": _STR},
                             **_WRITE}, ["id"])},
    {"name": "get_show",
     "description": "show.json and its rev: the show's template set, what "
                    "happens when the decks pause, how Follow starts, where "
                    "OSC, MIDI and timecode go.",
     "inputSchema": _schema({**_SHOW}, [])},
    {"name": "put_show",
     "description": "Validate show.json and, with write=true and base_rev, save "
                    "it. A running engine applies it as it reloads.",
     "inputSchema": _schema({**_SHOW, **_DOC, **_REV, **_WRITE}, ["doc"])},
    {"name": "list_rekordbox",
     "description": "The DJ's rekordbox collection: its playlists, and tracks "
                    "in one playlist or matching some words, with the ids "
                    "prep_rekordbox takes.",
     "inputSchema": _schema({"query": _STR, "playlist": _INT, "limit": _INT}, [])},
    {"name": "prep_rekordbox",
     "description": "Add tracks to the show from rekordbox, by id: their grid, "
                    "phrases and waveform. A track already there is updated "
                    "and keeps its timeline.",
     "inputSchema": _schema({**_SHOW, "ids": {"type": "array", "items": _INT},
                             **_WRITE}, ["ids"])},
]

_KIND = {"kind": {"type": "string", "enum": ["timeline", "routine", "template_set"]}}

STUDIO_TOOLS = [
    {"name": "studio_status",
     "description": "What is going on in Studio right now: each page open, what "
                    "it is on, the clip selected and where its playhead is; the "
                    "documents open, which have unsaved changes and who changed "
                    "them last; what is driving the rig; the track on the deck. "
                    "Call it first when the person says \"this clip\", \"here\" "
                    "or \"what I have open\".",
     "inputSchema": _schema({**_SHOW}, [])},
    {"name": "studio_ask",
     "description": "Have a Studio page show something: do=open {view: tracks|"
                    "routines|templates|palettes|looks|cues|show|rekordbox|track|"
                    "routine, ident for track, routine or templates}; or, in the "
                    "timeline or routine it is on, select {item}, seek {beat}, "
                    "play or pause. It will not leave a document with unsaved "
                    "changes. If that page is driving the rig, play and seek "
                    "move the lights.",
     "inputSchema": _schema({**_SHOW, "do": {"type": "string", "enum": [
                                 "open", "select", "seek", "play", "pause"]},
                             "view": _STR, "ident": _STR, "item": _STR, **_BEAT,
                             "client": {**_STR, "description":
                                        "which page, from studio_status; the one "
                                        "used last if omitted"}}, ["do"])},
    {"name": "save_open_document",
     "description": "Save a document that is open in Studio with unsaved "
                    "changes, exactly as it is on screen -- the person's changes "
                    "included, so only when they ask for a save. base_rev is the "
                    "\"open:<n>\" rev a get_ tool gave.",
     "inputSchema": _schema({**_SHOW, **_KIND, "id": {**_STR, "description":
                             "the routine or set, or the timeline's track"},
                             **_REV, **_WRITE}, ["kind", "id"])},
]

_LOOK_REV = {"base_rev": {**_STR, "description":
                          "the rev list_looks or get_look gave, so a change "
                          "made elsewhere since is refused rather than "
                          "overwritten. \"\" when the event has no "
                          "parametric_looks.json yet. Required to write."}}
_LOOK_SHOW = {"show_dir": {**_STR, "description":
                           "the show folder whose routines and timelines may "
                           "name a look. Default: KLIGHTS_SHOW_DIR, then "
                           "show_dir in klights.local.json; with neither, only "
                           "the event's own cues and presets are counted."}}

LOOK_TOOLS = [
    {"name": "list_looks",
     "description": "An event's look library, a line each: every look the "
                    "console's picker offers. A BLOCK look is one block and its "
                    "arguments (parametric_looks.json) and can be changed; a "
                    "STORED look is a table ported from QLC+ (looks.json, "
                    "generated) and can only be hidden -- block_version names "
                    "the block that says the same thing, where one does. Also "
                    "what uses each, and the rev a write must quote.",
     "inputSchema": _schema({**_EVENT, **_LOOK_SHOW}, [])},
    {"name": "get_look",
     "description": "One look in full: its block and arguments, or what its "
                    "stored table holds; its fixtures, notes, whether it is "
                    "hidden and for what; and every cue, preset, routine, "
                    "timeline and template set that names it.",
     "inputSchema": _schema({**_EVENT, **_LOOK_SHOW, "name": _STR}, ["name"])},
    {"name": "put_look",
     "description": "Check a block look and, with write=true and base_rev, save "
                    "it. look: {name, block, args?, groups?, notes?} -- block "
                    "is one from engine/blocks.py with a slot of its own "
                    "(orbit, pendulum, solid, hue_cycle, chase, dim ...), args "
                    "are that block's (unknown ones are refused), groups are "
                    "rig tags. Without `was` it is a NEW look; with `was` it "
                    "changes the look of that name, and renames it when "
                    "look.name differs -- moving every routine, timeline, "
                    "template set, cue and preset that names it. A running "
                    "engine reads a save by itself, and makes a rename itself.",
     "inputSchema": _schema({**_EVENT, **_LOOK_SHOW,
                             "look": {"type": "object"},
                             "was": {**_STR, "description":
                                     "the look's name as you read it; omit to "
                                     "make a new look"},
                             **_LOOK_REV, **_WRITE}, ["look"])},
    {"name": "delete_look",
     "description": "Delete a block look nothing names; refused, with where, "
                    "while a cue, preset, routine, timeline or template set "
                    "does. A stored look cannot be deleted: hide it.",
     "inputSchema": _schema({**_EVENT, **_LOOK_SHOW, "name": _STR,
                             **_LOOK_REV, **_WRITE}, ["name"])},
    {"name": "hide_look",
     "description": "Hide any look, stored or block, from the console's picker "
                    "-- optionally with the look that covers it now and why -- "
                    "or show it again (hidden=false). Hidden is not removed: it "
                    "still plays for whatever names it, and auto mode skips it.",
     "inputSchema": _schema({**_EVENT, "name": _STR, "hidden": _BOOL,
                             "replaced_by": _STR, "note": _STR,
                             **_LOOK_REV, **_WRITE}, ["name"])},
]

_CUE_REV = {"base_rev": {**_STR, "description":
                         "the rev list_cues or get_cue gave, so a change made "
                         "elsewhere since is refused rather than overwritten. "
                         "\"\" when the event has no cues.json yet. Required "
                         "to write."}}

CUE_TOOLS = [
    {"name": "list_cues",
     "description": "An event's cue list in running order, a line each: the "
                    "night as the console's GO button steps through it. Each "
                    "cue's looks by slot and fixture group, its fade and hold "
                    "in beats, and flags for anything wrong with it (a look "
                    "the library lacks, a look in the wrong slot). Also the "
                    "rev a write must quote.",
     "inputSchema": _schema({**_EVENT}, [])},
    {"name": "get_cue",
     "description": "One cue in full: the look in each slot (movement, color, "
                    "level) per fixture group, fade and hold in beats, and "
                    "what else it restores -- macro, rates, per-look params, "
                    "speed, master -- its notes, where it is in the order, "
                    "and what is wrong with it.",
     "inputSchema": _schema({**_EVENT, "name": _STR}, ["name"])},
    {"name": "put_cue",
     "description": "Check a cue and, with write=true and base_rev, save it. "
                    "cue: {name, movement?, color?, level?, fade?, hold?, "
                    "speed?, master?, macro?, rates?, params?, notes?} -- each "
                    "slot is {fixture group: look name}; fade and hold are "
                    "BEATS (fade 0 is a cut, hold 0 waits for GO); macro is "
                    "{size?, spread?, center?: [bearing, elevation]}; rates is "
                    "{slot: 0-8}; params is {look name: {argument: value}}. "
                    "Without `was` it is a NEW cue, at place `at` in the "
                    "running order (0 is first; last when omitted). With "
                    "`was` it changes the cue of that name -- renaming it "
                    "when cue.name differs, moving it when `at` is given. A "
                    "look the library lacks is a warning, not a refusal. A "
                    "running engine reads the save by itself and keeps its "
                    "place in the list.",
     "inputSchema": _schema({**_EVENT, "cue": {"type": "object"},
                             "was": {**_STR, "description":
                                     "the cue's name as you read it; omit to "
                                     "make a new cue"},
                             "at": {**_INT, "description":
                                    "its place in the running order, 0 for "
                                    "first"},
                             **_CUE_REV, **_WRITE}, ["cue"])},
    {"name": "delete_cue",
     "description": "Delete a cue. The last one cannot go: a cue list cannot "
                    "be empty.",
     "inputSchema": _schema({**_EVENT, "name": _STR, **_CUE_REV, **_WRITE},
                            ["name"])},
]

TOOLS = [
    {
        "name": "describe_rig",
        "description": "What is patched for an event, resolved through the real "
                       "loader: addresses, channel counts, modes, tags, head "
                       "indices, plus any validation errors and warnings.",
        "inputSchema": _schema({**_EVENT}, []),
    },
    {
        "name": "list_profiles",
        "description": "Fixture definitions available to patch, with their modes "
                       "and channel counts. These are the only manufacturer/model "
                       "pairs add_fixture accepts.",
        "inputSchema": _schema({}, []),
    },
    {
        "name": "list_venues",
        "description": "Rooms an event can be pointed at, from shared/venues/.",
        "inputSchema": _schema({}, []),
    },
    {
        "name": "list_inventory",
        "description": "Hardware actually owned, with counts. A patch may exceed "
                       "this; it produces a warning, not an error.",
        "inputSchema": _schema({}, []),
    },
    {
        "name": "add_fixture",
        "description": "Patch one more unit. With no address, the first gap that "
                       "fits is used. Fails if the name is taken, the profile or "
                       "mode is unknown, or the address would clash.",
        "inputSchema": _schema({
            **_EVENT, **_WRITE,
            "name": _STR, "manufacturer": _STR, "model": _STR, "mode": _STR,
            "address": {**_INT, "description": "1-512; omit to auto-assign"},
            "universe": _INT,
            "tags": {"type": "array", "items": _STR,
                     "description": "looks reference tags, never fixture names"},
            "position": _schema({"x": _NUM, "y": _NUM, "z": _NUM},
                                ["x", "y", "z"]),
            "beam_deg": {**_NUM, "description":
                         "beam cone angle. Safety-relevant: the taper sizes the "
                         "beam's half-width from it."},
            "notes": _STR,
        }, ["name", "manufacturer", "model", "mode"]),
    },
    {
        "name": "remove_fixture",
        "description": "Unpatch a unit. Warns if it was a moving head, since "
                       "that shifts every head index after it and invalidates "
                       "the calibration's alignment.",
        "inputSchema": _schema({**_EVENT, **_WRITE, "name": _STR}, ["name"]),
    },
    {
        "name": "set_address",
        "description": "Move a unit to another DMX address or universe.",
        "inputSchema": _schema({**_EVENT, **_WRITE, "name": _STR,
                                "address": _INT, "universe": _INT},
                               ["name", "address"]),
    },
    {
        "name": "set_tags",
        "description": "Replace a unit's tags. Warns if this empties a group, "
                       "because every look scoped to it would then do nothing.",
        "inputSchema": _schema({**_EVENT, **_WRITE, "name": _STR,
                                "tags": {"type": "array", "items": _STR}},
                               ["name", "tags"]),
    },
    {
        "name": "set_position",
        "description": "Move a unit in the room. Millimetres, y up, origin at "
                       "the room's front-left floor corner.",
        "inputSchema": _schema({**_EVENT, **_WRITE, "name": _STR,
                                "x": _NUM, "y": _NUM, "z": _NUM},
                               ["name", "x", "y", "z"]),
    },
    {
        "name": "autopatch",
        "description": "Re-address every fixture end to end with no gaps. "
                       "Reports the whole before/after map, because every "
                       "physical unit has to be re-dialled to match.",
        "inputSchema": _schema({**_EVENT, **_WRITE, "start": _INT,
                                "universe": _INT}, []),
    },
    {
        "name": "set_venue",
        "description": "Point an event at a room in shared/venues/.",
        "inputSchema": _schema({**_EVENT, **_WRITE, "venue": _STR}, ["venue"]),
    },
    {
        "name": "new_event",
        "description": "Scaffold events/<name>/ with an empty rig pointing at a "
                       "room. Add fixtures with add_fixture afterwards.",
        "inputSchema": _schema({**_WRITE, "name": _STR, "venue": _STR},
                               ["name", "venue"]),
    },
    {
        "name": "import_profile",
        "description": "Copy a .qxf fixture definition into shared/fixtures/ so "
                       "it survives a fresh clone and can be patched.",
        "inputSchema": _schema({"path": _STR}, ["path"]),
    },
] + SHOW_TOOLS + STUDIO_TOOLS + LOOK_TOOLS + CUE_TOOLS


# ------------------------------------------------------------------- tools --

def _edit(name: str, args: dict, apply) -> dict:
    """Shared path for every editing tool: load, edit, report, maybe write."""
    event = args.get("event", "despacio")
    write = bool(args.get("write", False))
    lib = patch.library()
    cfg = patch.load_rig_config(event)
    result = apply(cfg, lib)

    out = result.as_dict()
    out["dry_run"] = not write
    if not result.ok:
        out["written"] = False
        return out

    if not write:
        out["written"] = False
        out["hint"] = "call again with write=true to save this"
        return out

    holder = patch.held_by(event)
    if holder is not None:
        out["written"] = False
        out["ok"] = False
        out["errors"] = [
            f"{holder} is running a show against {event!r}. The engine does not "
            f"watch rig.json, so writing now would leave the file and the rig "
            f"disagreeing. Make the edit on the console's Setup tab, which "
            f"applies it live, or stop the show, or edit a copy."]
        return out

    out["written"] = True
    out["path"] = str(patch.write_rig(event, result.config))
    out["rig"] = patch.describe(event)
    return out


# What this server calls itself in Studio and the presence list: whoever is on
# the other end of the pipe, from its `initialize`.
CLIENT = "MCP"


def beside_studio(args: dict) -> dict:
    """The arguments with what Studio is showing filled in where nothing was
    named: the running engine's show folder and event. An event named only by
    name is the engine's too when that is its event's name, so "despacio" is
    the one on screen and not another checkout's copy."""
    named_dir, named_event = args.get("show_dir"), args.get("event")
    if named_dir and named_event:
        return args
    run = live.engine(show_dir=Path(named_dir) if named_dir else None)
    if run is None:
        return args
    out = dict(args)
    if not named_dir and run.show_dir is not None:
        out["show_dir"] = str(run.show_dir)
    if not named_event or named_event == run.event_dir.name:
        out["event"] = str(run.event_dir)
    return out


def _engine_of(event: str) -> "live.Live | None":
    """A connection to the engine running this event, or None."""
    run = live.engine(event_dir=patch.event_dir(event))
    return live.Live(run, CLIENT) if run is not None else None


def _tell_engine(event: str, command: str, result: dict) -> dict:
    """After an edit to an event's file: have the engine running it read it
    now. It watches the file, so a failure here is only a delay."""
    if result.get("written"):
        try:
            conn = _engine_of(event)
            if conn is not None:
                with conn:
                    conn.request(command)
        except live.LiveError as exc:
            print(f"klights: {exc}", file=sys.stderr, flush=True)
    return result


def call_studio_tool(name: str, args: dict) -> "dict | None":
    """The tools for Studio itself, or None for a name that is not one."""
    d = args.get("show_dir")
    if name == "studio_status":
        return studiotools.status(studiotools.Studio(d, CLIENT))
    if name == "studio_ask":
        return studiotools.ask(studiotools.Studio(d, CLIENT), args["do"], **{
            k: args.get(k) for k in ("view", "ident", "item", "beat", "client")})
    if name == "save_open_document":
        return studiotools.save_open(studiotools.Studio(d, CLIENT), args["kind"],
                                     args["id"], args.get("base_rev"),
                                     bool(args.get("write", False)), d)
    return None


def call_show_tool(name: str, args: dict) -> "dict | None":
    """The show-folder tools, or None for a name that is not one."""
    if name not in SHOW_NAMES:
        return None
    d = args.get("show_dir")
    write = bool(args.get("write", False))
    rev = args.get("base_rev")
    studio = studiotools.Studio(d, CLIENT)
    if name == "show_status":
        return showtools.status(d)
    if name == "list_tracks":
        return showtools.list_tracks(d)
    if name == "list_routines":
        return showtools.list_routines(d)
    if name == "list_template_sets":
        return showtools.list_template_sets(d)
    gets = {"get_track": ("track", "id"), "get_routine": ("routine", "id"),
            "get_timeline": ("timeline", "track"),
            "get_template_set": ("template_set", "id"),
            "get_palette": ("palette", "id")}
    if name in gets:
        kind, key = gets[name]
        return showtools.get_doc(kind, args[key], d, studio)
    if name == "get_show":
        return showtools.get_doc("show", "", d)
    puts = {"put_routine": "routine", "put_timeline": "timeline",
            "put_template_set": "template_set", "put_palette": "palette",
            "put_show": "show"}
    if name in puts:
        return showtools.put_doc(puts[name], args["doc"], rev, write, d, studio,
                                 said="replaced the whole document")
    renames = {"rename_routine": "routine", "rename_template_set": "template_set"}
    if name in renames:
        return showtools.rename_doc(renames[name], args["id"], args["to"], rev,
                                    write, d, studio)
    deletes = {"delete_routine": ("routine", "id"),
               "delete_template_set": ("template_set", "id"),
               "delete_timeline": ("timeline", "track"),
               "delete_palette": ("palette", "id")}
    if name in deletes:
        kind, key = deletes[name]
        return showtools.delete_doc(kind, args[key], rev, write, d, studio)
    if name == "delete_track":
        return showtools.delete_track(args["track"], rev,
                                      args.get("timeline_rev", ""), write, d, studio)
    if name == "list_palettes":
        return showtools.list_palettes(d)
    if name == "sync_palette":
        return showtools.sync_palette(args["id"], args.get("files"), write, d, studio)
    if name == "list_rekordbox":
        return showtools.list_rekordbox(args.get("query", ""), args.get("playlist"),
                                        int(args.get("limit", 50)))
    if name == "prep_rekordbox":
        return showtools.prep_rekordbox(args["ids"], write, d, studio)
    if name == "edit_timeline":
        return showtools.edit_timeline(args["track"], args["ops"],
                                       rev, write, d, studio)
    if name == "link_track":
        out = showtools.link_track(args["track"], args["title"],
                                   args.get("artist", ""), args.get("album", ""),
                                   args.get("signature"), write, d)
        if out.get("written"):
            studio.reload()
        return out
    if name == "lint_show":
        return showtools.lint(d, args.get("event"))
    if name == "explain_position":
        return showtools.explain(args["track"], float(args["beat"]), d,
                                 args.get("event"), studio)
    return None


SHOW_NAMES = frozenset(t["name"] for t in SHOW_TOOLS)


def call_look_tool(name: str, args: dict) -> "dict | None":
    """The look-library tools, or None for a name that is not one."""
    event = args.get("event", "despacio")
    write = bool(args.get("write", False))
    if name == "list_looks":
        return looktools.list_looks(event, args.get("show_dir"))
    if name == "get_look":
        return looktools.get_look(args["name"], event, args.get("show_dir"))
    if name == "put_look":
        def ask_engine(command: str, **fields):
            conn = _engine_of(event)
            if conn is None:
                raise live.LiveError(
                    "an engine is running this event but could not be reached, and a "
                    "rename has to be made by it: rename on Studio's Looks page")
            with conn:
                return conn.request(command, **fields)
        return _tell_engine(event, "looks_reload", looktools.put_look(
            args["look"], args.get("was"), args.get("base_rev"), write, event,
            args.get("show_dir"), ask_engine))
    if name == "delete_look":
        return _tell_engine(event, "looks_reload", looktools.delete_look(
            args["name"], args.get("base_rev"), write, event, args.get("show_dir")))
    if name == "hide_look":
        return _tell_engine(event, "looks_reload", looktools.hide_look(
            args["name"], bool(args.get("hidden", True)), args.get("replaced_by"),
            args.get("note"), args.get("base_rev"), write, event))
    return None


def call_cue_tool(name: str, args: dict) -> "dict | None":
    """The cue-list tools, or None for a name that is not one."""
    event = args.get("event", "despacio")
    write = bool(args.get("write", False))
    if name == "list_cues":
        return cuetools.list_cues(event)
    if name == "get_cue":
        return cuetools.get_cue(args["name"], event)
    if name == "put_cue":
        return _tell_engine(event, "cues_reload", cuetools.put_cue(
            args["cue"], args.get("was"), args.get("at"), args.get("base_rev"),
            write, event))
    if name == "delete_cue":
        return _tell_engine(event, "cues_reload", cuetools.delete_cue(
            args["name"], args.get("base_rev"), write, event))
    return None


def call_tool(name: str, args: dict) -> dict:
    args = beside_studio(args)
    asked = call_studio_tool(name, args)
    if asked is not None:
        return asked
    shown = call_show_tool(name, args)
    if shown is not None:
        return shown
    looked = call_look_tool(name, args)
    if looked is not None:
        return looked
    cued = call_cue_tool(name, args)
    if cued is not None:
        return cued
    if name == "describe_rig":
        return patch.describe(args.get("event", "despacio"))
    if name == "list_profiles":
        return {"profiles": patch.list_profiles()}
    if name == "list_venues":
        return {"venues": patch.list_venues()}
    if name == "list_inventory":
        return patch.load_inventory()
    if name == "import_profile":
        return patch.import_profile(Path(args["path"])).as_dict()

    if name == "new_event":
        result = patch.new_event(args["name"], args["venue"])
        out = result.as_dict()
        out["dry_run"] = not args.get("write", False)
        if result.ok and args.get("write"):
            (patch.EVENTS / args["name"]).mkdir(parents=True, exist_ok=True)
            out["path"] = str(patch.write_rig(args["name"], result.config))
            out["written"] = True
        else:
            out["written"] = False
        return out

    edits = {
        "add_fixture": lambda cfg, lib: patch.add_fixture(
            cfg, name=args["name"], manufacturer=args["manufacturer"],
            model=args["model"], mode=args["mode"], address=args.get("address"),
            universe=args.get("universe", 0), tags=args.get("tags", ()),
            position=args.get("position"), beam_deg=args.get("beam_deg"),
            notes=args.get("notes", ""), lib=lib),
        "remove_fixture": lambda cfg, lib: patch.remove_fixture(
            cfg, args["name"], lib=lib),
        "set_address": lambda cfg, lib: patch.set_address(
            cfg, args["name"], args["address"], args.get("universe"), lib=lib),
        "set_tags": lambda cfg, lib: patch.set_tags(
            cfg, args["name"], args["tags"], lib=lib),
        "set_position": lambda cfg, lib: patch.set_position(
            cfg, args["name"], args["x"], args["y"], args["z"], lib=lib),
        "autopatch": lambda cfg, lib: patch.autopatch(
            cfg, universe=args.get("universe"), start=args.get("start", 1),
            lib=lib),
        "set_venue": lambda cfg, lib: patch.set_venue(
            cfg, args["venue"], lib=lib),
    }
    if name in edits:
        return _edit(name, args, edits[name])
    raise ValueError(f"unknown tool {name!r}")


INSTRUCTIONS = """\
kLights: a lighting rig and its show. The person may be working in Studio, the
engine's editor, on the same show at the same time; edits made here appear
there within a moment, and theirs here.

- studio_status says what they have open, selected and unsaved.
- Read a document (get_timeline, get_routine, get_template_set) right before
  changing it, and quote its rev. A rev of "open:<n>" means it has unsaved
  changes in Studio: you are reading their screen, and your edit goes onto it,
  unsaved. Do not save it for them (save_open_document) unless they ask.
- Prefer edit_timeline's small ops to rewriting a whole timeline.
- Writes are dry runs until write=true.
"""


# --------------------------------------------------------------- transport --

def handle(request: dict) -> "dict | None":
    """One JSON-RPC request to one response, or None for a notification."""
    method = request.get("method")
    request_id = request.get("id")

    def ok(result):
        return {"jsonrpc": "2.0", "id": request_id, "result": result}

    if method == "initialize":
        global CLIENT
        who = ((request.get("params") or {}).get("clientInfo") or {})
        who = who.get("title") or who.get("name")
        if isinstance(who, str) and who.strip():
            CLIENT = f"{who.strip()[:30]} (MCP)"
        return ok({
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "klights", "version": "0.2.0"},
            "instructions": INSTRUCTIONS,
        })
    if method in ("notifications/initialized", "initialized"):
        return None                      # a notification: no id, no reply
    if method == "tools/list":
        return ok({"tools": TOOLS})
    if method == "ping":
        return ok({})
    if method == "tools/call":
        params = request.get("params") or {}
        name = params.get("name", "")
        try:
            payload = call_tool(name, params.get("arguments") or {})
            failed = payload.get("ok") is False
        except Exception as exc:                            # noqa: BLE001
            print(traceback.format_exc(), file=sys.stderr, flush=True)
            payload, failed = {"error": f"{type(exc).__name__}: {exc}"}, True
        # Tool failures are reported INSIDE the result with isError, not as a
        # JSON-RPC error: a rejected patch is a normal outcome the caller should
        # read and act on, not a transport fault.
        return ok({"content": [{"type": "text",
                                "text": json.dumps(payload, indent=2)}],
                   "isError": bool(failed)})

    if request_id is None:
        return None
    return {"jsonrpc": "2.0", "id": request_id,
            "error": {"code": -32601, "message": f"unknown method {method!r}"}}


def main() -> int:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
        except json.JSONDecodeError:
            continue
        try:
            response = handle(request)
        except Exception:                                   # noqa: BLE001
            print(traceback.format_exc(), file=sys.stderr, flush=True)
            response = {"jsonrpc": "2.0", "id": request.get("id"),
                        "error": {"code": -32603, "message": "internal error"}}
        if response is not None:
            sys.stdout.write(json.dumps(response) + "\n")
            sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

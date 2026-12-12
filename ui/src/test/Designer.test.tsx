import {
  act, cleanup, createEvent, fireEvent, render, screen, waitFor, within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import type { Command } from "../types";
import {
  AUDIO_BANDS, AUDIO_STEP, BLOCK_ARGS, BLOCK_SLOT, CHASE_ORDERS, EASINGS, Grid,
  TrackAudio, blocksFor, curveValue, decodeWave, draftFromTemplate, freeName, hexColor, laneValue,
  newTimeline, phraseMatch, templateFromTimeline, waveUnit, whoDrives,
} from "../designer/model";
import { attachable, defaultAudio, defaultWave, laneSlot, swing } from "../designer/automation";
import { PLACE_MIME, copyRange, cutRange, pasteBoard, splitAt } from "../designer/clipboard";
import { gapStart, snapDown } from "../designer/items";
import { paramSpec, routineLaneSpecs, timelineLaneSpecs } from "../designer/laneSpecs";
import { WAVE_HEIGHT } from "../designer/lanes";
import { WAVE_SHAPES } from "../blocks";
import { resetCatalogue } from "../designer/Collection";
import { pageFor, problemsOf } from "../designer/Problems";
import {
  OUTPUTS, TIMECODE_FPS, TIMECODE_FPS_DEFAULT, outputProblems,
} from "../designer/ShowSettings";
import blockLists from "../designer/__fixtures__/blocks.json";
import waveVectors from "../designer/__fixtures__/wave-vectors.json";
import audioVectors from "../designer/__fixtures__/audio-vectors.json";
import outputDefaults from "../designer/__fixtures__/outputs.json";
import laneSlots from "../designer/__fixtures__/lane-slots.json";
import type {
  AudioBand, FolderProblem, Point, RoutineDoc, Row, ShowSummary, TemplateSetDoc, TimelineDoc,
  WaveformDoc,
} from "../designer/model";
import vectors from "../designer/__fixtures__/grid-vectors.json";
import trackDoc from "../../../shared/show-example/tracks/synth-128.json";
import timelineDoc from "../../../shared/show-example/timelines/synth-128.json";
import clubDoc from "../../../shared/show-example/templates/club.json";
import fanDrop from "../../../shared/show-example/routines/fan-drop.json";
import idleOrbit from "../../../shared/show-example/routines/idle-orbit.json";
import {
  currentSocket, despacioState, installMockSocket, stateWith, type MockSocket,
} from "./mockSocket";

/**
 * The designer, against the example show folder served by a fake `/api` and a
 * fake engine socket. As with the console: what it shows for a document, and
 * what it SENDS when used -- including the commands that wait for an answer,
 * which the tests answer by hand.
 */

// -- the pure parts, against the engine's own numbers ----------------------------

describe("designer model", () => {
  it("converts beats and seconds exactly as the engine does", () => {
    for (const [name, v] of Object.entries(vectors as Record<string, {
      segments: number[][]; beat_at: number[][]; time_at: number[][]; bpm_at: number[][];
    }>)) {
      const grid = new Grid(v.segments);
      for (const [t, b] of v.beat_at) expect(grid.beatAt(t!), name).toBeCloseTo(b!, 9);
      for (const [b, t] of v.time_at) expect(grid.timeAt(b!), name).toBeCloseTo(t!, 9);
      for (const [t, bpm] of v.bpm_at) expect(grid.bpmAt(t!), name).toBeCloseTo(bpm!, 9);
    }
  });

  it("shapes a curve the way the engine does", () => {
    const pts: [number, number, string?][] = [[0, 0], [8, 1], [16, 0.5, "step"], [24, 1, "ease"]];
    expect(curveValue(pts as never, 4)).toBeCloseTo(0.5);
    expect(curveValue(pts as never, 15.99)).toBeCloseTo(1);
    expect(curveValue(pts as never, 20)).toBeCloseTo(0.75);
    expect(curveValue(pts as never, -5)).toBe(0);
  });

  it("says who drives each lane: the higher lane wins, an owning lane's gap rests", () => {
    const doc = timelineDoc as unknown as TimelineDoc;
    const at370 = whoDrives(doc, 370);
    expect(at370.find((d) => d.lane === "movement")?.item?.id).toBe("lazy");
    expect(at370.find((d) => d.lane === "color")?.item?.id).toBe("outro");
    const at100 = whoDrives(doc, 100);
    expect(at100.find((d) => d.lane === "palette")?.source).toBe("blank");
  });

  it("offers exactly the blocks, arguments and targets the engine has", () => {
    // blocks.json is written from engine/blocks.py and engine/showfiles.py
    expect(Object.keys(BLOCK_ARGS).sort()).toEqual(Object.keys(blockLists.slots).sort());
    expect(BLOCK_SLOT).toEqual(blockLists.slots);
    for (const [block, names] of Object.entries(blockLists.numeric)) {
      const numeric = BLOCK_ARGS[block]!.filter((a) => a.kind === "number").map((a) => a.name);
      expect(numeric.sort(), block).toEqual([...names].sort());
    }
    expect(CHASE_ORDERS).toEqual(blockLists.orders);
    expect(EASINGS).toEqual(blockLists.easings);
  });

  it("offers automation on a lane exactly where the engine accepts it", () => {
    // lane-slots.json is the engine's own validation, run on every pair
    for (const [target, slot] of Object.entries(laneSlots.slots)) {
      expect(laneSlot(target), target).toBe(slot);
    }
    for (const [kind, allowed] of Object.entries(laneSlots.attachable)) {
      const lane: Row = { id: "lane", type: "clips", target: kind, items: [] };
      const offered = Object.keys(laneSlots.slots).filter((t) => attachable(t, lane));
      expect(offered, kind).toEqual(allowed);
    }
  });

  it("takes every block's defaults, steps and ranges from the engine", () => {
    // These used to be typed here by hand and held to the engine only on
    // argument NAMES, so a default could drift without any test noticing.
    // Now they are derived from blocks.PARAMS; this pins a few by value so a
    // broken derivation, not just a missing name, fails here.
    const arg = (block: string, name: string) =>
      BLOCK_ARGS[block]!.find((a) => a.name === name)!;
    expect(arg("orbit", "radius")).toMatchObject(
      { kind: "number", default: 20, min: 0, max: 90, step: 1, unit: "°" });
    expect(arg("pendulum", "width").default).toBe(30);
    expect(arg("chase", "order")).toMatchObject(
      { kind: "choice", default: "index", choices: CHASE_ORDERS });
    // No fixed default: half the width unless given. Undefined, so the field
    // says "auto" instead of a number that is wrong once the width changes.
    expect(arg("fan_sweep", "sweep").default).toBeUndefined();
    // An integer is a number to a field, stepping by whole numbers.
    expect(arg("scatter", "stations")).toMatchObject({ kind: "number", step: 1 });
    // A unit that only repeats the name is dropped rather than shown twice.
    expect(arg("orbit", "bars").unit).toBeUndefined();
  });

  it("ranges a parameter's lane by its declaration, then by the arguments it feeds", () => {
    const fan = routineLaneSpecs(fanDrop as unknown as RoutineDoc);
    // declared: what the engine holds the lane to
    expect(fan["param.width"]).toMatchObject(
      { kind: "number", min: 0, max: 120, lo: 0, hi: 120, unit: "deg", start: 40 });
    // a rate says nothing and is still held to 0-8, as the engine holds it
    expect(fan["param.rate"]).toMatchObject({ min: 0, max: 8, start: 1 });
    expect(fan["param.color"]).toMatchObject({ kind: "color", start: "@primary" });
    // open-ended: accepted as anything, drawn on the orbit radius it feeds
    const open = routineLaneSpecs({
      params: { r: { type: "number", default: 10 }, which: { type: "look" } },
      rows: [{ id: "m", type: "clips", target: "movement",
               items: [{ id: "o", at: 0, len: 4, block: "orbit", args: { radius: "$r" } }] }],
    });
    expect(open["param.r"]).toMatchObject({ lo: 0, hi: 90, min: undefined, max: undefined });
    // a look is chosen when the routine is built; no lane can change it
    expect(open["param.which"]).toBeUndefined();
    expect(paramSpec("which", { type: "look" })).toBeNull();
  });

  it("offers a track's timeline one lane per parameter name of the routines on it", () => {
    const specs = timelineLaneSpecs(timelineDoc as unknown as TimelineDoc, [
      { id: "fan-drop", params: fanDrop.params },
      { id: "idle-orbit", params: idleOrbit.params },
      { id: "verse-sweep", params: { width: { type: "number", min: 10, max: 90 } } },
      { id: "not-placed", params: { gobo: { type: "number" } } },
    ]);
    expect(specs["param.color"]!.reaches).toEqual(["fan-drop", "idle-orbit"]);
    // one lane drives every routine with the name, so it takes the narrowest range
    expect(specs["param.width"]).toMatchObject(
      { min: 10, max: 90, reaches: ["fan-drop", "verse-sweep"] });
    expect(specs["param.radius"]!.reaches).toEqual(["idle-orbit"]);
    expect(specs["param.gobo"]).toBeUndefined();
  });

  it("draws every wave shape exactly as the engine computes it, hold's hash included", () => {
    expect(WAVE_SHAPES).toEqual(Object.keys(waveVectors));
    for (const [shape, rows] of Object.entries(waveVectors)) {
      for (const [p, seed, want] of rows as [number, number, number][]) {
        // the fixture is rounded to 10 places, so it reads the same on every OS
        expect(waveUnit(shape, p, seed), `${shape} at ${p} seed ${seed}`).toBeCloseTo(want, 9);
      }
    }
    // a lane's value is its points plus its wave
    const row = { id: "s", type: "automation" as const, target: "size",
                  points: [[0, 1]] as Point[],
                  wave: { shape: "square", bars: 1, depth: 0.5 } };
    expect(laneValue(row, 1)).toBe(1);
    expect(laneValue(row, 3)).toBe(1.5);
  });

  it("offers a lane per block argument, and none for one a $param already feeds", () => {
    const specs = routineLaneSpecs(fanDrop as unknown as RoutineDoc);
    expect(specs["arg.fan.spread"]).toMatchObject(
      { kind: "number", min: -1, max: 1, start: 0.5, label: "fan.spread" });
    expect(specs["arg.chase.width"]).toMatchObject({ kind: "number" });
    // width is $width: the param's own lane moves it
    expect(specs["arg.fan.width"]).toBeUndefined();
    // a choice has no halfway
    expect(specs["arg.chase.order"]).toBeUndefined();
    // an absolute angle is only drawn on its fallback range, not held to it
    const offset = routineLaneSpecs({ rows: [{ id: "m", type: "clips", target: "movement",
      items: [{ id: "o", at: 0, len: 4, block: "offset", args: { bearing: 10 } }] }] });
    expect(offset["arg.o.bearing"]).toMatchObject({ lo: -270, hi: 270, min: undefined, start: 10 });
  });

  it("starts a wave that stays inside its lane's range", () => {
    const spec = routineLaneSpecs(fanDrop as unknown as RoutineDoc)["param.width"]!;
    const near = defaultWave({ id: "w", type: "automation", points: [[0, 110]] }, spec);
    // 10 of room above, 110 below: it swings down, a quarter of the range
    expect(near.depth).toBe(-30);
    const low = defaultWave({ id: "w", type: "automation", points: [[0, 10]] }, spec);
    expect(low.depth).toBe(30);
  });

  it("offers the blocks the console's parametric looks are built from", () => {
    // One building-block system: a routine and a console look use the same
    // parts, so a block added for one is available to the other.
    expect(blocksFor("movement")).toEqual(
      expect.arrayContaining(["figure8", "spiral", "scatter"]));
    expect(blocksFor("color")).toEqual(expect.arrayContaining(["hue_cycle", "duo"]));
    expect(blocksFor("level")).toEqual(expect.arrayContaining(["breathe"]));
    expect(BLOCK_ARGS.spiral!.find((a) => a.name === "direction"))
      .toMatchObject({ kind: "choice", choices: ["out", "in"] });
  });

  it("drafts one clip per phrase, each with the set's fade between phrases", () => {
    const track = structuredClone(trackDoc) as never;
    const doc = newTimeline(track);
    expect(draftFromTemplate(doc, track, clubDoc as never)).toBeNull();
    const items = doc.rows.find((r) => r.target === "scene")!.items!;
    expect(items).toHaveLength(8);
    expect(items.every((i) => i.fade === 2)).toBe(true);      // club's transition.fade_beats
    expect(doc.grid_rev).toBe("g:834af7");
  });

  it("starts a click's addition in the gap clicked, on the grid", () => {
    const bars = { snap: "bar" as const, snapBeat: (b: number) => Math.round(b / 4) * 4 };
    // past a bar line's middle still means that bar...
    expect(snapDown(bars, 7)).toBe(4);
    // ...but not inside the block before the gap: its end is where the gap starts
    expect(gapStart(bars, [{ id: "a", at: 0, len: 6 }] as never, 7)).toBe(6);
    expect(gapStart(bars, [{ id: "a", at: 0, len: 2 }] as never, 7)).toBe(4);
    // phrases: back to the line before the click, however far; none, the start
    const lines = [32, 96];
    const phrases = { snap: "phrase" as const,
                      snapBeat: (b: number) => lines.reduce((best, p) => (
                        Math.abs(p - b) < Math.abs(best - b) ? p : best)) };
    expect(snapDown(phrases, 90)).toBe(32);
    expect(snapDown(phrases, 10)).toBe(0);
  });

  it("counts two clips that bind the same roles as the same pick, however written", () => {
    // Two Verses play fan-drop bound alike (48 beats each), a third plays
    // idle-orbit (80): together the fan-drops win -- unless the order the
    // bindings were written in split them into two picks of 48.
    const track = { ...structuredClone(trackDoc),
                    phrases: { items: [[0, 48, "Verse"], [48, 96, "Verse"], [96, 176, "Verse"]] } };
    const tl = { kind: "klights.timeline", version: 1, track: "synth-128", rows: [
      { id: "scene", type: "clips", target: "scene", items: [
        { id: "a", kind: "routine", routine: "fan-drop", at: 0, len: 48,
          bind: { pins: "pinspots", movers: "corner movers" } },
        { id: "b", kind: "routine", routine: "fan-drop", at: 48, len: 48,
          bind: { movers: "corner movers", pins: "pinspots" } },
        { id: "c", kind: "routine", routine: "idle-orbit", at: 96, len: 80 }] }] };
    const set = templateFromTimeline("mine", "Mine", track as never, tl as never)!;
    expect(set.phrases.Verse).toEqual({ routine: "fan-drop",
                                        bind: { pins: "pinspots", movers: "corner movers" } });
  });

  it("drafts a pick's role bindings onto its clips", () => {
    const set = structuredClone(clubDoc) as unknown as TemplateSetDoc;
    set.phrases.Chorus = { ...set.phrases.Chorus!, bind: { pins: "Pinspot #1" } };
    const doc = newTimeline(trackDoc as never);
    expect(draftFromTemplate(doc, trackDoc as never, set as never)).toBeNull();
    const scene = doc.rows.find((r) => r.target === "scene")!.items!;
    expect(scene.find((i) => i.at === 160)).toMatchObject({ routine: "fan-drop",
                                                             bind: { pins: "Pinspot #1" } });
    expect(scene.find((i) => i.at === 64)!.bind).toBeUndefined();
  });

  it("drafts the set's visuals onto a visuals lane, so the timeline does not silence them", () => {
    // A new timeline: a visuals lane, a cue a phrase, each as the set picks it.
    const fresh = newTimeline(trackDoc as never);
    expect(draftFromTemplate(fresh, trackDoc as never, clubDoc as never)).toBeNull();
    const vis = fresh.rows.filter((r) => r.type === "external" && r.output === "visuals");
    expect(vis).toHaveLength(1);
    expect(vis[0]!.items!.map((i) => [i.at, i.scene])).toEqual([
      [0, "wash"], [64, "bars"], [128, "particles"], [160, "tunnel"], [224, "wash"],
      [256, "particles"], [288, "tunnel"], [352, "wash"]]);
    expect(vis[0]!.items![3]).toMatchObject({ len: 64, params: { color: "@primary", speed: 2 } });
    // The example timeline already has one: its cues are replaced, as the
    // scene lane's are, rather than a second lane fighting it.
    const drawn = structuredClone(timelineDoc) as unknown as TimelineDoc;
    expect(draftFromTemplate(drawn, trackDoc as never, clubDoc as never)).toBeNull();
    const screens = drawn.rows.filter((r) => r.type === "external" && r.output === "visuals");
    expect(screens.map((r) => r.id)).toEqual(["screen"]);
    expect(screens[0]!.items!.map((i) => i.scene)).toEqual(vis[0]!.items!.map((i) => i.scene));
    // A set without visuals leaves the visuals lane alone.
    const plain = structuredClone(clubDoc) as unknown as TemplateSetDoc;
    for (const pick of Object.values(plain.phrases)) delete pick.visuals;
    const kept = structuredClone(timelineDoc) as unknown as TimelineDoc;
    draftFromTemplate(kept, trackDoc as never, plain as never);
    expect(kept.rows.find((r) => r.id === "screen")).toEqual(
      (timelineDoc as unknown as TimelineDoc).rows.find((r) => r.id === "screen"));
  });

  it("drafts a track with a grid and no phrases from the set's bar cycle", () => {
    const track = { ...structuredClone(trackDoc), phrases: { items: [] } } as never;
    const doc = newTimeline(track);
    expect(draftFromTemplate(doc, track, clubDoc as never)).toBeNull();
    const items = doc.rows.find((r) => r.target === "scene")!.items!;
    // 180 s at 128 bpm is 384 beats: six 16-bar steps, verse-sweep and
    // fan-drop in turn, as club.json's cycle says.
    expect(items.map((i) => [i.at, i.routine])).toEqual([
      [0, "verse-sweep"], [64, "fan-drop"], [128, "verse-sweep"], [192, "fan-drop"],
      [256, "verse-sweep"], [320, "fan-drop"]]);
    const noCycle = { ...structuredClone(clubDoc), bars: undefined } as never;
    expect(draftFromTemplate(newTimeline(track), track, noCycle))
      .toBe("this track has no phrases to draft from");
  });

  it("makes a set from a timeline: what each phrase family's scene lane plays most", () => {
    const set = templateFromTimeline("mine", "Mine", trackDoc as never, timelineDoc as never)!;
    // The Intro is a snapshot, not a routine, so it says nothing. The two
    // Choruses tie (wide and tight, 16 bars each): the first one wins -- with
    // the role it binds, which is part of what it plays.
    expect(set.phrases).toEqual({
      Verse: { routine: "verse-sweep", params: { color: "@secondary" } },
      Up: { routine: "build-rise" },
      Chorus: { routine: "fan-drop", variation: "wide", params: { color: "@primary" },
                bind: { pins: "pinspots" }, palette: "Hot" },
      Down: { routine: "idle-orbit", params: { color: "@secondary" } },
      Outro: { routine: "idle-orbit" },
      "*": { routine: "verse-sweep", params: { color: "@secondary" } },
    });
    expect(Object.keys(set.palettes ?? {})).toEqual(["Cool", "Hot"]);
    expect(set.palette).toBe("Cool");
    expect(set.transition).toEqual({ fade_beats: 2 });      // two 2s, two 8s, one 4: the first
    const bare = { ...structuredClone(timelineDoc), rows: [] };
    expect(templateFromTimeline("x", "X", trackDoc as never, bare as never)).toBeNull();
  });

  it("gives a copy a name of its own, and compares colors as the engine does", () => {
    // Copies are found by name, so a library palette's name must be its own.
    expect(freeName(["Hot", "Hot copy"], "Hot copy")).toBe("Hot copy 2");
    expect(freeName(["Hot"], "Hot copy")).toBe("Hot copy");
    expect(hexColor("#FF2D6F")).toBe("#ff2d6f");
    expect(hexColor([1, 0, 0.5])).toBe("#ff0080");             // showfiles.hex_color's floats
    expect(hexColor("red")).toBeNull();
    expect(hexColor([1, 2, 3])).toBeNull();
  });

  it("says how far two tracks' phrases agree", () => {
    const a = PHRASE_ITEMS;
    expect(phraseMatch(a, a)).toBe(8);
    // "Verse 2" for "Verse 1" is the same family; a moved Up is where they part
    const b = a.map(([s, e, l], i) => (i === 1 ? [s, e, "Verse 2"] : i === 2 ? [s + 4, e, l] : [s, e, l])) as
      [number, number, string][];
    expect(phraseMatch(a, b)).toBe(2);
    expect(phraseMatch(a, [])).toBe(0);
  });

  it("cuts a stretch out of a lane: inside goes, an edge is trimmed, across both is split", () => {
    const doc = { rows: [{ id: "s", type: "clips" as const, target: "scene", items: [
      { id: "a", at: 0, len: 16, fade: 8 }, { id: "b", at: 20, len: 4 },
      { id: "c", at: 28, len: 20 }, { id: "d", at: 60, len: 4 }] }] };
    cutRange(doc, doc.rows[0]!, 12, 32);
    expect(doc.rows[0]!.items.map((i) => [i.id, i.at, i.len, i.fade])).toEqual([
      ["a", 0, 12, 8], ["c", 32, 16, undefined], ["d", 60, 4, undefined]]);
    const across = { rows: [{ id: "s", type: "clips" as const, target: "scene",
                              items: [{ id: "a", at: 0, len: 32 }] }] };
    cutRange(across, across.rows[0]!, 8, 16);
    expect(across.rows[0]!.items.map((i) => [i.id, i.at, i.len])).toEqual([["a", 0, 8], ["a-2", 16, 16]]);
  });

  it("copies a stretch trimmed to it, and pastes it over what is there", () => {
    const doc = timelineDoc as unknown as TimelineDoc;
    const board = copyRange(doc, 160, 224, "timeline");          // the first Chorus
    expect(board.span).toBe(64);
    expect(board.clips.map((c) => [c.row.id, itemNameOf(c.item), c.item.at])).toEqual([
      ["scene", "fan-drop", 0], ["palette", "Hot", 0], ["hits", "flash", 0]]);
    const into = structuredClone(doc);
    const ids = pasteBoard(into, board, 0);
    const scene = into.rows.find((r) => r.id === "scene")!.items!;
    // Phase a, at 0..64, was under the paste: it is gone, not overlapped.
    expect(scene.filter((i) => i.at < 64).map((i) => i.routine)).toEqual(["fan-drop"]);
    expect(ids).toHaveLength(3);
    expect(new Set(into.rows.flatMap((r) => (r.items ?? []).map((i) => i.id))).size)
      .toBe(into.rows.flatMap((r) => r.items ?? []).length);   // every id still unique
  });

  it("splits a clip in two at a beat inside it, and nowhere else", () => {
    const doc = structuredClone(timelineDoc) as unknown as TimelineDoc;
    const id = doc.rows.find((r) => r.id === "scene")!.items!.find((i) => i.at === 160)!.id;
    expect(splitAt(doc, id, 100)).toBeNull();
    const tail = splitAt(doc, id, 192)!;
    const scene = doc.rows.find((r) => r.id === "scene")!.items!;
    expect(scene.find((i) => i.id === id)).toMatchObject({ at: 160, len: 32 });
    expect(scene.find((i) => i.id === tail)).toMatchObject({ at: 192, len: 32, routine: "fan-drop" });
  });

  it("decodes rekordbox's color waveform", () => {
    // rrrgggbbbhhhhh-- : full red, height 31
    const v = (7 << 13) | (31 << 2);
    const data = btoa(String.fromCharCode(v >> 8, v & 0xff));
    const wave = decodeWave({ detail: { format: "pwv5", rate: 150, data } })!;
    expect(wave.heights[0]).toBe(1);
    expect(wave.colors![0]).toEqual([1, 0, 0]);
    // with no three-band analysis, a band is its color times the height
    expect(Array.from(wave.bands!.low!)).toEqual([7 * 31]);
    expect(Array.from(wave.bands!.mid!)).toEqual([0]);
    expect(wave.exact).toBe(false);
  });

  it("decodes rekordbox's three-band waveform: low, mid and high a column", () => {
    const bands = { format: "pwv7", rate: 150, data: btoa(String.fromCharCode(10, 20, 30, 127, 0, 5)) };
    const alone = decodeWave({ bands })!;
    expect(Array.from(alone.bands!.low!)).toEqual([10, 127]);
    expect(Array.from(alone.bands!.mid!)).toEqual([20, 0]);
    expect(Array.from(alone.bands!.high!)).toEqual([30, 5]);
    expect(Array.from(alone.bands!.all!)).toEqual([30, 127]);
    expect(alone.exact).toBe(true);
    expect(alone.heights).toEqual([30 / 127, 1]);
    // beside the color waveform, the colors are still what is drawn, and the
    // three bands -- not an estimate from them -- are what a lane follows
    const v = (7 << 13) | (31 << 2);
    const detail = { format: "pwv5", rate: 150, data: btoa(String.fromCharCode(v >> 8, v & 0xff, 0, 0)) };
    const both = decodeWave({ detail, bands })!;
    expect(both.colors![0]).toEqual([1, 0, 0]);
    expect(Array.from(both.bands!.low!)).toEqual([10, 127]);
    expect(both.exact).toBe(true);
    // the preview alone is too coarse to follow
    expect(decodeWave({ preview: btoa("abc") })!.bands).toBeUndefined();
  });

  it("lays a track's audio on its beats exactly as the engine does", () => {
    expect(AUDIO_STEP).toBe(audioVectors.step);
    expect([...AUDIO_BANDS]).toEqual(audioVectors.bands);
    for (const c of audioVectors.cases) {
      const audio = TrackAudio.from(decodeWave(c.doc as WaveformDoc), new Grid(c.segments))!;
      expect(audio.bands, c.name).toEqual(c.bands);
      expect(audio.exact, c.name).toBe(c.exact);
      expect(audio.first, c.name).toBe(c.first);
      for (const [band, want] of Object.entries(c.pooled) as [AudioBand, number[]][]) {
        const got = audio.pooled(band);
        expect(got.length, `${c.name}: ${band}`).toBe(want.length);
        want.forEach((v, j) => expect(got[j], `${c.name}: ${band} cell ${j}`).toBeCloseTo(v, 10));
      }
      for (const e of c.envelopes) {
        const got = audio.envelope(e.band as AudioBand, e.floor, e.ceiling, e.release);
        e.cells.forEach((v, j) => expect(
          got[j], `${c.name}: ${e.band} ${e.floor}-${e.ceiling} release ${e.release} cell ${j}`,
        ).toBeCloseTo(v, 10));
      }
    }
  });

  it("adds the band a lane follows to its points, where the track has it", () => {
    const audio = TrackAudio.from(decodeWave(KICKS), new Grid([[0, 0, 128]]))!;
    const row = { id: "m", type: "automation" as const, target: "master",
                  points: [[0, 0.2]] as Point[],
                  audio: { band: "low", depth: 0.6 } };
    expect(laneValue(row, 4, audio)).toBeCloseTo(0.8);       // on the kick
    expect(laneValue(row, 4.5, audio)).toBeCloseTo(0.2);     // between
    expect(laneValue(row, 4)).toBe(0.2);                     // no track: the points alone
    expect(laneValue(row, 4, null)).toBe(0.2);
    expect(audio.level({ band: "sub", depth: 1 }, 4)).toBe(0);
    expect(audio.level({ band: "low", depth: 1, floor: 0.5, ceiling: 0.5 }, 4)).toBe(0);
    expect(audio.level({ band: "low", depth: 1, release: 1 }, 4.5)).toBeCloseTo(0.5, 1);
  });

  it("starts a band that stays inside its lane's range, its wave counted", () => {
    const master = paramSpec("x", { type: "number", min: 0, max: 1 })!;
    const row = (points: Point[], wave?: { depth: number }) => ({
      id: "m", type: "automation" as const, points,
      wave: wave && { shape: "sine", bars: 4, ...wave } });
    // resting at full, the only room is down: the kick ducks it
    expect(defaultAudio(row([[0, 1]]), master)).toEqual({ band: "low", depth: -0.5, release: 0.5 });
    expect(defaultAudio(row([[0, 0.2]]), master).depth).toBe(0.5);
    // a wave already lifting it 0.5 leaves 0.3 above
    expect(defaultAudio(row([[0, 0.2]], { depth: 0.5 }), master).depth).toBe(0.3);
    // the blue waveform has only the overall level to follow
    expect(defaultAudio(row([[0, 0.2]]), master, ["all"]).band).toBe("all");
    expect(swing({ wave: { shape: "sine", bars: 4, depth: 0.3 }, audio: { band: "low", depth: -0.2 } }))
      .toEqual([-0.2, 0.3]);
  });
});

/** Bytes as the base64 a waveform document carries. */
function b64(bytes: number[]): string {
  let text = "";
  for (const b of bytes) text += String.fromCharCode(b);
  return btoa(text);
}

/** A waveform for the example track (128 bpm from 0 s, so a beat is 70.3125
 *  columns): thirty seconds, a kick on every beat and hats between. */
const KICKS: WaveformDoc = (() => {
  const columns = 150 * 30;
  const bytes = new Array<number>(columns * 3).fill(0);
  for (let beat = 0; beat < 64; beat++) {
    const kick = Math.floor(beat * 60 / 128 * 150);
    const hat = Math.floor((beat + 0.5) * 60 / 128 * 150);
    bytes[3 * kick] = bytes[3 * kick + 3] = 120;
    bytes[3 * hat + 2] = 60;
  }
  return { bands: { format: "pwv7", rate: 150, data: b64(bytes) } };
})();

function itemNameOf(i: { routine?: string; palette?: string; hit?: string }): string {
  return i.routine ?? i.palette ?? i.hit ?? "";
}

// -- the designer itself ------------------------------------------------------------

const TIMELINE_REV = "r:aaaaaaaaaaaa";
const ROUTINE_REV = "r:bbbbbbbbbbbb";
const ROUTINES = [
  { id: "fan-drop", name: "Fan sweep (drop)", bars: 8, loop: true, rig: null,
    params: fanDrop.params, variations: ["tight", "wide"], roles: fanDrop.roles,
    folder: "Drops", rev: ROUTINE_REV,
    lanes: [{ type: "clips", target: "movement", role: "movers", blocks: ["fan_sweep"] },
            { type: "clips", target: "level", role: "pins", blocks: ["chase", "chase"] }],
    used_by: { timelines: [{ track: "synth-128", title: "synthetic 128", clips: 2,
                             variations: ["wide"] }],
               templates: [{ id: "club", name: "Club", where: ["Chorus"] }], show: [] } },
  { id: "idle-orbit", name: "Idle orbit", bars: 8, loop: true, rig: null,
    params: idleOrbit.params, variations: [], roles: idleOrbit.roles, rev: "r:i",
    lanes: [{ type: "clips", target: "movement", role: "movers", blocks: ["orbit"] }],
    used_by: { timelines: [], templates: [], show: [] } },
];

/** What `prep.py catalogue` says, cut down: a folder, a playlist in it with
 *  rekordbox's trailing space, a smart playlist, and one track of each kind. */
const CATALOGUE = {
  kind: "klights.rekordbox_catalogue", db: "collection:TEST",
  path: "C:/rekordbox/master.db", rekordbox: "7.2.14", read_at: "2026-10-03T07:39:22",
  playlists: [
    { id: "10", name: "Gigs", parent: null, kind: "folder", tracks: [] },
    { id: "11", name: "Friday ", parent: "10", kind: "playlist", tracks: [101, 102] },
    { id: "13", name: "Smart", parent: null, kind: "smart", tracks: [] },
  ],
  tracks: [
    { id: 101, title: "synthetic 128", artist: "kLights", album: "", genre: "", key: "",
      bpm: 128, duration_s: 360, local: true, analysed: true, added: "2026-01-01" },
    { id: 102, title: "Night Drive", artist: "Kölsch", album: "Night EP", genre: "", key: "8A",
      bpm: 124, duration_s: 400, local: true, analysed: true, added: "2026-01-02" },
    { id: 103, title: "Raw Demo", artist: "Someone", album: "", genre: "", key: "",
      bpm: null, duration_s: 200, local: true, analysed: false, added: "2026-01-03" },
    { id: 104, title: "Streamed Tune", artist: "Streamer", album: "", genre: "", key: "",
      bpm: 128, duration_s: 300, local: false, analysed: true, added: "2026-01-04" },
  ],
};
let rekordbox: [number, unknown] = [200, CATALOGUE];
/** The example track's waveform, for the tests that give it one. */
let waveform: WaveformDoc | null = null;
/** What a test adds to the example track's line in /api/tracks, and to
 *  /api/show: a waveform, aliases; the folder's problems, another show.json. */
let trackExtra: Record<string, unknown> = {};
let showExtra: Record<string, unknown> = {};

const HOT = { primary: "#ff2d6f", secondary: "#ff8a00", accent: "#ffffff" };
/** The library: Hot, copied into the timeline (with older colors) and Club
 *  (the same); Ice, in nothing yet. Cool lives only in Club. */
const PALETTES = {
  palettes: [
    { id: "hot", name: "Hot", ...HOT, rev: "r:p", copies: [
      { file: "timelines/synth-128.json", kind: "timeline", id: "synth-128",
        title: "synthetic 128", colors: { ...HOT, primary: "#ff0000" }, same: false },
      { file: "templates/club.json", kind: "template_set", id: "club", title: "Club",
        colors: HOT, same: true }] },
    { id: "ice", name: "Ice", primary: "#bae6fd", secondary: "#ffffff", accent: "#38bdf8",
      rev: "r:i", copies: [] },
  ],
  found: [{ name: "Cool", places: [{ file: "templates/club.json", kind: "template_set",
                                     id: "club", title: "Club",
                                     colors: { primary: "#3b82f6", secondary: "#14b8a6",
                                                accent: "#e2e8f0" } }] }],
};

const PHRASE_ITEMS = trackDoc.phrases.items as [number, number, string][];

const SHOW_DOC = { kind: "klights.show", version: 1, template_set: "club",
                   pause: { policy: "idle", grace_s: 4, idle_routine: "idle-orbit", fade_beats: 4 },
                   follow: { default: "disarmed", min_track_change_s: 2 },
                   sources: { rkbx: { latency_ms: -15 } } };

/** A prepped track read back: the example track under another name. */
function trackAs(id: string, title: string, artist: string) {
  return { ...structuredClone(trackDoc), id, identity: { ...trackDoc.identity, title, artist } };
}

const NO_USE = { cues: [] as string[], presets: [] as string[],
                 routines: [] as { id: string; name?: string }[],
                 timelines: [] as { track: string; title?: string }[],
                 templates: [] as { id: string; name?: string }[], hides: [] as string[] };
const LOOK = { groups: ["corner movers"], retired: false, replaced_by: null, retired_note: "",
               manual_only: false, cued: false, step_of: null, notes: "", used_by: NO_USE };
/** This rig's looks, as /api/looks lists them: two stored (one of them a table
 *  no block can state, and hidden), three made of a block. */
const LOOKS = {
  event: "despacio", file: "parametric_looks.json", rev: "r:looks", stale: false,
  groups: ["corner movers", "pinspots"],
  looks: [
    { ...LOOK, name: "MH Red", slot: "color", kind: "color", source: "stored",
      used_by: { ...NO_USE, cues: ["Peak"] },
      stored: { what: "one color", swatches: [[1, 0, 0]], source: "Scene 1" },
      block_version: { block: "solid", args: { color: [1, 0, 0] } } },
    { ...LOOK, name: "Lazy Circle", slot: "movement", kind: "path", source: "stored",
      retired: true, replaced_by: "Lazy Orbit", retired_note: "The orbit covers it.",
      manual_only: true, notes: "8 steps, snapped to 16 bars",
      used_by: { ...NO_USE, timelines: [{ track: "synth-128", title: "synthetic 128" }] },
      stored: { what: "a route through stored positions", steps: 8, bars: 16, source: "Chaser 18" } },
    { ...LOOK, name: "Lazy Orbit", slot: "movement", kind: "path", source: "block",
      block: "orbit", args: { radius: 18.75, elongation: 0.925, bars: 16, spread: 1 },
      supersedes: false, notes: "The ported Lazy Circle, as a block.",
      used_by: { ...NO_USE, cues: ["Deep"], presets: ["Phase a"],
                 routines: [{ id: "idle-orbit", name: "Idle orbit" }],
                 templates: [{ id: "club", name: "Club" }], hides: ["Lazy Circle"] } },
    { ...LOOK, name: "Heads - Ball", slot: "movement", kind: "pose", source: "block",
      block: "offset", args: { bearing: 0, elevation: 0 }, supersedes: true, exact: true,
      used_by: { ...NO_USE, cues: ["Warm Up", "Landing"] } },
    { ...LOOK, name: "Duo Pink/Cyan", slot: "color", kind: "color_path", source: "block",
      block: "duo", args: { color_a: [1, 0.2, 0.5], color_b: [0.2, 0.8, 1], blend: 0, bars: 8 },
      supersedes: false },
  ],
};
let looksList: Omit<typeof LOOKS, "looks"> & { looks: object[]; problem?: string } = LOOKS;

const CUE = { movement: {} as Record<string, string>, color: {} as Record<string, string>,
              level: {} as Record<string, string>, fade: 8, hold: 0,
              speed: null as number | null, master: null as number | null,
              macro: null as { size?: number; spread?: number } | null, rates: null, params: null,
              notes: "", missing: [] as string[], flags: [] as string[] };
/** This rig's cue list, as /api/cues lists it: four cues over the looks above,
 *  one of them naming a look the library no longer has. */
const CUES = {
  event: "despacio", file: "cues.json", rev: "r:cues" as string | null, stale: false,
  name: "Night" as string | null, groups: ["corner movers", "pinspots"],
  cues: [
    { ...CUE, name: "Warm Up", movement: { "corner movers": "Heads - Ball" },
      color: { "corner movers": "Duo Pink/Cyan", pinspots: "MH Red" }, fade: 32, master: 0.55,
      macro: { size: 0.6, spread: 0 }, notes: "Doors." },
    { ...CUE, name: "Deep", movement: { "corner movers": "Lazy Orbit" }, fade: 16 },
    { ...CUE, name: "Drop", movement: { "corner movers": "Gone Look" }, fade: 0,
      missing: ["Gone Look"],
      flags: ["movement wants 'Gone Look' for 'corner movers', which is not in the library: "
        + "taking the cue skips it"] },
    { ...CUE, name: "Landing", movement: { "corner movers": "Heads - Ball" }, fade: 48, hold: 64,
      speed: 0.5 },
  ],
};
let cuesList: Omit<typeof CUES, "cues"> & { cues: object[]; problem?: string } = CUES;

function serve(path: string): [number, unknown] {
  if (path === "/api/tracks") {
    return [200, { tracks: [
      { id: "synth-128", title: "synthetic 128", artist: "kLights",
        bpm: 128, phrases: 8, has_timeline: true, grid_rev: "g:834af7",
        has_waveform: false, has_audio: false, phrase_items: PHRASE_ITEMS,
        timeline: { rows: 7, items: 13, grid_rev: "g:834af7", rev: TIMELINE_REV }, edited: 2,
        rekordbox: [{ db: "collection:TEST", id: 101 }], signatures: 1, aliases: [],
        rev: "r:t", ...trackExtra },
      // From another collection: not this rekordbox's row 102, so the browser
      // still offers it.
      { id: "kolsch-night-drive", title: "Night Drive", artist: "Kölsch", bpm: 124,
        phrases: 8, has_timeline: false, grid_rev: "g:834af7", has_waveform: false,
        has_audio: true, audio_here: false, phrase_items: PHRASE_ITEMS, timeline: null,
        edited: 1, rekordbox: [{ db: "xml:OTHER", id: 7 }], signatures: 0, aliases: [],
        rev: "r:k" },
    ] }];
  }
  if (path === "/api/show") {
    return [200, { dir: "/shows", rev: "r:s", show_rev: "r:show", errors: [], warnings: [],
                   failed: {}, problems: [], show: SHOW_DOC, ...showExtra }];
  }
  if (path === "/api/tracks/kolsch-night-drive") {
    return [200, { doc: trackAs("kolsch-night-drive", "Night Drive", "Kölsch"), rev: "r:k" }];
  }
  if (path === "/api/tracks/streamer-streamed-tune") {
    return [200, { doc: trackAs("streamer-streamed-tune", "Streamed Tune", "Streamer"), rev: "r:st" }];
  }
  if (path === "/api/rekordbox") return rekordbox;
  if (path === "/api/tracks/synth-128") return [200, { doc: trackDoc, rev: "r:t" }];
  if (path === "/api/waveforms/synth-128" && waveform) return [200, { doc: waveform }];
  if (path === "/api/timelines/synth-128") return [200, { doc: timelineDoc, rev: TIMELINE_REV }];
  if (path === "/api/routines") return [200, { routines: ROUTINES }];
  if (path === "/api/routines/fan-drop") return [200, { doc: fanDrop, rev: ROUTINE_REV }];
  if (path === "/api/templates") {
    return [200, { templates: [
      { id: "club", name: "Club", phrases: 8, palettes: ["Cool", "Hot"], show: true, rev: "r:c" },
      { id: "warmup", name: "Warmup", phrases: 8, palettes: ["Cool", "Hot"], show: false,
        rev: "r:w" }] }];
  }
  if (path === "/api/templates/club") return [200, { doc: clubDoc, rev: "r:c" }];
  if (path === "/api/palettes") return [200, PALETTES];
  if (path === "/api/looks") return [200, looksList];
  if (path === "/api/cues") return [200, cuesList];
  if (path === "/api/templates/warmup") {
    return [200, { doc: { ...structuredClone(clubDoc), id: "warmup", name: "Warmup" }, rev: "r:w" }];
  }
  if (path === "/api/media") return [200, { media: [{ file: "loop-1.mp4", size: 5120 }] }];
  return [404, { error: `no ${path}` }];
}

// Studio is a lazy chunk (App.tsx), so whichever test opens it first would
// spend its findBy budget compiling the editor's modules cold: 0.7s on a
// laptop, past the 1s default on a CI runner, and a failure that moves to
// whatever test happens to run first. Import it once up front, as a browser
// that has the chunk cached would; these tests are about what Studio shows.
beforeAll(async () => {
  await import("../designer/Designer");
});

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  resetCatalogue();
  rekordbox = [200, CATALOGUE];
  waveform = null;
  trackExtra = {};
  showExtra = {};
  looksList = LOOKS;
  cuesList = CUES;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const [status, body] = serve(new URL(url, "http://engine").pathname);
    return { ok: status === 200, status, json: async () => body };
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  location.hash = "";
});

async function open(hash = "#studio/track/synth-128") {
  location.hash = hash;
  installMockSocket();
  render(<App />);
  const socket = currentSocket();
  act(() => socket.open());
  return socket;
}

/** Answer the last command of a type that asked for a reply. */
function reply(socket: MockSocket, type: string, ok: boolean, data?: unknown, error?: string) {
  const sent = [...socket.sent].reverse().find((c) => c.type === type) as
    (Command & { id?: string }) | undefined;
  expect(sent, `a ${type} was sent`).toBeTruthy();
  act(() => socket.onmessage?.({ data: JSON.stringify({ type: "reply", id: sent!.id, ok,
                                                        data, error }) }));
  return sent!;
}

describe("opening a document", () => {
  // `useSavedDoc`, which the timeline, routine and template-set editors open
  // through: one the folder does not have is started, to be saved as a new
  // file; one that could not be read is said, never opened blank -- a blank
  // document saved over the real one is the failure this exists to prevent.
  it("starts a track's timeline when the folder has none", async () => {
    await open("#studio/track/kolsch-night-drive");
    // Not written yet, so unsaved as it stands.
    expect(await screen.findByRole("button", { name: "Save" })).toBeInTheDocument();
    expect(screen.queryByText(/no \/api\/timelines/)).toBeNull();
  });

  it("says so, rather than opening it blank, when it cannot be read", async () => {
    const served = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (new URL(url, "http://engine").pathname === "/api/timelines/synth-128") {
        return { ok: false, status: 500, json: async () => ({ error: "the disk is unreadable" }) };
      }
      return served(url);
    }));
    await open();
    expect(await screen.findByText("the disk is unreadable")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Save/ })).toBeNull();
  });

  it("opens a new routine as New handed it over, and only once", async () => {
    sessionStorage.setItem("klights.studio.pending", JSON.stringify({
      kind: "routine", id: "brand-new", at: Date.now(),
      doc: { ...structuredClone(fanDrop), id: "brand-new", name: "Brand New" } }));
    await open("#studio/routine/brand-new");
    expect(await screen.findByDisplayValue("Brand New")).toBeInTheDocument();
    expect(sessionStorage.getItem("klights.studio.pending")).toBeNull();
  });
});

describe("designer", () => {
  it("lays the track out as lanes: phrases, clips, hits, automation, the OSC lanes", async () => {
    await open();
    expect(await screen.findByRole("region", { name: "lanes" })).toBeInTheDocument();
    const lanes = screen.getByRole("region", { name: "lanes" });
    for (const phrase of ["Intro", "Verse 1", "Chorus", "Outro"]) {
      expect(within(lanes).getAllByText(phrase).length).toBeGreaterThan(0);
    }
    expect(within(lanes).getByLabelText("fan-drop at bar 41.1")).toBeInTheDocument();
    expect(within(lanes).getByLabelText("Lazy Circle at bar 89.1")).toBeInTheDocument();
    expect(within(lanes).getByLabelText("flash at bar 41.1")).toBeInTheDocument();
    expect(within(lanes).getByLabelText("automation master")).toBeInTheDocument();
    expect(within(lanes).getByLabelText("clips/3/connect at bar 41.1")).toBeInTheDocument();
    expect(within(lanes).getByLabelText("automation vj-opacity")).toBeInTheDocument();
    expect(within(lanes).getByLabelText("vj-opacity address"))
      .toHaveValue("/composition/layers/1/video/opacity");
    // Lane order is the file's: the movement lane sits above the scene lane.
    const order = screen.getAllByLabelText(/^lane /).map((el) => el.getAttribute("aria-label"));
    expect(order.slice(0, 2)).toEqual(["lane move", "lane scene"]);
  });

  it("says who drives each lane at the playhead", async () => {
    await open();
    await screen.findByRole("region", { name: "lanes" });
    expect(screen.getByText(/At the playhead · bar 1.1/)).toBeInTheDocument();
    const table = document.querySelector(".d-who") as HTMLElement;
    expect(within(table).getAllByText("Phase a").length).toBe(3);   // the intro snapshot
    expect(within(table).getByText(/rest \(palette owns it\)/)).toBeInTheDocument();
  });

  it("puts its transport on the rig, and lets go", async () => {
    const user = userEvent.setup();
    const socket = await open();
    await screen.findByRole("region", { name: "lanes" });
    await user.click(screen.getByRole("button", { name: "Drive the rig" }));
    const armed = reply(socket, "preview_arm", false, undefined,
                        "a DJ is playing (rkbx); preview with force to take the rig from them anyway");
    expect(armed).toMatchObject({ type: "preview_arm", track_id: "synth-128", force: false });
    await user.click(await screen.findByRole("button", { name: "Take the rig anyway" }));
    reply(socket, "preview_arm", true, { track_id: "synth-128" });
    await waitFor(() => expect(socket.sent.some((c) => c.type === "preview_transport")).toBe(true));
    await user.click(screen.getByRole("button", { name: "Release the rig" }));
    expect(socket.sent.some((c) => c.type === "preview_release")).toBe(true);
  });

  it("hands the engine its working copy as it takes the rig, not only on the next edit", async () => {
    const user = userEvent.setup();
    const socket = await open();
    const lanes = await screen.findByRole("region", { name: "lanes" });
    const tight = (c: Command) => c.type === "timeline_draft"
      && (c as Command & { doc: TimelineDoc }).doc.rows.find((r) => r.id === "scene")!
        .items!.find((i) => i.id === "chorus1")!.variation === "tight";
    // An edit the engine has already checked, before this page has the rig:
    // the engine arms on the saved file, so that check put nothing on stage.
    fireEvent.pointerDown(within(lanes).getByLabelText("fan-drop at bar 41.1").querySelector("rect")!);
    await user.click(within(screen.getByRole("contentinfo", { name: "inspector" }))
      .getByRole("button", { name: "tight" }));
    await waitFor(() => expect(socket.sent.some(tight)).toBe(true), { timeout: 2000 });
    reply(socket, "timeline_draft", true, { errors: [], warnings: [], problems: [] });

    await user.click(screen.getByRole("button", { name: "Drive the rig" }));
    const before = socket.sent.length;
    reply(socket, "preview_arm", true, { track_id: "synth-128" });
    await waitFor(() => expect(socket.sent.slice(before).some(tight)).toBe(true));
  });

  it("stops driving when the engine lets go of its preview, or another console takes it", async () => {
    const user = userEvent.setup();
    const socket = await open();
    act(() => socket.onmessage?.({ data: JSON.stringify({ type: "welcome", id: "c9",
                                                          tier: "configure" }) }));
    await screen.findByRole("region", { name: "lanes" });
    const ours = { client: "c9", name: "desk", track_id: "synth-128", draft: false,
                   playing: false, ready: true };

    await user.click(screen.getByRole("button", { name: "Drive the rig" }));
    reply(socket, "preview_arm", true, { track_id: "synth-128" });
    expect(await screen.findByRole("button", { name: "Release the rig" })).toBeInTheDocument();
    act(() => socket.push(stateWith((s) => { s.preview = ours; })));
    // a phone pressed Release on its banner
    act(() => socket.push(stateWith((s) => { s.preview = null; })));
    expect(await screen.findByText(/released from another console/)).toBeInTheDocument();
    const after = socket.sent.length;
    await new Promise((r) => setTimeout(r, 300));
    expect(socket.sent.slice(after).some((c) => c.type === "preview_transport")).toBe(false);
    expect(screen.getByRole("button", { name: "Drive the rig" })).toBeInTheDocument();

    // and again, until another designer forces its way on
    await user.click(screen.getByRole("button", { name: "Drive the rig" }));
    reply(socket, "preview_arm", true, { track_id: "synth-128" });
    await screen.findByRole("button", { name: "Release the rig" });
    act(() => socket.push(stateWith((s) => { s.preview = ours; })));
    act(() => socket.push(stateWith((s) => {
      s.preview = { ...ours, client: "c2", name: "laptop" };
    })));
    expect(await screen.findByText("laptop took the rig.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Release laptop's preview" })).toBeInTheDocument();
  });

  it("keeps the rig, and keeps checking drafts, while the engine's snapshots stream in", async () => {
    const user = userEvent.setup();
    const socket = await open();
    await screen.findByRole("region", { name: "lanes" });
    // 10 Hz, as the engine sends them: every one re-renders the page
    const stream = setInterval(() => act(() => socket.push(stateWith(() => {}))), 100);
    try {
      await waitFor(() => expect(socket.sent.some((c) => c.type === "timeline_draft")).toBe(true),
                    { timeout: 2000 });
      await user.click(screen.getByRole("button", { name: "Drive the rig" }));
      reply(socket, "preview_arm", true, { track_id: "synth-128" });
      // (not inside act: that would hold the snapshots' renders until it ends)
      await new Promise((r) => setTimeout(r, 450));
      expect(socket.sent.some((c) => c.type === "preview_release")).toBe(false);
      expect(socket.sent.filter((c) => c.type === "preview_transport").length)
        .toBeGreaterThan(2);
    } finally {
      clearInterval(stream);
    }
  });

  it("edits a clip in the inspector, checks it with the engine, saves with the rev", async () => {
    const user = userEvent.setup();
    const socket = await open();
    const lanes = await screen.findByRole("region", { name: "lanes" });
    fireEvent.pointerDown(within(lanes).getByLabelText("fan-drop at bar 41.1").querySelector("rect")!);
    const inspector = screen.getByRole("contentinfo", { name: "inspector" });
    expect(within(inspector).getByText("fan-drop")).toBeInTheDocument();
    await user.click(within(inspector).getByRole("button", { name: "tight" }));
    expect(within(lanes).getByText(/tight · color @primary/)).toBeInTheDocument();

    // Every change goes to the engine as a draft; its verdict gates Save.
    await waitFor(() => expect(socket.sent.some((c) => c.type === "timeline_draft")).toBe(true),
                  { timeout: 2000 });
    reply(socket, "timeline_draft", true,
          { errors: [], warnings: [], problems: ["look 'X' is not in this rig's library"] });
    expect(await screen.findByRole("button", { name: "1 note(s)" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Save" }));
    const save = reply(socket, "timeline_save", true, { rev: "r:bbbbbbbbbbbb" }) as
      Command & { doc: TimelineDoc; base_rev: string };
    expect(save.base_rev).toBe(TIMELINE_REV);
    const scene = save.doc.rows.find((r) => r.id === "scene")!;
    expect(scene.items!.find((i) => i.id === "chorus1")!.variation).toBe("tight");
    expect(await screen.findByRole("button", { name: "Saved" })).toBeDisabled();
  });

  it("cues a VJ app over OSC: a lane, a cue, its messages, saved", async () => {
    const user = userEvent.setup();
    const socket = await open();
    const lanes = await screen.findByRole("region", { name: "lanes" });
    // The example's drop cue: on when it starts, a clear when it ends.
    fireEvent.pointerDown(within(lanes).getByLabelText("clips/3/connect at bar 41.1")
      .querySelector("rect")!);
    let inspector = screen.getByRole("contentinfo", { name: "inspector" });
    expect(within(inspector).getByLabelText("on address"))
      .toHaveValue("/composition/layers/1/clips/3/connect");
    expect(within(inspector).getByLabelText("off address"))
      .toHaveValue("/composition/layers/1/clear");
    expect(within(inspector).queryByText("Fade in")).toBeNull();

    await user.selectOptions(screen.getByLabelText("add lane"), "osc");
    await user.click(await screen.findByRole("button", { name: "add a cue to osc" }));
    inspector = screen.getByRole("contentinfo", { name: "inspector" });
    const address = within(inspector).getByLabelText("on address");
    await user.clear(address);
    await user.type(address, "/layer/2/go");
    const args = within(inspector).getByLabelText("on args");
    await user.clear(args);
    await user.type(args, "1, $bar, club");
    await user.tab();
    await user.click(within(inspector).getByRole("button", { name: "+ off message" }));
    const off = within(inspector).getByLabelText("off address");
    await user.clear(off);
    await user.type(off, "/layer/2/clear");
    expect(within(lanes).getByLabelText(/layer\/2\/go at bar 1.1/)).toBeInTheDocument();

    await waitFor(() => expect(socket.sent.some((c) => c.type === "timeline_draft")).toBe(true),
                  { timeout: 2000 });
    reply(socket, "timeline_draft", true, { errors: [], warnings: [], problems: [] });
    await user.click(screen.getByRole("button", { name: "Save" }));
    const save = reply(socket, "timeline_save", true, { rev: "r:cccccccccccc" }) as
      Command & { doc: TimelineDoc };
    const row = save.doc.rows.find((r) => r.id === "osc")!;
    expect(row).toMatchObject({ type: "external", output: "osc" });
    expect(row.items![0]).toMatchObject({
      at: 0, len: 16, on: { address: "/layer/2/go", args: [1, "$bar", "club"] },
      off: { address: "/layer/2/clear", args: [] },
    });
  });

  it("plays MIDI through the sidecar: a note cue made a CC, and a CC curve", async () => {
    const user = userEvent.setup();
    const socket = await open();
    const lanes = await screen.findByRole("region", { name: "lanes" });
    await user.selectOptions(screen.getByLabelText("add lane"), "midi");
    await user.click(await screen.findByRole("button", { name: "add a cue to midi" }));
    const inspector = screen.getByRole("contentinfo", { name: "inspector" });
    expect(within(lanes).getByLabelText("note 60 at bar 1.1")).toBeInTheDocument();
    await user.click(within(within(inspector).getByRole("group", { name: "midi kind" }))
      .getByRole("button", { name: "CC" }));
    const cc = within(inspector).getByLabelText("midi cc");
    await user.clear(cc);
    await user.type(cc, "7");
    const then = within(inspector).getByLabelText("midi off_value");
    await user.type(then, "0");
    const channel = within(inspector).getByLabelText("midi channel");
    await user.clear(channel);
    await user.type(channel, "3");
    expect(within(lanes).getByLabelText("cc 7 at bar 1.1")).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText("add lane"), "midi-curve");
    expect(await screen.findByLabelText("midi-curve cc")).toHaveValue(1);

    await waitFor(() => expect(socket.sent.some((c) => c.type === "timeline_draft")).toBe(true),
                  { timeout: 2000 });
    reply(socket, "timeline_draft", true, { errors: [], warnings: [], problems: [] });
    await user.click(screen.getByRole("button", { name: "Save" }));
    const save = reply(socket, "timeline_save", true, { rev: "r:dddddddddddd" }) as
      Command & { doc: TimelineDoc };
    const sent = JSON.parse(JSON.stringify(save.doc)) as TimelineDoc;
    const item = sent.rows.find((r) => r.id === "midi")!.items![0]!;
    expect(item).toMatchObject({ cc: 7, value: 127, off_value: 0, channel: 3 });
    expect(item.note).toBeUndefined();
    expect(sent.rows.find((r) => r.id === "midi-curve")).toMatchObject({
      type: "external", output: "midi", channel: 1, cc: 1, points: [[0, 0]] });
  });

  it("puts a scene on the projector: a visuals lane, a tunnel, a video from media/", async () => {
    const user = userEvent.setup();
    const socket = await open();
    const lanes = await screen.findByRole("region", { name: "lanes" });
    expect(within(lanes).getByLabelText("tunnel at bar 41.1")).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText("add lane"), "visuals");
    await user.click(await screen.findByRole("button", { name: "add a cue to visuals" }));
    const inspector = screen.getByRole("contentinfo", { name: "inspector" });
    const scenes = within(inspector).getByRole("group", { name: "visuals scene" });
    await user.click(within(scenes).getByRole("button", { name: "tunnel" }));
    await user.type(within(inspector).getByLabelText("visuals speed"), "3");
    await user.selectOptions(within(inspector).getByLabelText("visuals color"), "@accent");
    expect(within(lanes).getByLabelText("tunnel at bar 1.1")).toBeInTheDocument();
    await user.click(within(scenes).getByRole("button", { name: "video" }));
    const file = await within(inspector).findByLabelText("visuals file");
    await waitFor(() => expect(within(file).getByRole("option", { name: "loop-1.mp4" }))
      .toBeInTheDocument());
    await user.selectOptions(file, "loop-1.mp4");
    await user.click(within(scenes).getByRole("button", { name: "tunnel" }));
    await user.type(within(inspector).getByLabelText("visuals speed"), "3");

    await waitFor(() => expect(socket.sent.some((c) => c.type === "timeline_draft")).toBe(true),
                  { timeout: 2000 });
    reply(socket, "timeline_draft", true, { errors: [], warnings: [], problems: [] });
    await user.click(screen.getByRole("button", { name: "Save" }));
    const save = reply(socket, "timeline_save", true, { rev: "r:eeeeeeeeeeee" }) as
      Command & { doc: TimelineDoc };
    const row = save.doc.rows.find((r) => r.id === "visuals")!;
    expect(row).toMatchObject({ type: "external", output: "visuals" });
    expect(row.items![0]).toMatchObject({ scene: "tunnel", params: { color: "@primary", speed: 3 } });
  });

  it("refuses to save while the engine says the draft is invalid", async () => {
    const user = userEvent.setup();
    const socket = await open();
    const lanes = await screen.findByRole("region", { name: "lanes" });
    fireEvent.pointerDown(within(lanes).getByLabelText("fan-drop at bar 41.1").querySelector("rect")!);
    await user.click(screen.getByRole("button", { name: "wide" }));
    await waitFor(() => expect(socket.sent.some((c) => c.type === "timeline_draft")).toBe(true),
                  { timeout: 2000 });
    reply(socket, "timeline_draft", true,
          { errors: ["row 'scene' item 'x' has length 0"], warnings: [], problems: [] });
    expect(await screen.findByRole("button", { name: "1 error(s)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("offers back the working copy a closed tab left behind", async () => {
    const user = userEvent.setup();
    const kept = structuredClone(timelineDoc) as unknown as TimelineDoc;
    kept.rows.find((r) => r.id === "scene")!.items!.find((i) => i.id === "chorus1")!.variation = "tight";
    localStorage.setItem("klights.draft.synth-128",
                         JSON.stringify({ doc: kept, rev: TIMELINE_REV, at: Date.now() }));
    await open();
    const lanes = await screen.findByRole("region", { name: "lanes" });
    const offer = await screen.findByRole("alertdialog", { name: "unsaved changes" });
    // not overwritten while it is being offered
    expect(localStorage.getItem("klights.draft.synth-128")).toContain("tight");
    await user.click(within(offer).getByRole("button", { name: "Restore them" }));
    expect(within(lanes).getByText(/tight · color @primary/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(within(lanes).queryByText(/tight · color @primary/)).toBeNull();
  });

  it("will not restore a kept copy over a file saved since, but lets it be downloaded", async () => {
    const user = userEvent.setup();
    localStorage.setItem("klights.draft.synth-128", JSON.stringify(
      { doc: { ...timelineDoc, palette: "Hot" }, rev: "r:000000000000", at: Date.now() }));
    await open();
    const offer = await screen.findByRole("alertdialog", { name: "unsaved changes" });
    expect(within(offer).getByText(/has been saved since/)).toBeInTheDocument();
    expect(within(offer).queryByRole("button", { name: "Restore them" })).toBeNull();
    expect(within(offer).getByRole("link", { name: "Download them" }).getAttribute("href"))
      .toMatch(/^data:application\/json/);
    await user.click(within(offer).getByRole("button", { name: "Discard" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(localStorage.getItem("klights.draft.synth-128")).toBeNull();
  });

  it("undoes and redoes", async () => {
    const user = userEvent.setup();
    await open();
    const lanes = await screen.findByRole("region", { name: "lanes" });
    fireEvent.pointerDown(within(lanes).getByLabelText("fan-drop at bar 41.1").querySelector("rect")!);
    await user.click(screen.getByRole("button", { name: "tight" }));
    expect(within(lanes).getByText(/tight · color @primary/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(within(lanes).getByText(/wide · color @primary/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Redo" }));
    expect(within(lanes).getByText(/tight · color @primary/)).toBeInTheDocument();
  });

  it("drags a clip along the lane, snapped to the bar", async () => {
    await open();
    const lanes = await screen.findByRole("region", { name: "lanes" });
    const rect = within(lanes).getByLabelText("fan-drop at bar 41.1").querySelector("rect")!;
    fireEvent.pointerDown(rect, { clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(rect, { clientX: 100 + 6 * 9, pointerId: 1 });   // 9 beats at 6 px
    fireEvent.pointerUp(rect, { clientX: 100 + 6 * 9, pointerId: 1 });
    expect(within(lanes).getByLabelText("fan-drop at bar 43.1")).toBeInTheDocument();
  });

  it("places a routine from the shelf, records hits, and lists every item", async () => {
    const user = userEvent.setup();
    await open();
    const lanes = await screen.findByRole("region", { name: "lanes" });
    await user.click(screen.getByRole("button", { name: "Idle orbit" }));
    expect(within(lanes).getAllByLabelText("idle-orbit at bar 1.1").length).toBeGreaterThan(0);
    await user.click(screen.getByRole("button", { name: "Record" }));
    await user.click(screen.getByRole("button", { name: "Strobe" }));
    expect(within(lanes).getByLabelText("strobe at bar 1.1")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "List" }));
    const list = screen.getByRole("contentinfo", { name: "event list" });
    expect(within(list).getAllByRole("row").length).toBeGreaterThan(10);
    await user.click(within(list).getByRole("button", { name: "bo1 on a bar" }));
    expect(within(lanes).getByLabelText("blackout at bar 41.4")).toBeInTheDocument();
  });

  it("fills any lane from a click on its empty space, with what that lane can hold", async () => {
    const user = userEvent.setup();
    const socket = await open();
    const lanes = await screen.findByRole("region", { name: "lanes" });

    // The movement lane: the browser's click only reaches the scene lane.
    // Its menu has the routines and this rig's MOVEMENT looks -- no color
    // looks, no snapshots -- and, being long, a search box it starts in.
    const move = within(lanes).getByLabelText("lane move");
    fireEvent.click(move, { clientX: 6 * 34, clientY: 20 });         // inside bar 9
    let menu = screen.getByRole("menu", { name: "add to move" });
    expect(menu).toHaveTextContent("Add at bar 9.1");
    expect(within(menu).getByRole("menuitem", { name: /Idle orbit/ })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "Heads - Ball" })).toBeInTheDocument();
    expect(within(menu).queryByRole("menuitem", { name: "MH Red" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "opener" })).toBeNull();
    expect(within(menu).getByLabelText("search add to move")).toHaveFocus();
    await user.keyboard("idle{Enter}");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(within(move).getByLabelText("idle-orbit at bar 9.1")).toBeInTheDocument();
    const inspector = screen.getByRole("contentinfo", { name: "inspector" });
    expect(within(inspector).getByText(/routine on move/)).toBeInTheDocument();
    fireEvent.click(move, { clientX: 6 * 48, clientY: 20 });
    await user.keyboard("heads floor{Enter}");
    expect(within(move).getByLabelText("Heads - Floor at bar 13.1")).toBeInTheDocument();

    // A second scene lane is reachable too, and a scene lane takes this
    // rig's presets as snapshots.
    await user.selectOptions(within(lanes).getByLabelText("add lane"), "scene");
    const scene2 = within(lanes).getByLabelText("lane scene-2");
    expect(within(scene2).getByText(/Empty -- click to add a routine or look/)).toBeInTheDocument();
    fireEvent.click(scene2, { clientX: 6 * 4, clientY: 20 });
    menu = screen.getByRole("menu", { name: "add to scene-2" });
    await user.click(within(menu).getByRole("menuitem", { name: "opener" }));
    expect(within(scene2).getByLabelText("opener at bar 2.1")).toBeInTheDocument();

    // The palette lane: this track's palettes, and copies of the library's.
    const palette = within(lanes).getByLabelText("lane palette");
    fireEvent.click(palette, { clientX: 6 * 8, clientY: 20 });
    menu = screen.getByRole("menu", { name: "add to palette" });
    expect(within(menu).queryByRole("menuitem", { name: "Idle orbit" })).toBeNull();
    await user.click(within(menu).getByRole("menuitem", { name: "Cool" }));
    expect(within(palette).getByLabelText("Cool at bar 3.1")).toBeInTheDocument();

    // The hits lane: hits. Escape closes a menu with nothing added.
    const hits = within(lanes).getByLabelText("lane hits");
    fireEvent.click(hits, { clientX: 6 * 16, clientY: 20 });
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(hits, { clientX: 6 * 16, clientY: 20 });
    await user.click(within(screen.getByRole("menu", { name: "add to hits" }))
      .getByRole("menuitem", { name: /strobe/ }));
    expect(within(hits).getByLabelText("strobe at bar 5.1")).toBeInTheDocument();

    // A cue lane has a menu too, so a click meant only to let go of a
    // selection adds nothing: an OSC lane offers a cue, a visuals lane its scenes.
    await user.selectOptions(within(lanes).getByLabelText("add lane"), "osc");
    const osc = within(lanes).getByLabelText("lane osc");
    expect(within(osc).getByText(/Empty -- click to add a cue/)).toBeInTheDocument();
    fireEvent.click(osc, { clientX: 6 * 6, clientY: 20 });
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(within(osc).queryByRole("button")).toBeNull();
    fireEvent.click(osc, { clientX: 6 * 6, clientY: 20 });
    await user.click(within(screen.getByRole("menu", { name: "add to osc" }))
      .getByRole("menuitem", { name: "An OSC cue" }));
    expect(within(inspector).getByText(/item on osc/)).toBeInTheDocument();
    await user.selectOptions(within(lanes).getByLabelText("add lane"), "visuals");
    fireEvent.click(within(lanes).getByLabelText("lane visuals"), { clientX: 6 * 8, clientY: 20 });
    await user.click(within(screen.getByRole("menu", { name: "add to visuals" }))
      .getByRole("menuitem", { name: "tunnel" }));

    await user.click(screen.getByRole("button", { name: "Save" }));
    const save = reply(socket, "timeline_save", true, { rev: "r:eeeeeeeeeeee" }) as
      Command & { doc: TimelineDoc };
    const row = (id: string) => save.doc.rows.find((r) => r.id === id)!;
    expect(row("move").items).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "routine", routine: "idle-orbit", at: 32, len: 32 }),
      expect.objectContaining({ kind: "look", look: "Heads - Floor", at: 48 })]));
    expect(row("scene-2").items).toEqual([
      expect.objectContaining({ kind: "snapshot", preset: "opener", at: 4 })]);
    expect(row("palette").items).toContainEqual(
      expect.objectContaining({ kind: "palette", palette: "Cool", at: 8 }));
    expect(row("hits").items).toContainEqual(expect.objectContaining({ hit: "strobe", at: 16 }));
    expect(row("osc").items).toEqual([expect.objectContaining({ at: 4, len: 16 })]);
    expect(row("visuals").items).toEqual([expect.objectContaining(
      { at: 8, scene: "tunnel", params: { color: "@primary" } })]);
  });

  it("places this rig's looks and snapshots from the browser", async () => {
    const user = userEvent.setup();
    await open();
    const lanes = await screen.findByRole("region", { name: "lanes" });
    const browser = screen.getByRole("complementary", { name: "browser" });
    await user.click(within(browser).getByRole("tab", { name: "Looks" }));
    expect(within(browser).queryByRole("button", { name: "MH Red" })).toBeInTheDocument();
    await user.type(within(browser).getByLabelText("search looks"), "walls");
    await user.click(within(browser).getByRole("button", { name: "Heads - Walls" }));
    const scene = within(lanes).getByLabelText("lane scene");
    expect(within(scene).getByLabelText("Heads - Walls at bar 1.1")).toBeInTheDocument();
    await user.clear(within(browser).getByLabelText("search looks"));
    await user.click(within(browser).getByRole("button", { name: "peak" }));
    expect(within(scene).getByLabelText("peak at bar 1.1")).toBeInTheDocument();
    // a look retired for something better, or one step of a chase, is not offered
    expect(within(browser).queryByRole("button", { name: "Lazy Circle" })).toBeNull();
    expect(within(browser).queryByRole("button", { name: "Ball Spiral Step 1" })).toBeNull();
    expect(within(browser).getByRole("button", { name: "Ball Spiral" })).toBeInTheDocument();
  });

  it("says which fixtures a clip's roles play on, and binds them for that clip", async () => {
    const user = userEvent.setup();
    const socket = await open();
    const lanes = await screen.findByRole("region", { name: "lanes" });
    fireEvent.pointerDown(within(lanes).getByLabelText("fan-drop at bar 41.1").querySelector("rect")!);
    const inspector = screen.getByRole("contentinfo", { name: "inspector" });
    const roles = within(inspector).getByRole("group", { name: "chorus1 roles" });
    // the example binds the pinspots role; movers plays on its default tag
    expect(within(roles).getByLabelText("pins plays on")).toHaveValue("pinspots");
    expect(within(roles).getByLabelText("movers plays on")).toHaveValue("");
    expect(within(roles).getByText("4 fixtures")).toBeInTheDocument();
    expect(within(roles).getByText("2 fixtures")).toBeInTheDocument();
    // every tag, even one the engine folds into another as a filter
    const movers = within(roles).getByLabelText("movers plays on");
    expect(within(movers).getByRole("option", { name: "movers" })).toBeInTheDocument();
    expect(within(movers).getByRole("option", { name: "corner movers" })).toBeInTheDocument();
    await user.selectOptions(movers, "Moving Head #2");
    expect(within(roles).getByText("1 fixture")).toHaveAttribute("title", "Moving Head #2");
    expect(within(roles).getByRole("link", { name: "Edit tags" })).toHaveAttribute("href", "#setup");

    await user.click(screen.getByRole("button", { name: "Save" }));
    let save = reply(socket, "timeline_save", true, { rev: "r:ffffffffffff" }) as
      Command & { doc: TimelineDoc };
    const chorus = () => save.doc.rows.find((r) => r.id === "scene")!.items!
      .find((i) => i.id === "chorus1")!;
    expect(chorus().bind).toEqual({ pins: "pinspots", movers: "Moving Head #2" });

    // another routine's roles are its own: the bindings do not carry over
    await user.selectOptions(within(inspector).getByLabelText("routine"), "idle-orbit");
    await user.click(screen.getByRole("button", { name: "Save" }));
    save = reply(socket, "timeline_save", true, { rev: "r:gggggggggggg" }) as
      Command & { doc: TimelineDoc };
    expect(chorus().routine).toBe("idle-orbit");
    expect(chorus().bind).toBeUndefined();

    // a hit can target any tag, as a role can -- or one fixture
    fireEvent.pointerDown(within(lanes).getByLabelText("flash at bar 41.1").querySelector("path")!);
    const who = within(inspector).getByLabelText("hit role");
    expect(within(who).getByRole("option", { name: "movers" })).toBeInTheDocument();
    expect(within(who).getByRole("option", { name: "Pinspot #2" })).toBeInTheDocument();

    // a look clip can be held to some of its fixtures
    fireEvent.pointerDown(within(lanes).getByLabelText("Lazy Circle at bar 89.1").querySelector("rect")!);
    const only = within(inspector).getByRole("group", { name: "look plays on" });
    await user.click(within(only).getByRole("button", { name: "corner movers" }));
    expect(within(only).getByRole("button", { name: "corner movers" })).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "Save" }));
    save = reply(socket, "timeline_save", true, { rev: "r:hhhhhhhhhhhh" }) as
      Command & { doc: TimelineDoc };
    expect(save.doc.rows.find((r) => r.id === "move")!.items![0]!.groups).toEqual(["corner movers"]);
  });

  it("drafts the scene lane from a template set, phrase by phrase", async () => {
    const user = userEvent.setup();
    await open();
    const lanes = await screen.findByRole("region", { name: "lanes" });
    await user.click(screen.getByRole("button", { name: "Club" }));
    await waitFor(() =>
      expect(within(lanes).getByLabelText("verse-sweep at bar 17.1")).toBeInTheDocument());
    // Chorus -> fan-drop "wide", per the template
    expect(within(lanes).getAllByLabelText("fan-drop at bar 41.1").length).toBeGreaterThan(0);
  });

  it("adds automation lanes and points, and edits a point's value and curve", async () => {
    const user = userEvent.setup();
    const socket = await open();
    const lanes = await screen.findByRole("region", { name: "lanes" });
    await user.selectOptions(within(lanes).getByLabelText("add automation"), "spread");
    const spread = within(lanes).getByLabelText("automation spread");
    fireEvent.click(spread, { clientX: 6 * 32, clientY: 10 });
    const point = within(spread).getByLabelText(/point at bar 9.1/);
    // a new point is selected, and the inspector edits it
    const inspector = screen.getByRole("contentinfo", { name: "inspector" });
    expect(within(inspector).getByText(/automation point on spread/)).toBeInTheDocument();
    await user.click(within(inspector).getByRole("button", { name: "ease" }));
    fireEvent.change(within(inspector).getByLabelText("point value"), { target: { value: "-0.5" } });
    expect(within(spread).getByLabelText("point at bar 9.1: -0.5")).toBeInTheDocument();

    // dragged a bar later (6 px a beat), as one edit
    fireEvent.pointerDown(within(spread).getByLabelText(/point at bar 9.1/), { clientX: 192, clientY: 20, pointerId: 1 });
    fireEvent.pointerMove(spread, { clientX: 192 + 24, clientY: 20, pointerId: 1 });
    fireEvent.pointerUp(spread, { clientX: 192 + 24, clientY: 20, pointerId: 1 });
    expect(within(spread).getByLabelText("point at bar 10.1: -0.5")).toBeInTheDocument();
    expect(point).toBeTruthy();

    // Delete removes what is selected; Ctrl+Z brings it back
    fireEvent.keyDown(document.body, { key: "Delete" });
    expect(within(spread).queryByLabelText(/point at bar 10.1/)).toBeNull();
    fireEvent.keyDown(document.body, { key: "z", ctrlKey: true });
    expect(within(spread).getByLabelText("point at bar 10.1: -0.5")).toBeInTheDocument();

    // and the curve went into the document
    await waitFor(() => expect(socket.sent.some((c) => c.type === "timeline_draft")).toBe(true),
                  { timeout: 2000 });
    const draft = [...socket.sent].reverse().find((c) => c.type === "timeline_draft") as
      unknown as { doc: TimelineDoc };
    const row = draft.doc.rows.find((r) => r.target === "spread")!;
    expect(row.points).toContainEqual([36, -0.5, "ease"]);
  });

  it("offers a lane for each parameter of the routines on the track, naming them", async () => {
    const user = userEvent.setup();
    await open();
    const lanes = await screen.findByRole("region", { name: "lanes" });
    const menu = within(lanes).getByLabelText("add automation");
    await waitFor(() => expect(within(menu).getByRole("option", {
      name: "$color · fan-drop, idle-orbit" })).toBeInTheDocument());
    expect(within(menu).getByRole("option", { name: "$radius (deg) · idle-orbit" }))
      .toBeInTheDocument();
    await user.selectOptions(menu, "param.radius");
    const radius = within(lanes).getByLabelText("automation param.radius");
    expect(within(radius).getByLabelText("point at bar 1.1: 10")).toBeInTheDocument();
  });

  it("attaches automation to one lane: drawn under it, moved and removed with it", async () => {
    const user = userEvent.setup();
    const socket = await open();
    const lanes = await screen.findByRole("region", { name: "lanes" });
    const names = () => [...lanes.querySelectorAll(".d-lh-name")].map((e) => e.textContent ?? "");
    // a lane offers only what does something there: no master for a movement lane
    const onMove = within(lanes).getByLabelText("automate move");
    expect(within(onMove).queryByRole("option", { name: "master" })).toBeNull();
    expect(within(onMove).getByRole("option", { name: "size" })).toBeInTheDocument();
    expect(within(lanes).queryByLabelText("automate palette")).toBeNull();

    await user.selectOptions(within(lanes).getByLabelText("automate scene"), "master");
    const drives = within(lanes).getByLabelText("master-2 drives") as HTMLSelectElement;
    expect(drives.value).toBe("scene");
    expect(names()[names().indexOf("Scene · scene") + 1]).toMatch(/^↳ Master/);
    await waitFor(() => expect(socket.sent.some((c) => c.type === "timeline_draft")).toBe(true),
                  { timeout: 2000 });
    const draft = [...socket.sent].reverse().find((c) => c.type === "timeline_draft") as
      unknown as { doc: TimelineDoc };
    expect(draft.doc.rows.find((r) => r.id === "master-2")).toMatchObject(
      { type: "automation", target: "master", lane: "scene" });

    // the lane moves past its neighbour, and what is attached goes with it
    await user.click(within(lanes).getByLabelText("move scene up"));
    expect(names().slice(0, 3)).toEqual(["Scene · scene", "↳ Master 1.00", "Movement · move"]);
    // let go, it drives the whole track again, from where it was seen
    await user.selectOptions(within(lanes).getByLabelText("master-2 drives"), "");
    expect(names().slice(0, 2)).toEqual(["Scene · scene", "Master 1.00"]);
    await user.selectOptions(within(lanes).getByLabelText("master-2 drives"), "scene");
    // and removing the lane removes it
    await user.click(within(lanes).getByLabelText("remove lane scene"));
    expect(within(lanes).queryByLabelText("master-2 drives")).toBeNull();
  });

  it("drags the waveform taller, shows its bands, and remembers both", async () => {
    waveform = KICKS;
    const rects: { y: number; h: number; style: string }[] = [];
    const ctx = { fillStyle: "", clearRect() { rects.length = 0; },
                  fillRect(_x: number, y: number, _w: number, h: number) {
                    rects.push({ y, h, style: String(ctx.fillStyle) });
                  } };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    const user = userEvent.setup();
    await open();
    const lanes = await screen.findByRole("region", { name: "lanes" });
    const canvas = await within(lanes).findByLabelText("waveform") as HTMLCanvasElement;
    expect(canvas.height).toBe(WAVE_HEIGHT.start);
    // drawn about its middle, and no taller than the lane
    await waitFor(() => expect(rects.length).toBeGreaterThan(0));
    expect(Math.max(...rects.map((r) => r.y + r.h))).toBeLessThanOrEqual(WAVE_HEIGHT.start);

    // the bottom edge is a grip: dragged down 80 px, the lane is 80 px taller
    const grip = within(lanes).getByRole("separator", { name: "waveform height" });
    fireEvent.pointerDown(grip, { clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(grip, { clientY: 180, pointerId: 1 });
    expect(canvas.height).toBe(WAVE_HEIGHT.start + 80);
    fireEvent.pointerUp(grip, { clientY: 180, pointerId: 1 });
    expect(canvas.style.height).toBe(`${WAVE_HEIGHT.start + 80}px`);
    expect(grip).toHaveAttribute("aria-valuenow", String(WAVE_HEIGHT.start + 80));
    // and the waveform is drawn to the new height
    expect(Math.max(...rects.map((r) => r.y + r.h))).toBeGreaterThan(WAVE_HEIGHT.start);
    // never past its limits, by drag or by key
    fireEvent.pointerDown(grip, { clientY: 0, pointerId: 1 });
    fireEvent.pointerMove(grip, { clientY: 5000, pointerId: 1 });
    fireEvent.pointerUp(grip, { clientY: 5000, pointerId: 1 });
    expect(canvas.height).toBe(WAVE_HEIGHT.max);
    fireEvent.keyDown(grip, { key: "Home" });
    expect(canvas.height).toBe(WAVE_HEIGHT.min);
    fireEvent.keyDown(grip, { key: "ArrowDown" });
    fireEvent.keyDown(grip, { key: "ArrowDown", shiftKey: true });
    expect(canvas.height).toBe(WAVE_HEIGHT.min + 5 * WAVE_HEIGHT.step);

    // Bands: low, mid and high one above another, each in its own color
    await user.click(within(lanes).getByRole("button", { name: "Bands" }));
    expect(within(lanes).getByLabelText("waveform, by band")).toBe(canvas);
    const third = canvas.height / 3;
    const kicks = rects.filter((r) => r.style === "#3b82f6");
    const hats = rects.filter((r) => r.style === "#e8edf5");
    expect(kicks.length).toBeGreaterThan(0);
    expect(hats.length).toBeGreaterThan(0);
    expect(Math.min(...kicks.map((r) => r.y))).toBeGreaterThanOrEqual(2 * third);
    expect(Math.max(...hats.map((r) => r.y + r.h))).toBeLessThanOrEqual(third + 0.001);

    // both are this browser's, kept for the next track opened
    cleanup();
    await open();
    const again = await screen.findByLabelText("waveform, by band") as HTMLCanvasElement;
    expect(again.height).toBe(WAVE_HEIGHT.min + 5 * WAVE_HEIGHT.step);
    // a double click puts the height back
    fireEvent.doubleClick(screen.getByRole("separator", { name: "waveform height" }));
    expect(again.height).toBe(WAVE_HEIGHT.start);
  });

  it("has a lane follow a band of the track's audio, held to the lane's range", async () => {
    waveform = KICKS;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const user = userEvent.setup();
    const socket = await open();
    const lanes = await screen.findByRole("region", { name: "lanes" });
    await within(lanes).findByLabelText("waveform");
    // the lane's own button adds a band that fits, and opens it
    await user.click(within(lanes).getByRole("button", { name: "audio on size" }));
    const inspector = screen.getByRole("contentinfo", { name: "inspector" });
    expect(within(inspector).getByText(/follows the audio on size/)).toBeInTheDocument();
    const bands = within(inspector).getByRole("group", { name: "audio band" });
    expect(within(bands).getByRole("button", { name: "low" })).toHaveClass("on");
    // where it carries the lane to is drawn on the lane
    const size = within(lanes).getByLabelText("automation size");
    expect(within(size).getByLabelText("audio")).toBeInTheDocument();

    await user.click(within(bands).getByRole("button", { name: "high" }));
    fireEvent.change(within(inspector).getByLabelText("audio depth"), { target: { value: "2" } });
    // size rests at 1.8 at its highest: 1.8 + 2 is past its 3, said before the engine does
    expect(within(inspector).getByRole("alert")).toHaveTextContent(/reaches 3.8/);
    fireEvent.change(within(inspector).getByLabelText("audio depth"), { target: { value: "0.6" } });
    expect(within(inspector).queryByRole("alert")).toBeNull();
    fireEvent.change(within(inspector).getByLabelText("audio floor"), { target: { value: "0.2" } });
    fireEvent.change(within(inspector).getByLabelText("audio release"), { target: { value: "1" } });
    // a ceiling under the floor is not taken
    fireEvent.change(within(inspector).getByLabelText("audio ceiling"), { target: { value: "0.1" } });
    expect(within(inspector).getByLabelText("audio ceiling")).toHaveValue(1);

    await waitFor(() => {
      const draft = [...socket.sent].reverse().find((c) => c.type === "timeline_draft") as
        unknown as { doc: TimelineDoc } | undefined;
      expect(draft?.doc.rows.find((r) => r.id === "size")?.audio)
        .toEqual({ band: "high", depth: 0.6, release: 1, floor: 0.2 });
    }, { timeout: 2000 });

    // Delete stops it following; the points are as they were
    fireEvent.keyDown(document.body, { key: "Delete" });
    expect(screen.queryByText(/follows the audio on size/)).toBeNull();
    expect(within(size).queryByLabelText("audio")).toBeNull();
    // a color lane has no number for a band to move
    expect(within(lanes).queryByRole("button", { name: /^audio on param/ })).toBeNull();
  });

  it("says a track with no waveform has no audio to follow", async () => {
    await open();
    const lanes = await screen.findByRole("region", { name: "lanes" });
    const follow = within(lanes).getByRole("button", { name: "audio on size" });
    expect(follow).toBeDisabled();
    expect(follow).toHaveAttribute("title", expect.stringMatching(/no waveform to follow/));
  });

  it("answers the editing keys: Space plays, Ctrl+S saves, Escape lets go", async () => {
    const socket = await open();
    const lanes = await screen.findByRole("region", { name: "lanes" });
    fireEvent.keyDown(document.body, { key: " " });
    expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: " " });
    expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();

    fireEvent.pointerDown(within(lanes).getByLabelText("fan-drop at bar 41.1").querySelector("rect")!);
    expect(screen.getByRole("contentinfo", { name: "inspector" })).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("contentinfo", { name: "inspector" })).toBeNull();

    fireEvent.pointerDown(within(lanes).getByLabelText("fan-drop at bar 41.1").querySelector("rect")!);
    fireEvent.keyDown(document.body, { key: "Backspace" });
    expect(within(lanes).queryByLabelText("fan-drop at bar 41.1")).toBeNull();
    fireEvent.keyDown(document.body, { key: "s", metaKey: true });
    const save = reply(socket, "timeline_save", true, { rev: "r:k" }) as unknown as
      { doc: TimelineDoc; base_rev: string };
    expect(save.doc.rows.find((r) => r.id === "scene")!.items!.some((i) => i.id === "chorus1"))
      .toBe(false);
  });

  it("plays on Space wherever the focus is, short of a text field", async () => {
    const user = userEvent.setup();
    await open();
    const lanes = await screen.findByRole("region", { name: "lanes" });
    const playing = () => screen.queryByRole("button", { name: "Pause" }) != null;

    // The button just clicked is not pressed again: the lane keeps its mode.
    await user.click(screen.getAllByRole("button", { name: "fills gaps" })[0]!);
    const flipped = screen.getAllByRole("button", { name: "owns track" })[0]!;
    const owning = screen.getAllByRole("button", { name: "owns track" }).length;
    expect(flipped).toHaveFocus();
    await user.keyboard(" ");
    expect(playing()).toBe(true);
    expect(screen.getAllByRole("button", { name: "owns track" }).length).toBe(owning);
    // ...nor as the key comes back up, where Firefox presses it regardless.
    expect(fireEvent.keyUp(flipped, { key: " " })).toBe(false);

    // A menu the same, and the page's own link.
    screen.getByLabelText("zoom").focus();
    await user.keyboard(" ");
    expect(playing()).toBe(false);
    screen.getByTitle("Back to Studio's library").focus();
    await user.keyboard(" ");
    expect(playing()).toBe(true);

    // A phrase is picked with Enter; Space on it is still the transport's.
    const chorus = within(lanes).getByRole("button", { name: "select Chorus, bars 41 to 56" });
    fireEvent.keyDown(chorus, { key: " " });
    expect(playing()).toBe(false);
    expect(screen.queryByRole("toolbar", { name: "section" })).toBeNull();
    fireEvent.keyDown(chorus, { key: "Enter" });
    expect(screen.getByRole("toolbar", { name: "section" })).toHaveTextContent("Chorus");

    // Held down, it is one press.
    fireEvent.keyDown(document.body, { key: " " });
    fireEvent.keyDown(document.body, { key: " ", repeat: true });
    expect(playing()).toBe(true);

    // In a field that takes text it is a space, and the field's.
    const address = within(lanes).getByLabelText("vj-opacity address");
    await user.click(address);
    await user.keyboard(" ");
    expect(playing()).toBe(true);
    expect(address).toHaveValue("/composition/layers/1/video/opacity ");
    expect(fireEvent.keyUp(address, { key: " " })).toBe(true);
    // ...and with Ctrl or Alt it is the browser's or the system's.
    fireEvent.keyDown(document.body, { key: " ", ctrlKey: true });
    fireEvent.keyDown(document.body, { key: " ", altKey: true });
    expect(playing()).toBe(true);
  });

  it("flips a lane between filling gaps and owning the track", async () => {
    const user = userEvent.setup();
    await open();
    await screen.findByRole("region", { name: "lanes" });
    const toggles = screen.getAllByRole("button", { name: "fills gaps" });
    await user.click(toggles[0]!);
    expect(screen.getAllByRole("button", { name: "owns track" }).length).toBe(2);
  });
});

describe("routine editor", () => {
  type Saved = { doc: RoutineDoc; base_rev: string };

  it("goes back to the track it was opened from", async () => {
    const user = userEvent.setup();
    await open();
    const lanes = await screen.findByRole("region", { name: "lanes" });
    fireEvent.pointerDown(within(lanes).getByLabelText("fan-drop at bar 41.1").querySelector("rect")!);
    await user.click(screen.getByRole("link", { name: /Open routine/ }));
    await screen.findByLabelText("fan_sweep at bar 1.1");
    expect(screen.getByTitle("Back to synth-128")).toHaveAttribute("href", "#studio/track/synth-128");
  });

  it("is reached from Studio's routines, and lays a routine out as lanes on roles", async () => {
    const user = userEvent.setup();
    await open("#studio/routines");
    await user.click(await screen.findByRole("link", { name: /Fan sweep \(drop\)/ }));
    const lanes = await screen.findByRole("region", { name: "lanes" });
    expect(within(lanes).getByLabelText("fan_sweep at bar 1.1")).toBeInTheDocument();
    expect(within(lanes).getByLabelText("chase at bar 1.1")).toBeInTheDocument();
    expect(within(lanes).getByLabelText("chase at bar 5.1")).toBeInTheDocument();
    expect(within(lanes).getByLabelText("strobe at bar 8.1")).toBeInTheDocument();
    // a routine's lane plays on a role; there is no gap mode in a routine
    expect(within(lanes).getByLabelText("p role")).toHaveValue("pins");
    expect(screen.queryByRole("button", { name: "fills gaps" })).toBeNull();
    expect(screen.getByLabelText("position")).toHaveTextContent("bar 1.1 of 8");
  });

  it("plays its loop on Space from a focused button, but not from the tempo box", async () => {
    const user = userEvent.setup();
    await open("#studio/routine/fan-drop");
    const lanes = await screen.findByRole("region", { name: "lanes" });
    // On a block's button Space plays, and adds no block.
    screen.getByRole("button", { name: "pulse" }).focus();
    await user.keyboard(" ");
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();
    expect(within(lanes).queryByLabelText("pulse at bar 1.1")).toBeNull();
    await user.keyboard(" ");
    expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();
    // A number is typed, so its box keeps the key.
    screen.getByLabelText("tempo").focus();
    await user.keyboard(" ");
    expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();
  });

  it("edits a block's arguments -- a value or a parameter -- and saves with the rev", async () => {
    const user = userEvent.setup();
    const socket = await open("#studio/routine/fan-drop");
    const lanes = await screen.findByRole("region", { name: "lanes" });
    const fan = within(lanes).getByLabelText("fan_sweep at bar 1.1").querySelector("rect")!;
    fireEvent.pointerDown(fan, { clientX: 10, pointerId: 1 });
    fireEvent.pointerUp(fan, { clientX: 10, pointerId: 1 });
    const inspector = screen.getByRole("contentinfo", { name: "inspector" });
    expect(within(inspector).getByLabelText("width from")).toHaveValue("$width");
    await user.selectOptions(within(inspector).getByLabelText("width from"), "");
    fireEvent.change(within(inspector).getByLabelText("width"), { target: { value: "25" } });
    await user.selectOptions(within(inspector).getByLabelText("sweep from"), "$width");
    await waitFor(() => expect(socket.sent.some((c) => c.type === "routine_draft")).toBe(true),
                  { timeout: 2000 });
    reply(socket, "routine_draft", true, { errors: [], warnings: [], problems: [] });
    expect(await screen.findByRole("button", { name: "valid" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save" }));
    const saved = reply(socket, "routine_save", true, { rev: "r:cccccccccccc" }) as unknown as Saved;
    expect(saved.base_rev).toBe(ROUTINE_REV);
    expect(saved.doc.rows[0]!.items![0]!.args).toEqual(
      { width: 25, bars: 4, spread: 0.5, rate: "$rate", sweep: "$width" });
    expect(await screen.findByRole("button", { name: "Saved" })).toBeInTheDocument();
  });

  it("adds blocks, roles, parameters and variations", async () => {
    const user = userEvent.setup();
    const socket = await open("#studio/routine/fan-drop");
    const lanes = await screen.findByRole("region", { name: "lanes" });
    await user.click(screen.getByRole("button", { name: "pulse" }));
    // on the routine's level lane, at the playhead, to the routine's end
    expect(within(lanes).getByLabelText("pulse at bar 1.1")).toBeInTheDocument();
    const inspector = screen.getByRole("contentinfo", { name: "inspector" });
    expect(within(inspector).getByLabelText("block")).toHaveValue("pulse");

    await user.type(screen.getByLabelText("+ role name"), "wash");
    await user.click(screen.getByRole("button", { name: "+ role" }));
    expect(screen.getByLabelText("wash tag")).toHaveValue("wash");
    expect(screen.getByRole("button", { name: "remove role movers" })).toBeDisabled();

    await user.type(screen.getByLabelText("+ parameter name"), "depth");
    await user.click(screen.getByRole("button", { name: "+ parameter" }));
    await user.selectOptions(within(inspector).getByLabelText("depth from"), "$depth");

    await user.type(screen.getByLabelText("+ variation name"), "soft");
    await user.click(screen.getByRole("button", { name: "+ variation" }));
    await user.click(screen.getByLabelText("soft sets depth"));
    fireEvent.change(screen.getByLabelText("soft depth"), { target: { value: "0.4" } });

    await user.click(screen.getByRole("button", { name: "Save" }));
    const { doc } = reply(socket, "routine_save", true, { rev: "r:d" }) as unknown as Saved;
    expect(doc.roles.wash).toEqual({ default: "wash" });
    expect(doc.params!.depth!.type).toBe("number");
    expect(doc.variations!.soft).toEqual({ depth: 0.4 });
    const level = doc.rows.find((r) => r.id === "p")!;
    expect(level.items!.find((i) => i.block === "pulse"))
      .toMatchObject({ at: 0, len: 32, args: { depth: "$depth" } });
  });

  it("fills a lane from a click on its empty space, with what that lane can hold", async () => {
    const user = userEvent.setup();
    const socket = await open("#studio/routine/fan-drop");
    const lanes = await screen.findByRole("region", { name: "lanes" });
    // a second color lane, for the pinspots: the shelf only reaches the first
    await user.selectOptions(within(lanes).getByLabelText("add lane"), "color");
    await user.selectOptions(within(lanes).getByLabelText("color role"), "pins");
    const lane = within(lanes).getByLabelText("lane color");
    expect(within(lane).getByText(/Empty -- click to add a block/)).toBeInTheDocument();

    fireEvent.click(lane, { clientX: 8 * 16, clientY: 20 });          // bar 3
    let menu = screen.getByRole("menu", { name: "add to color" });
    expect(menu).toHaveTextContent("Add at bar 3.1, for pins");
    // the color blocks, and the rig's own; no movement or level blocks
    expect(within(menu).getByRole("menuitem", { name: "solid" })).toHaveFocus();
    expect(within(menu).getByRole("menuitem", { name: /look/ })).toBeInTheDocument();
    expect(within(menu).queryByRole("menuitem", { name: "orbit" })).toBeNull();
    await user.click(within(menu).getByRole("menuitem", { name: "duo" }));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(within(lane).getByLabelText("duo at bar 3.1")).toBeInTheDocument();
    // selected, so its arguments are open below
    const inspector = screen.getByRole("contentinfo", { name: "inspector" });
    expect(within(inspector).getByLabelText("block")).toHaveValue("duo");
    expect(within(inspector).getByText(/on color, for pins/)).toBeInTheDocument();

    // a click past the middle of a beat still lands in that beat, and the
    // block runs up to the next one on the lane rather than over it
    fireEvent.click(lane, { clientX: 2.7 * 16, clientY: 20 });
    await user.click(within(screen.getByRole("menu", { name: "add to color" }))
      .getByRole("menuitem", { name: "solid" }));
    expect(within(lane).getByLabelText("solid at bar 1.3")).toBeInTheDocument();

    // a hits lane offers hits; Escape closes the menu with nothing added
    const hits = within(lanes).getByLabelText("lane h");
    fireEvent.click(hits, { clientX: 4 * 16, clientY: 20 });
    menu = screen.getByRole("menu", { name: "add to h" });
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(hits, { clientX: 4 * 16, clientY: 20 });
    menu = screen.getByRole("menu", { name: "add to h" });
    expect(within(menu).queryByRole("menuitem", { name: "duo" })).toBeNull();
    await user.click(within(menu).getByRole("menuitem", { name: /flash/ }));
    expect(within(hits).getByLabelText("flash at bar 2.1")).toBeInTheDocument();

    // and from the keyboard: Enter on a lane offers it at the playhead
    lane.focus();
    fireEvent.keyDown(lane, { key: "Enter" });
    expect(screen.getByRole("menu", { name: "add to color" })).toHaveTextContent("Add at bar 1.1");

    await user.click(screen.getByRole("button", { name: "Save" }));
    const { doc } = reply(socket, "routine_save", true, { rev: "r:h" }) as unknown as Saved;
    expect(doc.rows.find((r) => r.id === "color")).toMatchObject({
      type: "clips", target: "color", role: "pins",
      items: [{ block: "duo", at: 8, len: 24 }, { block: "solid", at: 2, len: 6 }] });
    expect(doc.rows.find((r) => r.id === "h")!.items!.find((i) => i.hit === "flash"))
      .toMatchObject({ at: 4, len: 2, envelope: "decay" });
  });

  it("says how many fixtures each role reaches on this rig", async () => {
    const user = userEvent.setup();
    await open("#studio/routine/fan-drop");
    await screen.findByRole("region", { name: "lanes" });
    const side = screen.getByRole("complementary", { name: "side panel" });
    expect(side).toHaveTextContent(/movers\s*4 fixtures/);
    expect(side).toHaveTextContent(/pins\s*2 fixtures/);
    await user.type(screen.getByLabelText("+ role name"), "pars");
    await user.click(screen.getByRole("button", { name: "+ role" }));
    expect(side).toHaveTextContent(/pars\s*no fixtures on this rig/);
    // one fixture, by name, is a role's tag too
    fireEvent.change(screen.getByLabelText("pars tag"), { target: { value: "Pinspot #2" } });
    expect(within(side).getByText("1 fixture")).toHaveAttribute("title", "Pinspot #2");
    expect(within(side).getByRole("link", { name: "Edit tags" })).toHaveAttribute("href", "#setup");
  });

  it("automates its own parameters on lanes, held to their declared range", async () => {
    const user = userEvent.setup();
    const socket = await open("#designer/routine/fan-drop");
    const lanes = await screen.findByRole("region", { name: "lanes" });
    const menu = within(lanes).getByLabelText("add automation");
    // each open parameter, by name and unit -- and a look would not be here
    expect(within(menu).getByRole("option", { name: "$width (deg)" })).toBeInTheDocument();
    expect(within(menu).getByRole("option", { name: "$rate" })).toBeInTheDocument();
    await user.selectOptions(menu, "param.width");
    expect(within(menu).queryByRole("option", { name: "$width (deg)" })).toBeNull();

    // the lane starts at the default, so adding it changes nothing
    const width = within(lanes).getByLabelText("automation param.width");
    expect(within(width).getByLabelText("point at bar 1.1: 40")).toBeInTheDocument();
    expect(within(lanes).getByText("$width (deg)")).toBeInTheDocument();
    fireEvent.click(width, { clientX: 16 * 16, clientY: 3 });   // bar 5, the top
    expect(within(width).getByLabelText("point at bar 5.1: 120")).toBeInTheDocument();
    const inspector = screen.getByRole("contentinfo", { name: "inspector" });
    expect(within(inspector).getByText(/0 to 120 deg/)).toBeInTheDocument();
    // past the declared max is refused here, as the engine would refuse it
    fireEvent.change(within(inspector).getByLabelText("point value"), { target: { value: "500" } });
    expect(within(width).getByLabelText("point at bar 5.1: 120")).toBeInTheDocument();
    fireEvent.change(within(inspector).getByLabelText("point value"), { target: { value: "90" } });

    // a color parameter's lane takes colors, picked in the inspector
    await user.selectOptions(menu, "param.color");
    const color = within(lanes).getByLabelText("automation param.color");
    fireEvent.click(color, { clientX: 8 * 16, clientY: 20 });
    expect(within(color).getByLabelText("point at bar 3.1: @primary")).toBeInTheDocument();
    await user.click(within(screen.getByRole("group", { name: "point color" }))
      .getByRole("button", { name: "accent" }));
    expect(within(color).getByLabelText("point at bar 3.1: @accent")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Save" }));
    const { doc } = reply(socket, "routine_save", true, { rev: "r:f" }) as unknown as Saved;
    expect(doc.rows.find((r) => r.target === "param.width"))
      .toMatchObject({ type: "automation", points: [[0, 40], [16, 90]] });
    expect(doc.rows.find((r) => r.target === "param.color"))
      .toMatchObject({ points: [[0, "@primary"], [8, "@accent"]] });
  });

  it("moves one block's argument on its own lane, and puts a wave on any lane", async () => {
    const user = userEvent.setup();
    const socket = await open("#designer/routine/fan-drop");
    const lanes = await screen.findByRole("region", { name: "lanes" });
    const menu = within(lanes).getByLabelText("add automation");
    expect(within(menu).getByRole("option", { name: "fan.spread" })).toBeInTheDocument();
    expect(within(menu).queryByRole("option", { name: /fan\.width/ })).toBeNull();
    await user.selectOptions(menu, "arg.fan.spread");
    const spread = within(lanes).getByLabelText("automation arg.fan.spread");
    expect(within(spread).getByLabelText("point at bar 1.1: 0.5")).toBeInTheDocument();

    // a routine plays on any track, so its lanes are not offered one's audio
    expect(within(lanes).queryByRole("button", { name: /^audio on/ })).toBeNull();
    // a wave on it: the lane's ∿ adds one in range and opens it
    await user.click(within(lanes).getByRole("button", { name: /^wave on arg[.-]fan[.-]spread/ }));
    const inspector = screen.getByRole("contentinfo", { name: "inspector" });
    expect(within(inspector).getByText(/wave on arg[.-]fan[.-]spread/)).toBeInTheDocument();
    await user.click(within(screen.getByRole("group", { name: "wave shape" }))
      .getByRole("button", { name: "triangle" }));
    fireEvent.change(within(inspector).getByLabelText("wave bars"), { target: { value: "2" } });
    fireEvent.change(within(inspector).getByLabelText("wave depth"), { target: { value: "0.8" } });
    // 0.5 + 0.8 is past spread's 1: said here, before the engine refuses it
    expect(within(inspector).getByRole("alert")).toHaveTextContent(/reaches 1.3/);
    fireEvent.change(within(inspector).getByLabelText("wave depth"), { target: { value: "-0.5" } });
    expect(within(inspector).queryByRole("alert")).toBeNull();

    // and on a macro lane, then taken off again with Delete
    await user.selectOptions(menu, "size");
    await user.click(within(lanes).getByRole("button", { name: /^wave on size/ }));
    fireEvent.keyDown(document.body, { key: "Delete" });
    expect(screen.queryByText(/wave on size/)).toBeNull();

    await user.click(screen.getByRole("button", { name: "Save" }));
    const { doc } = reply(socket, "routine_save", true, { rev: "r:g" }) as unknown as Saved;
    expect(doc.rows.find((r) => r.target === "arg.fan.spread")).toMatchObject({
      points: [[0, 0.5]], wave: { shape: "triangle", bars: 2, depth: -0.5 } });
    expect(doc.rows.find((r) => r.target === "size")!.wave).toBeUndefined();
  });

  it("starts a new routine and saves it as a new file", async () => {
    const user = userEvent.setup();
    const socket = await open("#studio/routines");
    await user.click(await screen.findByRole("button", { name: "New routine…" }));
    const dialog = screen.getByRole("dialog", { name: "New routine" });
    const name = within(dialog).getByLabelText("name");
    const id = within(dialog).getByLabelText("id");
    await user.clear(name);
    await user.type(name, "My Sweep");
    expect(id).toHaveValue("my-sweep");                 // from the name, until it is typed
    await user.clear(id);
    await user.type(id, "fan-drop");
    expect(within(dialog).getByText("already there")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Open it" })).toBeDisabled();
    await user.clear(id);
    await user.type(id, "Bad Name");
    expect(within(dialog).getByRole("button", { name: "Open it" })).toBeDisabled();
    await user.clear(id);
    await user.type(id, "my-sweep");
    await user.click(within(dialog).getByRole("button", { name: "Open it" }));
    expect(location.hash).toBe("#studio/routine/my-sweep");
    const lanes = await screen.findByRole("region", { name: "lanes" });
    expect(screen.getByText("new")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "solid" }));
    expect(within(lanes).getByLabelText("solid at bar 1.1")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save" }));
    const saved = reply(socket, "routine_save", true, { rev: "r:e" }) as unknown as Saved;
    expect(saved.base_rev).toBe("");
    expect(saved.doc).toMatchObject({ kind: "klights.routine", id: "my-sweep", name: "My Sweep",
                                      bars: 4 });
    expect(saved.doc.rows[0]).toMatchObject({ type: "clips", target: "color", role: "movers" });
    expect(saved.doc.rows[0]!.items![0]!.args).toEqual({ color: "@primary" });
  });

  it("gives a routine an OSC lane, so wherever it plays it can cue a VJ app", async () => {
    const user = userEvent.setup();
    await open("#designer/routine/fan-drop");
    await screen.findByRole("region", { name: "lanes" });
    await user.selectOptions(screen.getByLabelText("add lane"), "osc");
    await user.click(await screen.findByRole("button", { name: "add a cue to osc" }));
    const inspector = screen.getByRole("contentinfo", { name: "inspector" });
    expect(within(inspector).getByText(/osc cue on osc/)).toBeInTheDocument();
    expect(within(inspector).getByLabelText("on address"))
      .toHaveValue("/composition/layers/1/clips/1/connect");
    await user.click(within(inspector).getByRole("button", { name: "+ while message" }));
    expect(within(inspector).getByLabelText("while address")).toHaveValue("/");
  });

  it("shows what the engine says will not work on this rig", async () => {
    const user = userEvent.setup();
    const socket = await open("#studio/routine/fan-drop");
    await screen.findByRole("region", { name: "lanes" });
    await user.clear(screen.getByLabelText("routine name"));
    await waitFor(() => expect(socket.sent.some((c) => c.type === "routine_draft")).toBe(true),
                  { timeout: 2000 });
    reply(socket, "routine_draft", true, { errors: [], warnings: [], problems: [
      "routine 'fan-drop': role 'movers' ('movers') has no fixtures on this rig"] });
    await user.click(await screen.findByRole("button", { name: "1 note(s)" }));
    expect(screen.getByRole("dialog", { name: "draft check" }))
      .toHaveTextContent(/no fixtures on this rig/);
  });
});

describe("designer guide", () => {
  it("offers its guide once, and opens it beside the lanes rather than over them", async () => {
    const user = userEvent.setup();
    await open();
    const lanes = await screen.findByRole("region", { name: "lanes" });
    await user.click(screen.getByRole("button", { name: "Open the guide" }));
    const guide = screen.getByRole("complementary", { name: "guide" });
    expect(within(guide).getByText("Design a track's show")).toBeInTheDocument();
    // Learned by doing: the timeline is still there to do it on.
    expect(lanes).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open the guide" })).toBeNull();
    expect(localStorage.getItem("klights.guide.designer")).toBe("1");

    await user.click(within(guide).getByRole("button", { name: "Routine" }));
    expect(within(guide).getByText("Build a routine")).toBeInTheDocument();
    await user.click(within(guide).getByRole("button", { name: "close the guide" }));
    expect(screen.queryByRole("complementary", { name: "guide" })).toBeNull();
  });

  it("opens to the routine guide from the routine editor", async () => {
    const user = userEvent.setup();
    await open("#studio/routine/fan-drop");
    await screen.findByRole("region", { name: "lanes" });
    await user.click(screen.getByRole("button", { name: "Guide" }));
    expect(within(screen.getByRole("complementary", { name: "guide" }))
      .getByText("Build a routine")).toBeInTheDocument();
  });

  it("answers ? from the keyboard, but not while something is being typed", async () => {
    await open();
    await screen.findByRole("region", { name: "lanes" });
    fireEvent.keyDown(document.body, { key: "?" });
    expect(screen.getByRole("complementary", { name: "guide" })).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("complementary", { name: "guide" })).toBeNull();

    const zoom = screen.getByRole("combobox", { name: "zoom" });
    fireEvent.keyDown(zoom, { key: "?" });
    expect(screen.queryByRole("complementary", { name: "guide" })).toBeNull();
  });

  it("explains who drives each lane, where the answer is not obvious", async () => {
    const user = userEvent.setup();
    await open();
    await screen.findByRole("region", { name: "lanes" });
    await user.click(screen.getByRole("button", { name: "Help: At the playhead" }));
    expect(screen.getByText(/Higher lanes win/)).toBeInTheDocument();
  });
});

type TSaved = { doc: TimelineDoc; base_rev: string };

describe("a Studio page older than the engine", () => {
  // As the console: a page open across an update says so on every Studio page.
  it("asks to be reloaded, in the library and in the editors", async () => {
    const entry = document.createElement("script");
    entry.setAttribute("src", "./assets/index-OLDHASH1.js");
    document.head.append(entry);
    try {
      for (const hash of ["#studio", "#studio/track/synth-128", "#studio/routine/fan-drop"]) {
        const socket = await open(hash);
        expect(screen.queryByRole("alert")).toBeNull();
        act(() => socket.onmessage?.({ data: JSON.stringify(
          { type: "welcome", id: "c1", tier: "configure", bundle: "assets/index-NEWHASH2.js" }) }));
        const banner = await screen.findByRole("alert");
        expect(banner).toHaveTextContent(/engine has been updated since this page was opened/);
        expect(within(banner).getByRole("button", { name: "Reload" })).toBeInTheDocument();
        cleanup();
      }
    } finally {
      entry.remove();
    }
  });
});

describe("studio routes", () => {
  it("rewrites the old designer's addresses to Studio's", async () => {
    await open("#designer");
    expect(location.hash).toBe("#studio");
    expect(await screen.findByRole("region", { name: "tracks" })).toBeInTheDocument();
  });

  it("takes an old link to a track or a routine to the same place", async () => {
    await open("#designer/synth-128");
    expect(location.hash).toBe("#studio/track/synth-128");
    expect(await screen.findByRole("region", { name: "lanes" })).toBeInTheDocument();
    cleanup();
    await open("#designer/routine/fan-drop");
    expect(location.hash).toBe("#studio/routine/fan-drop");
  });
});

describe("studio library", () => {
  it("lists the show folder's tracks with what lights each on the night", async () => {
    const socket = await open("#studio");
    const tracks = await screen.findByRole("region", { name: "tracks" });
    const row = (await within(tracks).findByText("synthetic 128")).closest("tr")!;
    expect(within(row).getByText("Timeline")).toBeInTheDocument();
    const second = within(tracks).getByText("Night Drive").closest("tr")!;
    // No timeline: the template set that is on plays it -- show.json's, until
    // the engine says which (F22b).
    expect(within(second).getByText("Template: Club")).toBeInTheDocument();
    // No CDJ signature is something to fix before the night.
    expect(within(second).getByRole("img", { name: /No CDJ signature/ })).toBeInTheDocument();
    expect(within(tracks).getByText(/2 in the show folder\. 1 has a timeline; the Club template set plays the other 1/))
      .toBeInTheDocument();
    // The operator turns the set off: then nothing but the operator's show is left.
    act(() => socket.push(stateWith((st) => {
      st.program = { armed: true, engaged: false, mode: "fallback", reason: "no track", beat: null,
                     bar: null, lanes: {}, grabbed: [], policy: "idle", problems: 0,
                     first_problem: null, latency_ms: {}, set: null };
    })));
    expect(within(second).getByText("Operator's show")).toBeInTheDocument();
    expect(within(tracks).getByText(/with no template set on, the operator's show runs/)).toBeInTheDocument();
  });

  it("filters by what a track needs, and by name", async () => {
    const user = userEvent.setup();
    await open("#studio");
    const tracks = await screen.findByRole("region", { name: "tracks" });
    await within(tracks).findByText("synthetic 128");
    await user.click(within(tracks).getByRole("button", { name: /No timeline/ }));
    expect(within(tracks).queryByText("synthetic 128")).toBeNull();
    expect(within(tracks).getByText("Night Drive")).toBeInTheDocument();
    await user.click(within(tracks).getByRole("button", { name: /^All/ }));
    await user.type(within(tracks).getByLabelText("filter tracks"), "kolsch");
    expect(within(tracks).queryByText("synthetic 128")).toBeNull();
    expect(within(tracks).getByText("Night Drive")).toBeInTheDocument();
  });

  it("shows the selected track's details, and opens its timeline", async () => {
    const user = userEvent.setup();
    await open("#studio");
    const tracks = await screen.findByRole("region", { name: "tracks" });
    await user.click(await within(tracks).findByRole("button", { name: /Night Drive/ }));
    const details = screen.getByRole("complementary", { name: "details" });
    expect(within(details).getByRole("heading", { name: "Night Drive" })).toBeInTheDocument();
    expect(within(details).getByText(/the Club template set lights it, a routine per phrase/))
      .toBeInTheDocument();
    expect(within(details).getByRole("link", { name: "Make a timeline" }))
      .toHaveAttribute("href", "#studio/track/kolsch-night-drive");
    // The engine is asked whether it can find the audio; the mock has none.
    const checks = within(details).getByRole("list", { name: "checks" });
    expect(await within(checks).findByText(/No audio file on this machine/)).toBeInTheDocument();
    // Each problem once, with why it matters; what is fine, on one line.
    expect(within(checks).getByText("No CDJ signature")).toHaveTextContent(/matched by title and artist/);
    expect(within(checks).getAllByText(/No CDJ signature/)).toHaveLength(1);
    expect(within(checks).getByText(/^Beat grid · Phrases/)).toBeInTheDocument();
  });

  it("folds its side panels away, and remembers that", async () => {
    const user = userEvent.setup();
    await open("#studio");
    await screen.findByRole("region", { name: "tracks" });
    expect(screen.getByRole("navigation", { name: "Studio" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Hide the sidebar" }));
    expect(screen.queryByRole("navigation", { name: "Studio" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Hide the details" }));
    expect(screen.queryByRole("complementary", { name: "details" })).toBeNull();
    expect(JSON.parse(localStorage.getItem("klights.studio.panels")!))
      .toMatchObject({ nav: false, side: false });
    cleanup();
    await open("#studio");
    await screen.findByRole("region", { name: "tracks" });
    expect(screen.queryByRole("navigation", { name: "Studio" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show the sidebar" }));
    expect(screen.getByRole("navigation", { name: "Studio" })).toBeInTheDocument();
  });

  it("folds a section of an editor's side panel, and keeps it folded", async () => {
    const user = userEvent.setup();
    await open("#studio/routine/fan-drop");
    await screen.findByRole("region", { name: "lanes" });
    const side = screen.getByRole("complementary", { name: "side panel" });
    const toggle = within(side).getByRole("button", { name: /^Variations/ });
    expect(toggle).toHaveTextContent("2");                     // wide, tight
    expect(within(side).getByLabelText("wide sets width")).toBeInTheDocument();
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(within(side).queryByLabelText("wide sets width")).toBeNull();
    // What it does is behind its "?", not always on screen.
    expect(side).not.toHaveTextContent(/Named sets of parameter values/);
    await user.click(within(side).getByRole("button", { name: "Help: Variations" }));
    expect(side).toHaveTextContent(/Named sets of parameter values/);
    cleanup();
    await open("#studio/routine/fan-drop");
    await screen.findByRole("region", { name: "lanes" });
    expect(screen.getByRole("button", { name: /^Variations/, expanded: false })).toBeInTheDocument();
    expect(screen.queryByLabelText("wide sets width")).toBeNull();
  });

  it("opens the editors even when what was folded is stored as something else", async () => {
    localStorage.setItem("klights.studio.folded", "null");
    await open("#studio/routine/fan-drop");
    await screen.findByRole("region", { name: "lanes" });
    expect(screen.getByRole("button", { name: /^Variations/, expanded: true })).toBeInTheDocument();
  });

  it("still says Record is armed, and disarms, with its section folded", async () => {
    const user = userEvent.setup();
    await open();
    await screen.findByRole("region", { name: "lanes" });
    const side = screen.getByRole("complementary", { name: "side panel" });
    await user.click(within(side).getByRole("button", { name: "Record" }));
    await user.click(within(side).getByRole("button", { name: /^Record pads/ }));
    expect(within(side).queryByRole("button", { name: "Flash" })).toBeNull();
    await user.click(within(side).getByRole("button", { name: "● Recording" }));
    expect(within(side).getByRole("button", { name: "Record" })).toBeInTheDocument();
  });

  it("folds the timeline's side panel away, so the lanes take the width", async () => {
    const user = userEvent.setup();
    await open();
    await screen.findByRole("region", { name: "lanes" });
    expect(screen.getByRole("complementary", { name: "side panel" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Hide the side panel" }));
    expect(screen.queryByRole("complementary", { name: "side panel" })).toBeNull();
    expect((document.querySelector(".d-body") as HTMLElement).style.gridTemplateColumns)
      .not.toContain("320px");
  });

  it("drafts a track from a set when its timeline opens, as an undoable unsaved edit", async () => {
    const user = userEvent.setup();
    await open("#studio");
    const tracks = await screen.findByRole("region", { name: "tracks" });
    await user.click(await within(tracks).findByRole("button", { name: /synthetic 128/ }));
    const details = screen.getByRole("complementary", { name: "details" });
    await user.click(within(details).getByRole("button", { name: "Redraft from" }));
    expect(location.hash).toBe("#studio/track/synth-128");
    expect(await screen.findByText(/Drafted from Club\. Nothing is saved/)).toBeInTheDocument();
    const lanes = screen.getByRole("region", { name: "lanes" });
    // Club plays Idle orbit on the Intro, where the saved timeline has a
    // snapshot: one routine per phrase, from the track's own phrases.
    expect(within(lanes).getByLabelText("idle-orbit at bar 1.1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(within(lanes).queryByLabelText("idle-orbit at bar 1.1")).toBeNull();
  });

  it("makes timelines for ticked tracks that have none, drafted from a set", async () => {
    const user = userEvent.setup();
    const socket = await open("#studio");
    const tracks = await screen.findByRole("region", { name: "tracks" });
    await user.click(await within(tracks).findByLabelText("tick Night Drive"));
    await user.click(within(tracks).getByLabelText("tick synthetic 128"));
    // synthetic 128 has a timeline already: only one is offered.
    await user.click(within(tracks).getByRole("button", { name: "Make timelines for 1…" }));
    const dialog = screen.getByRole("dialog", { name: "Make timelines for 1 track" });
    await user.click(within(dialog).getByRole("button", { name: "Start 1" }));
    await waitFor(() => expect(socket.sent.some((c) => c.type === "timeline_save")).toBe(true));
    const saved = reply(socket, "timeline_save", true, { rev: "r:n" }) as unknown as TSaved;
    expect(saved.base_rev).toBe("");
    expect(saved.doc).toMatchObject({ kind: "klights.timeline", track: "kolsch-night-drive",
                                      grid_rev: "g:834af7" });
    const scene = saved.doc.rows.find((r) => r.target === "scene")!;
    expect(scene.items!.map((i) => i.routine)).toEqual([
      "idle-orbit", "verse-sweep", "build-rise", "fan-drop", "idle-orbit", "build-rise",
      "fan-drop", "idle-orbit"]);
    expect(await within(dialog).findByText(/drafted 8 clips from Club/)).toBeInTheDocument();
    expect(within(dialog).getByRole("link", { name: "Open" }))
      .toHaveAttribute("href", "#studio/track/kolsch-night-drive");
  });

  it("lists routines, and goes back to the tracks", async () => {
    const user = userEvent.setup();
    await open("#studio/routines");
    const page = await screen.findByRole("region", { name: "routines" });
    expect(await within(page).findByRole("link", { name: /Fan sweep \(drop\)/ }))
      .toHaveAttribute("href", "#studio/routine/fan-drop");
    expect(within(page).getByText(/\$color \$width \$rate · tight, wide/)).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: /^Tracks/ }));
    expect(await screen.findByRole("region", { name: "tracks" })).toBeInTheDocument();
  });
});

describe("timeline editing", () => {
  async function timeline() {
    const user = userEvent.setup();
    const socket = await open();
    const lanes = await screen.findByRole("region", { name: "lanes" });
    return { user, socket, lanes };
  }
  const pick = (lanes: HTMLElement, label: string) =>
    fireEvent.pointerDown(within(lanes).getByLabelText(label).querySelector("rect")!);
  const key = (k: string, ctrl = false) => fireEvent.keyDown(document.body, { key: k, ctrlKey: ctrl });

  it("copies a clip and pastes it at the playhead, over what is there; duplicates it after", async () => {
    const { lanes } = await timeline();
    pick(lanes, "fan-drop at bar 41.1");
    key("c", true);
    key("v", true);                                       // the playhead is at bar 1
    expect(within(lanes).getByLabelText("fan-drop at bar 1.1")).toBeInTheDocument();
    expect(within(lanes).queryByLabelText("Phase a at bar 1.1")).toBeNull();
    key("d", true);
    expect(within(lanes).getByLabelText("fan-drop at bar 17.1")).toBeInTheDocument();
    key("x", true);
    expect(within(lanes).queryByLabelText("fan-drop at bar 17.1")).toBeNull();
  });

  it("splits a clip at the playhead with S, and from the inspector", async () => {
    const { lanes } = await timeline();
    const ruler = within(lanes).getByRole("slider", { name: "seek" });
    fireEvent.click(ruler, { clientX: 6 * 168 });         // beat 168: bar 43
    pick(lanes, "fan-drop at bar 41.1");
    key("s");
    expect(within(lanes).getByLabelText("fan-drop at bar 41.1")).toBeInTheDocument();
    expect(within(lanes).getByLabelText("fan-drop at bar 43.1")).toBeInTheDocument();
    pick(lanes, "verse-sweep at bar 17.1");
    // The playhead is not inside it, so there is nothing to split.
    expect(within(screen.getByRole("contentinfo", { name: "inspector" }))
      .getByRole("button", { name: "Split" })).toBeDisabled();
  });

  it("opens a clip's menu with the other button", async () => {
    const { user, lanes } = await timeline();
    fireEvent.contextMenu(within(lanes).getByLabelText("fan-drop at bar 41.1"));
    const menu = screen.getByRole("menu", { name: "fan-drop actions" });
    expect(within(menu).getByRole("menuitem", { name: /Open the routine/ }))
      .toHaveAttribute("href", "#studio/routine/fan-drop");
    await user.click(within(menu).getByRole("menuitem", { name: /Duplicate after it/ }));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(within(lanes).getByLabelText("fan-drop at bar 57.1")).toBeInTheDocument();
  });

  it("picks a phrase as a section to fill, copy, paste and clear", async () => {
    const { user, lanes } = await timeline();
    await user.click(within(lanes).getByRole("button", { name: "select Chorus, bars 41 to 56" }));
    const bar = screen.getByRole("toolbar", { name: "section" });
    expect(bar).toHaveTextContent("Chorus");
    await user.selectOptions(within(bar).getByLabelText("fill the section with"), "idle-orbit");
    expect(within(lanes).getByLabelText("idle-orbit at bar 41.1")).toBeInTheDocument();
    expect(within(lanes).queryByLabelText("fan-drop at bar 41.1")).toBeNull();
    await user.click(within(bar).getByRole("button", { name: "Copy section" }));
    expect(screen.getByText(/Copied Chorus: 3 clips and hits/)).toBeInTheDocument();
    await user.click(within(lanes).getByRole("button", { name: "select Chorus, bars 73 to 88" }));
    await user.click(within(screen.getByRole("toolbar", { name: "section" }))
      .getByRole("button", { name: "Paste here" }));
    expect(within(lanes).getByLabelText("idle-orbit at bar 73.1")).toBeInTheDocument();
    await user.click(within(screen.getByRole("toolbar", { name: "section" }))
      .getByRole("button", { name: "Clear" }));
    expect(within(lanes).queryByLabelText("idle-orbit at bar 73.1")).toBeNull();
    expect(within(lanes).queryByLabelText("flash at bar 73.1")).toBeNull();
  });

  it("places from the browser with a click, or where it is dropped", async () => {
    const { user, lanes } = await timeline();
    const browser = screen.getByRole("complementary", { name: "browser" });
    await user.click(within(browser).getByRole("tab", { name: "Hits" }));
    await user.click(within(browser).getByRole("button", { name: "Flash" }));
    expect(within(lanes).getByLabelText("flash at bar 1.1")).toBeInTheDocument();
    // jsdom has no DragEvent, so the pointer's x is set on the event by hand.
    const drop = (lane: string, what: unknown, clientX: number) => {
      const el = within(lanes).getByLabelText(lane);
      const ev = createEvent.drop(el, {
        dataTransfer: { types: [PLACE_MIME], getData: () => JSON.stringify(what) } });
      Object.defineProperty(ev, "clientX", { value: clientX });
      fireEvent(el, ev);
    };
    drop("lane scene", { kind: "routine", id: "idle-orbit" }, 6 * 96);
    expect(within(lanes).getByLabelText("idle-orbit at bar 25.1")).toBeInTheDocument();
    drop("lane palette", { kind: "routine", id: "idle-orbit" }, 6 * 96);
    expect(screen.getByText("A routine goes on a scene, movement, color or level lane."))
      .toBeInTheDocument();
    // A drag can come from another window: what is not something to place is ignored.
    const scene = within(lanes).getByLabelText("lane scene");
    const before = within(scene).getAllByRole("button").length;
    for (const data of ["not json", "null", JSON.stringify({ kind: "routine" }),
                        JSON.stringify({ kind: "hit", hit: "explode" })]) {
      const ev = createEvent.drop(scene, { dataTransfer: { types: [PLACE_MIME], getData: () => data } });
      Object.defineProperty(ev, "clientX", { value: 6 * 96 });
      fireEvent(scene, ev);
    }
    expect(within(scene).getAllByRole("button")).toHaveLength(before);
  });

  it("copies a library palette in when the browser places it, and says whose each palette is", async () => {
    const { user, lanes } = await timeline();
    const browser = screen.getByRole("complementary", { name: "browser" });
    await user.click(within(browser).getByRole("tab", { name: "Palettes" }));
    await user.click(within(browser).getByRole("button", { name: "Ice" }));
    expect(within(lanes).getByLabelText("Ice at bar 1.1")).toBeInTheDocument();
    const side = screen.getByRole("complementary", { name: "side panel" });
    expect(within(side).getByText("This track's palettes")).toBeInTheDocument();
    const row = (name: string) => within(side).getByLabelText(`${name} primary`).closest(".d-palette")!;
    expect(row("Ice")).toHaveTextContent("copy of library");
    expect(row("Hot")).toHaveTextContent("copy of library");
    expect(row("Cool")).toHaveTextContent("only here");
    fireEvent.input(within(side).getByLabelText("Hot primary"), { target: { value: "#00ff00" } });
    expect(row("Hot")).toHaveTextContent("differs from library");
    await user.click(within(side).getByRole("button", { name: "use the library's colors for Hot" }));
    expect(within(side).getByLabelText("Hot primary")).toHaveValue("#ff2d6f");
    expect(row("Hot")).toHaveTextContent("copy of library");
  });
});

describe("routine library", () => {
  async function library() {
    const user = userEvent.setup();
    const socket = await open("#studio/routines");
    const page = await screen.findByRole("region", { name: "routines" });
    await within(page).findByRole("article", { name: "Fan sweep (drop)" });
    return { user, socket, page };
  }
  const details = () => screen.getByRole("complementary", { name: "details" });

  it("files routines into folders, and says where each is used", async () => {
    const { user, page } = await library();
    const folders = within(page).getByRole("group", { name: "folders" });
    await user.click(within(folders).getByRole("button", { name: /^Drops/ }));
    expect(within(page).queryByRole("article", { name: "Idle orbit" })).toBeNull();
    const fan = within(page).getByRole("article", { name: "Fan sweep (drop)" });
    expect(fan).toHaveTextContent("in 1 timeline · Club");
    await user.click(within(folders).getByRole("button", { name: /^Unused/ }));
    expect(within(page).getByRole("article", { name: "Idle orbit" })).toHaveTextContent("Unused");

    await user.click(within(folders).getByRole("button", { name: /^All/ }));
    await user.click(within(page).getByRole("article", { name: "Fan sweep (drop)" }));
    const used = within(details()).getByRole("region", { name: "where it is used" });
    expect(within(used).getByRole("link", { name: /synthetic 128/ }))
      .toHaveAttribute("href", "#studio/track/synth-128");
    expect(used).toHaveTextContent(/Club.*Chorus/);
    // Nothing that is used can be deleted from here.
    await user.click(within(details()).getByRole("button", { name: "more for Fan sweep (drop)" }));
    const del = within(details()).getByRole("menuitem", { name: /^Delete…/ });
    expect(del).toBeDisabled();
    expect(del).toHaveTextContent("Used in 2 places");
  });

  it("renames a routine, and every file that uses it with it", async () => {
    const { user, socket, page } = await library();
    await user.click(within(page).getByRole("button", { name: "more for Fan sweep (drop)" }));
    await user.click(within(page).getByRole("menuitem", { name: "Rename…" }));
    const id = within(details()).getByLabelText("new id");
    expect(id).toHaveFocus();
    expect(details()).toHaveTextContent(/Also rewrites the 2 files that use it/);
    await user.clear(id);
    await user.type(id, "fan-sweep");
    await user.click(within(details()).getByRole("button", { name: "Rename it" }));
    const sent = reply(socket, "routine_rename", true, {
      written: ["routines/fan-sweep.json", "timelines/synth-128.json", "templates/club.json"] });
    expect(sent).toMatchObject({ routine: "fan-drop", to: "fan-sweep", base_rev: ROUTINE_REV });
    expect(await screen.findByText("Renamed fan-drop to fan-sweep: 3 files written."))
      .toBeInTheDocument();
  });

  it("says why when the engine will not rename", async () => {
    const { user, socket, page } = await library();
    await user.click(within(page).getByRole("article", { name: "Fan sweep (drop)" }));
    await user.click(within(details()).getByRole("button", { name: "more for Fan sweep (drop)" }));
    await user.click(within(details()).getByRole("menuitem", { name: "Rename…" }));
    await user.clear(within(details()).getByLabelText("new id"));
    await user.type(within(details()).getByLabelText("new id"), "fan-sweep");
    await user.click(within(details()).getByRole("button", { name: "Rename it" }));
    reply(socket, "routine_rename", false, undefined,
          "fan-drop.json changed since you opened it (another machine, MCP, or another tab saved it)");
    expect(await within(details()).findByRole("alert")).toHaveTextContent("changed since");
  });

  it("duplicates a routine under a new id, leaving the original and its uses alone", async () => {
    const { user, socket, page } = await library();
    await user.click(within(page).getByRole("button", { name: "more for Fan sweep (drop)" }));
    await user.click(within(page).getByRole("menuitem", { name: "Duplicate…" }));
    expect(within(details()).getByLabelText("id of the copy")).toHaveValue("fan-drop-copy");
    await user.click(within(details()).getByRole("button", { name: "Make the copy" }));
    await waitFor(() => expect(socket.sent.some((c) => c.type === "routine_save")).toBe(true));
    const saved = reply(socket, "routine_save", true, { rev: "r:copy" }) as unknown as {
      doc: RoutineDoc; base_rev: string };
    expect(saved.base_rev).toBe("");
    expect(saved.doc).toMatchObject({ id: "fan-drop-copy", name: "Fan sweep (drop) (copy)",
                                      bars: 8 });
    expect(saved.doc.rows).toEqual(fanDrop.rows);
  });

  it("moves a routine to another folder with an ordinary save", async () => {
    const { user, socket, page } = await library();
    await user.click(within(page).getByRole("article", { name: "Fan sweep (drop)" }));
    await user.click(within(details()).getByRole("button", { name: "more for Fan sweep (drop)" }));
    await user.click(within(details()).getByRole("menuitem", { name: "Move to folder…" }));
    const folder = within(details()).getByLabelText("folder");
    expect(folder).toHaveValue("Drops");
    await user.clear(folder);
    await user.type(folder, "Peaks");
    await user.click(within(details()).getByRole("button", { name: "Move" }));
    await waitFor(() => expect(socket.sent.some((c) => c.type === "routine_save")).toBe(true));
    const saved = reply(socket, "routine_save", true, { rev: "r:moved" }) as unknown as {
      doc: RoutineDoc; base_rev: string };
    expect(saved.base_rev).toBe(ROUTINE_REV);
    expect(saved.doc).toMatchObject({ id: "fan-drop", folder: "Peaks" });
    expect(await screen.findByText("Moved fan-drop to Peaks.")).toBeInTheDocument();
  });

  it("opens a card's ask once: a closed form stays closed when the details come back", async () => {
    const { user, page } = await library();
    await user.click(within(page).getByRole("button", { name: "more for Fan sweep (drop)" }));
    await user.click(within(page).getByRole("menuitem", { name: "Rename…" }));
    expect(within(details()).getByLabelText("new id")).toBeInTheDocument();
    await user.click(within(details()).getByRole("button", { name: "cancel" }));
    expect(within(details()).queryByLabelText("new id")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Hide the details" }));
    await user.click(screen.getByRole("button", { name: "Show the details" }));
    expect(within(details()).getByRole("heading", { name: "Fan sweep (drop)" })).toBeInTheDocument();
    expect(within(details()).queryByLabelText("new id")).toBeNull();
  });

  it("keeps one menu open at a time, from the mouse or the keyboard", async () => {
    const { user, page } = await library();
    await user.click(within(page).getByRole("button", { name: "more for Fan sweep (drop)" }));
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    // Moving the focus to another ⋯ closes the first, before it opens.
    act(() => within(page).getByRole("button", { name: "more for Idle orbit" }).focus());
    expect(screen.queryByRole("menu")).toBeNull();
    await user.keyboard("{Enter}");
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(screen.getByRole("menu", { name: "Idle orbit actions" })).toBeInTheDocument();
  });

  it("deletes a routine nothing uses, after asking", async () => {
    const { user, socket, page } = await library();
    await user.click(within(page).getByRole("article", { name: "Idle orbit" }));
    await user.click(within(details()).getByRole("button", { name: "more for Idle orbit" }));
    await user.click(within(details()).getByRole("menuitem", { name: "Delete…" }));
    const confirm = within(details()).getByRole("group", { name: "confirm delete" });
    expect(confirm).toHaveTextContent("Delete routines/idle-orbit.json?");
    await user.click(within(confirm).getByRole("button", { name: "Delete it" }));
    const sent = reply(socket, "routine_delete", true, { deleted: "routines/idle-orbit.json" });
    expect(sent).toMatchObject({ routine: "idle-orbit", base_rev: "r:i" });
    expect(await screen.findByText("Deleted routines/idle-orbit.json.")).toBeInTheDocument();
  });
});

describe("template sets", () => {
  type SetSaved = { doc: TemplateSetDoc; base_rev: string };
  async function sets(hash = "#studio/templates") {
    const user = userEvent.setup();
    const socket = await open(hash);
    const page = await screen.findByRole("region", { name: "template sets" });
    await within(page).findByLabelText("Chorus routine");
    return { user, socket, page };
  }
  const aside = () => screen.getByRole("complementary", { name: "details" });

  it("opens on the show's set, and says what a set does", async () => {
    const { page } = await sets();
    const tabs = within(page).getByRole("navigation", { name: "sets" });
    expect(within(tabs).getByRole("link", { name: /Club/ })).toHaveAttribute("aria-current", "page");
    expect(within(tabs).getByRole("link", { name: /Club/ })).toHaveTextContent("show's");
    expect(page).toHaveTextContent(/the playing set lights tracks with no timeline/);
    expect(within(page).getByLabelText("Chorus routine")).toHaveValue("fan-drop");
    expect(within(page).getByLabelText("Chorus variation")).toHaveValue("wide");
    expect(within(page).getByLabelText("Chorus palette")).toHaveValue("Hot");
    expect(within(aside()).getByText("Show's set")).toBeInTheDocument();
    expect(within(aside()).getByRole("region", { name: "On the night" }))
      .toHaveTextContent(/The engine starts on it/);
  });

  it("edits a pick, has the engine check it, and saves with the rev it read", async () => {
    const { user, socket, page } = await sets();
    await user.selectOptions(within(page).getByLabelText("Verse routine"), "idle-orbit");
    await waitFor(() => expect(socket.sent.some((c) => c.type === "template_draft")).toBe(true),
                  { timeout: 2000 });
    reply(socket, "template_draft", true, { errors: [], warnings: [], problems: [] });
    await user.click(within(page).getByRole("button", { name: "Save" }));
    const saved = reply(socket, "template_save", true, { rev: "r:c2" }) as unknown as SetSaved;
    expect(saved.base_rev).toBe("r:c");
    // the variation goes with the old routine; the pick's visuals stay
    expect(saved.doc.phrases.Verse).toEqual({ routine: "idle-orbit",
                                              visuals: clubDoc.phrases.Verse.visuals });
    expect(saved.doc.phrases.Chorus).toMatchObject({ routine: "fan-drop", variation: "wide" });
  });

  it("binds a pick's roles, and keeps its visuals when its routine changes", async () => {
    const { user, socket, page } = await sets();
    await user.click(within(page).getByRole("button", { name: "Chorus settings" }));
    const roles = within(page).getByRole("group", { name: "Chorus roles" });
    await user.selectOptions(within(roles).getByLabelText("pins plays on"), "Pinspot #1");
    expect(within(roles).getByText("1 fixture")).toHaveAttribute("title", "Pinspot #1");
    // the binding, and the visuals the pick already had
    expect(within(page).getByRole("button", { name: "Chorus settings" })).toHaveTextContent("2 set");
    await user.click(within(page).getByRole("button", { name: "Save" }));
    let saved = reply(socket, "template_save", true, { rev: "r:c2" }) as unknown as SetSaved;
    expect(saved.doc.phrases.Chorus).toMatchObject({ routine: "fan-drop",
                                                     bind: { pins: "Pinspot #1" } });

    // the bindings are the routine's; the palette and the visuals are the pick's
    await user.selectOptions(within(page).getByLabelText("Chorus routine"), "idle-orbit");
    await user.click(within(page).getByRole("button", { name: "Save" }));
    saved = reply(socket, "template_save", true, { rev: "r:c3" }) as unknown as SetSaved;
    expect(saved.doc.phrases.Chorus).toEqual({ routine: "idle-orbit", palette: "Hot",
                                               visuals: clubDoc.phrases.Chorus.visuals });
  });

  it("edits what the built-in visuals show for a pick, or takes them off", async () => {
    const { user, socket, page } = await sets();
    await user.click(within(page).getByRole("button", { name: "Chorus settings" }));
    let vis = within(page).getByRole("group", { name: "Chorus visuals" });
    expect(within(within(vis).getByRole("group", { name: "visuals scene" }))
      .getByRole("button", { name: "tunnel" })).toHaveClass("on");
    expect(within(vis).getByLabelText("visuals speed")).toHaveValue(2);
    fireEvent.change(within(vis).getByLabelText("visuals speed"), { target: { value: "4" } });
    await user.click(within(within(vis).getByRole("group", { name: "visuals scene" }))
      .getByRole("button", { name: "bars" }));
    // the Down's visuals off, then a fresh one on the bar cycle's second step
    await user.click(within(page).getByRole("button", { name: "Down settings" }));
    await user.click(within(page).getByRole("button", { name: "no visuals for Down" }));
    vis = within(page).getByRole("group", { name: "Down visuals" });
    expect(vis).toHaveTextContent(/none/);
    await user.click(within(page).getByRole("button", { name: "step 2 settings" }));
    await user.click(within(within(page).getByRole("group", { name: "step 2 visuals" }))
      .getByRole("button", { name: "+ visuals" }));
    // a pick whose routine is missing from routines/ keeps its visuals in reach
    await user.click(within(page).getByRole("button", { name: "Verse settings" }));
    expect(within(page).getByRole("group", { name: "Verse visuals" })).toBeInTheDocument();

    await user.click(within(page).getByRole("button", { name: "Save" }));
    const saved = reply(socket, "template_save", true, { rev: "r:c4" }) as unknown as SetSaved;
    expect(saved.doc.phrases.Chorus!.visuals).toEqual({ scene: "bars", params: { color: "@primary" } });
    expect(saved.doc.phrases.Down).not.toHaveProperty("visuals");
    expect(saved.doc.bars!.cycle[1]).toEqual({ routine: "fan-drop", palette: "Hot",
                                               visuals: { scene: "wash", params: { color: "@primary" } } });
  });

  it("adds an exact label, starting from its family's pick", async () => {
    const { user, page } = await sets();
    await user.selectOptions(within(page).getByLabelText("exact label"), "Up 2");
    await user.click(within(page).getByRole("button", { name: "Add" }));
    expect(within(page).getByLabelText("Up 2 routine")).toHaveValue("build-rise");
    await user.click(within(page).getByRole("button", { name: "remove Up 2" }));
    expect(within(page).queryByLabelText("Up 2 routine")).toBeNull();
  });

  it("adds a mood of its own, with a fade that cuts, and keeps moods in the order added", async () => {
    const { user, page, socket } = await sets();
    const add = within(page).getByRole("button", { name: "Add mood" });
    await user.type(within(page).getByLabelText("mood label"), "Verse");
    expect(add).toBeDisabled();                 // rekordbox's: it has a row already
    await user.clear(within(page).getByLabelText("mood label"));
    await user.type(within(page).getByLabelText("mood label"), "Peak");
    await user.click(add);
    await user.type(within(page).getByLabelText("mood label"), "Drop");
    await user.click(add);
    expect(within(page).getByLabelText("Drop routine")).toHaveValue("verse-sweep");
    await user.click(within(page).getByRole("button", { name: "Drop settings" }));
    await user.type(within(page).getByLabelText("Drop fade"), "0");
    await user.type(within(page).getByLabelText("mood label"), "Chill");
    await user.click(add);
    await user.click(within(page).getByRole("button", { name: "remove Chill" }));
    await user.click(within(page).getByRole("button", { name: "Save" }));
    const saved = reply(socket, "template_save", true, { rev: "r:c5" }) as unknown as SetSaved;
    const keys = Object.keys(saved.doc.phrases);
    expect(keys.slice(keys.indexOf("Peak"))).toEqual(["Peak", "Drop"]);
    expect(saved.doc.phrases.Drop).toEqual({ routine: "verse-sweep", fade: 0,
                                             visuals: saved.doc.phrases["*"]!.visuals });
  });

  it("shows what the working copy would draft on a track, and drafts from the saved set", async () => {
    const { user, page } = await sets();
    const strip = within(aside()).getByLabelText("what it would draft");
    expect(within(strip).getAllByText("fan-drop")).toHaveLength(2);    // the two Choruses
    await user.selectOptions(within(page).getByLabelText("Chorus routine"), "idle-orbit");
    expect(within(strip).queryByText("fan-drop")).toBeNull();
    // A draft reads the saved set, so it waits for the save.
    expect(within(aside()).getByRole("button", { name: /Draft synthetic 128 from this set/ }))
      .toBeDisabled();
    await user.click(within(page).getByRole("button", { name: "Undo" }));
    await user.click(within(aside()).getByRole("button", { name: /Draft synthetic 128 from this set/ }));
    expect(location.hash).toBe("#studio/track/synth-128");
    expect(await screen.findByText(/Drafted from Club\. Nothing is saved/)).toBeInTheDocument();
  });

  it("makes another set the show's with a show.json save", async () => {
    const { user, socket } = await sets("#studio/templates/warmup");
    await user.click(within(aside()).getByRole("button", { name: "Make it the show's set" }));
    const sent = reply(socket, "show_save", true, { rev: "r:show2" }) as unknown as {
      doc: { template_set: string; pause: unknown }; base_rev: string };
    expect(sent.base_rev).toBe("r:show");
    expect(sent.doc.template_set).toBe("warmup");
    expect(sent.doc.pause).toMatchObject({ idle_routine: "idle-orbit" });   // the rest kept
    expect(await screen.findByText("Warmup is the show's template set.")).toBeInTheDocument();
  });

  it("deletes a set that is not the show's, and never the show's", async () => {
    const { user, socket } = await sets("#studio/templates/warmup");
    await user.click(within(aside()).getByRole("button", { name: "more for Warmup" }));
    await user.click(within(aside()).getByRole("menuitem", { name: "Delete…" }));
    await user.click(within(aside()).getByRole("button", { name: "Delete it" }));
    const sent = reply(socket, "template_delete", true, { deleted: "templates/warmup.json" });
    expect(sent).toMatchObject({ template: "warmup", base_rev: "r:w" });
    cleanup();
    const again = await sets();
    await again.user.click(within(aside()).getByRole("button", { name: "more for Club" }));
    const del = within(aside()).getByRole("menuitem", { name: /^Delete…/ });
    expect(del).toBeDisabled();
    expect(del).toHaveTextContent("It is the show's set");
  });

  it("renames a set right after a save, quoting the rev that save wrote", async () => {
    const { user, socket, page } = await sets();
    await user.type(within(page).getByLabelText("set name"), "!");
    await user.click(within(page).getByRole("button", { name: "Save" }));
    reply(socket, "template_save", true, { rev: "r:c2" });
    await within(page).findByRole("button", { name: "Saved" });
    // The list still says r:c until the folder reloads; this editor knows better.
    await user.click(within(aside()).getByRole("button", { name: /^more for Club/ }));
    await user.click(within(aside()).getByRole("menuitem", { name: "Rename…" }));
    await user.clear(within(aside()).getByLabelText("new id"));
    await user.type(within(aside()).getByLabelText("new id"), "club-night");
    await user.click(within(aside()).getByRole("button", { name: "Rename it" }));
    const sent = reply(socket, "template_rename", true, { written: ["templates/club-night.json",
                                                                   "show.json"] });
    expect(sent).toMatchObject({ template: "club", to: "club-night", base_rev: "r:c2" });
    await waitFor(() => expect(location.hash).toBe("#studio/templates/club-night"));
  });

  it("starts a new set and saves it as a new file", async () => {
    const user = userEvent.setup();
    const socket = await open("#studio/templates");
    const page = await screen.findByRole("region", { name: "template sets" });
    await user.click(await within(page).findByRole("button", { name: "New set…" }));
    const dialog = screen.getByRole("dialog", { name: "New template set" });
    expect(within(dialog).getByRole("radio", { name: /Blank/ })).toHaveAttribute("aria-checked", "true");
    await user.clear(within(dialog).getByLabelText("name"));
    await user.type(within(dialog).getByLabelText("name"), "Late Night");
    await user.click(within(dialog).getByRole("button", { name: "Open it" }));
    expect(location.hash).toBe("#studio/templates/late-night");
    expect(await within(page).findByLabelText("Anything else routine")).toHaveValue("fan-drop");
    await user.type(within(page).getByLabelText("set name"), "!");
    await user.click(within(page).getByRole("button", { name: "Save" }));
    const saved = reply(socket, "template_save", true, { rev: "r:n" }) as unknown as SetSaved;
    expect(saved.base_rev).toBe("");
    expect(saved.doc).toMatchObject({ kind: "klights.template_set", id: "late-night",
                                      name: "Late Night!",
                                      phrases: { "*": { routine: "fan-drop" } } });
  });

  it("will not start a blank set with no routine to pick", async () => {
    const served = fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (
      new URL(url, "http://engine").pathname === "/api/routines"
        ? { ok: true, status: 200, json: async () => ({ routines: [] }) }
        : served(url))));
    const user = userEvent.setup();
    await open("#studio/templates");
    const page = await screen.findByRole("region", { name: "template sets" });
    await user.click(await within(page).findByRole("button", { name: "New set…" }));
    const dialog = screen.getByRole("dialog", { name: "New template set" });
    await user.click(within(dialog).getByRole("radio", { name: /Blank/ }));
    expect(within(dialog).getByRole("radio", { name: /Blank/ }))
      .toHaveTextContent(/make a routine first/);
    expect(within(dialog).getByRole("button", { name: "Open it" })).toBeDisabled();
  });
});

describe("palette library", () => {
  type PalSaved = { doc: Record<string, string>; base_rev: string };
  async function library() {
    const user = userEvent.setup();
    const socket = await open("#studio/palettes");
    const page = await screen.findByRole("region", { name: "palettes" });
    await within(page).findByRole("button", { name: /^Hot/ });
    return { user, socket, page };
  }
  const aside = () => screen.getByRole("complementary", { name: "details" });

  it("shows each palette, where its copies are, and the palettes only in files", async () => {
    const { page } = await library();
    const hot = within(page).getByRole("button", { name: /^Hot/ });
    expect(hot).toHaveTextContent("1 timeline · 1 set");
    expect(hot).toHaveTextContent("1 copy differs");
    const copies = within(aside()).getByRole("region", { name: "copies" });
    expect(within(copies).getByRole("link", { name: /synthetic 128.*different/ }))
      .toHaveAttribute("href", "#studio/track/synth-128");
    expect(within(copies).getByRole("link", { name: /Club \(set\).*the same/ }))
      .toHaveAttribute("href", "#studio/templates/club");
    const found = within(page).getByRole("region", { name: "palettes only in files" });
    expect(found).toHaveTextContent(/Cool.*Club \(set\)/);
  });

  it("gives the copies that differ the library's colors, and only those", async () => {
    const { user, socket } = await library();
    // It says whose palette this is: the library's, not any track's.
    expect(within(aside()).getByText("Library palette")).toBeInTheDocument();
    await user.click(within(aside()).getByRole("button", { name: "Give 1 copy the library's colors" }));
    const sent = reply(socket, "palette_sync", true, { written: ["timelines/synth-128.json"] });
    expect(sent).toMatchObject({ palette: "hot", files: ["timelines/synth-128.json"] });
    expect(await screen.findByText("Gave 1 copy of Hot the library's colors.")).toBeInTheDocument();
  });

  it("saves an edit with the rev it read, and copies wait for the save", async () => {
    const { user, socket } = await library();
    const hex = within(aside()).getByLabelText("primary hex");
    await user.clear(hex);
    await user.type(hex, "#00ff00");
    expect(within(aside()).getByRole("button", { name: /Give 1 copy/ })).toBeDisabled();
    await user.click(within(aside()).getByRole("button", { name: "Save to the library" }));
    const sent = reply(socket, "palette_save", true, { rev: "r:p2" }) as unknown as PalSaved;
    expect(sent.base_rev).toBe("r:p");
    expect(sent.doc).toMatchObject({ kind: "klights.palette", id: "hot", name: "Hot",
                                     primary: "#00ff00", secondary: "#ff8a00" });
  });

  it("is not unsaved for a color typed in capitals that is the one saved", async () => {
    const { user } = await library();
    const hex = within(aside()).getByLabelText("primary hex");
    await user.clear(hex);
    await user.type(hex, "#FF2D6F");
    expect(within(aside()).queryByRole("button", { name: "Save to the library" })).toBeNull();
    expect(within(aside()).queryByText("Unsaved")).toBeNull();
    await user.clear(hex);
    await user.type(hex, "#FF2D60");
    expect(within(aside()).getByRole("button", { name: "Save to the library" })).toBeEnabled();
    expect(within(aside()).getByText("Unsaved")).toBeInTheDocument();
  });

  it("warns that renaming a palette lets go of its copies", async () => {
    const { user } = await library();
    await user.type(within(aside()).getByLabelText("palette name"), " Pink");
    expect(within(aside()).getByText(/would no longer count as copies/)).toBeInTheDocument();
  });

  it("adds a palette that lives in a file to the library, and makes new ones", async () => {
    const { user, socket, page } = await library();
    const found = within(page).getByRole("region", { name: "palettes only in files" });
    await user.click(within(found).getByRole("button", { name: "Add to the library" }));
    const added = reply(socket, "palette_save", true, { rev: "r:c" }) as unknown as PalSaved;
    expect(added.base_rev).toBe("");
    expect(added.doc).toMatchObject({ id: "cool", name: "Cool", primary: "#3b82f6" });
    await user.click(within(page).getByRole("button", { name: "New palette…" }));
    const dialog = screen.getByRole("dialog", { name: "New palette" });
    await user.type(within(dialog).getByLabelText("name"), "Hot");
    expect(within(dialog).getByText("the library has a palette of that name")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Make it" })).toBeDisabled();
    await user.clear(within(dialog).getByLabelText("name"));
    await user.type(within(dialog).getByLabelText("name"), "Neon Night");
    await user.click(within(dialog).getByRole("button", { name: "Make it" }));
    const made = reply(socket, "palette_save", true, { rev: "r:n" }) as unknown as PalSaved;
    expect(made.base_rev).toBe("");
    expect(made.doc).toMatchObject({ id: "neon-night", name: "Neon Night", primary: "#ffffff" });
    expect(await screen.findByText("Made Neon Night.")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("makes a palette from + New as a copy, or from a file's palette", async () => {
    const { user, socket, page } = await library();
    await user.click(within(page).getByRole("button", { name: "New palette…" }));
    let dialog = screen.getByRole("dialog", { name: "New palette" });
    await user.click(within(dialog).getByRole("radio", { name: /A copy of a library palette/ }));
    await user.selectOptions(within(dialog).getByLabelText("copy of"), "ice");
    await user.type(within(dialog).getByLabelText("name"), "Ice 2");
    await user.click(within(dialog).getByRole("button", { name: "Make it" }));
    let made = reply(socket, "palette_save", true, { rev: "r:n" }) as unknown as PalSaved;
    expect(made.doc).toMatchObject({ id: "ice-2", name: "Ice 2", primary: "#bae6fd",
                                     secondary: "#ffffff", accent: "#38bdf8" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await user.click(within(page).getByRole("button", { name: "New palette…" }));
    dialog = screen.getByRole("dialog", { name: "New palette" });
    await user.click(within(dialog).getByRole("radio", { name: /A palette that lives in a file/ }));
    // It comes with its name, unless one was typed -- and is ready to make.
    expect(within(dialog).getByLabelText("from the file palette")).toHaveValue("Cool");
    expect(within(dialog).getByLabelText("name")).toHaveValue("Cool");
    expect(within(dialog).getByRole("button", { name: "Make it" })).toBeEnabled();
    await user.click(within(dialog).getByRole("button", { name: "Make it" }));
    made = reply(socket, "palette_save", true, { rev: "r:n" }) as unknown as PalSaved;
    expect(made.doc).toMatchObject({ id: "cool", name: "Cool", primary: "#3b82f6" });
  });

  it("deletes a library palette, leaving its copies in their files", async () => {
    const { user, socket } = await library();
    await user.click(within(aside()).getByRole("button", { name: "more for Hot" }));
    await user.click(within(aside()).getByRole("menuitem", { name: "Delete…" }));
    expect(within(aside()).getByRole("group", { name: "confirm delete" }))
      .toHaveTextContent("Its copies stay where they are");
    await user.click(within(aside()).getByRole("button", { name: "Delete it" }));
    const sent = reply(socket, "palette_delete", true, { deleted: "palettes/hot.json" });
    expect(sent).toMatchObject({ palette: "hot", base_rev: "r:p" });
  });

  it("copies a library palette into a template set, under its name", async () => {
    const user = userEvent.setup();
    const socket = await open("#studio/templates");
    const page = await screen.findByRole("region", { name: "template sets" });
    const pick = await within(page).findByLabelText("add a palette from the library");
    // Club has Hot already; Ice is the one to offer.
    expect(within(pick).queryByRole("option", { name: "Hot" })).toBeNull();
    await user.selectOptions(pick, "ice");
    expect(within(page).getByLabelText("Ice primary")).toHaveValue("#bae6fd");
    await user.click(within(page).getByRole("button", { name: "Save" }));
    const saved = reply(socket, "template_save", true, { rev: "r:c2" }) as unknown as {
      doc: TemplateSetDoc };
    expect(saved.doc.palettes!.Ice).toEqual({ primary: "#bae6fd", secondary: "#ffffff",
                                              accent: "#38bdf8" });
  });

  it("copies a library palette into a timeline too", async () => {
    const user = userEvent.setup();
    await open();
    await screen.findByRole("region", { name: "lanes" });
    const pick = await screen.findByLabelText("add a palette from the library");
    await user.selectOptions(pick, "ice");
    expect(screen.getByLabelText("Ice primary")).toHaveValue("#bae6fd");
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });
});

describe("+ New", () => {
  type TSaved = { doc: TimelineDoc; base_rev: string };
  type RSaved = { doc: RoutineDoc; base_rev: string };
  type SSaved = { doc: TemplateSetDoc; base_rev: string };
  async function menu(hash = "#studio", item?: RegExp) {
    const user = userEvent.setup();
    const socket = await open(hash);
    await user.click(await screen.findByRole("button", { name: "+ New" }));
    if (item) await user.click(within(screen.getByRole("menu", { name: "New" })).getByRole("menuitem", { name: item }));
    return { user, socket };
  }

  it("is on every Studio page, and opens its dialog by click or by key", async () => {
    const { user } = await menu();
    const items = within(screen.getByRole("menu", { name: "New" })).getAllByRole("menuitem");
    expect(items.map((i) => i.querySelector("b")?.textContent)).toEqual([
      "A timeline for a track", "A routine", "A template set", "A palette", "A look", "A cue",
      "Tracks from rekordbox"]);
    expect(items[6]).toHaveAttribute("href", "#studio/rekordbox");
    await user.keyboard("r");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByRole("dialog", { name: "New routine" })).toBeInTheDocument();
    expect(screen.getByLabelText("name")).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    // Escape closes the menu too, and nothing is opened
    await user.click(screen.getByRole("button", { name: "+ New" }));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    // and it is there on another page
    location.hash = "#studio/palettes";
    await screen.findByRole("region", { name: "palettes" });
    await user.click(screen.getByRole("button", { name: "+ New" }));
    await user.keyboard("p");
    expect(screen.getByRole("dialog", { name: "New palette" })).toBeInTheDocument();
  });

  it("starts a track's timeline as a draft from the show's set, unsaved", async () => {
    const { user, socket } = await menu("#studio", /A timeline for a track/);
    const dialog = screen.getByRole("dialog", { name: "New timeline" });
    // Only the tracks with no timeline are offered.
    expect(within(within(dialog).getByLabelText("track")).getAllByRole("option").map((o) => o.textContent))
      .toEqual(["Night Drive · Kölsch"]);
    expect(within(dialog).getByRole("radio", { name: /A draft from a template set/ }))
      .toHaveAttribute("aria-checked", "true");
    expect(within(dialog).getByLabelText("template set")).toHaveValue("club");   // the show's
    await user.click(within(dialog).getByRole("button", { name: "Open the timeline" }));
    expect(location.hash).toBe("#studio/track/kolsch-night-drive");
    expect(await screen.findByText(/Drafted from Club\. Nothing is saved/)).toBeInTheDocument();
    const lanes = screen.getByRole("region", { name: "lanes" });
    expect(within(lanes).getByLabelText("idle-orbit at bar 1.1")).toBeInTheDocument();
    expect(socket.sent.some((c) => c.type === "timeline_save")).toBe(false);
    await user.click(screen.getByRole("button", { name: "Save" }));
    const saved = reply(socket, "timeline_save", true, { rev: "r:n" }) as unknown as TSaved;
    expect(saved.base_rev).toBe("");
    expect(saved.doc.track).toBe("kolsch-night-drive");
    expect(sessionStorage.getItem("klights.studio.pending")).toBeNull();
  });

  it("starts a track's timeline as a copy of another's, and says how far their phrases agree", async () => {
    const { user } = await menu("#studio", /A timeline for a track/);
    const dialog = screen.getByRole("dialog", { name: "New timeline" });
    await user.click(within(dialog).getByRole("radio", { name: /Another track's timeline/ }));
    expect(within(dialog).getByLabelText("copy from")).toHaveValue("synth-128");
    expect(dialog).toHaveTextContent("Their phrases are the same, phrase for phrase.");
    await user.click(within(dialog).getByRole("button", { name: "Open the timeline" }));
    expect(await screen.findByText(/Copied synthetic 128's timeline\. Its phrases are this track's/))
      .toBeInTheDocument();
    const lanes = screen.getByRole("region", { name: "lanes" });
    expect(within(lanes).getByLabelText("fan-drop at bar 41.1")).toBeInTheDocument();
    expect(within(lanes).getByLabelText("Lazy Circle at bar 89.1")).toBeInTheDocument();
  });

  it("forgets a start whose page never opened", async () => {
    // A start left over from a click a minute ago must not land on a later visit.
    sessionStorage.setItem("klights.studio.pending", JSON.stringify(
      { kind: "timeline", id: "synth-128", copy: "kolsch-night-drive", at: Date.now() - 120_000 }));
    await open();
    const lanes = await screen.findByRole("region", { name: "lanes" });
    expect(within(lanes).getByLabelText("fan-drop at bar 41.1")).toBeInTheDocument();
    expect(screen.queryByText(/Copied/)).toBeNull();
    expect(sessionStorage.getItem("klights.studio.pending")).toBeNull();
  });

  it("starts a routine as a copy of another, leaving the original alone", async () => {
    const { user, socket } = await menu("#studio/routines", /A routine/);
    const dialog = screen.getByRole("dialog", { name: "New routine" });
    await user.click(within(dialog).getByRole("radio", { name: /A copy of a routine/ }));
    expect(within(dialog).getByLabelText("copy of")).toHaveValue("fan-drop");
    expect(within(dialog).queryByLabelText("bars")).toBeNull();    // a copy keeps its own
    await user.clear(within(dialog).getByLabelText("name"));
    await user.type(within(dialog).getByLabelText("name"), "Fan sweep (late)");
    // Filed with its original, unless another folder is typed.
    expect(within(dialog).getByLabelText("folder")).toHaveValue("Drops");
    await user.clear(within(dialog).getByLabelText("folder"));
    await user.type(within(dialog).getByLabelText("folder"), "Late");
    await user.click(within(dialog).getByRole("button", { name: "Open it" }));
    expect(location.hash).toBe("#studio/routine/fan-sweep-late");
    const lanes = await screen.findByRole("region", { name: "lanes" });
    expect(within(lanes).getByLabelText("fan_sweep at bar 1.1")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save" }));
    const saved = reply(socket, "routine_save", true, { rev: "r:n" }) as unknown as RSaved;
    expect(saved.base_rev).toBe("");
    expect(saved.doc).toMatchObject({ id: "fan-sweep-late", name: "Fan sweep (late)", folder: "Late",
                                      bars: fanDrop.bars });
    expect(saved.doc.rows).toEqual(fanDrop.rows);
  });

  it("starts a routine from a look on the console, bound to this rig", async () => {
    const { user, socket } = await menu("#studio/routines", /A routine/);
    const dialog = screen.getByRole("dialog", { name: "New routine" });
    await user.click(within(dialog).getByRole("radio", { name: /A look from the console/ }));
    // A couple of hundred looks, listed by the slot they play on
    const groups = within(dialog).getByLabelText("look").querySelectorAll("optgroup");
    expect([...groups].map((g) => g.label)).toEqual(expect.arrayContaining(["color", "movement", "level"]));
    await user.selectOptions(within(dialog).getByLabelText("look"), "MH Red");
    fireEvent.change(within(dialog).getByLabelText("bars"), { target: { value: "2" } });
    await user.clear(within(dialog).getByLabelText("name"));
    await user.type(within(dialog).getByLabelText("name"), "Red");
    await user.click(within(dialog).getByRole("button", { name: "Open it" }));
    const lanes = await screen.findByRole("region", { name: "lanes" });
    expect(within(lanes).getByLabelText("look at bar 1.1")).toBeInTheDocument();
    // A new file is saveable as it stands: the look is the routine.
    await user.click(screen.getByRole("button", { name: "Save" }));
    const saved = reply(socket, "routine_save", true, { rev: "r:n" }) as unknown as RSaved;
    expect(saved.doc).toMatchObject({ id: "red", bars: 2, rig: "despacio",
                                      roles: { "corner movers": { default: "corner movers" } } });
    expect(saved.doc.rows).toEqual([{ id: "look", type: "clips", target: "color", role: "corner movers",
      items: [{ id: "look", at: 0, len: 8, block: "look", args: { look: "MH Red" } }] }]);
  });

  it("starts a template set from a track's timeline", async () => {
    const { user, socket } = await menu("#studio/templates", /A template set/);
    const dialog = screen.getByRole("dialog", { name: "New template set" });
    await user.click(within(dialog).getByRole("radio", { name: /A track's timeline/ }));
    expect(within(dialog).getByLabelText("from the timeline of")).toHaveValue("synth-128");
    await user.clear(within(dialog).getByLabelText("name"));
    await user.type(within(dialog).getByLabelText("name"), "Synthetic");
    await user.click(within(dialog).getByRole("button", { name: "Open it" }));
    expect(location.hash).toBe("#studio/templates/synthetic");
    const page = screen.getByRole("region", { name: "template sets" });
    expect(await within(page).findByLabelText("Chorus routine")).toHaveValue("fan-drop");
    expect(within(page).getByLabelText("Chorus variation")).toHaveValue("wide");
    expect(within(page).getByLabelText("Chorus palette")).toHaveValue("Hot");
    expect(within(page).getByLabelText("Up routine")).toHaveValue("build-rise");
    await user.click(within(page).getByRole("button", { name: "Save" }));
    const saved = reply(socket, "template_save", true, { rev: "r:n" }) as unknown as SSaved;
    expect(saved.base_rev).toBe("");
    expect(saved.doc).toMatchObject({ id: "synthetic", name: "Synthetic",
                                      transition: { fade_beats: 2 } });
    expect(Object.keys(saved.doc.palettes ?? {})).toEqual(["Cool", "Hot"]);
  });

  it("starts a template set as a copy of another", async () => {
    const { user, socket } = await menu("#studio/templates", /A template set/);
    const dialog = screen.getByRole("dialog", { name: "New template set" });
    await user.click(within(dialog).getByRole("radio", { name: /A copy of a set/ }));
    await user.selectOptions(within(dialog).getByLabelText("copy of"), "warmup");
    await user.clear(within(dialog).getByLabelText("name"));
    await user.type(within(dialog).getByLabelText("name"), "Warmup 2");
    await user.click(within(dialog).getByRole("button", { name: "Open it" }));
    const page = screen.getByRole("region", { name: "template sets" });
    expect(await within(page).findByLabelText("Chorus routine")).toHaveValue("fan-drop");
    await user.click(within(page).getByRole("button", { name: "Save" }));
    const saved = reply(socket, "template_save", true, { rev: "r:n" }) as unknown as SSaved;
    expect(saved.doc).toMatchObject({ id: "warmup-2", name: "Warmup 2" });
    expect(saved.doc.phrases).toEqual(clubDoc.phrases);
  });
});

describe("show settings", () => {
  it("edits show.json's live settings and saves with its rev", async () => {
    const user = userEvent.setup();
    const socket = await open("#studio/show");
    const page = await screen.findByRole("region", { name: "show settings" });
    expect(await within(page).findByLabelText("the show's template set")).toHaveValue("club");
    expect(within(page).getByLabelText("idle routine")).toHaveValue("idle-orbit");
    expect(within(page).getByRole("button", { name: "Saved" })).toBeDisabled();
    // Latency is the phone's: shown, not edited here.
    expect(within(page).getByText("-15 ms")).toBeInTheDocument();
    await user.clear(within(page).getByLabelText("grace seconds"));
    await user.type(within(page).getByLabelText("grace seconds"), "6");
    // 65 is past the most (60): the keystroke is ignored, and the 6 stays.
    await user.type(within(page).getByLabelText("grace seconds"), "5");
    expect(within(page).getByLabelText("grace seconds")).toHaveValue(6);
    await user.selectOptions(within(page).getByLabelText("follow default"), "armed");
    await user.click(within(page).getByRole("button", { name: "Save" }));
    const sent = reply(socket, "show_save", true, { rev: "r:show2" }) as unknown as {
      doc: { pause: { grace_s: number; idle_routine: string }; follow: { default: string } };
      base_rev: string };
    expect(sent.base_rev).toBe("r:show");
    expect(sent.doc.pause).toMatchObject({ grace_s: 6, idle_routine: "idle-orbit" });
    expect(sent.doc.follow.default).toBe("armed");
  });

  it("offers a way back when show.json changed underneath (the phone's latency)", async () => {
    const user = userEvent.setup();
    const socket = await open("#studio/show");
    const page = await screen.findByRole("region", { name: "show settings" });
    await user.selectOptions(await within(page).findByLabelText("pause policy"), "freeze");
    expect(within(page).queryByLabelText("idle routine")).toBeNull();
    await user.click(within(page).getByRole("button", { name: "Save" }));
    reply(socket, "show_save", false, undefined, "show.json changed since you opened it");
    expect(await within(page).findByRole("alert")).toHaveTextContent("changed since");
    await user.click(within(page).getByRole("button", { name: "Take the newer one" }));
    expect(within(page).getByLabelText("pause policy")).toHaveValue("idle");
  });

  it("says where the other outputs go, and saves them in show.json", async () => {
    const user = userEvent.setup();
    const socket = await open("#studio/show");
    const page = await screen.findByRole("region", { name: "show settings" });
    const outputs = await within(page).findByRole("region", { name: "other outputs" });
    // Nothing is sent anywhere until it is asked for.
    expect(within(outputs).getByLabelText("send OSC")).not.toBeChecked();
    expect(within(outputs).queryByLabelText("OSC port")).toBeNull();
    expect(within(outputs).getByLabelText("sending now")).toHaveTextContent(
      "This engine is sending: none of them.");
    await user.click(within(outputs).getByLabelText("send OSC"));
    // OSC has no port of its own: it starts on Resolume's, to be changed.
    expect(within(outputs).getByLabelText("OSC port")).toHaveValue(7000);
    expect(within(outputs).getByLabelText("OSC host")).toHaveAttribute("placeholder", "127.0.0.1");
    await user.type(within(outputs).getByLabelText("OSC host"), "192.168.1.20");
    await user.click(within(outputs).getByLabelText("send MIDI"));
    expect(within(outputs).getByLabelText("MIDI port")).toHaveAttribute("placeholder", "9123");
    await user.click(within(outputs).getByLabelText("send Timecode"));
    await user.selectOptions(within(outputs).getByLabelText("timecode fps"), "25");
    await user.click(within(page).getByRole("button", { name: "Save" }));
    const sent = reply(socket, "show_save", true, { rev: "r:show2" }) as unknown as {
      doc: { outputs: unknown; pause: unknown }; base_rev: string };
    expect(sent.base_rev).toBe("r:show");
    // An output left at its defaults is `{}`: on, with nothing to say.
    expect(sent.doc.outputs).toEqual({ osc: { port: 7000, host: "192.168.1.20" }, midi: {},
                                       timecode: { fps: 25 } });
    expect(sent.doc.pause).toEqual(SHOW_DOC.pause);
  });

  it("will not save an output that cannot be sent to, and says why", async () => {
    const user = userEvent.setup();
    showExtra = { show: { ...SHOW_DOC, outputs: { osc: { host: "10.0.0.5", port: 7000 },
                                                  midi: { port: 9200 } } } };
    await open("#studio/show");
    const page = await screen.findByRole("region", { name: "show settings" });
    const outputs = await within(page).findByRole("region", { name: "other outputs" });
    expect(within(outputs).getByLabelText("OSC host")).toHaveValue("10.0.0.5");
    expect(within(outputs).getByLabelText("MIDI port")).toHaveValue(9200);
    await user.clear(within(outputs).getByLabelText("OSC port"));
    expect(outputs).toHaveTextContent("OSC needs a port");
    expect(within(page).getByRole("button", { name: "Save" })).toBeDisabled();
    await user.type(within(outputs).getByLabelText("OSC port"), "8000");
    // A port is a whole number up to 65535: the keystroke past it is ignored.
    await user.type(within(outputs).getByLabelText("OSC port"), "0");
    expect(within(outputs).getByLabelText("OSC port")).toHaveValue(8000);
    expect(within(page).getByRole("button", { name: "Save" })).toBeEnabled();
    await user.clear(within(outputs).getByLabelText("OSC host"));
    await user.type(within(outputs).getByLabelText("OSC host"), "vj-laptop");
    expect(outputs).toHaveTextContent("OSC: give the machine's address");
    expect(within(page).getByRole("button", { name: "Save" })).toBeDisabled();
    // Turned off, it is out of the file, and nothing is left to object to.
    await user.click(within(outputs).getByLabelText("send OSC"));
    expect(within(page).getByRole("button", { name: "Save" })).toBeEnabled();
    expect(outputProblems({ osc: { host: "localhost", port: 7000 }, midi: {},
                            timecode: { host: "255.255.255.255" } })).toEqual([]);
    expect(outputProblems({ osc: {}, midi: { host: "300.1.1.1" } })).toHaveLength(2);
    // As the engine reads an address: no leading zeros, four parts.
    expect(outputProblems({ midi: { host: "010.0.0.5" } })).toHaveLength(1);
    expect(outputProblems({ midi: { host: "10.0.5" } })).toHaveLength(1);
    expect(outputProblems({ midi: { host: "0.0.0.0" } })).toEqual([]);
  });

  it("offers each output where the engine puts it when show.json does not say", () => {
    // outputs.json is written from engine/outputs.py: a default that moves
    // there cannot leave this page promising the old one.
    expect(Object.fromEntries(OUTPUTS.map((o) => [o.name, { host: o.host, port: o.port }])))
      .toEqual(outputDefaults.places);
    expect(TIMECODE_FPS).toEqual(outputDefaults.timecode_fps);
    expect(TIMECODE_FPS_DEFAULT).toBe(outputDefaults.timecode_fps_default);
  });

  it("says a machine's klights.local.json overrides the outputs, and when this engine's does", async () => {
    const socket = await open("#studio/show");
    const page = await screen.findByRole("region", { name: "show settings" });
    const outputs = await within(page).findByRole("region", { name: "other outputs" });
    // Always: these are the show's, and a machine can overrule them.
    expect(within(outputs).getByRole("note", { name: "what overrides these" })).toHaveTextContent(
      /A machine's klights\.local\.json overrides these\..*the venue's addresses win/);
    expect(within(outputs).queryByRole("status", { name: "overridden on this engine" })).toBeNull();
    // This engine's own file sets OSC: said, with where it really goes.
    act(() => socket.push(stateWith((st) => {
      st.outputs = { osc: { target: "10.0.0.5:7000", sent: 3, errors: 0, last_error: null, on: 0 },
                     midi: null, timecode: null,
                     problems: ["outputs.timecode: fps 60 must be 24, 25, 29.97 or 30; timecode is off"],
                     local: ["osc", "timecode"] };
    })));
    expect(within(outputs).getByRole("status", { name: "overridden on this engine" }))
      .toHaveTextContent("This engine's klights.local.json sets OSC and Timecode.");
    expect(within(outputs).getByLabelText("sending now")).toHaveTextContent(
      /This engine is sending: OSC to 10\.0\.0\.5:7000\..*timecode is off/);
  });
});

describe("track files", () => {
  async function library() {
    const user = userEvent.setup();
    const socket = await open("#studio");
    const page = await screen.findByRole("region", { name: "tracks" });
    await within(page).findByText("synthetic 128");
    return { user, socket, page };
  }
  const details = () => screen.getByRole("complementary", { name: "details" });
  const menu = async (user: ReturnType<typeof userEvent.setup>, item: string, title = "synthetic 128") => {
    await user.click(within(details()).getByRole("button", { name: `more for ${title}` }));
    return within(details()).getByRole("menuitem", { name: new RegExp(`^${item}`) });
  };
  const on = (title: string, artist: string, track_id: string | null) => stateWith((st) => {
    st.track = { ...st.track!, state: "playing", title, artist, source: "blt", deck: "1",
                 match: { track_id, via: track_id ? "title_artist_album" : "none",
                          candidates: track_id ? [track_id] : [], has_timeline: !!track_id,
                          stale: false } };
  });

  it("removes a track from the show, after saying exactly which files go", async () => {
    trackExtra = { has_waveform: true };
    const { user, socket } = await library();
    await user.click(await menu(user, "Remove from the show…"));
    const confirm = within(details()).getByRole("group", { name: "confirm remove track" });
    const files = within(confirm).getByRole("list", { name: "files to delete" });
    expect(within(files).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "tracks/synth-128.json",
      "timelines/synth-128.json · its timeline, 7 lanes, 13 clips and points",
      "waveforms/synth-128.json"]);
    expect(confirm).toHaveTextContent(/audio file and rekordbox are not touched/);
    expect(confirm).toHaveTextContent(/its timeline cannot be brought back/);
    expect(socket.sent.some((c) => c.type === "track_delete")).toBe(false);
    await user.click(within(confirm).getByRole("button", { name: "Remove the track" }));
    const sent = reply(socket, "track_delete", true, {
      deleted: ["timelines/synth-128.json", "waveforms/synth-128.json", "tracks/synth-128.json"] });
    // Both revs: the track's, and its timeline's, so neither goes unseen.
    expect(sent).toMatchObject({ track: "synth-128", base_rev: "r:t", timeline_rev: TIMELINE_REV });
    expect(await screen.findByText("Removed synthetic 128 from the show: timelines/synth-128.json, "
      + "waveforms/synth-128.json, tracks/synth-128.json.")).toBeInTheDocument();
  });

  it("lists only the files a track has, and can be talked out of it", async () => {
    const { user, socket, page } = await library();
    await user.click(within(page).getByRole("button", { name: /Night Drive/ }));
    await user.click(await menu(user, "Remove from the show…", "Night Drive"));
    const confirm = within(details()).getByRole("group", { name: "confirm remove track" });
    expect(within(confirm).getAllByRole("listitem").map((li) => li.textContent))
      .toEqual(["tracks/kolsch-night-drive.json"]);
    expect(confirm).not.toHaveTextContent(/cannot be brought back/);
    await user.click(within(confirm).getByRole("button", { name: "Keep it" }));
    expect(within(details()).queryByRole("group", { name: "confirm remove track" })).toBeNull();
    expect(socket.sent.some((c) => c.type === "track_delete")).toBe(false);
    // With no timeline there is none to delete, and the menu says so.
    const item = await menu(user, "Delete its timeline…", "Night Drive");
    expect(item).toBeDisabled();
    expect(item).toHaveTextContent("It has none");
  });

  it("does not offer to remove the track on the deck, nor the one Studio is driving", async () => {
    const { user, socket } = await library();
    act(() => socket.push(on("synthetic 128", "kLights", "synth-128")));
    let item = await menu(user, "Remove from the show…");
    expect(item).toBeDisabled();
    expect(item).toHaveTextContent("It is on the deck now");
    await user.keyboard("{Escape}");
    act(() => socket.push(stateWith((st) => {
      st.preview = { client: "other", name: "laptop", track_id: "synth-128", draft: false,
                     playing: true, ready: true };
    })));
    item = await menu(user, "Remove from the show…");
    expect(item).toBeDisabled();
    expect(item).toHaveTextContent("Studio is driving the rig on it");
  });

  it("says why when the engine will not remove it", async () => {
    const { user, socket } = await library();
    await user.click(await menu(user, "Remove from the show…"));
    await user.click(within(details()).getByRole("button", { name: "Remove the track" }));
    reply(socket, "track_delete", false, undefined,
          "'synth-128' cannot be removed while it is playing: it is the track on the deck now (blt)");
    expect(await within(details()).findByRole("alert")).toHaveTextContent("while it is playing");
    // Still there to try again: nothing was taken away.
    expect(within(details()).getByRole("group", { name: "confirm remove track" })).toBeInTheDocument();
  });

  it("deletes a track's timeline and keeps the track", async () => {
    const { user, socket } = await library();
    await user.click(await menu(user, "Delete its timeline…"));
    const confirm = within(details()).getByRole("group", { name: "confirm delete timeline" });
    expect(confirm).toHaveTextContent("Delete timelines/synth-128.json (7 lanes, 13 clips and points)?");
    expect(confirm).toHaveTextContent(/The track stays in the show, and the Club template set lights it again/);
    expect(confirm).not.toHaveTextContent(/playing now/);
    await user.click(within(confirm).getByRole("button", { name: "Delete the timeline" }));
    const sent = reply(socket, "timeline_delete", true, { deleted: "timelines/synth-128.json" });
    expect(sent).toMatchObject({ track: "synth-128", base_rev: TIMELINE_REV });
    expect(await screen.findByText("Deleted timelines/synth-128.json. synthetic 128 is still in the show."))
      .toBeInTheDocument();
    expect(socket.sent.some((c) => c.type === "track_delete")).toBe(false);
  });

  it("says a playing track keeps its timeline for this play, and what the engine refuses", async () => {
    const { user, socket } = await library();
    act(() => socket.push(on("synthetic 128", "kLights", "synth-128")));
    await user.click(await menu(user, "Delete its timeline…"));
    const confirm = within(details()).getByRole("group", { name: "confirm delete timeline" });
    expect(confirm).toHaveTextContent(/It is playing now: this play keeps the timeline it started with/);
    await user.click(within(confirm).getByRole("button", { name: "Delete the timeline" }));
    reply(socket, "timeline_delete", false, undefined,
          "synth-128.json changed since you opened it (another machine, MCP, or another tab saved it)");
    expect(await within(details()).findByRole("alert")).toHaveTextContent("changed since");
  });

  it("links a track to another description, typed in", async () => {
    const { user, socket } = await library();
    await user.click(await menu(user, "Link another description…"));
    const task = within(details()).getByRole("group", { name: "link a description" });
    expect(within(task).getByLabelText("title on the deck")).toHaveFocus();
    // Nothing is playing: there is only the typed way, and it needs a title.
    expect(within(task).queryByRole("button", { name: "Link what is playing" })).toBeNull();
    expect(within(task).getByRole("button", { name: "Link it" })).toBeDisabled();
    await user.type(within(task).getByLabelText("title on the deck"), " Synthetic 128 (Guest Edit) ");
    await user.type(within(task).getByLabelText("artist on the deck"), "kLights");
    await user.click(within(task).getByRole("button", { name: "Link it" }));
    const sent = reply(socket, "track_link", true, { queued: true, track_id: "synth-128",
                                                     applies: "next_play" });
    expect(sent).toMatchObject({ track_id: "synth-128", title: "Synthetic 128 (Guest Edit)",
                                 artist: "kLights", album: "" });
    // Queued, not yet written: it says what was asked and where it will show.
    expect(await screen.findByText('Linking "Synthetic 128 (Guest Edit)" to synthetic 128. '
      + "It shows under Also answers to once the engine has written it, and applies from the "
      + "track's next play.")).toBeInTheDocument();
  });

  it("links what a deck is playing, taking the deck's own description", async () => {
    const { user, socket } = await library();
    act(() => socket.push(on("Unknown Guest Tune", "Guest DJ", null)));
    await user.click(await menu(user, "Link another description…"));
    const task = within(details()).getByRole("group", { name: "link a description" });
    expect(task).toHaveTextContent("Playing now: Unknown Guest Tune · Guest DJ (not matched)");
    await user.click(within(task).getByRole("button", { name: "Link what is playing" }));
    const sent = reply(socket, "track_link", true, { queued: true, track_id: "synth-128",
                                                     applies: "next_play" });
    // No description of its own: the engine takes the deck's, signature and all.
    expect(sent).toEqual({ type: "track_link", track_id: "synth-128", id: (sent as { id?: string }).id });
    expect(await screen.findByText(/Linking what is playing \("Unknown Guest Tune"\) to synthetic 128/))
      .toBeInTheDocument();
  });

  it("does not offer what is playing when it is this track, and says what the engine refuses", async () => {
    trackExtra = { aliases: [{ title: "Synth (Guest Copy)", artist: "kLights", album: "" }] };
    const { user, socket } = await library();
    // What it already answers to is in the panel.
    const also = within(details()).getByRole("region", { name: "also answers to" });
    expect(within(also).getByRole("listitem")).toHaveTextContent("Synth (Guest Copy) · kLights");
    act(() => socket.push(on("synthetic 128", "kLights", "synth-128")));
    await user.click(await menu(user, "Link another description…"));
    const task = within(details()).getByRole("group", { name: "link a description" });
    expect(within(task).queryByRole("button", { name: "Link what is playing" })).toBeNull();
    await user.type(within(task).getByLabelText("title on the deck"), "Night Drive");
    await user.keyboard("{Enter}");
    reply(socket, "track_link", false, undefined,
          "that description already leads to 'kolsch-night-drive' (tracks/kolsch-night-drive.json)");
    expect(await within(details()).findByRole("alert")).toHaveTextContent("already leads to");
    expect(within(task).getByLabelText("title on the deck")).toHaveValue("Night Drive");
  });
});

describe("show folder problems", () => {
  const PROBLEMS: FolderProblem[] = [
    { level: "error", file: "routines/torn.json", text: "is not valid JSON: Expecting value at line 1, column 1" },
    { level: "error", file: "routines/fan-drop.json", text: "is not valid JSON: Expecting value at line 3, column 9" },
    { level: "warning", file: "tracks/synth-128 (conflicted copy).json",
      text: "looks like a sync conflict copy and is not loaded; merge it into the original by hand and delete it" },
    { level: "warning", file: "routines/fan-drop.json", text: "kept the last good version until the file is fixed" },
    { level: "warning", file: "timelines/synth-128.json",
      text: "item 'drop' uses routine 'gone', which is not in routines/" },
    { level: "warning", file: "timelines/ghost.json",
      text: "track 'ghost' is not in tracks/ -- prep it, or it can never match" },
    { level: "warning", file: "templates/club.json", text: "uses routine 'gone', which is not in routines/" },
    { level: "warning", file: "show.json", text: "names idle routine 'nope', which is not in routines/" },
  ];
  const broken = () => ({
    errors: PROBLEMS.filter((p) => p.level === "error").map((p) => `${p.file}: ${p.text}`),
    warnings: PROBLEMS.filter((p) => p.level === "warning").map((p) => `${p.file} ${p.text}`),
    failed: { "routines/fan-drop.json": "fan-drop.json: is not valid JSON" }, problems: PROBLEMS });

  it("links a file to the page that edits it, where there is one", () => {
    const pages = { tracks: ["synth-128"], routines: ["fan-drop"], templates: ["club"], palettes: ["hot"] };
    expect(pageFor("show.json", pages)).toBe("#studio/show");
    expect(pageFor("timelines/synth-128.json", pages)).toBe("#studio/track/synth-128");
    expect(pageFor("tracks/synth-128.json", pages)).toBe("#studio/track/synth-128");
    expect(pageFor("waveforms/synth-128.json", pages)).toBe("#studio/track/synth-128");
    expect(pageFor("routines/fan-drop.json", pages)).toBe("#studio/routine/fan-drop");
    expect(pageFor("templates/club.json", pages)).toBe("#studio/templates/club");
    expect(pageFor("palettes/hot.json", pages)).toBe("#studio/palettes");
    // Nothing to open: a file that never loaded, a timeline whose track is
    // not there, a conflict copy, a problem about no file at all.
    expect(pageFor("routines/torn.json", pages)).toBeNull();
    expect(pageFor("timelines/ghost.json", pages)).toBeNull();
    expect(pageFor("tracks/synth-128 (conflicted copy).json", pages)).toBeNull();
    expect(pageFor(null, pages)).toBeNull();
    // An engine that sends only the sentences: shown whole, errors first.
    const old = { errors: ["routines/a.json: broken"], warnings: ["show.json names x"] } as ShowSummary;
    expect(problemsOf(old)).toEqual([
      { level: "error", file: null, text: "routines/a.json: broken" },
      { level: "warning", file: null, text: "show.json names x" }]);
    expect(problemsOf(null)).toEqual([]);
  });

  it("puts the folder's errors and warnings over the track list, each with its file", async () => {
    const user = userEvent.setup();
    showExtra = broken();
    await open("#studio");
    const box = await screen.findByRole("region", { name: "show folder problems" });
    expect(box).toHaveTextContent("The show folder has 2 errors and 6 warnings.");
    expect(box).toHaveTextContent("1 file is broken and playing its last good version.");
    // Errors are shown without being asked for.
    const list = await within(box).findByRole("list", { name: "problems" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(8);
    expect(rows[0]).toHaveTextContent("Error" + "routines/torn.json is not valid JSON");
    expect(rows[4]).toHaveTextContent(
      "Warning" + "timelines/synth-128.json item 'drop' uses routine 'gone', which is not in routines/");
    // Each file with a page links to it...
    await waitFor(() => expect(within(list).getByRole("link", { name: "timelines/synth-128.json" }))
      .toHaveAttribute("href", "#studio/track/synth-128"));
    expect(within(list).getAllByRole("link", { name: "routines/fan-drop.json" })[0])
      .toHaveAttribute("href", "#studio/routine/fan-drop");
    expect(within(list).getByRole("link", { name: "templates/club.json" }))
      .toHaveAttribute("href", "#studio/templates/club");
    expect(within(list).getByRole("link", { name: "show.json" })).toHaveAttribute("href", "#studio/show");
    // ...and one with none is named all the same.
    expect(within(list).queryByRole("link", { name: "routines/torn.json" })).toBeNull();
    expect(within(list).queryByRole("link", { name: "timelines/ghost.json" })).toBeNull();
    expect(within(list).getByText("tracks/synth-128 (conflicted copy).json")).toBeInTheDocument();
    await user.click(within(box).getByRole("button", { name: /The show folder has/ }));
    expect(within(box).queryByRole("list", { name: "problems" })).toBeNull();
  });

  it("keeps warnings alone folded until asked, and says nothing over a clean folder", async () => {
    const user = userEvent.setup();
    const only = PROBLEMS.filter((p) => p.level === "warning" && p.file === "show.json");
    showExtra = { errors: [], warnings: ["show.json names idle routine"], problems: only };
    await open("#studio");
    const box = await screen.findByRole("region", { name: "show folder problems" });
    expect(box).toHaveTextContent("The show folder has 1 warning.");
    expect(box).not.toHaveTextContent(/last good version/);
    expect(within(box).queryByRole("list", { name: "problems" })).toBeNull();
    await user.click(within(box).getByRole("button", { name: /The show folder has 1 warning/ }));
    expect(within(box).getByRole("list", { name: "problems" })).toHaveTextContent(
      "show.json names idle routine 'nope'");
    cleanup();
    showExtra = {};
    await open("#studio");
    await within(await screen.findByRole("region", { name: "tracks" })).findByText("synthetic 128");
    expect(screen.queryByRole("region", { name: "show folder problems" })).toBeNull();
  });

  it("shows them on the Show settings page too, and says so when there are none", async () => {
    showExtra = broken();
    await open("#studio/show");
    const page = await screen.findByRole("region", { name: "show settings" });
    const box = await within(page).findByRole("region", { name: "show folder problems" });
    expect(within(box).getByRole("list", { name: "problems" })).toHaveTextContent("routines/torn.json");
    cleanup();
    showExtra = {};
    await open("#studio/show");
    const clean = await screen.findByRole("region", { name: "show settings" });
    await within(clean).findByLabelText("the show's template set");
    expect(within(clean).getByText("The show folder loads with no errors or warnings."))
      .toBeInTheDocument();
  });
});

describe("rekordbox collection", () => {
  async function browse(hash = "#studio/rekordbox") {
    const user = userEvent.setup();
    const socket = await open(hash);
    const sidebar = screen.getByRole("navigation", { name: "Studio" });
    await user.click(within(sidebar).getByRole("button", { name: "Browse rekordbox" }));
    const region = await screen.findByRole("region", { name: "rekordbox collection" });
    await within(region).findByRole("table");
    return { user, socket, region, sidebar };
  }

  it("is read only when asked: a big collection is a megabyte", async () => {
    await open("#studio");
    await screen.findByText("synthetic 128");
    const asked = (vi.mocked(fetch).mock.calls as unknown as [string][])
      .map(([url]) => new URL(url, "http://engine").pathname);
    expect(asked).not.toContain("/api/rekordbox");
  });

  it("lists every track, and says which are in the show, unanalysed or streamed", async () => {
    const { region, sidebar } = await browse();
    const table = within(region).getByRole("table");
    expect(within(table).getAllByRole("row")).toHaveLength(5);   // header + 4
    expect(within(table).getByRole("link", { name: "open synthetic 128" }))
      .toHaveAttribute("href", "#studio/track/synth-128");
    expect(within(table).getByLabelText("tick Raw Demo")).toBeDisabled();
    expect(within(table).getByText("not analysed")).toBeInTheDocument();
    expect(within(table).getByText("streaming")).toBeInTheDocument();
    expect(within(sidebar).getByLabelText("smart Smart")).toHaveAttribute("aria-disabled", "true");
    const coverage = screen.getByRole("region", { name: "coverage" });
    expect(within(coverage).getByText("Own timeline").closest("div")).toHaveTextContent("1");
  });

  it("browses folder, then playlist, then its tracks; and searches the way the matcher compares", async () => {
    const { user, sidebar } = await browse();
    const tree = within(sidebar).getByRole("navigation", { name: "playlists" });
    expect(within(tree).queryByLabelText("playlist Friday")).toBeNull();
    await user.click(within(tree).getByLabelText("folder Gigs"));
    await user.click(within(tree).getByLabelText("playlist Friday"));
    expect(location.hash).toBe("#studio/rekordbox/11");
    const region = await screen.findByRole("region", { name: "rekordbox collection" });
    expect(within(region).getByRole("heading", { name: "Friday" })).toBeInTheDocument();
    const table = within(region).getByRole("table");
    expect(within(table).getAllByRole("row")).toHaveLength(3);
    expect(within(table).getByText("Night Drive")).toBeInTheDocument();
    expect(within(table).queryByText("Streamed Tune")).toBeNull();
    await user.type(within(region).getByLabelText("search rekordbox"), "kolsch night");
    expect(within(table).getAllByRole("row")).toHaveLength(2);
    expect(within(table).getByText("Night Drive")).toBeInTheDocument();
  });

  it("adds the ticked tracks to the show and drafts each a timeline in one go", async () => {
    const { user, socket, region } = await browse();
    const add = within(region).getByRole("button", { name: /to the show/ });
    expect(add).toBeDisabled();
    await user.click(within(region).getByLabelText("tick Night Drive"));
    await user.click(within(region).getByLabelText("tick Streamed Tune"));
    await user.click(within(region).getByRole("button", { name: "Add 2 to the show" }));
    const dialog = screen.getByRole("dialog", { name: "Add 2 tracks to the show" });
    expect(within(dialog).getByRole("button", { name: /drafted from a template set/ }))
      .toHaveAttribute("aria-pressed", "true");
    await user.click(within(dialog).getByRole("button", { name: "Add 2 to the show" }));
    const sent = reply(socket, "rekordbox_prep", true, {
      results: [{ status: "created", track_id: "kolsch-night-drive", rekordbox_ids: [102],
                  title: "Night Drive", artist: "Kölsch", signature: true, notes: [] },
                { status: "created", track_id: "streamer-streamed-tune", rekordbox_ids: [104],
                  title: "Streamed Tune", artist: "Streamer", signature: false,
                  notes: ["a streaming track: there is no file for the designer to play"] }],
      skipped: [] }) as Command & { ids: number[] };
    expect(sent.ids).toEqual([102, 104]);
    // Each new track is drafted and saved as a new file, one after the other.
    await waitFor(() => expect(socket.sent.filter((c) => c.type === "timeline_save")).toHaveLength(1));
    reply(socket, "timeline_save", true, { rev: "r:1" });
    await waitFor(() => expect(socket.sent.filter((c) => c.type === "timeline_save")).toHaveLength(2));
    const second = reply(socket, "timeline_save", true, { rev: "r:2" }) as unknown as TSaved;
    expect(second.doc.track).toBe("streamer-streamed-tune");
    const progress = within(dialog).getByRole("list", { name: "progress" });
    await waitFor(() => expect(within(progress).getAllByText(/drafted 8 clips from Club/)).toHaveLength(2));
    expect(progress).toHaveTextContent(/no CDJ signature/);
    expect(progress).toHaveTextContent(/no file for the designer to play/);
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(within(region).getByRole("button", { name: "Add to the show" })).toBeDisabled();
  });

  it("can just add tracks, with no timeline yet", async () => {
    const { user, socket, region } = await browse();
    await user.click(within(region).getByLabelText("tick Night Drive"));
    await user.click(within(region).getByRole("button", { name: "Add 1 to the show" }));
    const dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: /Just add it/ }));
    await user.click(within(dialog).getByRole("button", { name: "Add 1 to the show" }));
    reply(socket, "rekordbox_prep", true, {
      results: [{ status: "created", track_id: "kolsch-night-drive", rekordbox_ids: [102],
                  title: "Night Drive", artist: "Kölsch", signature: true, notes: [] }],
      skipped: [] });
    expect(await within(dialog).findByText(/in the show, no timeline yet/)).toBeInTheDocument();
    expect(socket.sent.some((c) => c.type === "timeline_save")).toBe(false);
  });

  it("keeps the ticks when the dialog is cancelled", async () => {
    const { user, region } = await browse();
    await user.click(within(region).getByLabelText("tick Night Drive"));
    await user.click(within(region).getByRole("button", { name: "Add 1 to the show" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(within(region).getByLabelText("tick Night Drive")).toBeChecked();
    // Escape closes it too, and keeps them as well.
    await user.click(within(region).getByRole("button", { name: "Add 1 to the show" }));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(within(region).getByLabelText("tick Night Drive")).toBeChecked();
  });

  it("starts only the tracks the prep created: one ticked again is only re-prepped", async () => {
    const { user, socket, region } = await browse();
    await user.click(within(region).getByLabelText("tick Night Drive"));
    await user.click(within(region).getByLabelText("tick Streamed Tune"));
    await user.click(within(region).getByRole("button", { name: "Add 2 to the show" }));
    const dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Add 2 to the show" }));
    reply(socket, "rekordbox_prep", true, {
      results: [{ status: "updated", track_id: "kolsch-night-drive", rekordbox_ids: [102],
                  title: "Night Drive", artist: "Kölsch", signature: true, notes: [] },
                { status: "created", track_id: "streamer-streamed-tune", rekordbox_ids: [104],
                  title: "Streamed Tune", artist: "Streamer", signature: false, notes: [] }],
      skipped: [] });
    await waitFor(() => expect(socket.sent.filter((c) => c.type === "timeline_save")).toHaveLength(1));
    const saved = reply(socket, "timeline_save", true, { rev: "r:1" }) as unknown as TSaved;
    expect(saved.doc.track).toBe("streamer-streamed-tune");
    expect(await within(dialog).findByText(/already in the show, so left as it was/)).toBeInTheDocument();
  });

  it("shows what the engine said when it cannot prep", async () => {
    const { user, socket, region } = await browse();
    await user.click(within(region).getByLabelText("tick Night Drive"));
    await user.click(within(region).getByRole("button", { name: "Add 1 to the show" }));
    const dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Add 1 to the show" }));
    reply(socket, "rekordbox_prep", false, undefined,
          "a prep from rekordbox is already running; wait for it");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("already running");
  });

  it("says why when rekordbox cannot be read, in the bridge's words", async () => {
    rekordbox = [503, { error: "master.db is encrypted and no key was given: set RB_CIPHER_KEY" }];
    const user = userEvent.setup();
    await open("#studio/rekordbox");
    const page = await screen.findByRole("region", { name: "rekordbox collection" });
    await user.click(within(page).getByRole("button", { name: "Browse rekordbox" }));
    expect((await screen.findAllByRole("alert"))[0]).toHaveTextContent("set RB_CIPHER_KEY");
  });

  it("finds a track by name when the console sends someone to add it", async () => {
    await open("#studio/rekordbox?find=Night%20Drive");
    const region = await screen.findByRole("region", { name: "rekordbox collection" });
    const table = await within(region).findByRole("table");
    expect(within(region).getByLabelText("search rekordbox")).toHaveValue("Night Drive");
    expect(within(table).getAllByRole("row")).toHaveLength(2);
  });
});

describe("look library", () => {
  type LookSent = { look: { name: string; block: string; args: Record<string, unknown>;
                            groups: string[]; notes?: string };
                    was?: string; base_rev: string };
  async function library() {
    const user = userEvent.setup();
    const socket = await open("#studio/looks");
    const page = await screen.findByRole("region", { name: "looks" });
    await within(page).findByRole("button", { name: "Lazy Orbit" });
    return { user, socket, page };
  }
  const aside = () => screen.getByRole("complementary", { name: "details" });
  const pick = async (user: ReturnType<typeof userEvent.setup>, page: HTMLElement, name: string) => {
    await user.click(within(page).getByRole("button", { name }));
    return within(aside()).getByLabelText("selected look");
  };

  it("lists every look of the rig with what it is and what names it", async () => {
    const { page } = await library();
    expect(within(page).getByText(/5 looks on/)).toHaveTextContent(
      "3 are built from a block and are edited here; 2 are stored tables from QLC+");
    const row = (name: string) => within(page).getByRole("button", { name }).closest("tr")!;
    expect(row("Lazy Orbit")).toHaveTextContent("orbit block");
    expect(row("Lazy Orbit")).toHaveTextContent("1 cue · 1 preset · 1 routine · 1 set");
    expect(row("Lazy Circle")).toHaveTextContent("a route through stored positions · 8 steps over 16 bars");
    expect(row("Lazy Circle")).toHaveTextContent("Hidden");
    expect(row("Lazy Circle")).toHaveTextContent("1 timeline");
    expect(row("MH Red")).toHaveTextContent("stored");
    expect(row("Heads - Ball")).toHaveTextContent("takes over");
    expect(row("Duo Pink/Cyan")).toHaveTextContent("nothing");
    // The nav counts them, under the rig rather than the show folder.
    expect(within(screen.getByRole("navigation", { name: "Studio" }))
      .getByRole("link", { name: /^Looks/ })).toHaveTextContent("5");
  });

  it("filters by slot, by kind and by name", async () => {
    const { user, page } = await library();
    const names = () => within(page).getAllByRole("row").slice(1)
      .map((r) => within(r).getAllByRole("button")[0]!.textContent);
    expect(names()).toEqual(["Duo Pink/Cyan", "Heads - Ball", "Lazy Circle", "Lazy Orbit", "MH Red"]);
    await user.click(within(page).getByRole("button", { name: /^Color/ }));
    expect(names()).toEqual(["Duo Pink/Cyan", "MH Red"]);
    await user.click(within(page).getByRole("button", { name: /^Stored/ }));
    expect(names()).toEqual(["MH Red"]);
    await user.click(within(page).getByRole("button", { name: /^All/ }));
    await user.click(within(page).getByRole("button", { name: /^Hidden/ }));
    expect(names()).toEqual(["Lazy Circle"]);
    await user.click(within(page).getByRole("button", { name: /^Every kind/ }));
    await user.type(within(page).getByLabelText("filter looks"), "orbit");
    expect(names()).toEqual(["Lazy Orbit"]);
    await user.clear(within(page).getByLabelText("filter looks"));
    await user.selectOptions(within(page).getByLabelText("sort looks"), "picker");
    expect(names()[0]).toBe("MH Red");
  });

  it("files a chase's own steps away until they are asked for, or searched for", async () => {
    looksList = { ...LOOKS, looks: [...LOOKS.looks,
      { ...LOOK, name: "Lazy Circle Step 1", slot: "movement", kind: "pose", source: "stored",
        step_of: "Lazy Circle", stored: { what: "a stored position for each head" } }] };
    const { user, page } = await library();
    expect(within(page).getByText(/6 looks on/)).toBeInTheDocument();
    expect(within(page).queryByRole("button", { name: "Lazy Circle Step 1" })).toBeNull();
    await user.type(within(page).getByLabelText("filter looks"), "step 1");
    expect(within(page).getByRole("button", { name: "Lazy Circle Step 1" }).closest("tr")!)
      .toHaveTextContent("a step of Lazy Circle");
    await user.clear(within(page).getByLabelText("filter looks"));
    await user.click(within(page).getByRole("checkbox", { name: /Chase steps/ }));
    expect(within(page).getByRole("button", { name: "Lazy Circle Step 1" })).toBeInTheDocument();
  });

  it("shows as swatches only what a block declares as a color", async () => {
    looksList = { ...LOOKS, looks: [...LOOKS.looks,
      { ...LOOK, name: "Corners", slot: "movement", kind: "path", source: "block",
        block: "aim_points", supersedes: false,
        // Room points: three numbers in 0..1 each, and not colors.
        args: { points: [[0.5, 0.5, 0], [1, 1, 0], [0, 1, 0.5]], bars: 8 } }] };
    const { page } = await library();
    const row = (name: string) => within(page).getByRole("button", { name }).closest("tr")!;
    expect(row("Corners").querySelector(".s-swatches")).toBeNull();
    expect(row("Duo Pink/Cyan").querySelectorAll(".s-swatches > i")).toHaveLength(2);
    expect(row("MH Red").querySelectorAll(".s-swatches > i")).toHaveLength(1);
  });

  it("keeps what is unsaved on one look while another is looked at", async () => {
    const { user, page } = await library();
    let panel = await pick(user, page, "Lazy Orbit");
    const radius = within(panel).getByLabelText("radius");
    await user.clear(radius);
    await user.type(radius, "30");
    panel = await pick(user, page, "Duo Pink/Cyan");
    expect(within(panel).queryByText("Unsaved")).toBeNull();
    // The list says which look is holding an edit...
    const row = (name: string) => within(page).getByRole("button", { name }).closest("tr")!;
    expect(row("Lazy Orbit")).toHaveTextContent("Unsaved");
    expect(row("Duo Pink/Cyan")).not.toHaveTextContent("Unsaved");
    // ...and going back finds it as it was left.
    panel = await pick(user, page, "Lazy Orbit");
    expect(within(panel).getByLabelText("radius")).toHaveValue(30);
    expect(within(panel).getByRole("button", { name: "Save the look" })).toBeEnabled();
    await user.click(within(panel).getByRole("button", { name: "Revert" }));
    expect(within(panel).getByLabelText("radius")).toHaveValue(18.75);
    expect(row("Lazy Orbit")).not.toHaveTextContent("Unsaved");
  });

  it("changes a block look's argument and saves it with the rev it read", async () => {
    const { user, socket, page } = await library();
    const panel = await pick(user, page, "Lazy Orbit");
    expect(within(panel).getByText(/Block look · Movement/)).toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "Save the look" })).toBeNull();
    const radius = within(panel).getByLabelText("radius");
    expect(radius).toHaveValue(18.75);
    await user.clear(radius);
    await user.type(radius, "30");
    expect(within(panel).getByText("Unsaved")).toBeInTheDocument();
    // The rig plays the saved look, so it is not offered half-changed.
    expect(within(panel).getByRole("button", { name: "Play it on the rig" })).toBeDisabled();
    await user.click(within(panel).getByRole("button", { name: "Save the look" }));
    const sent = reply(socket, "look_save", true, { rev: "r:2", name: "Lazy Orbit", warnings: [],
                                                    cues: 0, presets: 0 }) as unknown as LookSent;
    expect(sent.was).toBe("Lazy Orbit");
    expect(sent.base_rev).toBe("r:looks");
    expect(sent.look).toEqual({ name: "Lazy Orbit", block: "orbit", groups: ["corner movers"],
                                args: { radius: 30, elongation: 0.925, bars: 16, spread: 1 },
                                notes: "The ported Lazy Circle, as a block." });
    expect(await screen.findByText(/Saved Lazy Orbit/)).toBeInTheDocument();
  });

  it("renames a look with the save, and says what followed the name", async () => {
    const { user, socket, page } = await library();
    const panel = await pick(user, page, "Lazy Orbit");
    await user.type(within(panel).getByLabelText("look name"), " Wide");
    await user.click(within(panel).getByRole("button", { name: "Save and rename" }));
    // Before it is done: what else the rename will rewrite.
    expect(within(panel).getByText(
      "Renaming also rewrites what names it: 1 cue · 1 preset · 1 routine · 1 set."))
      .toBeInTheDocument();
    const sent = reply(socket, "look_save", true, {
      rev: "r:2", name: "Lazy Orbit Wide", warnings: [], cues: 1, presets: 1,
      written: ["routines/idle-orbit.json", "templates/club.json"] }) as unknown as LookSent;
    expect(sent).toMatchObject({ was: "Lazy Orbit", look: { name: "Lazy Orbit Wide" } });
    expect(await screen.findByText("Renamed Lazy Orbit to Lazy Orbit Wide, and moved what named "
      + "it: 1 cue, 1 preset, 2 show files.")).toBeInTheDocument();
  });

  it("refuses a name another look has, before the engine is asked", async () => {
    const { user, page } = await library();
    const panel = await pick(user, page, "Lazy Orbit");
    const name = within(panel).getByLabelText("look name");
    await user.clear(name);
    await user.type(name, "MH Red");
    expect(within(panel).getByText("There is already a look called MH Red.")).toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: "Save and rename" })).toBeDisabled();
  });

  it("shows a look's color whichever way it is written, and stores a picked one as the console's sliders read it", async () => {
    const { user, socket, page } = await library();
    const panel = await pick(user, page, "Duo Pink/Cyan");
    const a = within(panel).getByLabelText("color_a direct color");
    expect(a).toHaveValue("#ff3380");
    fireEvent.change(a, { target: { value: "#00ff00" } });
    await user.click(within(within(panel).getByRole("group", { name: "color_b" }))
      .getByRole("button", { name: "accent" }));
    await user.click(within(panel).getByRole("button", { name: "Save the look" }));
    const sent = reply(socket, "look_save", true, { rev: "r:2" }) as unknown as LookSent;
    expect(sent.look.args).toMatchObject({ color_a: [0, 1, 0], color_b: "@accent" });
  });

  it("picks the fixtures a look writes", async () => {
    const { user, socket, page } = await library();
    const panel = await pick(user, page, "Duo Pink/Cyan");
    const groups = within(panel).getByRole("group", { name: "fixture groups" });
    expect(within(groups).getByRole("button", { name: "corner movers" })).toHaveAttribute("aria-pressed", "true");
    await user.click(within(groups).getByRole("button", { name: "pinspots" }));
    await user.click(within(groups).getByRole("button", { name: "corner movers" }));
    await user.click(within(panel).getByRole("button", { name: "Save the look" }));
    const sent = reply(socket, "look_save", true, { rev: "r:2", warnings: ["nothing on this rig is tagged 'x'"] }) as
      unknown as LookSent;
    expect(sent.look.groups).toEqual(["pinspots"]);
    // What the engine warns about a save is said, not dropped.
    expect(await within(aside()).findByText(/nothing on this rig is tagged/)).toBeInTheDocument();
  });

  it("another block starts from that block's own defaults", async () => {
    const { user, page } = await library();
    const panel = await pick(user, page, "Lazy Orbit");
    const block = within(panel).getByLabelText("block");
    // Only blocks of its own slot: a look that changed slot would leave every
    // cue naming it in the wrong one.
    expect(within(block).queryByRole("option", { name: "solid" })).toBeNull();
    await user.selectOptions(block, "pendulum");
    expect(within(panel).getByLabelText("width")).toHaveValue(30);
    expect(within(panel).queryByLabelText("radius")).toBeNull();
  });

  it("takes what the console has dialled in, to save as the look", async () => {
    const { user, socket, page } = await library();
    const panel = await pick(user, page, "Lazy Orbit");
    act(() => socket.push(stateWith((s) => { s.look_params = { "Lazy Orbit": { radius: 12 } }; })));
    expect(await within(panel).findByText("The console has it turned.")).toBeInTheDocument();
    await user.click(within(panel).getByRole("button", { name: "Take the console's values" }));
    expect(within(panel).getByLabelText("radius")).toHaveValue(12);
    expect(within(panel).getByText("Unsaved")).toBeInTheDocument();
  });

  it("plays the selected look on the rig, and says when it is on stage", async () => {
    const { user, socket, page } = await library();
    const panel = await pick(user, page, "Lazy Orbit");
    await user.click(within(panel).getByRole("button", { name: "Play it on the rig" }));
    expect(socket.last()).toEqual({ type: "select_look", name: "Lazy Orbit" });
    act(() => socket.push(stateWith((s) => {
      s.selection = { ...s.selection, movement: { "corner movers": "Lazy Orbit" } };
    })));
    expect(await within(panel).findByRole("button", { name: "On stage now" })).toBeInTheDocument();
    expect(within(page).getByRole("button", { name: "Lazy Orbit" }).closest("tr")!)
      .toHaveTextContent("On stage");
  });

  it("a stored look is not edited: it is remade as the block that says the same, and hidden", async () => {
    const { user, socket, page } = await library();
    const panel = await pick(user, page, "MH Red");
    expect(within(panel).getByText(/Stored look · Color/)).toBeInTheDocument();
    expect(within(panel).queryByLabelText("look name")).toBeNull();
    expect(within(panel).queryByLabelText("block")).toBeNull();
    await user.click(within(panel).getByRole("button", { name: "Make a block look from it…" }));
    const task = within(panel).getByRole("group", { name: "Make a block look from MH Red" });
    expect(within(task).getByLabelText("name of the block look")).toHaveValue("MH Red 2");
    await user.click(within(task).getByRole("button", { name: "Make it" }));
    const made = reply(socket, "look_save", true, { rev: "r:2", name: "MH Red 2" }) as unknown as LookSent;
    expect(made.was).toBeUndefined();
    expect(made.base_rev).toBe("r:looks");
    expect(made.look).toMatchObject({ name: "MH Red 2", block: "solid", args: { color: [1, 0, 0] },
                                      groups: ["corner movers"] });
    // Made and hidden in ONE command, so it cannot be left half done: the
    // look made, the original still on the picker beside it, and an error.
    expect(made).toMatchObject({ hides: { look: "MH Red", note: "Remade as a block look in Studio." } });
    expect(socket.sent.some((c) => c.type === "look_hide")).toBe(false);
    expect(await screen.findByText("Made MH Red 2 from MH Red, and hid MH Red from the picker."))
      .toBeInTheDocument();
  });

  it("says a table has no block to be remade from", async () => {
    const { user, page } = await library();
    const panel = await pick(user, page, "Lazy Circle");
    expect(within(panel).getByText(/No single block says the same thing/)).toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: /Make a block look/ })).toBeNull();
    // Why it is hidden, and where it is still played.
    expect(within(panel).getByText("Hidden from the picker, for Lazy Orbit.")).toBeInTheDocument();
    expect(within(panel).getByText("The orbit covers it.")).toBeInTheDocument();
    expect(within(within(panel).getByRole("region", { name: "where it is used" }))
      .getByRole("link", { name: /synthetic 128/ })).toHaveAttribute("href", "#studio/track/synth-128");
  });

  it("hides a look from the picker with what covers it, and shows one again", async () => {
    const { user, socket, page } = await library();
    let panel = await pick(user, page, "MH Red");
    await user.click(within(panel).getByRole("button", { name: "more for MH Red" }));
    await user.click(screen.getByRole("menuitem", { name: "Hide from the picker…" }));
    const task = within(panel).getByRole("group", { name: "Hide MH Red from the picker" });
    // A hidden look is not offered as what covers another.
    expect(within(task).queryByRole("option", { name: "Lazy Circle" })).toBeNull();
    await user.selectOptions(within(task).getByLabelText("replaced by"), "Duo Pink/Cyan");
    await user.type(within(task).getByLabelText("why it is hidden"), "the duo covers it");
    await user.click(within(task).getByRole("button", { name: "Hide it" }));
    expect(reply(socket, "look_hide", true, { rev: "r:2" })).toMatchObject(
      { look: "MH Red", hidden: true, replaced_by: "Duo Pink/Cyan", note: "the duo covers it",
        base_rev: "r:looks" });
    panel = await pick(user, page, "Lazy Circle");
    await user.click(within(panel).getByRole("button", { name: "Show it in the picker" }));
    expect(reply(socket, "look_hide", true, { rev: "r:3" })).toMatchObject(
      { look: "Lazy Circle", hidden: false });
  });

  it("duplicates a block look, and deletes one only when nothing names it", async () => {
    const { user, socket, page } = await library();
    let panel = await pick(user, page, "Lazy Orbit");
    await user.click(within(panel).getByRole("button", { name: "more for Lazy Orbit" }));
    const del = screen.getByRole("menuitem", { name: /Delete/ });
    expect(del).toBeDisabled();
    expect(del).toHaveTextContent("Used in 4 places");
    await user.click(screen.getByRole("menuitem", { name: "Duplicate…" }));
    const task = within(panel).getByRole("group", { name: "Duplicate Lazy Orbit" });
    expect(within(task).getByLabelText("name of the copy")).toHaveValue("Lazy Orbit copy");
    await user.click(within(task).getByRole("button", { name: "Make the copy" }));
    const copy = reply(socket, "look_save", true, { rev: "r:2" }) as unknown as LookSent;
    expect(copy.was).toBeUndefined();
    expect(copy.look).toMatchObject({ name: "Lazy Orbit copy", block: "orbit",
                                      args: { radius: 18.75 } });

    panel = await pick(user, page, "Duo Pink/Cyan");
    await user.click(within(panel).getByRole("button", { name: "more for Duo Pink/Cyan" }));
    await user.click(screen.getByRole("menuitem", { name: "Delete…" }));
    await user.click(within(within(panel).getByRole("group", { name: "confirm delete" }))
      .getByRole("button", { name: "Delete it" }));
    expect(reply(socket, "look_delete", true, { rev: "r:3", deleted: "Duo Pink/Cyan" }))
      .toMatchObject({ look: "Duo Pink/Cyan", base_rev: "r:looks" });
    expect(await screen.findByText("Deleted Duo Pink/Cyan.")).toBeInTheDocument();
  });

  it("a look that took over a stored one can be renamed and deleted, and says what each leaves behind", async () => {
    const { user, socket, page } = await library();
    let panel = await pick(user, page, "Heads - Ball");
    expect(within(panel).getByText("Takes over the stored look of the same name.")).toBeInTheDocument();
    expect(within(panel).getByText(/It still says exactly what the stored look says/)).toBeInTheDocument();
    await user.click(within(panel).getByRole("button", { name: "more for Heads - Ball" }));
    // Used by two cues, and still deletable: the stored look takes the name back.
    await user.click(screen.getByRole("menuitem", { name: "Delete…" }));
    expect(within(panel).getByRole("group", { name: "confirm delete" }))
      .toHaveTextContent("The stored look called Heads - Ball takes its place again");
    await user.click(within(panel).getByRole("button", { name: "Keep it" }));

    const name = within(panel).getByLabelText("look name");
    await user.clear(name);
    await user.type(name, "Ball Hold");
    expect(within(panel).getByText(/The stored look Heads - Ball comes back under that name, hidden/))
      .toBeInTheDocument();
    await user.click(within(panel).getByRole("button", { name: "Save and rename" }));
    expect(reply(socket, "look_save", true, { rev: "r:2", name: "Ball Hold", warnings: [],
                                              cues: 2, presets: 0, written: [] }))
      .toMatchObject({ was: "Heads - Ball", look: { name: "Ball Hold", block: "offset" } });
    expect(await screen.findByText("Renamed Heads - Ball to Ball Hold, and moved what named it: "
      + "2 cues. The stored look Heads - Ball is back under that name, hidden in favour of "
      + "Ball Hold.")).toBeInTheDocument();

    // Deleted, the stored look it leaves behind stays on screen.
    panel = await pick(user, page, "Heads - Ball");
    await user.click(within(panel).getByRole("button", { name: "more for Heads - Ball" }));
    await user.click(screen.getByRole("menuitem", { name: "Delete…" }));
    await user.click(within(within(panel).getByRole("group", { name: "confirm delete" }))
      .getByRole("button", { name: "Delete it" }));
    reply(socket, "look_delete", true, { rev: "r:3", deleted: "Heads - Ball" });
    expect(await screen.findByText(/The stored look of that name is back in its place: hide it/))
      .toBeInTheDocument();
    expect(within(aside()).getByLabelText("look name")).toHaveValue("Heads - Ball");
  });

  it("says when a look that took over a stored one has been changed away from it", async () => {
    looksList = { ...LOOKS, looks: LOOKS.looks.map((l) => l.name === "Heads - Ball"
      ? { ...l, exact: false, args: { bearing: 0, elevation: 3 } } : l) };
    const { user, page } = await library();
    const panel = await pick(user, page, "Heads - Ball");
    expect(within(panel).getByText(/changed since, on purpose: it no longer says what the stored look says/))
      .toBeInTheDocument();
  });

  it("names every show file that plays a look, template sets too", async () => {
    const { user, page } = await library();
    const panel = await pick(user, page, "Lazy Orbit");
    const used = within(panel).getByRole("region", { name: "where it is used" });
    expect(within(used).getByRole("link", { name: /Idle orbit.*routine/ }))
      .toHaveAttribute("href", "#studio/routine/idle-orbit");
    expect(within(used).getByRole("link", { name: /Club.*template set/ }))
      .toHaveAttribute("href", "#studio/templates/club");
  });

  it("shows what the engine refused beside the look", async () => {
    const { user, socket, page } = await library();
    const panel = await pick(user, page, "Lazy Orbit");
    const radius = within(panel).getByLabelText("radius");
    await user.clear(radius);
    await user.type(radius, "30");
    await user.click(within(panel).getByRole("button", { name: "Save the look" }));
    reply(socket, "look_save", false, undefined,
          "parametric_looks.json changed since you opened it");
    expect(await within(panel).findByRole("alert"))
      .toHaveTextContent("parametric_looks.json changed since you opened it");
    // The edit is still there to save again.
    expect(within(panel).getByLabelText("radius")).toHaveValue(30);
  });

  it("says why, when the file on disk does not load and the old library runs on", async () => {
    looksList = { ...LOOKS, stale: true,
                  problem: "parametric_looks.json is not usable:\n  'Nod' names block 'wobble'" };
    const { page } = await library();
    const alert = within(page).getByRole("alert");
    expect(alert).toHaveTextContent("parametric_looks.json on disk does not load, so the engine is "
      + "running the library it had.");
    expect(alert).toHaveTextContent("'Nod' names block 'wobble'");
  });

  it("says so when looks.json is the file that does not load, though this one is unchanged", async () => {
    looksList = { ...LOOKS, stale: false,
                  problem: "looks.json is not usable:\n  is not valid JSON: Unterminated string at line 9280" };
    const { page } = await library();
    expect(within(page).getByRole("alert")).toHaveTextContent("looks.json is not usable");
  });

  it("says when the file changed on disk, and reads it again before any edit", async () => {
    looksList = { ...LOOKS, stale: true };
    const { user, socket, page } = await library();
    expect(within(page).getByRole("alert")).toHaveTextContent(
      "parametric_looks.json changed on disk since the engine read it.");
    expect(within(page).getByRole("alert")).toHaveTextContent("reads it again by itself");
    const panel = await pick(user, page, "Lazy Orbit");
    const radius = within(panel).getByLabelText("radius");
    await user.clear(radius);
    await user.type(radius, "30");
    expect(within(panel).getByRole("button", { name: "Save the look" })).toBeDisabled();
    await user.click(within(page).getByRole("button", { name: "Read the looks again" }));
    expect(reply(socket, "looks_reload", true, { rev: "r:9" })).toMatchObject({ type: "looks_reload" });
  });

  it("reads the list again when the engine says the look file changed", async () => {
    const { socket, page } = await library();
    looksList = { ...LOOKS, rev: "r:next",
                  looks: [...LOOKS.looks, { ...LOOK, name: "From The Console", slot: "level",
                                            kind: "level_path", source: "block", block: "pulse",
                                            args: { depth: 1, bars: 1 }, supersedes: false }] };
    act(() => socket.push(stateWith((s) => { s.looks_rev = "r:next"; })));
    expect(await within(page).findByRole("button", { name: "From The Console" })).toBeInTheDocument();
  });

  it("is read-only without the configure token", async () => {
    const { user, socket, page } = await library();
    act(() => socket.onmessage?.({ data: JSON.stringify({ type: "welcome", id: "c1", tier: "operate" }) }));
    const panel = await pick(user, page, "Lazy Orbit");
    const radius = within(panel).getByLabelText("radius");
    await user.clear(radius);
    await user.type(radius, "30");
    expect(within(panel).getByRole("button", { name: "Save the look" })).toBeDisabled();
    expect(within(panel).getByText(/Read only/)).toBeInTheDocument();
  });

  it("makes a look from + New: a block at its defaults, on the fixtures picked", async () => {
    const { user, socket, page } = await library();
    await user.click(within(page).getByRole("button", { name: "New look…" }));
    const dialog = screen.getByRole("dialog", { name: "New look" });
    const make = within(dialog).getByRole("button", { name: "Make it" });
    expect(make).toBeDisabled();
    await user.type(within(dialog).getByLabelText("name"), "MH Red");
    expect(within(dialog).getByText("there is already a look of that name")).toBeInTheDocument();
    expect(make).toBeDisabled();
    await user.clear(within(dialog).getByLabelText("name"));
    await user.type(within(dialog).getByLabelText("name"), "Slow Swing");
    await user.selectOptions(within(dialog).getByLabelText("block"), "pendulum");
    expect(within(dialog).getByText("None picked: it moves every moving head.")).toBeInTheDocument();
    await user.click(within(within(dialog).getByRole("group", { name: "fixture groups" }))
      .getByRole("button", { name: "corner movers" }));
    await user.click(make);
    const sent = reply(socket, "look_save", true, { rev: "r:2", name: "Slow Swing" }) as unknown as LookSent;
    expect(sent.was).toBeUndefined();
    expect(sent.base_rev).toBe("r:looks");
    expect(sent.look).toEqual({ name: "Slow Swing", block: "pendulum", groups: ["corner movers"],
                                args: { width: 30, bars: 4, vertical: false, spread: 0 } });
    expect(await screen.findByText(/Made Slow Swing/)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("offers a copy of the first block look even when the looks arrive after the dialog opened", async () => {
    looksList = { ...LOOKS, looks: [] };
    const user = userEvent.setup();
    const socket = await open("#studio");
    await screen.findByRole("region", { name: "tracks" });
    await user.click(screen.getByRole("button", { name: "+ New" }));
    await user.click(screen.getByRole("menuitem", { name: /A look/ }));
    const dialog = screen.getByRole("dialog", { name: "New look" });
    expect(within(dialog).queryByRole("radio", { name: /A copy of a block look/ })).toBeNull();
    // The library is read while the dialog is open.
    looksList = LOOKS;
    act(() => socket.push(stateWith((s) => { s.looks_rev = "r:late"; })));
    await user.click(await within(dialog).findByRole("radio", { name: /A copy of a block look/ }));
    await user.type(within(dialog).getByLabelText("name"), "Late Copy");
    // Nothing was picked by hand: the first block look is what is copied.
    await user.click(within(dialog).getByRole("button", { name: "Make it" }));
    const sent = reply(socket, "look_save", true, { rev: "r:2" }) as unknown as LookSent;
    expect(sent.look).toMatchObject({ name: "Late Copy", block: "orbit", args: { radius: 18.75 } });
  });

  it("makes a look from + New as a copy, or from a stored look a block can state", async () => {
    const user = userEvent.setup();
    const socket = await open("#studio");
    await screen.findByRole("region", { name: "tracks" });
    // (the looks are read on every Studio page: + New offers them from any)
    await waitFor(() => expect(within(screen.getByRole("navigation", { name: "Studio" }))
      .getByRole("link", { name: /^Looks/ })).toHaveTextContent("5"));
    await user.click(screen.getByRole("button", { name: "+ New" }));
    await user.click(screen.getByRole("menuitem", { name: /A look/ }));
    let dialog = screen.getByRole("dialog", { name: "New look" });
    await user.click(within(dialog).getByRole("radio", { name: /A copy of a block look/ }));
    await user.selectOptions(within(dialog).getByLabelText("copy of"), "Duo Pink/Cyan");
    await user.type(within(dialog).getByLabelText("name"), "Duo Two");
    await user.click(within(dialog).getByRole("button", { name: "Make it" }));
    const copy = reply(socket, "look_save", true, { rev: "r:2" }) as unknown as LookSent;
    expect(copy.look).toMatchObject({ name: "Duo Two", block: "duo", groups: ["corner movers"],
                                      args: { color_a: [1, 0.2, 0.5], bars: 8 } });
    // Made from another page, it is shown on its own.
    await waitFor(() => expect(location.hash).toBe("#studio/looks"));
    expect(await screen.findByText(/Made Duo Two/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "+ New" }));
    await user.click(screen.getByRole("menuitem", { name: /A look/ }));
    dialog = screen.getByRole("dialog", { name: "New look" });
    await user.click(within(dialog).getByRole("radio", { name: /A stored look, as a block/ }));
    // Only the stored looks a block states exactly; a route is not offered.
    const from = within(dialog).getByLabelText("from the stored look");
    expect(within(from).getAllByRole("option").map((o) => o.textContent)).toEqual(["MH Red (solid)"]);
    expect(within(dialog).getByLabelText("name")).toHaveValue("MH Red 2");
    await user.click(within(dialog).getByRole("button", { name: "Make it" }));
    const remade = reply(socket, "look_save", true, { rev: "r:3" }) as unknown as LookSent;
    expect(remade.look).toMatchObject({ name: "MH Red 2", block: "solid", args: { color: [1, 0, 0] },
                                        notes: "Made from the stored look MH Red." });
  });
});

describe("cue list in Studio", () => {
  type CueSent = { cue: Record<string, unknown>; was?: string; at?: number; base_rev: string };
  async function cuePage() {
    const user = userEvent.setup();
    const socket = await open("#studio/cues");
    const page = await screen.findByRole("region", { name: "cues" });
    await within(page).findByRole("button", { name: "Warm Up" });
    return { user, socket, page };
  }
  const aside = () => screen.getByRole("complementary", { name: "details" });
  const pick = async (user: ReturnType<typeof userEvent.setup>, page: HTMLElement, name: string) => {
    await user.click(within(page).getByRole("button", { name }));
    return within(aside()).getByLabelText("selected cue");
  };
  const row = (page: HTMLElement, name: string) =>
    within(page).getByRole("button", { name }).closest("tr")!;
  /** The snapshot with the console on one of these cues (-1: not started). */
  const consoleAt = (index: number) => stateWith((s) => {
    const names = CUES.cues.map((c) => c.name);
    s.cues = { name: "Night", index, count: names.length, current: names[index] ?? null,
               next: names[index + 1] ?? null, auto_advance: false,
               cues: CUES.cues.map((c) => ({ name: c.name, fade: c.fade, hold: c.hold, notes: c.notes })) };
  });
  const set = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } });

  it("lists the cues in running order: their looks, how each comes in and leaves, what is wrong", async () => {
    const { page } = await cuePage();
    expect(within(page).getByText(/4 cues on/)).toHaveTextContent(
      "4 cues on despacio, in running order: the console's GO card, Night, steps through them.");
    const names = within(page).getAllByRole("row").slice(1)
      .map((r) => within(r).getAllByRole("button")[0]!.textContent);
    expect(names).toEqual(["Warm Up", "Deep", "Drop", "Landing"]);
    expect(row(page, "Warm Up")).toHaveTextContent("Doors.");
    expect(row(page, "Warm Up")).toHaveTextContent("MovementHeads - Ball");
    expect(row(page, "Warm Up")).toHaveTextContent("ColorDuo Pink/Cyan (corner movers)MH Red (pinspots)");
    expect(row(page, "Warm Up")).toHaveTextContent("32 beat fade");
    expect(row(page, "Warm Up")).toHaveTextContent("waits for GO");
    expect(row(page, "Drop")).toHaveTextContent("cut");
    expect(row(page, "Drop")).toHaveTextContent("1 missing look");
    expect(row(page, "Landing")).toHaveTextContent("auto after 64");
    // The nav counts them, under the rig beside the looks.
    expect(within(screen.getByRole("navigation", { name: "Studio" }))
      .getByRole("link", { name: /^Cues/ })).toHaveTextContent("4");
  });

  it("shows which cue the console is on, and rewinds the list with the command it never had a button for", async () => {
    const { user, socket, page } = await cuePage();
    // Before the first GO nothing is live, and there is nothing to rewind.
    const where = within(page).getByRole("status", { name: "where the list is" });
    expect(where).toHaveTextContent("Not started · GO takes Warm Up");
    expect(within(page).queryByText("Live")).toBeNull();
    expect(within(page).getByRole("button", { name: "Reset" })).toBeDisabled();
    act(() => socket.push(consoleAt(1)));
    expect(where).toHaveTextContent("Now: Deep (2 of 4) · GO takes Drop");
    expect(row(page, "Deep")).toHaveTextContent("Live");
    expect(row(page, "Drop")).toHaveTextContent("Next");
    expect(row(page, "Warm Up")).not.toHaveTextContent("Live");
    await user.click(within(page).getByRole("button", { name: "Reset" }));
    expect(socket.last()).toEqual({ type: "cue_reset" });
    act(() => socket.push(consoleAt(3)));
    expect(where).toHaveTextContent("Now: Landing (4 of 4) · the end of the list");
  });

  it("reorders with a row's arrows or by dragging it, quoting the rev it read", async () => {
    const { user, socket, page } = await cuePage();
    expect(within(page).getByRole("button", { name: "move Warm Up up" })).toBeDisabled();
    expect(within(page).getByRole("button", { name: "move Landing down" })).toBeDisabled();
    await user.click(within(page).getByRole("button", { name: "move Deep up" }));
    expect(reply(socket, "cue_move", true, { rev: "r:2", index: 0 }))
      .toMatchObject({ type: "cue_move", cue: "Deep", to: 0, base_rev: "r:cues" });
    expect(await screen.findByText(/Moved Deep to 1 of 4/)).toBeInTheDocument();
    await user.click(within(page).getByRole("button", { name: "move Deep down" }));
    expect(reply(socket, "cue_move", true, { rev: "r:3" })).toMatchObject({ cue: "Deep", to: 2 });
    // One move at a time: while it is in flight no row can be dragged.
    expect(await screen.findByText(/Moved Deep to 3 of 4/)).toBeInTheDocument();
    expect(row(page, "Landing")).toHaveAttribute("draggable", "true");
    // Dragged: Landing dropped on the first row goes first.
    fireEvent.dragStart(row(page, "Landing"));
    fireEvent.dragOver(row(page, "Warm Up"));
    expect(row(page, "Warm Up")).toHaveClass("s-drop");
    fireEvent.drop(row(page, "Warm Up"));
    expect(reply(socket, "cue_move", true, { rev: "r:4" })).toMatchObject({ cue: "Landing", to: 0 });
    // Dropped on itself, nothing is asked.
    const moves = socket.commands.filter((c) => c.type === "cue_move").length;
    fireEvent.dragStart(row(page, "Drop"));
    fireEvent.drop(row(page, "Drop"));
    expect(socket.commands.filter((c) => c.type === "cue_move")).toHaveLength(moves);
  });

  it("edits a cue in its panel: a look for each slot and group, its timing, saved with the rev it read", async () => {
    const { user, socket, page } = await cuePage();
    const panel = await pick(user, page, "Deep");
    expect(within(panel).getByText("Cue 2 of 4")).toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "Save the cue" })).toBeNull();
    // The movement lane picks from the rig's movement looks: not a hidden
    // one, not a color.
    const movement = within(panel).getByLabelText("movement look for corner movers");
    expect(movement).toHaveValue("Lazy Orbit");
    expect(within(movement).getAllByRole("option").map((o) => o.textContent))
      .toEqual(["Lazy Orbit", "Heads - Ball"]);
    await user.selectOptions(movement, "Heads - Ball");
    // One movement look runs the rig: no second lane is offered.
    expect(within(panel).queryByLabelText("add a movement look for")).toBeNull();
    // A color lane, opened for a group that has color looks.
    const add = within(panel).getByLabelText("add a color look for");
    expect(within(add).getAllByRole("option").map((o) => o.textContent))
      .toEqual(["+ a look for…", "corner movers"]);
    await user.selectOptions(add, "corner movers");
    // It opens on the first look that writes that group; any of the slot's can be picked.
    const color = within(panel).getByLabelText("color look for corner movers");
    expect(color).toHaveValue("MH Red");
    await user.selectOptions(color, "Duo Pink/Cyan");
    expect(within(panel).getByText("Nothing: the cue leaves level as it is.")).toBeInTheDocument();
    set(within(panel).getByLabelText("fade"), "4");
    set(within(panel).getByLabelText("hold"), "32");
    expect(within(panel).getByText("Unsaved")).toBeInTheDocument();
    expect(row(page, "Deep")).toHaveTextContent("Unsaved");
    // The rig takes the saved cue, so it is not offered half-changed.
    expect(within(panel).getByRole("button", { name: "Take it on the rig" })).toBeDisabled();
    await user.click(within(panel).getByRole("button", { name: "Save the cue" }));
    const sent = reply(socket, "cue_save", true, { rev: "r:2", name: "Deep", index: 1,
                                                   warnings: [] }) as unknown as CueSent;
    expect(sent.was).toBe("Deep");
    expect(sent.base_rev).toBe("r:cues");
    expect(sent.at).toBeUndefined();
    // Only what the cue sets: no empty slot, no null.
    expect(sent.cue).toEqual({ name: "Deep", movement: { "corner movers": "Heads - Ball" },
                               color: { "corner movers": "Duo Pink/Cyan" }, fade: 4, hold: 32 });
    expect(await screen.findByText(/Saved Deep\. The console takes it as saved\./)).toBeInTheDocument();
  });

  it("takes a lane out of a cue, and will not save a cue with no fade", async () => {
    const { user, socket, page } = await cuePage();
    const panel = await pick(user, page, "Warm Up");
    await user.click(within(panel).getByRole("button", { name: "remove color for pinspots" }));
    expect(within(panel).queryByLabelText("color look for pinspots")).toBeNull();
    set(within(panel).getByLabelText("fade"), "");
    expect(within(panel).getByRole("button", { name: "Save the cue" })).toBeDisabled();
    set(within(panel).getByLabelText("fade"), "0");
    await user.click(within(panel).getByRole("button", { name: "Save the cue" }));
    const sent = reply(socket, "cue_save", true, { rev: "r:2" }) as unknown as CueSent;
    expect(sent.cue).toEqual({ name: "Warm Up", movement: { "corner movers": "Heads - Ball" },
                               color: { "corner movers": "Duo Pink/Cyan" }, fade: 0, master: 0.55,
                               macro: { size: 0.6, spread: 0 }, notes: "Doors." });
  });

  it("renames a cue with the save, and refuses a name another cue has before the engine is asked", async () => {
    const { user, socket, page } = await cuePage();
    act(() => socket.push(consoleAt(1)));
    const panel = await pick(user, page, "Deep");
    const name = within(panel).getByLabelText("cue name");
    await user.clear(name);
    await user.type(name, "Drop");
    expect(within(panel).getByText("There is already a cue called Drop.")).toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: "Save and rename" })).toBeDisabled();
    await user.clear(name);
    await user.type(name, "Deep  Dive ");
    await user.click(within(panel).getByRole("button", { name: "Save and rename" }));
    const sent = reply(socket, "cue_save", true, { rev: "r:2", name: "Deep Dive" }) as unknown as CueSent;
    expect(sent).toMatchObject({ was: "Deep", cue: { name: "Deep Dive", fade: 16 } });
    // It was the cue the console is on, and still is.
    expect(await screen.findByText("Renamed Deep to Deep Dive. The console is still on it."))
      .toBeInTheDocument();
  });

  it("flags a look the library lacks, and saves the cue all the same", async () => {
    const { user, socket, page } = await cuePage();
    const panel = await pick(user, page, "Drop");
    const check = within(panel).getByRole("group", { name: "to check" });
    expect(check).toHaveTextContent("One thing to check");
    expect(check).toHaveTextContent("movement wants 'Gone Look' for 'corner movers', which is not in the library");
    const movement = within(panel).getByLabelText("movement look for corner movers");
    expect(movement).toHaveValue("Gone Look");
    expect(within(movement).getAllByRole("option")[0]).toHaveTextContent("Gone Look (not in the library)");
    // Something else changed: the flag is worked out for what is on screen...
    set(within(panel).getByLabelText("hold"), "8");
    expect(within(panel).getByRole("group", { name: "to check" })).toHaveTextContent("Gone Look");
    // ...the save goes ahead, and the engine's own warning is shown.
    await user.click(within(panel).getByRole("button", { name: "Save the cue" }));
    const sent = reply(socket, "cue_save", true, { rev: "r:2", name: "Drop", warnings: [
      "movement wants 'Gone Look' for 'corner movers', which is not in the library: taking the cue skips it",
    ] }) as unknown as CueSent;
    expect(sent.cue).toMatchObject({ movement: { "corner movers": "Gone Look" }, hold: 8 });
    expect(await within(panel).findByRole("status")).toHaveTextContent("not in the library");
    // Pointed at a look that is there, there is nothing left to check.
    await user.selectOptions(within(panel).getByLabelText("movement look for corner movers"), "Lazy Orbit");
    expect(within(panel).queryByRole("group", { name: "to check" })).toBeNull();
  });

  it("restores a master, a speed, a shape and slot rates with a cue only if each is ticked", async () => {
    const { user, socket, page } = await cuePage();
    let panel = await pick(user, page, "Deep");
    expect(within(panel).getByRole("checkbox", { name: "Master" })).not.toBeChecked();
    expect(within(panel).queryByLabelText("master")).toBeNull();
    await user.click(within(panel).getByRole("checkbox", { name: "Master" }));
    set(within(panel).getByLabelText("master"), "0.8");
    await user.click(within(panel).getByRole("checkbox", { name: "Speed" }));
    set(within(panel).getByLabelText("speed"), "2");
    await user.click(within(panel).getByRole("checkbox", { name: "Shape" }));
    expect(within(panel).getByLabelText("size")).toHaveValue(1);
    set(within(panel).getByLabelText("size"), "1.2");
    set(within(panel).getByLabelText("center bearing"), "30");
    await user.click(within(panel).getByRole("checkbox", { name: "Slot rates" }));
    set(within(panel).getByLabelText("color rate"), "0.5");
    await user.type(within(panel).getByLabelText("notes"), "Color arrives.");
    await user.click(within(panel).getByRole("button", { name: "Save the cue" }));
    let sent = reply(socket, "cue_save", true, { rev: "r:2" }) as unknown as CueSent;
    expect(sent.cue).toEqual({ name: "Deep", movement: { "corner movers": "Lazy Orbit" }, fade: 16,
                               speed: 2, master: 0.8, macro: { size: 1.2, spread: 0, center: [30, 0] },
                               rates: { color: 0.5 }, notes: "Color arrives." });
    // Unticked, the cue leaves it alone: it is not in what is saved.
    panel = await pick(user, page, "Warm Up");
    expect(within(panel).getByLabelText("master")).toHaveValue(0.55);
    await user.click(within(panel).getByRole("checkbox", { name: "Master" }));
    await user.click(within(panel).getByRole("checkbox", { name: "Shape" }));
    await user.click(within(panel).getByRole("button", { name: "Save the cue" }));
    sent = reply(socket, "cue_save", true, { rev: "r:3" }) as unknown as CueSent;
    expect(sent.cue).toEqual({ name: "Warm Up", movement: { "corner movers": "Heads - Ball" },
                               color: { "corner movers": "Duo Pink/Cyan", pinspots: "MH Red" },
                               fade: 32, notes: "Doors." });
  });

  it("carries tuning for the block looks a cue names: typed here, or taken from the console", async () => {
    const { user, socket, page } = await cuePage();
    const panel = await pick(user, page, "Deep");
    await user.click(within(panel).getByRole("checkbox", { name: "Look tuning" }));
    const tuning = within(panel).getByRole("group", { name: "tuning for Lazy Orbit" });
    // What is not set here goes back to the look's own saved value, shown.
    const radius = within(tuning).getByLabelText("radius");
    expect(radius).toHaveValue(null);
    expect(radius).toHaveAttribute("placeholder", "18.75");
    // Ticked with nothing set is still something: every look back as saved.
    await user.click(within(panel).getByRole("button", { name: "Save the cue" }));
    let sent = reply(socket, "cue_save", true, { rev: "r:2" }) as unknown as CueSent;
    expect(sent.cue.params).toEqual({});
    set(radius, "30");
    await user.click(within(panel).getByRole("button", { name: "Save the cue" }));
    sent = reply(socket, "cue_save", true, { rev: "r:3" }) as unknown as CueSent;
    expect(sent.cue.params).toEqual({ "Lazy Orbit": { radius: 30 } });
    // The console has it turned: its values can be taken as they are.
    act(() => socket.push(stateWith((s) => { s.look_params = { "Lazy Orbit": { radius: 12, bars: 8 } }; })));
    await user.click(within(tuning).getByRole("button", { name: "Take the console's values" }));
    expect(within(tuning).getByLabelText("radius")).toHaveValue(12);
    await user.click(within(panel).getByRole("button", { name: "Save the cue" }));
    sent = reply(socket, "cue_save", true, { rev: "r:4" }) as unknown as CueSent;
    expect(sent.cue.params).toEqual({ "Lazy Orbit": { radius: 12, bars: 8 } });
  });

  it("keeps what is unsaved on one cue while another is looked at", async () => {
    const { user, page } = await cuePage();
    let panel = await pick(user, page, "Deep");
    set(within(panel).getByLabelText("fade"), "2");
    panel = await pick(user, page, "Landing");
    expect(within(panel).queryByText("Unsaved")).toBeNull();
    expect(row(page, "Deep")).toHaveTextContent("Unsaved");
    panel = await pick(user, page, "Deep");
    expect(within(panel).getByLabelText("fade")).toHaveValue(2);
    await user.click(within(panel).getByRole("button", { name: "Revert" }));
    expect(within(panel).getByLabelText("fade")).toHaveValue(16);
    expect(row(page, "Deep")).not.toHaveTextContent("Unsaved");
  });

  it("duplicates, moves and deletes a cue from its menu", async () => {
    const { user, socket, page } = await cuePage();
    act(() => socket.push(consoleAt(1)));
    let panel = await pick(user, page, "Deep");
    await user.click(within(panel).getByRole("button", { name: "more for Deep" }));
    await user.click(screen.getByRole("menuitem", { name: "Duplicate…" }));
    const task = within(panel).getByRole("group", { name: "Duplicate Deep" });
    expect(within(task).getByLabelText("name of the copy")).toHaveValue("Deep copy");
    await user.clear(within(task).getByLabelText("name of the copy"));
    await user.type(within(task).getByLabelText("name of the copy"), "Drop");
    expect(within(task).getByRole("button", { name: "Make the copy" })).toBeDisabled();
    await user.clear(within(task).getByLabelText("name of the copy"));
    await user.type(within(task).getByLabelText("name of the copy"), "Deeper");
    await user.click(within(task).getByRole("button", { name: "Make the copy" }));
    expect(reply(socket, "cue_copy", true, { rev: "r:2", name: "Deeper", index: 2 }))
      .toMatchObject({ type: "cue_copy", cue: "Deep", to: "Deeper", base_rev: "r:cues" });
    expect(await screen.findByText("Duplicated Deep as Deeper, straight after it.")).toBeInTheDocument();

    panel = await pick(user, page, "Deep");
    await user.click(within(panel).getByRole("button", { name: "more for Deep" }));
    await user.click(screen.getByRole("menuitem", { name: "Move down" }));
    expect(reply(socket, "cue_move", true, { rev: "r:3" })).toMatchObject({ cue: "Deep", to: 2 });

    await user.click(within(panel).getByRole("button", { name: "more for Deep" }));
    await user.click(screen.getByRole("menuitem", { name: "Delete…" }));
    const confirm = within(panel).getByRole("group", { name: "confirm delete" });
    // It is the cue the console is on: said, before it goes.
    expect(confirm).toHaveTextContent("The console is on this cue: the list falls back to the one before it");
    await user.click(within(confirm).getByRole("button", { name: "Delete it" }));
    expect(reply(socket, "cue_delete", true, { rev: "r:4", deleted: "Deep" }))
      .toMatchObject({ type: "cue_delete", cue: "Deep", base_rev: "r:cues" });
    expect(await screen.findByText(/Deleted Deep\. The console was on it/)).toBeInTheDocument();
  });

  it("will not offer to delete the only cue: a cue list cannot be empty", async () => {
    cuesList = { ...CUES, cues: [CUES.cues[0]!] };
    const { user, page } = await cuePage();
    const panel = await pick(user, page, "Warm Up");
    await user.click(within(panel).getByRole("button", { name: "more for Warm Up" }));
    const item = screen.getByRole("menuitem", { name: /Delete…/ });
    expect(item).toBeDisabled();
    expect(item).toHaveTextContent("The only cue: a list cannot be empty");
  });

  it("takes a cue on the rig from its panel, as the console's jump does", async () => {
    const { user, socket, page } = await cuePage();
    const panel = await pick(user, page, "Drop");
    expect(within(panel).getByText(/The same as jumping to it on the console: it cuts in\./))
      .toBeInTheDocument();
    await user.click(within(panel).getByRole("button", { name: "Take it on the rig" }));
    expect(socket.last()).toEqual({ type: "cue", index: 2 });
    act(() => socket.push(consoleAt(2)));
    expect(within(panel).getByRole("button", { name: "Take it again" })).toBeInTheDocument();
    expect(within(panel).getByText("Live")).toBeInTheDocument();
  });

  it("renames the list itself: the title of the console's GO card", async () => {
    const { user, socket, page } = await cuePage();
    await user.click(within(page).getByRole("button", { name: "more for the cue list" }));
    await user.click(screen.getByRole("menuitem", { name: "Rename the list…" }));
    const task = within(page).getByRole("group", { name: "Rename the cue list" });
    const name = within(task).getByLabelText("name of the cue list");
    expect(name).toHaveValue("Night");
    await user.clear(name);
    expect(within(task).getByRole("button", { name: "Rename" })).toBeDisabled();
    await user.type(name, "Saturday");
    await user.click(within(task).getByRole("button", { name: "Rename" }));
    expect(reply(socket, "cues_name", true, { rev: "r:2", name: "Saturday" }))
      .toMatchObject({ type: "cues_name", name: "Saturday", base_rev: "r:cues" });
    expect(await screen.findByText(/The list is called Saturday/)).toBeInTheDocument();
    expect(within(page).queryByRole("group", { name: "Rename the cue list" })).toBeNull();
  });

  it("says when cues.json on disk is not the list that is running, and reads it again", async () => {
    cuesList = { ...CUES, stale: true, problem: "cues.json is not usable:\n  cues[1].fade must be a number" };
    const { user, socket, page } = await cuePage();
    const alert = within(page).getByRole("alert");
    expect(alert).toHaveTextContent("cues.json on disk does not load, so the engine is running the list it had.");
    expect(alert).toHaveTextContent("cues[1].fade must be a number");
    // Nothing is saved or moved over a file nobody loaded.
    expect(within(page).getByRole("button", { name: "move Deep up" })).toBeDisabled();
    const panel = await pick(user, page, "Deep");
    set(within(panel).getByLabelText("fade"), "2");
    expect(within(panel).getByRole("button", { name: "Save the cue" })).toBeDisabled();
    await user.click(within(page).getByRole("button", { name: "Read the cues again" }));
    expect(reply(socket, "cues_reload", true, { rev: "r:9" })).toMatchObject({ type: "cues_reload" });
  });

  it("reads the list again when the engine says the cue file changed", async () => {
    const { socket, page } = await cuePage();
    cuesList = { ...CUES, rev: "r:next",
                 cues: [...CUES.cues, { ...CUE, name: "From The Console", fade: 4 }] };
    act(() => socket.push(stateWith((s) => { s.cues_rev = "r:next"; })));
    expect(await within(page).findByRole("button", { name: "From The Console" })).toBeInTheDocument();
    expect(within(page).getByText(/5 cues on/)).toBeInTheDocument();
  });

  it("is read-only without the configure token, but an operator can still rewind and take", async () => {
    const { user, socket, page } = await cuePage();
    act(() => socket.onmessage?.({ data: JSON.stringify({ type: "welcome", id: "c1", tier: "operate" }) }));
    act(() => socket.push(consoleAt(0)));
    expect(within(page).getByRole("button", { name: "move Deep up" })).toBeDisabled();
    expect(row(page, "Deep")).toHaveAttribute("draggable", "false");
    const panel = await pick(user, page, "Deep");
    set(within(panel).getByLabelText("fade"), "2");
    expect(within(panel).getByRole("button", { name: "Save the cue" })).toBeDisabled();
    expect(within(panel).getByText(/Read only/)).toBeInTheDocument();
    await user.click(within(panel).getByRole("button", { name: "Revert" }));
    await user.click(within(panel).getByRole("button", { name: "Take it on the rig" }));
    expect(socket.last()).toEqual({ type: "cue", index: 1 });
    await user.click(within(page).getByRole("button", { name: "Reset" }));
    expect(socket.last()).toEqual({ type: "cue_reset" });
  });

  it("makes a cue from + New: at a place in the order, from what is on stage, or as a copy", async () => {
    const { user, socket, page } = await cuePage();
    await user.click(within(page).getByRole("button", { name: "New cue…" }));
    let dialog = screen.getByRole("dialog", { name: "New cue" });
    const make = () => within(dialog).getByRole("button", { name: "Make it" });
    expect(make()).toBeDisabled();
    await user.type(within(dialog).getByLabelText("name"), "Deep");
    expect(within(dialog).getByText("there is already a cue of that name")).toBeInTheDocument();
    expect(make()).toBeDisabled();
    await user.clear(within(dialog).getByLabelText("name"));
    await user.type(within(dialog).getByLabelText("name"), "Encore");
    const where = within(dialog).getByLabelText("where in the running order");
    expect(within(where).getAllByRole("option").map((o) => o.textContent))
      .toEqual(["last", "first", "after Warm Up", "after Deep", "after Drop"]);
    await user.selectOptions(where, "after Deep");
    await user.click(make());
    let sent = reply(socket, "cue_save", true, { rev: "r:2", name: "Encore", index: 2 }) as unknown as CueSent;
    expect(sent.was).toBeUndefined();
    expect(sent).toMatchObject({ base_rev: "r:cues", at: 2, cue: { name: "Encore", fade: 8 } });
    expect(await screen.findByText(/Made Encore\. It is on the console's GO card now/)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();

    // From what the rig is running, slot by slot -- here, to open the night.
    await user.click(screen.getByRole("button", { name: "+ New" }));
    await user.click(screen.getByRole("menuitem", { name: /A cue/ }));
    dialog = screen.getByRole("dialog", { name: "New cue" });
    await user.click(within(dialog).getByRole("radio", { name: /What is on stage now/ }));
    await user.type(within(dialog).getByLabelText("name"), "As It Stands");
    await user.selectOptions(within(dialog).getByLabelText("where in the running order"), "first");
    await user.click(make());
    sent = reply(socket, "cue_save", true, { rev: "r:3" }) as unknown as CueSent;
    expect(sent.at).toBe(0);
    expect(sent.cue).toEqual({ name: "As It Stands", ...despacioState.selection, fade: 8 });
    expect(Object.keys(sent.cue).sort()).toEqual(["color", "fade", "level", "movement", "name"]);

    // A copy is the engine's own: the entry as the file has it.
    await user.click(screen.getByRole("button", { name: "+ New" }));
    await user.click(screen.getByRole("menuitem", { name: /A cue/ }));
    dialog = screen.getByRole("dialog", { name: "New cue" });
    await user.click(within(dialog).getByRole("radio", { name: /A copy of a cue/ }));
    expect(within(dialog).queryByLabelText("where in the running order")).toBeNull();
    await user.selectOptions(within(dialog).getByLabelText("copy of"), "Landing");
    await user.type(within(dialog).getByLabelText("name"), "Landing again");
    await user.click(make());
    expect(reply(socket, "cue_copy", true, { rev: "r:4" }))
      .toMatchObject({ type: "cue_copy", cue: "Landing", to: "Landing again", base_rev: "r:cues" });
  });

  it("starts an event's cue list from + New on any Studio page", async () => {
    cuesList = { ...CUES, rev: null, name: null, cues: [] };
    const user = userEvent.setup();
    const socket = await open("#studio/cues");
    const page = await screen.findByRole("region", { name: "cues" });
    expect(await within(page).findByText(/This event has no cue list yet/)).toBeInTheDocument();
    expect(within(aside()).getByText("No cues yet. Make one with New cue.")).toBeInTheDocument();
    location.hash = "#studio";
    await screen.findByRole("region", { name: "tracks" });
    await user.click(screen.getByRole("button", { name: "+ New" }));
    await user.keyboard("c");
    const dialog = screen.getByRole("dialog", { name: "New cue" });
    // No cue to copy, and no order to place it in yet.
    expect(within(dialog).queryByRole("radio", { name: /A copy of a cue/ })).toBeNull();
    expect(within(dialog).queryByLabelText("where in the running order")).toBeNull();
    await user.type(within(dialog).getByLabelText("name"), "Doors");
    await user.click(within(dialog).getByRole("button", { name: "Make it" }));
    const sent = reply(socket, "cue_save", true, { rev: "r:1", name: "Doors" }) as unknown as CueSent;
    // "" for the rev: there is no file yet, and the save makes it. No place
    // is said, which is last.
    expect(sent).toMatchObject({ base_rev: "", cue: { name: "Doors", fade: 8 } });
    expect(sent.at).toBeUndefined();
    // Made from another page, it is shown on its own.
    await waitFor(() => expect(location.hash).toBe("#studio/cues"));
    expect(await screen.findByText(/Made Doors/)).toBeInTheDocument();
  });
});

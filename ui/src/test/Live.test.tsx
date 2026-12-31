import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import { useHistory } from "../designer/history";
import { merge3 } from "../designer/merge";
import type { TimelineDoc } from "../designer/model";
import type { Command, DeskDoc, EngineState } from "../types";
import trackDoc from "../../../shared/show-example/tracks/synth-128.json";
import timelineDoc from "../../../shared/show-example/timelines/synth-128.json";
import { currentSocket, installMockSocket, stateWith, type MockSocket } from "./mockSocket";

/**
 * Studio beside someone else on the same document -- an assistant over MCP,
 * another page. The engine half is engine/tests/test_desk.py; this is what a
 * page does with it, against a folder and a desk the tests change under it.
 */
const lane = (id: string, ...items: object[]) => ({ id, type: "clips", items });
const clip = (id: string, at: number, more = {}) => ({ id, at, len: 8, ...more });

describe("merging two people's edits", () => {
  const base = { rows: [lane("a", clip("x", 0), clip("y", 8)), lane("b", clip("z", 0))], palette: "p" };

  it("keeps what each changed, wherever it is", () => {
    const mine = { ...base, rows: [lane("a", clip("x", 4), clip("y", 8)), base.rows[1]!] };
    const theirs = { ...base, palette: "q",
                     rows: [lane("a", clip("x", 0, { fade: 2 }), clip("y", 8), clip("n", 16)), base.rows[1]!] };
    const { doc, clashes } = merge3<unknown>(base, mine, theirs);
    expect(clashes).toEqual([]);
    expect(doc).toEqual({ palette: "q", rows: [
      lane("a", clip("x", 4, { fade: 2 }), clip("y", 8), clip("n", 16)), base.rows[1]] });
  });

  it("keeps this page's value where both changed it, and says where", () => {
    const at = (n: number) => ({ rows: [lane("a", clip("x", n), clip("y", 8)), base.rows[1]!], palette: "p" });
    const { doc, clashes } = merge3<unknown>(base, at(4), at(12));
    expect(doc).toEqual(at(4));
    expect(clashes).toEqual(["x.at"]);
  });

  it("takes a removal, but never one of something the other changed", () => {
    const without = { ...base, rows: [lane("a", clip("y", 8)), base.rows[1]!] };
    expect(merge3<unknown>(base, base, without).doc).toEqual(without);
    const changed = { ...base, rows: [lane("a", clip("x", 0, { fade: 4 }), clip("y", 8)), base.rows[1]!] };
    const kept = merge3<unknown>(base, without, changed);
    expect(kept.doc).toEqual(changed);
    expect(kept.clashes).toEqual(["x"]);
  });

  it("has a clip once, in the lane it was dragged to, when the other changed it meanwhile", () => {
    const mine = { ...base, rows: [lane("a", clip("y", 8)), lane("b", clip("z", 0), clip("x", 16))] };
    const theirs = { ...base, rows: [lane("a", clip("x", 0, { fade: 4 }), clip("y", 8)), base.rows[1]!] };
    const rows = (merge3<unknown>(base, mine, theirs).doc as typeof base).rows;
    expect(rows.map((r) => r.items.map((i) => (i as { id: string }).id))).toEqual([["y"], ["z", "x"]]);
  });

  it("keeps the order whoever changed it gave the lanes", () => {
    const flipped = { ...base, rows: [...base.rows].reverse() };
    const added = { ...base, rows: [...base.rows, lane("c")] };
    const order = (d: unknown) => (d as typeof base).rows.map((r) => r.id);
    expect(order(merge3<unknown>(base, flipped, added).doc)).toEqual(["b", "c", "a"]);
    expect(order(merge3<unknown>(base, added, flipped).doc)).toEqual(["b", "c", "a"]);
  });
});

it("an edit made while someone else's change was on its way in is put on top of it", () => {
  const { result } = renderHook(() => useHistory<{ a: number; b: number; c?: number }>());
  act(() => result.current.setBase({ a: 1, b: 1 }));
  const drawn = result.current.doc!;
  act(() => {
    // Both before the page draws again: the edit is not in what was merged.
    result.current.apply((d) => { d.a = 2; });
    result.current.adopt({ a: 1, b: 9 }, drawn);
  });
  expect(result.current.doc).toEqual({ a: 2, b: 9 });
});

// -- a page ------------------------------------------------------------------------

const file = { doc: null as TimelineDoc | null, rev: "" };
const copy = { doc: null as TimelineDoc | null, n: 0, rev: "", dirty: true, by: "", said: "" };

beforeAll(async () => { await import("../designer/Designer"); }, 60_000);
beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("klights.welcomed.designer", "1");
  file.doc = structuredClone(timelineDoc) as unknown as TimelineDoc;
  file.rev = "r:1";
  copy.doc = null;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const path = new URL(url, "http://engine").pathname;
    const body = path === "/api/timelines/synth-128" ? file.doc && { doc: file.doc, rev: file.rev }
      : path === "/api/desk/timeline/synth-128" ? copy.doc && copy
        : path === "/api/tracks/synth-128" ? { doc: trackDoc, rev: "r:t" }
          : path === "/api/routines" ? { routines: [] }
            : path === "/api/palettes" ? { palettes: [], found: [] }
              : path === "/api/templates" ? { templates: [] } : null;
    return { ok: !!body, status: body ? 200 : 404,
             json: async () => structuredClone(body ?? { error: "none" }) };
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); location.hash = ""; });

function state(folderRev: string, docs: Partial<DeskDoc>[] = []): EngineState {
  return stateWith((s) => {
    s.show = { ...(s.show ?? {}), rev: folderRev } as EngineState["show"];
    s.desk = { pages: [], docs: docs.map((d) => ({
      kind: "timeline", ident: "synth-128", n: 1, rev: "r:1", dirty: true, by: "Claude (MCP)",
      client: "c9", said: "", ...d })) };
  });
}
type Sent = Command & { id: string; doc: TimelineDoc; seen: number; dirty: boolean; rev: string };
const puts = (s: MockSocket) => s.sent.filter((c) => c.type === "desk_put") as unknown as Sent[];
const answer = (s: MockSocket, id: string, data: object) => act(async () => {
  s.onmessage?.({ data: JSON.stringify({ type: "reply", id, ok: true, data }) });
});

/** The timeline open, its working copy on the desk as number 1. */
async function open() {
  location.hash = "#studio/track/synth-128";
  installMockSocket();
  render(<App />);
  const socket = currentSocket();
  act(() => {
    socket.open(state("l:1"));
    socket.onmessage?.({ data: JSON.stringify({ type: "welcome", id: "c1", tier: "configure" }) });
  });
  const lanes = await screen.findByRole("region", { name: "lanes" });
  await waitFor(() => expect(puts(socket)).toHaveLength(1));
  expect(puts(socket)[0]).toMatchObject({ seen: 0, dirty: false, rev: "r:1", hold: true });
  await answer(socket, puts(socket)[0]!.id, { n: 1, taken: true });
  return { socket, lanes };
}
const edited = (change: (i: { id: string; at: number }) => void) => {
  const doc = structuredClone(file.doc!);
  for (const r of doc.rows) for (const i of r.items ?? []) change(i);
  return doc;
};
/** Delete a clip by hand. */
function remove(lanes: HTMLElement, label: string) {
  fireEvent.pointerDown(within(lanes).getByLabelText(label).querySelector("rect")!);
  fireEvent.keyDown(document.body, { key: "Delete" });
}
const CHORUS = "fan-drop at bar 41.1";

describe("an editor with someone else on the same document", () => {
  it("shows a file changed outside it at once, saves against it, and can undo it", async () => {
    const { socket, lanes } = await open();
    expect(within(lanes).getByLabelText(CHORUS)).toBeInTheDocument();
    file.doc = edited((i) => { if (i.id === "chorus1") i.at += 4; });
    file.rev = "r:2";
    act(() => socket.push(state("l:2")));
    expect(await within(lanes).findByLabelText("fan-drop at bar 42.1")).toBeInTheDocument();
    expect(screen.getByRole("status", { name: "changed elsewhere" })).toHaveTextContent("outside this page");
    expect(screen.getByRole("button", { name: "Saved" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Undo it" }));
    expect(within(lanes).getByLabelText(CHORUS)).toBeInTheDocument();
    // Undone against the file as it is now, so the save is not refused.
    await waitFor(() => expect(puts(socket).at(-1)).toMatchObject({ rev: "r:2", dirty: true }));
  });

  it("puts an outside change under what is unsaved here", async () => {
    const { socket, lanes } = await open();
    remove(lanes, CHORUS);
    file.doc = edited((i) => { if (i.id === "lazy") i.at += 4; });
    file.rev = "r:2";
    const lazy = (timelineDoc.rows as { items?: { id: string; at: number }[] }[])
      .flatMap((r) => r.items ?? []).find((i) => i.id === "lazy")!;
    act(() => socket.push(state("l:2")));
    await waitFor(() => expect(puts(socket).at(-1)).toMatchObject({ rev: "r:2", dirty: true }));
    const items = puts(socket).at(-1)!.doc.rows.flatMap((r) => r.items ?? []);
    expect(items.find((i) => i.id === "lazy")!.at).toBe(lazy.at + 4);
    expect(items.some((i) => i.id === "chorus1")).toBe(false);
  });

  it("shares each change, and takes an assistant's as one step, saying whose and what", async () => {
    const { socket, lanes } = await open();
    Object.assign(copy, { n: 2, rev: "r:1", dirty: true, by: "Claude (MCP)", said: "changed 'chorus1'",
                          doc: edited((i) => { if (i.id === "chorus1") i.at += 8; }) });
    act(() => socket.push(state("l:1", [{ n: 2 }])));
    expect(await within(lanes).findByLabelText("fan-drop at bar 43.1")).toBeInTheDocument();
    const note = screen.getByRole("status", { name: "changed elsewhere" });
    expect(note).toHaveTextContent("Claude (MCP) changed 'chorus1'");
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();        // not saved for anyone
    fireEvent.click(within(note).getByRole("button", { name: "Undo it" }));
    expect(within(lanes).getByLabelText(CHORUS)).toBeInTheDocument();
    await waitFor(() => expect(puts(socket).at(-1)).toMatchObject({ seen: 2 }));
  });

  it("puts its change on top when the copy moved on first, losing neither", async () => {
    const { socket, lanes } = await open();
    remove(lanes, CHORUS);
    await waitFor(() => expect(puts(socket)).toHaveLength(2));
    Object.assign(copy, { n: 5, rev: "r:1", dirty: true, by: "Claude (MCP)", said: "moved lazy",
                          doc: edited((i) => { if (i.id === "lazy") i.at += 4; }) });
    await answer(socket, puts(socket)[1]!.id, { n: 5, taken: false });
    await waitFor(() => expect(puts(socket)).toHaveLength(3));
    const sent = puts(socket)[2]!;
    expect(sent.seen).toBe(5);
    const items = sent.doc.rows.flatMap((r) => r.items ?? []);
    expect(items.some((i) => i.id === "chorus1")).toBe(false);
    expect(items.find((i) => i.id === "lazy")!.at)
      .toBe(copy.doc!.rows.flatMap((r) => r.items ?? []).find((i) => i.id === "lazy")!.at);
  });

  it("starts the shared copy itself when the one it was refused for has gone", async () => {
    // A reloaded page, a moment before the engine notices the old one left.
    const { socket, lanes } = await open();
    remove(lanes, CHORUS);
    await waitFor(() => expect(puts(socket)).toHaveLength(2));
    await answer(socket, puts(socket)[1]!.id, { n: 5, taken: false });
    await waitFor(() => expect(puts(socket)).toHaveLength(3));
    expect(puts(socket)[2]).toMatchObject({ seen: 0, dirty: true });
  });

  it("offers no Undo for their change once something has been edited since", async () => {
    const { socket, lanes } = await open();
    file.doc = edited((i) => { if (i.id === "lazy") i.at += 4; });
    file.rev = "r:2";
    act(() => socket.push(state("l:2")));
    await screen.findByRole("status", { name: "changed elsewhere" });
    remove(lanes, CHORUS);
    expect(screen.queryByRole("button", { name: "Undo it" })).toBeNull();
  });

  it("keeps what is here when the file is deleted, as something not saved", async () => {
    const { socket, lanes } = await open();
    file.doc = null;
    act(() => socket.push(state("l:2")));
    expect(await screen.findByText(/deleted or renamed outside/)).toBeInTheDocument();
    expect(within(lanes).getByLabelText(CHORUS)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("does not take the folder as it was before its own save for someone's change", async () => {
    const { socket, lanes } = await open();
    remove(lanes, CHORUS);
    const save = screen.getByRole("button", { name: "Save" });
    fireEvent.click(save);
    const sent = socket.sent.find((c) => c.type === "timeline_save") as unknown as Sent;
    await answer(socket, sent.id, { rev: "r:mine", path: "timelines/synth-128.json" });
    act(() => socket.push(state("l:late")));              // a reload that read it before the save
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    expect(within(lanes).queryByLabelText(CHORUS)).toBeNull();
    expect(screen.getByRole("button", { name: "Saved" })).toBeInTheDocument();
  });

  it("shares a change made while the connection was down, once it is back", async () => {
    const { socket, lanes } = await open();
    remove(lanes, CHORUS);
    await waitFor(() => expect(puts(socket)).toHaveLength(2));       // sent, never answered
    act(() => socket.onclose?.());
    await waitFor(() => expect(currentSocket()).not.toBe(socket), { timeout: 5000 });
    const next = currentSocket();
    act(() => {
      next.open(state("l:1"));
      next.onmessage?.({ data: JSON.stringify({ type: "welcome", id: "c2", tier: "configure" }) });
    });
    await waitFor(() => expect(puts(next)).not.toHaveLength(0));
    expect(puts(next)[0]).toMatchObject({ seen: 0, dirty: true });
  });

  it("leaves without a word when it was only watching", async () => {
    location.hash = "#studio/track/synth-128";
    installMockSocket();
    render(<App />);
    const socket = currentSocket();
    act(() => {
      socket.open(state("l:1"));
      socket.onmessage?.({ data: JSON.stringify({ type: "welcome", id: "c1", tier: "view" }) });
    });
    await screen.findByRole("region", { name: "lanes" });
    act(() => { location.hash = ""; });
    await waitFor(() => expect(screen.queryByRole("region", { name: "lanes" })).toBeNull());
    expect(socket.sent.filter((c) => /^(desk|studio)_/.test(c.type))).toEqual([]);
  });

  it("says where it is, and goes where it is asked", async () => {
    const { socket, lanes } = await open();
    fireEvent.pointerDown(within(lanes).getByLabelText(CHORUS).querySelector("rect")!);
    const views = () => socket.sent.filter((c) => c.type === "studio_view") as unknown as object[];
    await waitFor(() => expect(views().at(-1)).toMatchObject(
      { view: "track", ident: "synth-128", selected: "chorus1", beat: 0 }));
    const ask = (m: object) => act(() => socket.onmessage?.({ data: JSON.stringify({ type: "ask", ...m }) }));
    ask({ do: "seek", beat: 160 });
    expect(screen.getByLabelText("position")).toHaveTextContent("bar 41.1");
    ask({ do: "open", view: "routines" });
    await waitFor(() => expect(location.hash).toBe("#studio/routines"));
    await waitFor(() => expect(socket.sent.some((c) => c.type === "desk_close")).toBe(true));
  });
});

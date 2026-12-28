import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, apiFetch } from "../useEngine";
import { mayRun } from "../types";
import type { Ask } from "../types";
import type { Engine } from "./Designer";
import type { History } from "./history";
import { merge3, same } from "./merge";
import type { Unsaved } from "./merge";

/**
 * An editor kept in step with everyone else on the same document: an
 * assistant working over MCP, another Studio page, a file changed on disk.
 *
 * Two things can move under an open editor, and it follows both:
 *
 *   the file     saved by someone else. The snapshot's `show.rev` says the
 *                folder changed; the document is read again and becomes what
 *                this page's edits are on top of, with its rev.
 *   the desk     the working copy of the document (engine/desk.py), unsaved.
 *                This page puts its own changes there and takes others'.
 *
 * Either way the change arrives as one undoable step, on top of whatever is
 * unsaved here (merge.ts), and `note` says whose it was.
 */
export interface LiveNote {
  by: string; text: string; clashes: string[];
  /** The document as the change left it: "Undo it" is only offered while that
   *  is still what is on screen, or it would undo an edit made since. */
  doc?: object;
}

const PUSH_MS = 150;
const NOTE_MS = 10_000;
/** How long the engine may go on giving the folder from before this page's own
 *  save, before a different file is believed to be someone else's newer one. */
const SETTLE_MS = 2500;

interface Copy<D> { doc: D; n: number; rev: string; dirty: boolean; by: string; said: string }

export function useLiveDoc<D extends object>({ engine, kind, ident, path, history, rev, setRev }: {
  engine: Engine; kind: "timeline" | "routine" | "template_set"; ident: string;
  /** Where the file is read from: /api/<path>/<ident>. */
  path: string;
  history: History<D>; rev: string; setRev: (rev: string) => void;
}) {
  const { request, send, clientId } = engine;
  const { doc, saved, dirty, adopt } = history;
  const [note, setNote] = useState<LiveNote | null>(null);
  const connected = engine.status === "open";
  const desk = engine.state?.desk;
  const canShare = desk != null && mayRun(engine.tier, "desk_put");
  // A routine or set with no file is something being made; a track with no
  // timeline is only a track nobody has drawn on yet.
  const unsaved = dirty || (rev === "" && kind !== "timeline");

  // What the callbacks below read after a wait: the page as it is then.
  const now = useRef({ doc, saved, rev, unsaved });
  now.current = { doc, saved, rev, unsaved };
  const seen = useRef(0);                       // the desk copy this page is on
  const agreed = useRef<D | null>(null);        // what that copy held
  const settling = useRef<string | null>(null); // a rev of this page's own, not yet read back
  const taken = useRef(rev);                    // the last rev read rather than saved
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { if (rev !== taken.current) { settling.current = rev; taken.current = rev; } }, [rev]);

  /** Make `next` the document, said as someone else's if it changed anything. */
  const take = useCallback((next: D, clashes: string[], by: string, text: string, file?: D) => {
    const onto = now.current.doc;
    if (!onto) return;
    const changed = !same(next, onto);
    adopt(next, onto, file);
    // What the next callback reads must be this, whether or not React has
    // rendered it yet.
    now.current = { ...now.current, doc: next, saved: file ?? now.current.saved };
    if (changed) setNote({ by, text, clashes, doc: next });
  }, [adopt]);

  // -- the file --------------------------------------------------------------
  const folderRev = engine.state?.show?.rev;
  const readFile = useCallback(async (again = false) => {
    let file: { doc: D; rev: string } | null;
    try {
      file = await apiFetch<{ doc: D; rev: string }>(`/api/${path}/${ident}`);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) return;
      file = null;
    }
    const at = now.current;
    if (!mounted.current || !at.doc || !at.saved) return;
    if ((file?.rev ?? "") === at.rev) { settling.current = null; return; }
    if (settling.current === at.rev && !again) {
      setTimeout(() => { if (mounted.current) void readFile(true); }, SETTLE_MS);
      return;
    }
    settling.current = null;
    taken.current = file?.rev ?? "";
    if (!file) {
      setRev("");
      setNote({ by: "", clashes: [], text: "The file was deleted or renamed outside this page. "
        + "What is here is kept; Save writes it again." });
      return;
    }
    const { doc: next, clashes } = merge3(at.saved, at.doc, file.doc);
    take(next, clashes, "", "Updated: the file was changed outside this page.", file.doc);
    now.current.rev = file.rev;
    setRev(file.rev);
  }, [path, ident, setRev, take]);
  const firstFolder = useRef(folderRev);
  useEffect(() => {
    // Read once already, as the editor opened.
    if (folderRev === undefined || folderRev === firstFolder.current) return;
    firstFolder.current = undefined;
    void readFile();
  }, [folderRev, readFile]);

  // -- the desk --------------------------------------------------------------
  /** Take the shared copy if it is newer, or find that it has gone. False if
   *  the engine could not be asked. */
  const pull = useCallback(async (): Promise<boolean> => {
    let copy: Copy<D>;
    try {
      copy = await apiFetch<Copy<D>>(`/api/desk/${kind}/${ident}`);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) return false;
      // Its last page left -- this one's own, a moment before a reload. What
      // this page shares next starts a new copy.
      seen.current = 0;
      agreed.current = null;
      return true;
    }
    const at = now.current;
    if (!mounted.current || !at.doc || !at.saved) return false;
    // Already taken, by another pull that was out at the same time.
    if (copy.n <= seen.current) return true;
    const base = agreed.current ?? at.saved;
    seen.current = copy.n;
    agreed.current = copy.doc;
    // A copy with nothing unsaved is a file, and files are read from the
    // folder: only take it from here when it is the same one.
    if (!copy.dirty && copy.rev !== at.rev) return true;
    const { doc: next, clashes } = merge3(base, at.doc, copy.doc);
    take(next, clashes, copy.by, copy.said, copy.dirty ? undefined : copy.doc);
    return true;
  }, [kind, ident, take]);

  const pushing = useRef(false);
  const waiting = useRef(false);
  const again = useRef<() => Promise<void>>(async () => undefined);
  const push = useCallback(async () => {
    if (pushing.current) { waiting.current = true; return; }
    pushing.current = true;
    try {
      // More than one turn only while others change it as fast as this does.
      for (let turn = 0; turn < 5 && mounted.current; turn += 1) {
        waiting.current = false;
        const at = now.current;
        if (!at.doc) return;
        const reply = await request({ type: "desk_put", kind, ident, doc: at.doc, rev: at.rev,
                                      dirty: at.unsaved, seen: seen.current, hold: true });
        if (!reply.ok || !reply.data) return;
        if (reply.data.taken) {
          seen.current = reply.data.n;
          agreed.current = at.doc;
          if (!waiting.current) return;
        } else if (!(await pull())) return;
      }
    } finally {
      pushing.current = false;
      // Asked for while this one was failing -- a connection that dropped and
      // came back: that change is still to be sent.
      if (waiting.current && mounted.current) {
        waiting.current = false;
        setTimeout(() => void again.current(), PUSH_MS);
      }
    }
  }, [request, kind, ident, pull]);
  again.current = push;

  useEffect(() => {
    if (!connected || !canShare || !doc) return;
    const timer = setTimeout(() => void push(), PUSH_MS);
    return () => clearTimeout(timer);
  }, [connected, canShare, doc, rev, unsaved, push]);
  // A new connection is a new page to the engine, holding nothing yet.
  useEffect(() => { if (connected) { seen.current = 0; agreed.current = null; } }, [connected]);
  useEffect(() => () => { if (canShare) send({ type: "desk_close", kind, ident }); },
            [canShare, send, kind, ident]);

  const entry = desk?.docs.find((d) => d.kind === kind && d.ident === ident);
  const theirs = entry && entry.client !== clientId ? entry.n : 0;
  useEffect(() => {
    // Not while a push is out: its answer says the same, and pulls.
    if (theirs > seen.current && !pushing.current) void pull();
  }, [theirs, pull]);

  // Read and gone: it lies over the ruler. One that says this page's value was
  // kept over someone's stays, since that is for a person to look at.
  useEffect(() => {
    if (!note?.doc || note.clashes.length) return;
    const timer = setTimeout(() => setNote((n) => (n === note ? null : n)), NOTE_MS);
    return () => clearTimeout(timer);
  }, [note]);

  return { note, dismiss: useCallback(() => setNote(null), []) };
}

/** Tell the engine where this page is, so "this clip" means something to an
 *  assistant. The playhead is sent when it is put somewhere, and once a second
 *  while it plays. */
export function useStudioView(engine: Engine, place: {
  view: string; ident?: string | null; selected?: string | null; beat?: number; playing?: boolean;
}) {
  const { send } = engine;
  const on = engine.status === "open" && engine.state?.desk != null
    && mayRun(engine.tier, "studio_view");
  const at = useRef(place);
  at.current = place;
  const playing = !!place.playing;
  const still = playing ? null : Math.round((place.beat ?? 0) * 4) / 4;
  useEffect(() => {
    if (!on) return;
    const tell = () => {
      const p = at.current;
      send({ type: "studio_view", view: p.view as never,
             ...(p.ident ? { ident: p.ident } : {}), ...(p.selected ? { selected: p.selected } : {}),
             ...(p.beat != null ? { beat: Math.round(p.beat * 100) / 100, playing } : {}) });
    };
    const soon = setTimeout(tell, 120);
    const every = playing ? setInterval(tell, 1000) : undefined;
    return () => { clearTimeout(soon); clearInterval(every); };
  }, [on, send, playing, still, place.view, place.ident, place.selected]);
}

/**
 * A form over something saved -- a look, a cue, a palette, show.json -- that
 * follows it: a newer save (this panel's, another tab's, an assistant's) shows
 * at once, and under whatever is unsaved here, so saving this form does not
 * put back what someone else just changed. `form` is what is compared, where
 * the editor holds more than the file does.
 */
export function useFollowed<T>(saved: T, form: (v: T) => string = JSON.stringify,
                               draft?: Unsaved<T>) {
  const [state, setState] = useState<Unsaved<T>>(() => draft
    ? { edit: merge3(draft.base, draft.edit, saved).doc, base: saved } : { edit: saved, base: saved });
  const key = form(saved);
  const latest = useRef(saved);
  latest.current = saved;
  useEffect(() => {
    setState((s) => {
      if (form(s.base) === key) return s;
      const next = latest.current;
      const clean = form(s.edit) === form(s.base) || form(s.edit) === key;
      return { edit: clean ? next : merge3(s.base, s.edit, next).doc, base: next };
    });
    // `form` is a pure function of the value: the key says when that changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const setEdit = useCallback((to: T | ((was: T) => T)) => setState((s) => ({
    ...s, edit: typeof to === "function" ? (to as (was: T) => T)(s.edit) : to })), []);
  return { edit: state.edit, setEdit, base: state.base };
}

/** Do what an assistant asks of this page (`studio_ask`). */
export function useAsks(engine: Engine, act: (ask: Ask) => void) {
  const { onAsk } = engine;
  const latest = useRef(act);
  latest.current = act;
  useEffect(() => onAsk((ask) => latest.current(ask)), [onAsk]);
}

/** The address of what an `open` names. */
export function askedHash(ask: Ask): string | null {
  if (ask.do !== "open" || !ask.view) return null;
  if (ask.view === "tracks") return "#studio";
  return `#studio/${ask.view}${ask.ident ? `/${ask.ident}` : ""}`;
}

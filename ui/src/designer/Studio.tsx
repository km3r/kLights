import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { mayRun } from "../types";
import type { FoundPalette, PaletteSummary, TemplateSetDoc, TemplateSummary } from "./model";
import { PaletteDetail, PalettesView } from "./Palettes";
import { LookDetail, LooksView } from "./Looks";
import type { LookDraft } from "./Looks";
import { CueDetail, CuesView } from "./Cues";
import type { CueDraft } from "./Cues";
import { NewDialog, NewMenu } from "./New";
import type { NewKind } from "./New";
import { TemplateAside, TemplatesView } from "./Templates";
import { ShowSettingsView } from "./ShowSettings";
import type { ReactNode } from "react";
import { apiFetch } from "../useEngine";
import type { StudioRoute } from "../studioRoute";
import type { Engine } from "./Designer";
import { DESIGNER_CHUNK } from "./model";
import type {
  CatalogueTrack, CuesList, LooksList, RoutineSummary, ShowSummary, TrackLine,
} from "./model";
import { ALL, Coverage, RekordboxNav, RekordboxView, loadCatalogue } from "./Collection";
import { TrackDetail, TracksView } from "./Library";
import type { ActiveSet } from "./Library";
import { RoutineDetail, RoutinesView } from "./Routines";
import type { Action } from "./Routines";
import { StartDialog } from "./Start";
import type { PrepPick, StartTrack } from "./Start";
import { PanelToggle, usePanels } from "./panels";
import { useDesignerGuide } from "./guide";
import { DetailEmpty, ReloadBanner, Said } from "./detail";
import { FolderProblems } from "./Problems";
import { useStudioView } from "./live";
import "./designer.css";

/**
 * Studio's library: the show folder's tracks and routines, this rig's looks
 * and cue list, and the DJ's rekordbox collection to add tracks from.
 *
 *   top        Studio, the event, what the rig is doing, the console
 *   left       the sidebar: the library, then rekordbox's playlists
 *   middle     the page: a table of tracks, routines, or a playlist
 *   right      details: the selected track, routine, set or palette, or how
 *              much of a playlist the show covers -- each built the same way
 *              (detail.tsx), with what can be done to its file in a ⋯ menu
 *
 * Both side panels fold away (and stay folded, per browser) so a laptop can
 * give the whole width to a table. The timeline and routine editors are their
 * own pages (Designer.tsx); this one stays mounted while moving between the
 * library's views, so a selection or a tick survives a look at a playlist.
 */

interface Library {
  tracks: TrackLine[] | null;
  error: string | null;
  routines: RoutineSummary[] | null;
  show: ShowSummary | null;
  sets: TemplateSummary[];
  palettes: PaletteSummary[] | null;
  found: FoundPalette[];
  /** This rig's looks: the event's, read apart from the show folder. */
  looks: LooksList | null;
  looksError: string | null;
  /** This rig's cue list: the event's too, with a rev of its own. */
  cues: CuesList | null;
  cuesError: string | null;
  reload: () => void;
}

/** The folder's documents, re-read whenever the engine says the folder
 *  changed: tracks prepped here or anywhere else appear when the engine has
 *  reloaded them, not when a reply guesses it has. */
function useLibrary(engine: Engine): Library {
  const [tracks, setTracks] = useState<TrackLine[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [routines, setRoutines] = useState<RoutineSummary[] | null>(null);
  const [show, setShow] = useState<ShowSummary | null>(null);
  const [sets, setSets] = useState<TemplateSummary[]>([]);
  const [palettes, setPalettes] = useState<{ palettes: PaletteSummary[] | null; found: FoundPalette[] }>(
    { palettes: null, found: [] });
  const [asked, setAsked] = useState(0);
  const folderRev = engine.state?.show?.rev;
  useEffect(() => {
    let live = true;
    apiFetch<{ tracks: TrackLine[] }>("/api/tracks")
      .then((r) => { if (live) { setTracks(r.tracks); setError(null); } })
      .catch((e: Error) => { if (live) setError(e.message); });
    apiFetch<{ routines: RoutineSummary[] }>("/api/routines")
      .then((r) => { if (live) setRoutines(r.routines); })
      .catch(() => { if (live) setRoutines([]); });
    apiFetch<ShowSummary>("/api/show")
      .then((r) => { if (live) setShow(r); }).catch(() => { if (live) setShow(null); });
    apiFetch<{ templates: TemplateSummary[] }>("/api/templates")
      .then((r) => { if (live) setSets(r.templates); }).catch(() => { if (live) setSets([]); });
    apiFetch<{ palettes: PaletteSummary[]; found: FoundPalette[] }>("/api/palettes")
      .then((r) => { if (live) setPalettes(r); })
      .catch(() => { if (live) setPalettes({ palettes: [], found: [] }); });
    return () => { live = false; };
  }, [folderRev, asked]);
  // The looks are the event's, with a rev of their own: read again when the
  // engine says the look file changed -- and when the folder does, since a
  // look's "used by" names the folder's routines and timelines.
  const [looks, setLooks] = useState<LooksList | null>(null);
  const [looksError, setLooksError] = useState<string | null>(null);
  const looksRev = engine.state?.looks_rev;
  useEffect(() => {
    let live = true;
    apiFetch<LooksList>("/api/looks")
      .then((r) => { if (live) { setLooks(r); setLooksError(null); } })
      .catch((e: Error) => { if (live) setLooksError(e.message); });
    return () => { live = false; };
  }, [looksRev, folderRev, asked]);
  // The cue list is read again when the engine says cues.json changed -- and
  // when the looks do, since what is wrong with a cue is judged against them.
  const [cues, setCues] = useState<CuesList | null>(null);
  const [cuesError, setCuesError] = useState<string | null>(null);
  const cuesRev = engine.state?.cues_rev;
  useEffect(() => {
    let live = true;
    apiFetch<CuesList>("/api/cues")
      .then((r) => { if (live) { setCues(r); setCuesError(null); } })
      .catch((e: Error) => { if (live) setCuesError(e.message); });
    return () => { live = false; };
  }, [cuesRev, looksRev, asked]);
  const reload = useCallback(() => setAsked((n) => n + 1), []);
  return { tracks, error, routines, show, sets, palettes: palettes.palettes,
           found: palettes.found, looks, looksError, cues, cuesError, reload };
}

interface Dialog { title: string; prep?: PrepPick[]; tracks?: StartTrack[]; ran?: boolean }

export default function Studio({ engine, route }: {
  engine: Engine; route: Exclude<StudioRoute, { view: "track" } | { view: "routine" }>;
}) {
  const [panels, toggle] = usePanels();
  const lib = useLibrary(engine);
  const guide = useDesignerGuide("designer");
  const [selected, setSelected] = useState<string | null>(null);
  // What the last change to a track's files did (as routineSaid, below):
  // removing a track takes away the panel that did it.
  const [trackSaid, setTrackSaid] = useState<string | null>(null);
  const [tickedTracks, setTickedTracks] = useState<Set<string>>(new Set());
  const [tickedRb, setTickedRb] = useState<Set<number>>(new Set());
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [routineId, setRoutineId] = useState<string | null>(null);
  // What a card's menu asked the details panel to open on; `n` makes the
  // same ask twice count twice.
  const [routineAsk, setRoutineAsk] = useState<{ action: Action | null; n: number }>(
    { action: null, n: 0 });
  // What the last routine change did. Kept here, not in the panel: a rename
  // or a delete replaces the panel that did it.
  const [routineSaid, setRoutineSaid] = useState<string | null>(null);
  // The template set being edited, as the panel beside it needs it: the
  // working copy, unsaved or not.
  const [tpl, setTpl] = useState<{ doc: TemplateSetDoc | null; dirty: boolean; rev: string }>(
    { doc: null, dirty: false, rev: "" });
  const onTemplateDoc = useCallback((doc: TemplateSetDoc | null, dirty: boolean, rev: string) =>
    setTpl({ doc, dirty, rev }), []);
  // What the last template-set or show.json change did (as above).
  const [setSaid, setSetSaid] = useState<string | null>(null);
  // + New's dialog, open for one kind of thing.
  const [making, setMaking] = useState<NewKind | null>(null);
  const openNew = useCallback((kind: NewKind) => setMaking(kind), []);
  const tplId = route.view === "templates" ? (route.id ?? lib.sets[0]?.id ?? null) : null;
  // The palette on screen. Undefined: none chosen yet, so the first; null:
  // none, on purpose (the one shown was just deleted).
  const [paletteId, setPaletteId] = useState<string | null | undefined>(undefined);
  const shownPalette = paletteId === undefined ? (lib.palettes?.[0]?.id ?? null) : paletteId;
  // The look on screen, by name: none until one is picked -- the first of two
  // hundred is nobody's choice.
  const [lookName, setLookName] = useState<string | null>(null);
  // What is unsaved on the Looks page, by look: kept while another look is
  // on screen, so comparing two looks does not cost the edit to one of them.
  const [lookDrafts, setLookDrafts] = useState<Record<string, LookDraft>>({});
  const keepLookDraft = useCallback((name: string, draft: LookDraft | null) => setLookDrafts((d) => {
    if (draft != null) return { ...d, [name]: draft };
    if (!(name in d)) return d;
    const rest = { ...d };
    delete rest[name];
    return rest;
  }), []);
  // Only for block looks that are still there: a look deleted or renamed
  // elsewhere takes its unsaved edit with it, rather than leaving it for
  // whatever is next given that name.
  const unsavedLooks = useMemo(() => new Set(Object.keys(lookDrafts).filter((name) =>
    lib.looks?.looks.some((x) => x.name === name && x.source === "block"))), [lookDrafts, lib.looks]);
  // The cue on screen, by name, and what is unsaved on the Cues page, by cue:
  // the same arrangement as the looks, for the same reason.
  const [cueName, setCueName] = useState<string | null>(null);
  const [cueDrafts, setCueDrafts] = useState<Record<string, CueDraft>>({});
  const keepCueDraft = useCallback((name: string, draft: CueDraft | null) => setCueDrafts((d) => {
    if (draft != null) return { ...d, [name]: draft };
    if (!(name in d)) return d;
    const rest = { ...d };
    delete rest[name];
    return rest;
  }), []);
  const unsavedCues = useMemo(() => new Set(Object.keys(cueDrafts).filter((name) =>
    lib.cues?.cues.some((x) => x.name === name))), [cueDrafts, lib.cues]);
  useStudioView(engine, { view: route.view, ident: tplId, selected: {
    tracks: selected, routines: routineId, palettes: shownPalette, looks: lookName, cues: cueName,
  }[route.view as string] ?? null });
  // Said on one page, gone on the next -- unless it was said about a thing
  // just made from another page, which is on its way to the page it is on.
  const saidAhead = useRef(false);
  useEffect(() => {
    if (saidAhead.current) { saidAhead.current = false; return; }
    setSetSaid(null);
  }, [tplId, route.view]);

  // Something to look at in the details panel from the start.
  useEffect(() => {
    if (!lib.tracks?.length) return;
    if (!selected || !lib.tracks.some((t) => t.id === selected)) setSelected(lib.tracks[0]!.id);
  }, [lib.tracks, selected]);
  // The first routine, once there are routines -- but never in place of one
  // that is about to appear (a duplicate, a rename) or has just gone.
  useEffect(() => {
    if (routineId == null && lib.routines?.length) setRoutineId(lib.routines[0]!.id);
  }, [lib.routines, routineId]);
  const selectTrack = (id: string) => {
    if (id !== selected) setTrackSaid(null);
    setSelected(id);
  };
  const selectRoutine = (id: string) => {
    if (id !== routineId) { setRoutineSaid(null); setRoutineAsk((a) => ({ action: null, n: a.n })); }
    setRoutineId(id);
  };
  // A link that asks for a track by name (the console's "Add it in Studio")
  // means to look in rekordbox: read it without waiting for a click.
  const find = route.view === "rekordbox" ? route.find : undefined;
  useEffect(() => { if (find) loadCatalogue(false); }, [find]);

  const setId = typeof lib.show?.show?.template_set === "string" ? lib.show.show.template_set : null;
  const set: ActiveSet = { id: setId, name: lib.sets.find((s) => s.id === setId)?.name ?? setId };
  // The set playing a track with no timeline: the engine's, which the operator
  // can switch or turn off; else show.json's, which the engine starts on.
  const liveSet = engine.state?.program?.set;
  const playingId = liveSet === undefined ? setId : liveSet;
  const playing: ActiveSet = { id: playingId,
                               name: lib.sets.find((s) => s.id === playingId)?.name ?? playingId };
  const liveTrack = engine.state?.track?.match?.track_id ?? null;
  const tracks = lib.tracks ?? [];
  const sel = tracks.find((t) => t.id === selected) ?? null;
  const canWrite = mayRun(engine.tier, "track_delete");
  // What is wrong in the folder, over the track list and on Show settings.
  const pages = { tracks: tracks.map((t) => t.id), routines: (lib.routines ?? []).map((r) => r.id),
                  templates: lib.sets.map((s) => s.id),
                  palettes: (lib.palettes ?? []).map((p) => p.id) };

  let main: ReactNode;
  let side: ReactNode | null = null;
  if (route.view === "rekordbox") {
    main = (
      <RekordboxView key={`${route.scope}:${route.find ?? ""}`} scope={route.scope}
                     find={route.find} tracks={tracks} ticked={tickedRb} setTicked={setTickedRb}
                     canWrite={canWrite}
                     onAdd={(picked: CatalogueTrack[]) => setDialog({
                       title: `Add ${picked.length} track${picked.length === 1 ? "" : "s"} to the show`,
                       prep: picked.map((t) => ({ id: t.id, title: t.title, artist: t.artist })),
                     })} />
    );
    side = <Coverage scope={route.find ? ALL : route.scope} tracks={tracks} />;
  } else if (route.view === "templates") {
    main = <TemplatesView engine={engine} sets={lib.routines == null ? null : lib.sets}
                          routines={lib.routines ?? []} library={lib.palettes ?? []}
                          current={tplId} onDoc={onTemplateDoc} onNew={() => openNew("template")} />;
    side = (
      <>
        <Said text={setSaid} />
        {tplId ? (
          <TemplateAside key={tplId} engine={engine} id={tplId} doc={tpl.doc} dirty={tpl.dirty}
                         rev={tpl.rev} summary={lib.sets.find((s) => s.id === tplId)}
                         sets={lib.sets} tracks={tracks} show={lib.show}
                         onDone={(said) => { setSetSaid(said); lib.reload(); }} />
        ) : <DetailEmpty>No template set yet. Make one with New set.</DetailEmpty>}
      </>
    );
  } else if (route.view === "palettes") {
    main = (
      <PalettesView engine={engine} palettes={lib.palettes} found={lib.found}
                    onNew={() => openNew("palette")}
                    selected={shownPalette} onSelect={(id) => { setSetSaid(null); setPaletteId(id); }}
                    onDone={(said) => { setSetSaid(said); lib.reload(); }} />
    );
    const p = lib.palettes?.find((x) => x.id === shownPalette) ?? null;
    side = (
      <>
        <Said text={setSaid} />
        {p ? (
          <PaletteDetail key={p.id} engine={engine} p={p} palettes={lib.palettes ?? []}
                         onSelect={setPaletteId}
                         onDone={(said) => { setSetSaid(said); lib.reload(); }} />
        ) : <DetailEmpty>{lib.palettes?.length ? "Select a palette to edit it."
          : "The library is empty. Make a palette with New palette."}</DetailEmpty>}
      </>
    );
  } else if (route.view === "looks") {
    const done = (said: string) => { setSetSaid(said); lib.reload(); };
    main = (
      <LooksView engine={engine} list={lib.looks} error={lib.looksError} selected={lookName}
                 unsaved={unsavedLooks}
                 onSelect={(name) => { setSetSaid(null); setLookName(name); }}
                 onNew={() => openNew("look")} onDone={done} />
    );
    const look = lib.looks?.looks.find((x) => x.name === lookName) ?? null;
    side = (
      <>
        <Said text={setSaid} />
        {look && lib.looks ? (
          <LookDetail key={look.name} engine={engine} l={look} list={lib.looks}
                      draft={unsavedLooks.has(look.name) ? lookDrafts[look.name] : undefined}
                      onDraft={(draft) => keepLookDraft(look.name, draft)}
                      onSelect={setLookName} onDone={done} />
        ) : <DetailEmpty>{lib.looks?.looks.length ? "Select a look to see what it is, and to change it."
          : "No looks yet. Make one with New look."}</DetailEmpty>}
      </>
    );
  } else if (route.view === "cues") {
    const done = (said: string) => { setSetSaid(said); lib.reload(); };
    main = (
      <CuesView engine={engine} list={lib.cues} error={lib.cuesError} selected={cueName}
                unsaved={unsavedCues}
                onSelect={(name) => { setSetSaid(null); setCueName(name); }}
                onNew={() => openNew("cue")} onDone={done} />
    );
    const at = lib.cues?.cues.findIndex((x) => x.name === cueName) ?? -1;
    const cue = at >= 0 ? lib.cues!.cues[at]! : null;
    side = (
      <>
        <Said text={setSaid} />
        {cue && lib.cues ? (
          <CueDetail key={cue.name} engine={engine} c={cue} index={at} list={lib.cues}
                     looks={lib.looks}
                     draft={unsavedCues.has(cue.name) ? cueDrafts[cue.name] : undefined}
                     onDraft={(draft) => keepCueDraft(cue.name, draft)}
                     onSelect={setCueName} onDone={done} />
        ) : <DetailEmpty>{lib.cues?.cues.length ? "Select a cue to see what it takes, and to change it."
          : "No cues yet. Make one with New cue."}</DetailEmpty>}
      </>
    );
  } else if (route.view === "show") {
    main = (
      <>
        <Said text={setSaid} />
        <ShowSettingsView engine={engine} show={lib.show} sets={lib.sets}
                          routines={lib.routines ?? []}
                          problems={<FolderProblems show={lib.show} pages={pages}
                                                    clean="The show folder loads with no errors or warnings." />}
                          onDone={(said) => { setSetSaid(said); lib.reload(); }} />
      </>
    );
  } else if (route.view === "routines") {
    main = (
      <RoutinesView routines={lib.routines} selected={routineId} onSelect={selectRoutine}
                    onNew={() => openNew("routine")}
                    onAction={(id, action) => {
                      selectRoutine(id);
                      setRoutineAsk((a) => ({ action, n: a.n + 1 }));
                      if (!panels.side) toggle("side");
                    }} />
    );
    const r = lib.routines?.find((x) => x.id === routineId) ?? null;
    side = (
      <>
        <Said text={routineSaid} />
        {r ? (
          <RoutineDetail key={r.id} engine={engine} r={r} routines={lib.routines ?? []}
                         action={routineAsk.action} actionKey={routineAsk.n}
                         onAsked={() => setRoutineAsk((ask) => ({ action: null, n: ask.n }))}
                         onSelect={setRoutineId}
                         onDone={(said) => {
                           setRoutineSaid(said);
                           // Done is done: the next panel opens on nothing.
                           setRoutineAsk((ask) => ({ action: null, n: ask.n }));
                           lib.reload();
                         }} />
        ) : <DetailEmpty>{lib.routines?.length ? "Select a routine to see where it is used."
          : "No routines yet. Make one with New routine."}</DetailEmpty>}
      </>
    );
  } else {
    main = (
      <TracksView tracks={lib.tracks} error={lib.error} set={set} playing={playing}
                  liveTrack={liveTrack}
                  problems={<FolderProblems show={lib.show} pages={pages} />}
                  selected={selected} onSelect={selectTrack}
                  ticked={tickedTracks} setTicked={setTickedTracks}
                  onStart={(ids) => {
                    const picked = tracks.filter((t) => ids.includes(t.id));
                    setDialog({ title: `Make timelines for ${picked.length} track${picked.length === 1 ? "" : "s"}`,
                                tracks: picked.map((t) => ({ id: t.id, title: t.title, artist: t.artist })) });
                  }} />
    );
    side = (
      <>
        <Said text={trackSaid} />
        {sel ? <TrackDetail key={sel.id} engine={engine} t={sel} set={set} playing={playing}
                            sets={lib.sets} live={sel.id === liveTrack}
                            onDone={(said) => { setTrackSaid(said); lib.reload(); }} />
          : <DetailEmpty>Select a track to see what it needs.</DetailEmpty>}
      </>
    );
  }

  return (
    <div className="designer studio" data-chunk={DESIGNER_CHUNK}>
      <header className="d-top s-top">
        <PanelToggle open={panels.nav} side="left" label="sidebar" onToggle={() => toggle("nav")} />
        <a className="s-brand" href="#studio" aria-label="Studio home">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
               strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
            <circle cx="12" cy="15" r="5" /><path d="M12 2.5v5M4 5.5l3.6 4.4M20 5.5l-3.6 4.4" /></svg>
          <span>kLights <b>Studio</b></span>
        </a>
        {engine.state?.event && <span className="s-event">{engine.state.event}</span>}
        <span className="grow" />
        <NewMenu onPick={openNew} />
        <LivePill engine={engine} />
        <a className="s-button" href="#show" title="Back to the console, in this tab">Console</a>
        {guide.button}
        {side != null && (
          <PanelToggle open={panels.side} side="right" label="details" onToggle={() => toggle("side")} />)}
      </header>
      <ReloadBanner stale={engine.stale} />
      {guide.banner}
      <div className="s-body">
        {panels.nav && (
          <nav className="s-nav" aria-label="Studio">
            <div className="s-sec">Library</div>
            <a className={`s-nav-item${route.view === "tracks" ? " on" : ""}`} href="#studio"
               aria-current={route.view === "tracks" ? "page" : undefined}>
              <span className="s-nav-name">Tracks</span><span className="s-n">{lib.tracks?.length ?? ""}</span></a>
            <a className={`s-nav-item${route.view === "routines" ? " on" : ""}`} href="#studio/routines"
               aria-current={route.view === "routines" ? "page" : undefined}>
              <span className="s-nav-name">Routines</span><span className="s-n">{lib.routines?.length ?? ""}</span></a>
            <a className={`s-nav-item${route.view === "templates" ? " on" : ""}`} href="#studio/templates"
               aria-current={route.view === "templates" ? "page" : undefined}>
              <span className="s-nav-name">Template sets</span><span className="s-n">{lib.sets.length || ""}</span></a>
            <a className={`s-nav-item${route.view === "palettes" ? " on" : ""}`} href="#studio/palettes"
               aria-current={route.view === "palettes" ? "page" : undefined}>
              <span className="s-nav-name">Palettes</span><span className="s-n">{lib.palettes?.length || ""}</span></a>
            <div className="s-sec">This rig</div>
            <a className={`s-nav-item${route.view === "looks" ? " on" : ""}`} href="#studio/looks"
               aria-current={route.view === "looks" ? "page" : undefined}>
              <span className="s-nav-name">Looks</span><span className="s-n">{lib.looks?.looks.length || ""}</span></a>
            <a className={`s-nav-item${route.view === "cues" ? " on" : ""}`} href="#studio/cues"
               aria-current={route.view === "cues" ? "page" : undefined}>
              <span className="s-nav-name">Cues</span><span className="s-n">{lib.cues?.cues.length || ""}</span></a>
            <div className="s-sec">Show</div>
            <a className={`s-nav-item${route.view === "show" ? " on" : ""}`} href="#studio/show"
               aria-current={route.view === "show" ? "page" : undefined}>
              <span className="s-nav-name">Show settings</span></a>
            <RekordboxNav scope={route.view === "rekordbox" && !route.find ? route.scope : null} />
          </nav>
        )}
        <main className="s-main">
          {main}
          {engine.status !== "open" && <p className="d-error">Not connected to the engine.</p>}
        </main>
        {panels.side && side != null && <aside className="s-side" aria-label="details">{side}</aside>}
        {guide.drawer}
      </div>
      {making && (
        <NewDialog engine={engine} kind={making} tracks={tracks} routines={lib.routines ?? []}
                   sets={lib.sets} showSet={setId} palettes={lib.palettes ?? []} found={lib.found}
                   looks={lib.looks} cues={lib.cues}
                   onLook={(name, said) => {
                     saidAhead.current = route.view !== "looks";
                     setLookName(name); setSetSaid(said); lib.reload();
                   }}
                   onCue={(name, said) => {
                     saidAhead.current = route.view !== "cues";
                     setCueName(name); setSetSaid(said); lib.reload();
                   }}
                   onClose={() => setMaking(null)}
                   onPalette={(id, said) => {
                     saidAhead.current = route.view !== "palettes";
                     setPaletteId(id); setSetSaid(said); lib.reload();
                   }} />
      )}
      {dialog && (
        <StartDialog engine={engine} title={dialog.title} prep={dialog.prep} tracks={dialog.tracks}
                     sets={lib.sets} activeSet={setId}
                     onClose={() => {
                       // The ticks go only once they have been acted on: a
                       // Cancel keeps them, to adjust and try again.
                       if (dialog.ran) {
                         if (dialog.prep) setTickedRb(new Set()); else setTickedTracks(new Set());
                       }
                       setDialog(null);
                     }}
                     onDone={() => {
                       setDialog((d) => (d ? { ...d, ran: true } : d));
                       lib.reload();
                     }} />
      )}
    </div>
  );
}

/** What the rig is doing, on every Studio page: whose transport it is on, and
 *  whether Follow is armed -- the same facts the console's banners give. */
export function LivePill({ engine }: { engine: Engine }) {
  const s = engine.state;
  if (engine.status !== "open") {
    return <span className="s-live-pill bad" role="status"><i />Not connected to the engine</span>;
  }
  if (s?.preview) {
    return (
      <span className="s-live-pill warn" role="status"><i />
        {s.preview.client === engine.clientId ? "This page" : s.preview.name} is driving the rig
        on {s.preview.track_id}
        {mayRun(engine.tier, "preview_release") && (
          <button className="s-pill-btn" onClick={() => engine.send({ type: "preview_release" })}>
            Release</button>)}
      </span>
    );
  }
  const playing = s?.track && s.track.state !== "no_track" ? s.track.title : null;
  return (
    <span className="s-live-pill good" role="status"><i />Rig on the live show
      {playing && <span className="muted"> · {playing}</span>}
      {s?.program && <span className="muted"> · Follow {s.program.armed ? "ARMED" : "SAFE"}</span>}
    </span>
  );
}

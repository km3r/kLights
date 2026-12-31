import { Card } from "../components";
import type { Command, EngineState, MoodState, ProgramState, Slot } from "../types";
import { Flash } from "./Bright";

/**
 * The night run by mood: one screen a guest can pick up.
 *
 * Each button is one label of the active template set -- Chill, Build, Peak,
 * Drop -- and pressing it plays the routine the set gives that label, on the
 * clock, from the next downbeat. No DJ link and no Follow needed: the
 * operator is the one naming the phrase. Everything about HOW a mood looks
 * (its routine, palette, fade) is authored in Studio's template set, so this
 * screen is only ever buttons, and the set's own order is the order here --
 * write the set chill to peak and it reads that way.
 *
 * Deliberately holds nothing else but the two things a mood night needs under
 * a thumb besides the moods: the beat (so the routines move in time) and the
 * flash. Master and Blackout are in the header already. Everything else is
 * on Show, one tap away, for whoever is not a guest.
 */
export function MoodsTab({ state, send }: {
  state: EngineState; send: (c: Command) => void;
}) {
  const prog = state.program;
  const mood = prog?.mood;
  if (!prog || !mood || mood.moods.length === 0) {
    return (
      <Card title="Moods">
        <p className="small muted" style={{ margin: 0 }}>
          No moods to pick: the engine needs a show folder with a template set
          on. Pick a set on the Show tab's Track card, or make one in Studio.
        </p>
      </Card>
    );
  }
  return (
    <>
      <MoodPads prog={prog} mood={mood} send={send} />
      <Beat state={state} send={send} />
      <Flash state={state} send={send} />
    </>
  );
}

/** A slot by the tab it is changed on, which is the word a guest has seen. */
/** Each lane by the tab its looks are picked on. */
export const LANE_TAB: Record<Slot, string> = {
  movement: "Move", color: "Color", level: "Bright" };

/** "Your Color pick is" / "Your Move and Color picks are": the lanes a look
 *  picked by hand has taken, in the order the tabs are. */
export function yourPicks(lanes: readonly Slot[]): string {
  const named = (Object.keys(LANE_TAB) as Slot[]).filter((s) => lanes.includes(s))
    .map((s) => LANE_TAB[s]);
  return `Your ${named.join(" and ")} ${named.length > 1 ? "picks are" : "pick is"}`;
}

/** Cool to hot across the set's own order, so the row reads as a ramp without
 *  anyone having to learn what each color means. */
function hue(i: number, n: number): string {
  const t = n > 1 ? i / (n - 1) : 0;
  return `hsl(${Math.round(200 + t * 145)} 85% 60%)`;
}

function MoodPads({ prog, mood, send }: {
  prog: ProgramState; mood: MoodState; send: (c: Command) => void;
}) {
  const { current, pending } = mood;
  const waiting = pending != null && pending !== "off" ? pending : null;
  const stopping = pending === "off";
  const fading = prog.template?.fading && prog.template.label === current;
  // Lanes a look, cue or preset took since the mood landed: what the mood is
  // NOT showing right now, and the one thing on this screen that explains a
  // pad that seems not to work.
  const taken = current ? prog.grabbed : [];
  const setName = prog.sets?.find((s) => s.id === prog.set)?.name ?? prog.set;

  return (
    <Card title="Mood" help={<>
      <p>Tap a mood. It starts on the next downbeat, fading in from the one
        before (or cutting, if the mood says so).</p>
      <p>Tap the playing mood again to give it back anything a look, cue or
        preset took over since.</p>
      <p><b>Release</b> hands the lights back to the Show tab's cues and
        presets.</p>
    </>} right={
      // Disabled rather than absent, so the heading does not change shape
      // under a thumb as moods come and go.
      <button className="small" disabled={(current == null && !waiting) || stopping}
              title="Back to the Show tab's cues and presets"
              onClick={() => send({ type: "mood", label: null })}>
        {stopping ? "Releasing…" : "Release"}
      </button>
    }>
      <p className="small" style={{ margin: "0 0 0.6rem" }} aria-label="mood now">
        {waiting
          ? <><b>{waiting}</b> on the next downbeat</>
          : stopping
            ? <>Releasing <b>{current}</b> on the next downbeat</>
            : current
              ? <>Now: <b>{current}</b>{fading && <span className="muted"> · fading in</span>}</>
              : <span className="muted">No mood — the Show tab's cues and presets are
                  running. Tap one to start.</span>}
      </p>
      <div className="grid moods" role="group" aria-label="moods">
        {mood.moods.map((m, i) => {
          const on = m.label === current && !stopping;
          const next = m.label === waiting;
          return (
            <button key={m.label} aria-pressed={on}
                    className={on ? "on" : next ? "pending" : ""}
                    disabled={!m.ready}
                    style={{ borderLeft: `6px solid ${hue(i, mood.moods.length)}` }}
                    onClick={() => send({ type: "mood", label: m.label })}>
              <span className="mood-name">{m.label}</span>
              <span className="small muted">
                {!m.ready ? "not built for this rig"
                  : next ? "next downbeat" : on ? "playing" : m.routine}
              </span>
            </button>
          );
        })}
      </div>
      {taken.length > 0 && (
        <p className="small" style={{ margin: "0.6rem 0 0" }}>
          {yourPicks(taken)} on top of the mood. Tap <b>{current}</b> again to hand it back.
        </p>
      )}
      {current && prog.mode === "timeline" && (
        <p className="small muted" style={{ margin: "0.6rem 0 0" }}>
          This track has its own show; the mood fills in only where it says
          nothing.
        </p>
      )}
      {current && prog.armed && prog.mode === "template" && (
        <p className="small muted" style={{ margin: "0.6rem 0 0" }}>
          Standing in for the DJ's phrase. <b>Release</b> hands the choice
          back to the music.
        </p>
      )}
      <p className="small muted" style={{ marginBottom: 0 }}>
        From the <b>{setName}</b> set, made in Studio.
      </p>
    </Card>
  );
}

/** The beat, so the routines move in time: the Tempo card's two most-used
 *  buttons, without the rest of it. */
function Beat({ state, send }: { state: EngineState; send: (c: Command) => void }) {
  return (
    <Card title="Beat">
      <div className="row">
        <button style={{ flex: "2 1 8rem", minHeight: 64, fontSize: 18 }}
                onClick={() => send({ type: "tap" })}>
          TAP
          <div className="small muted mono">
            {state.clock.effective_bpm.toFixed(1)} bpm
          </div>
        </button>
        <button style={{ flex: "1 1 6rem", minHeight: 64 }}
                onClick={() => send({ type: "downbeat" })}>
          Downbeat
        </button>
      </div>
      <p className="small muted" style={{ marginBottom: 0 }}>
        Tap along with the kick for a few beats, then <b>Downbeat</b> on the
        one. Moods change on the bar line this keeps.
      </p>
    </Card>
  );
}

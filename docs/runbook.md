# Show-night runbook

What to do, in order, on the day. Written to be followed by someone who did not
build this — including you, at 1am, tired.

The QLC+ era had a runbook and the engine era did not, which is the gap this
closes. Read [`SAFETY.md`](SAFETY.md) once before your first show; it is short
and two of the things in it are not obvious.

---

## Before you leave

```bash
python scripts/preflight.py
```

Green means: every test suite passes, the schemas match the code, the patch
sheet validates, the rig loads, the venue checks out, QLC+ parity holds, and the
committed UI bundle matches its source. **Do not leave on a red preflight.** It
takes half a minute and it exists because every one of those has broken a show
setup at least once.

If the night uses a show folder (timecoded shows, see below), check it too, on
the show laptop once the sync service has caught up:

```bash
python -m engine.showfiles check <show folder>
```

Pack list beyond the rig itself:

- the show laptop, its charger, and a **spare charger**
- a network switch and enough cable to reach the DMX node
- the DMX node / interface, and a spare DMX cable
- a phone with the console already bookmarked (see below — the token changes)
- a tape measure, for the one calibration input nobody remembers

## At the venue

### 1. Network first

The engine broadcasts Art-Net over UDP. Everything — the rig, the previz, the
phones — is on one flat network.

- Prefer a **dedicated switch** over the venue's wifi. Venue wifi has client
  isolation more often than not, and the symptom is a console that connects and
  then quietly does nothing.
- If you must use wifi, confirm a phone can reach the laptop's IP before doors.
- Note the laptop's IP. You will need it, and DHCP may have moved it since last
  time.

### 2. Power up the rig, then start the engine

```bash
python -m engine.server --artnet 255.255.255.255
```

Or double-click **`kLights.pyw`**, the launcher. Check **Art-Net to** before
**Start engine**: it must reach the rig's node (for example
`255.255.255.255`), not only `127.0.0.1`, which feeds a previz on this laptop
and nothing else. The show folder has a field of its own, above the engine's;
flags the launcher has no field for (`--sync-port`) go in **Extra flags**. The
engine is its own process, so closing the launcher does not stop the show.

Read the banner it prints. It states, every run:

- the **event** and how many fixtures
- the **output** — Art-Net destination, or `null (no wire)`
- the **safety taper** and its crowd level, or `TAPER DISABLED`
- the **strobe policy**, or `UNLIMITED`
- the **timing** settings that were applied
- **access** — the token, or `OPEN`
- the **URL** to open, token included

With a show folder it also states the **shows** it loaded, the **outputs**
(OSC, timecode, MIDI) and that **follow** is `DISARMED`.

If the taper line says disabled, or the strobe line says unlimited, decide on
purpose whether that is what you want tonight.

### 3. Open the console

Use the printed URL **including its `?token=`**. The token is regenerated every
run — a bookmark from last week will connect and be read-only, and the console
says so in a banner rather than silently ignoring you.

The phone defaults to **Perform** mode: cue list, presets, master, tempo,
blackout, panic. Switch to **Design** in the header for setup and diagnostics.

Handing the phone to someone new? The **?** in the header opens a guide to
whichever tab is up, and works even while the engine is not answering.

### 4. Calibrate

The heads get nudged. Overnight, in transit, by someone leaning on the truss.

On the **Setup** tab, jog every head onto the mirror ball, then press **Check
all heads** in **Drift check**. It tells you whether anything has moved since
the stored calibration, in degrees, and refuses until every head has been aimed.
If a head shows **MOVED**, re-aim it: jog it onto the mirror ball, capture, then
capture two more targets, then **Solve & write**. The new calibration is saved
but not yet live: **Apply now**, under the button, loads it into the running
show without a restart. Then **Stop all**.

> **Jog bypasses the safety taper**, necessarily — the taper works from the aim,
> the aim comes from the geometry, and the geometry is what you are establishing.
> The console shows a standing red banner whenever a head is jogging. Empty room
> only.

### 5. Check the room, not the numbers

Open the **Move** tab. The plan view draws the room from above with every lit
beam going where it actually goes. Look for beams landing somewhere you did not
intend before anyone is standing there.

Then walk the floor with a look up. The taper is a comfort feature, not a
guarantee.

## During the show

| you want | do this |
|---|---|
| the room dark, now | **Blackout** in the header. The show keeps running underneath, so releasing picks up where it got to. |
| something has gone wrong | **Panic**, bottom of the Show tab. Forces zeros onto the wire and stops evaluating at all — it does not need the show to be healthy. |
| one group too bright | **Bright** tab, pull its dimmer. It is a trim over the pattern, not a replacement. |
| a bump | **Flash**, held not latched. It sets rather than multiplies, so it works from a group you pulled to zero. |
| the whole night, hands-off-ish | **Show** tab, GO down the cue list. |
| the night by feel, from one screen | **Moods** tab (with a show folder whose template set has moods). Tap the mood that matches the room; it lands on the next bar. **Release** hands back to the Show tab. |
| the colors to crawl under a fast move | **Rate** on the Color tab. |

**Blackout is the one you reach for.** Panic is for when the engine itself is
wrong.

### A mood night

Handing the console to a guest? Make it the Moods tab and that is the whole
job: one button per mood, cool to hot. Before doors:

- Start the engine with the show folder, and check the **Moods** tab lists the
  set you mean (show.json's `template_set`, or pick one on the Show tab's
  **Track** card). A mood greyed out as *not built for this rig* plays
  nothing; fix its routine in Studio.
- Show the guest **TAP** and **Downbeat**. Moods change on the bar, so a
  wrong tempo is a mood landing off the music.
- A look picked on another tab sits on top of the mood for the part it
  changes, and the Moods card says so. Tapping the playing mood again hands
  it back.
- The same goes for a preset pad marked ↻ (a routine): a color over it keeps
  the routine's movement going, and the Presets card says what is on top.
  Tap the pad again to hand it back.

## With a show folder and a DJ

When the lights follow the DJ's tracks (see the README's
[Timecoded shows](../README.md#timecoded-shows)), start the engine with the
folder and the sync port, then the bridge for the decks in use:

```bash
python -m engine.server --artnet 255.255.255.255 --show-dir <show folder> --sync-port 9000
```

From the launcher: the folder in **Show folder**, and `--sync-port 9000` in
**Extra flags**.

CDJs need beat-link-trigger and a DDJ needs rkbx_link, each pointed at that
port. See [`bridges/prolink/`](../bridges/prolink/README.md).

> **Neither DJ path has run against real decks yet.** Have the console's own
> show ready (presets and the cue list) as if Follow did not exist. That is
> what plays whenever it is disarmed.

| you want | do this |
|---|---|
| the tracks to drive the rig | **Follow SAFE** on the Show tab's **Track** card, to arm it. It is disarmed at every start, on purpose. |
| to know what is driving | The Track card: the playing track, whether it matched, and per lane **timeline**, **template**, **operator** (you), **idle** or **show**. |
| one lane back for a moment | Pick a look, preset or cue. That lane is yours until you press **Release**. **Grab** takes a lane without changing it. |
| a different vibe for the tracks nobody drew | The **Template set** pills. The switch lands on the next downbeat. |
| the lights earlier or later than the music | **Latency** on the Track card. It is saved to the show folder. |
| the DJ's feed out of the picture | **Follow ARMED**, to disarm it. Your show takes over at once, as a cut. |

A track that does not match, or has no timeline, gets the template set, else
your show. Nothing needs doing mid-set. A change to the show folder, a manual
link included, applies from that track's next play, never under it.

## When it goes wrong

### The console connects but nothing happens

Check the banner. In order:

1. **VIEW ONLY** — you opened the URL without its token.
2. **Master is at zero** or **Blackout** — it says so.
3. **PANIC** — it says so, and offers a one-tap release.
4. Nothing on screen? Then the engine is fine and the wire is not — go to the
   next section.

### The rig is not moving

- Is the engine printing frames? Check `stats` on the Setup tab: fps, dropped
  frames, evaluation errors.
- Is anything else sending Art-Net? **Only one sender.** Two both emitting to
  6454 means the rig takes whichever packet landed last, which looks like
  stuttering or like nothing.
- Is the node's universe right? The engine sends universe 0 by default.

### The engine died mid-set

The rig **holds its last frame** — DMX has no keepalive, so fixtures stay where
they were rather than going dark. You have time.

1. Restart it: `python -m engine.server --artnet 255.255.255.255`
2. **The token changes.** Re-open the console from the new URL.
3. The show restarts at its default look, not where you were. If you had a
   preset up, re-apply it; that is what presets are for.

To avoid the token churn during a rough night, restart with a fixed one:

```bash
python -m engine.server --artnet 255.255.255.255 --token tonight
```

### Failing back

There is no automatic fallback and that is deliberate — a second system that can
take over is a second system that can take over *by mistake*. If the engine
cannot be made to run, the honest fallback is house lights and an apology.
Blackout and panic both work as long as the engine is alive; if it is not, pull
the DMX node's power to blank the rig.

## After

- If you re-calibrated, the new numbers are already written. Commit them.
- If you built presets you want to keep, they are in
  `events/<event>/presets.json`. Commit them.
- If anything surprised you, write it down in the event's own README while it is
  still fresh. Every good comment in this repo started that way.

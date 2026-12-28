import { useCallback, useEffect, useRef, useState } from "react";
import type {
  Ask, Command, ConnectionStatus, EngineState, LookInfo, LooksFrame, Reply, ReplyData,
  Request, Tier,
} from "./types";

/**
 * The connection to the engine.
 *
 * Reconnects on its own, forever. A lighting console that needs a page refresh
 * after the laptop's wifi blips is a console someone stops trusting mid-set, so
 * the socket is treated as unreliable by default rather than as an error case.
 *
 * State is server-authoritative: the UI never predicts. A tap that has not come
 * back from the engine is a tap that has not happened, and showing it as done
 * would be a lie the moment a command is dropped. The cost is up to one
 * broadcast period (100 ms) of latency on a button, which is invisible; the
 * benefit is that two phones can never disagree about what is live.
 */

const RECONNECT_MIN = 400;
const RECONNECT_MAX = 4000;

/**
 * The token rides in the page URL and has to be handed on to the socket, since
 * that is where the engine decides whether this client may do anything.
 *
 * Kept in sessionStorage as well, because the first thing a phone does with a
 * scanned URL is navigate, and any tap that drops the query string would
 * otherwise silently demote a working console to read-only mid-set — with no
 * error, just controls that stop having an effect.
 */
function token(): string {
  const fromUrl = new URLSearchParams(location.search).get("token");
  if (fromUrl) {
    sessionStorage.setItem("klights.token", fromUrl);
    return fromUrl;
  }
  return sessionStorage.getItem("klights.token") ?? "";
}

/**
 * A URL for the engine's HTTP API, carrying the token. The designer reads whole
 * documents this way (`GET /api/*`), never through the 10 Hz snapshot; audio
 * needs the token, the rest only what watching needs.
 */
export function apiUrl(path: string): string {
  const t = token();
  return `${path}${t ? `${path.includes("?") ? "&" : "?"}token=${encodeURIComponent(t)}` : ""}`;
}

/** GET a JSON document from the engine's API. Rejects with the engine's own
 *  words when it answers with an error. */
/** A refused `/api` read: the engine's own words, and the HTTP status -- 404
 *  is "not in the show folder", which an editor may take as "start one". */
export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export async function apiFetch<T = unknown>(path: string): Promise<T> {
  const res = await fetch(apiUrl(path));
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError((body as { error?: string }).error ?? `HTTP ${res.status}`, res.status);
  }
  return body as T;
}

function socketUrl(): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const t = token();
  return `${proto}//${location.host}/ws${t ? `?token=${encodeURIComponent(t)}` : ""}`;
}

/**
 * The bundle this page is running: the entry script its index.html loaded, in
 * the engine's terms (`assets/index-<hash>.js`, see `bundle` in the welcome).
 * Null under the dev server and in tests, where no built bundle is loaded and
 * so none can be out of date.
 */
export function ownBundle(): string | null {
  for (const script of document.querySelectorAll("script[src]")) {
    const found = /^\.?\/?(assets\/[^?#]+\.js)$/.exec(script.getAttribute("src") ?? "");
    if (found?.[1]) return found[1];
  }
  return null;
}

function clientName(): string {
  const stored = localStorage.getItem("klights.name");
  if (stored) return stored;
  // Something recognisable in the presence list without asking anyone to type.
  const guess = /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent)
    ? "phone" : "laptop";
  const name = `${guess}-${Math.random().toString(36).slice(2, 5)}`;
  localStorage.setItem("klights.name", name);
  return name;
}

export function useEngine() {
  const [state, setState] = useState<EngineState | null>(null);
  const [status, setStatus] = useState<ConnectionStatus>("connecting");
  // What this client is allowed to do, from the welcome frame. Assume the most
  // permissive until told otherwise: the engine is the one that enforces this,
  // and starting pessimistic would grey out a working console for the moment
  // before the frame arrives.
  const [tier, setTier] = useState<Tier>("configure");
  // This console's id on the engine, from its welcome: how the designer tells
  // its own preview from another console's.
  const [clientId, setClientId] = useState<string | null>(null);
  // Whether the engine serves a newer console than this page is running: a
  // page left open across an update reconnects by itself, and goes on running
  // the old bundle against the new engine until someone reloads it.
  const [stale, setStale] = useState(false);
  const [name, setNameState] = useState<string>(clientName);
  const socket = useRef<WebSocket | null>(null);
  const backoff = useRef(RECONNECT_MIN);
  const alive = useRef(true);
  const nameRef = useRef(name);
  nameRef.current = name;
  // The look library, from the engine's `looks` frame: sent as this console
  // connects and when the library changes, and not in each snapshot, so it is
  // kept here and given to every state that arrives.
  const looks = useRef<LookInfo[]>([]);
  // The rev of the list held, on this connection. An older one arriving after
  // a newer -- the frame a console is sent as it connects, overtaken by the
  // broadcast of a library installed meanwhile -- is not taken. Per
  // connection: a restarted engine counts from its own start.
  const looksRev = useRef(-1);
  // Commands sent with an id, waiting for their reply frame.
  const pending = useRef(new Map<string, (r: Reply) => void>());
  const nextId = useRef(0);
  // Who on this page acts on what an assistant asks of it (`studio_ask`).
  const askers = useRef(new Set<(ask: Ask) => void>());

  useEffect(() => {
    alive.current = true;

    const connect = () => {
      if (!alive.current) return;
      setStatus("connecting");
      const ws = new WebSocket(socketUrl());
      socket.current = ws;
      looksRev.current = -1;

      ws.onopen = () => {
        backoff.current = RECONNECT_MIN;
        setStatus("open");
        ws.send(JSON.stringify({ type: "hello", name: nameRef.current }));
        // A flash is held while a finger is down and released when it lifts. If
        // the socket dropped between those two, the release never arrived and a
        // group is stuck at full — with the operator looking at a reconnected
        // console that appears fine. Cheap to send, and only ever a no-op.
        ws.send(JSON.stringify({ type: "flash_clear" }));
      };
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.type === "state") setState({ ...(msg as EngineState), looks: looks.current });
        else if (msg.type === "looks") {
          const frame = msg as LooksFrame;
          if (frame.rev < looksRev.current) return;
          looksRev.current = frame.rev;
          looks.current = frame.looks;
          setState((prev) => (prev ? { ...prev, looks: looks.current } : prev));
        }
        else if (msg.type === "ask") {
          for (const act of [...askers.current]) act(msg as Ask);
        }
        else if (msg.type === "welcome") {
          if (msg.tier) setTier(msg.tier as Tier);
          if (typeof msg.id === "string") setClientId(msg.id);
          const own = ownBundle();
          setStale(typeof msg.bundle === "string" && own != null && msg.bundle !== own);
        }
        else if (msg.type === "reply") {
          const done = pending.current.get(String(msg.id));
          if (done) {
            pending.current.delete(String(msg.id));
            done(msg as Reply);
          }
        }
      };
      ws.onclose = () => {
        setStatus("closed");
        socket.current = null;
        // Nothing sent on this socket will be answered now. Say so, rather
        // than leave a Save button spinning forever.
        for (const done of pending.current.values()) {
          done({ type: "reply", id: "", ok: false,
                 error: "the connection to the engine dropped" });
        }
        pending.current.clear();
        if (!alive.current) return;
        // Exponential backoff, capped low. This is a LAN; a long backoff after
        // a two-second wifi blip means staring at a dead console.
        setTimeout(connect, backoff.current);
        backoff.current = Math.min(backoff.current * 2, RECONNECT_MAX);
      };
      ws.onerror = () => ws.close();
    };

    connect();
    return () => {
      alive.current = false;
      socket.current?.close();
    };
  }, []);

  const send = useCallback((command: Command) => {
    const ws = socket.current;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(command));
  }, []);

  /**
   * Send a command and wait for the engine's answer to THAT command -- for the
   * few whose result is not visible in the broadcast state: a save's new rev,
   * a draft's validation, a refusal and its reason.
   */
  const request: Request = useCallback(<C extends Command>(command: C, timeoutMs = 20000) =>
    new Promise<Reply<ReplyData<C["type"]>>>((resolve) => {
      const ws = socket.current;
      const id = `r${++nextId.current}`;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        resolve({ type: "reply", id, ok: false, error: "not connected to the engine" });
        return;
      }
      const timer = setTimeout(() => {
        pending.current.delete(id);
        resolve({ type: "reply", id, ok: false, error: "the engine did not answer" });
      }, timeoutMs);
      // The engine holds each answer to its command's declaration
      // (`@command(reply=)`), which is what ReplyData says it is.
      pending.current.set(id, (r) => {
        clearTimeout(timer);
        resolve(r as Reply<ReplyData<C["type"]>>);
      });
      ws.send(JSON.stringify({ ...command, id }));
    }), []);

  const setName = useCallback((next: string) => {
    localStorage.setItem("klights.name", next);
    setNameState(next);
    const ws = socket.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "hello", name: next }));
    }
  }, []);

  const onAsk = useCallback((act: (ask: Ask) => void) => {
    askers.current.add(act);
    return () => { askers.current.delete(act); };
  }, []);

  return { state, status, send, request, name, setName, tier, clientId, stale, onAsk };
}

/**
 * Keep the screen awake.
 *
 * Carried over from the old console because it mattered there: a phone that
 * sleeps mid-set has to be woken, unlocked and re-navigated before it can do
 * anything, which is a long time when a beam is in someone's eyes. The lock is
 * re-acquired on visibility change, since the browser drops it whenever the tab
 * is backgrounded.
 */
export function useWakeLock(enabled: boolean) {
  const lock = useRef<WakeLockSentinel | null>(null);

  useEffect(() => {
    if (!enabled || !("wakeLock" in navigator)) return;
    let cancelled = false;

    const acquire = async () => {
      try {
        if (cancelled || document.visibilityState !== "visible") return;
        lock.current = await navigator.wakeLock.request("screen");
      } catch {
        /* denied or unsupported; nothing to do but carry on */
      }
    };
    const onVisible = () => { if (document.visibilityState === "visible") acquire(); };

    acquire();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
      lock.current?.release().catch(() => {});
      lock.current = null;
    };
  }, [enabled]);
}

import type { AudioRouteInfo, VoiceCallSnapshot } from "../core/types";

export interface PocketCallSnapshot extends VoiceCallSnapshot {
  /** When the current call first connected; reconnects keep it. */
  readonly connectedAt: number | null;
}

interface SnapshotSource {
  getSnapshot(): VoiceCallSnapshot;
  subscribe(listener: (snapshot: VoiceCallSnapshot) => void): () => void;
}

const LEVEL_KEYS: ReadonlySet<string> = new Set(["inputLevel", "outputLevel"]);

function sameApartFromLevels(previous: VoiceCallSnapshot, next: VoiceCallSnapshot): boolean {
  for (const key of Object.keys(next) as (keyof VoiceCallSnapshot)[]) {
    if (!LEVEL_KEYS.has(key) && previous[key] !== next[key]) return false;
  }
  return true;
}

/**
 * Audio levels arrive many times a second. React subscribers get a snapshot that changes only
 * when something else does; levels go to `subscribeLevels` for animations.
 */
export function createVoiceCallStore(source: SnapshotSource, now: () => number = Date.now) {
  const listeners = new Set<() => void>();
  const levelListeners = new Set<(level: number) => void>();
  let raw = source.getSnapshot();
  let connectedAt: number | null = raw.phase === "connected" ? now() : null;
  let snapshot: PocketCallSnapshot = Object.freeze({ ...raw, connectedAt });

  source.subscribe((next) => {
    const previousPhase = raw.phase;
    raw = next;
    if (next.phase === "connecting" && (previousPhase === "idle" || previousPhase === "ended")) {
      connectedAt = null;
    }
    if (next.phase === "connected" && connectedAt === null) connectedAt = now();
    const level = Math.max(next.inputLevel, next.outputLevel);
    for (const listener of levelListeners) listener(level);
    if (connectedAt === snapshot.connectedAt && sameApartFromLevels(snapshot, next)) return;
    snapshot = Object.freeze({ ...next, connectedAt });
    for (const listener of listeners) listener();
  });

  return {
    getSnapshot: (): PocketCallSnapshot => snapshot,
    getLevels: () => ({ inputLevel: raw.inputLevel, outputLevel: raw.outputLevel }),
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeLevels: (listener: (level: number) => void): (() => void) => {
      levelListeners.add(listener);
      return () => {
        levelListeners.delete(listener);
      };
    },
  };
}

export type VoiceCallStore = ReturnType<typeof createVoiceCallStore>;

export type PocketCallStatus =
  | "connecting"
  | "reconnecting"
  | "thinking"
  | "speaking"
  | "muted"
  | "listening"
  | "ended";

export function pocketCallActive(phase: VoiceCallSnapshot["phase"]): boolean {
  return phase === "connecting" || phase === "connected" || phase === "reconnecting";
}

/** An ended call stays on screen only to show why it failed, until dismissed. */
export function pocketCallVisible(snapshot: VoiceCallSnapshot, errorDismissed: boolean): boolean {
  if (pocketCallActive(snapshot.phase)) return true;
  return snapshot.phase === "ended" && snapshot.error !== null && !errorDismissed;
}

export function pocketCallStatus(snapshot: VoiceCallSnapshot): PocketCallStatus {
  switch (snapshot.phase) {
    case "connecting":
      return "connecting";
    case "reconnecting":
      return "reconnecting";
    case "connected":
      if (snapshot.activeDelegations.length > 0) return "thinking";
      if (snapshot.assistantSpeaking) return "speaking";
      return snapshot.muted ? "muted" : "listening";
    default:
      return "ended";
  }
}

/** Native ignores the speaker override while a headset is connected, so trust the route. */
export function pocketCallOnSpeaker(snapshot: VoiceCallSnapshot): boolean {
  return snapshot.route ? snapshot.route.isSpeaker : snapshot.speaker;
}

export function formatCallDuration(milliseconds: number): string {
  const total = Math.max(0, Math.floor(milliseconds / 1_000));
  const hours = Math.floor(total / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = total % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

export type PocketCallRouteKind = "airpods" | "bluetooth" | "headphones" | "speaker" | "phone";

export function pocketCallRouteKind(route: AudioRouteInfo | null): PocketCallRouteKind {
  if (!route) return "phone";
  if (route.isBluetooth) return /airpods/i.test(route.route) ? "airpods" : "bluetooth";
  if (route.isSpeaker) return "speaker";
  if (/head(phone|set)|usb|line out/i.test(route.route)) return "headphones";
  return "phone";
}

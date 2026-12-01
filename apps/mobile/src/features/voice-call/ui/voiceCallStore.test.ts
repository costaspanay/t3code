import { describe, expect, it } from "vite-plus/test";

import type { VoiceCallSnapshot } from "../core/types";
import {
  createVoiceCallStore,
  formatCallDuration,
  pocketCallOnSpeaker,
  pocketCallRouteKind,
  pocketCallStatus,
  pocketCallVisible,
} from "./voiceCallStore";

const IDLE: VoiceCallSnapshot = Object.freeze({
  phase: "idle",
  muted: false,
  speaker: false,
  route: null,
  assistantSpeaking: false,
  inputLevel: 0,
  outputLevel: 0,
  transcript: Object.freeze([]),
  activeDelegations: Object.freeze([]),
  error: null,
});

function source() {
  let snapshot = IDLE;
  const listeners = new Set<(snapshot: VoiceCallSnapshot) => void>();
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: (snapshot: VoiceCallSnapshot) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    publish: (diff: Partial<VoiceCallSnapshot>) => {
      snapshot = Object.freeze({ ...snapshot, ...diff });
      for (const listener of listeners) listener(snapshot);
    },
  };
}

describe("createVoiceCallStore", () => {
  it("keeps the React snapshot stable while only audio levels change", () => {
    const controller = source();
    const store = createVoiceCallStore(controller, () => 0);
    let renders = 0;
    const levels: number[] = [];
    store.subscribe(() => renders++);
    store.subscribeLevels((level) => levels.push(level));

    controller.publish({ phase: "connecting" });
    const connecting = store.getSnapshot();
    controller.publish({ inputLevel: 0.2, outputLevel: 0.6 });
    controller.publish({ inputLevel: 0.4 });

    expect(renders).toBe(1);
    expect(store.getSnapshot()).toBe(connecting);
    expect(levels).toEqual([0, 0.6, 0.6]);

    controller.publish({ muted: true });
    expect(renders).toBe(2);
    expect(store.getSnapshot().muted).toBe(true);
  });

  it("times the call from its first connection, across reconnects", () => {
    const controller = source();
    let clock = 1_000;
    const store = createVoiceCallStore(controller, () => clock);

    controller.publish({ phase: "connecting" });
    expect(store.getSnapshot().connectedAt).toBeNull();
    clock = 2_000;
    controller.publish({ phase: "connected" });
    clock = 9_000;
    controller.publish({ phase: "reconnecting" });
    controller.publish({ phase: "connected" });
    expect(store.getSnapshot().connectedAt).toBe(2_000);

    controller.publish({ phase: "ended" });
    controller.publish({ phase: "connecting" });
    expect(store.getSnapshot().connectedAt).toBeNull();
    controller.publish({ phase: "connected" });
    expect(store.getSnapshot().connectedAt).toBe(9_000);
  });
});

describe("presentation", () => {
  it("shows an ended call only while its error is undismissed", () => {
    expect(pocketCallVisible(IDLE, false)).toBe(false);
    expect(pocketCallVisible({ ...IDLE, phase: "connecting" }, true)).toBe(true);
    expect(pocketCallVisible({ ...IDLE, phase: "ended" }, false)).toBe(false);
    const failed = { ...IDLE, phase: "ended" as const, error: "The voice connection failed." };
    expect(pocketCallVisible(failed, false)).toBe(true);
    expect(pocketCallVisible(failed, true)).toBe(false);
  });

  it("names what the call is doing", () => {
    const live = { ...IDLE, phase: "connected" as const };
    expect(pocketCallStatus({ ...IDLE, phase: "connecting" })).toBe("connecting");
    expect(pocketCallStatus({ ...IDLE, phase: "reconnecting" })).toBe("reconnecting");
    expect(pocketCallStatus(live)).toBe("listening");
    expect(pocketCallStatus({ ...live, muted: true })).toBe("muted");
    expect(pocketCallStatus({ ...live, assistantSpeaking: true })).toBe("speaking");
    expect(
      pocketCallStatus({
        ...live,
        assistantSpeaking: true,
        activeDelegations: [{ callId: "c", request: "Check Mirror", startedAt: 0 }],
      }),
    ).toBe("thinking");
  });

  it("reports the speaker from the live route when there is one", () => {
    expect(pocketCallOnSpeaker({ ...IDLE, speaker: true })).toBe(true);
    const airpods = { route: "AirPods", isBluetooth: true, isSpeaker: false };
    expect(pocketCallOnSpeaker({ ...IDLE, speaker: true, route: airpods })).toBe(false);
  });

  it("formats durations", () => {
    expect(formatCallDuration(0)).toBe("00:00");
    expect(formatCallDuration(134_900)).toBe("02:14");
    expect(formatCallDuration(3_723_000)).toBe("1:02:03");
  });

  it("classifies audio routes", () => {
    expect(pocketCallRouteKind(null)).toBe("phone");
    expect(
      pocketCallRouteKind({ route: "Sam’s AirPods Pro", isBluetooth: true, isSpeaker: false }),
    ).toBe("airpods");
    expect(pocketCallRouteKind({ route: "Car", isBluetooth: true, isSpeaker: false })).toBe(
      "bluetooth",
    );
    expect(pocketCallRouteKind({ route: "Speaker", isBluetooth: false, isSpeaker: true })).toBe(
      "speaker",
    );
    expect(pocketCallRouteKind({ route: "Headphones", isBluetooth: false, isSpeaker: false })).toBe(
      "headphones",
    );
    expect(pocketCallRouteKind({ route: "Receiver", isBluetooth: false, isSpeaker: false })).toBe(
      "phone",
    );
  });
});

import { describe, expect, it, vi } from "vite-plus/test";

import type { LiveVoiceNativeEvent } from "../core/types";
import {
  LIVE_VOICE_NATIVE_EVENTS,
  createNativeLiveVoiceTransport,
  isNativeLiveVoiceAvailable,
  type T3LiveVoiceNativeModule,
} from "./nativeLiveVoiceClient";

vi.mock("expo", () => ({ requireOptionalNativeModule: () => null }));

function fakeNative() {
  const listeners = new Map<string, Set<(payload: Record<string, unknown>) => void>>();
  const removed: string[] = [];
  const native = {
    startCall: vi.fn(async (_options: Record<string, unknown>) => {}),
    stopCall: vi.fn(async () => {}),
    setMuted: vi.fn(),
    setSpeaker: vi.fn(),
    sendToolResponse: vi.fn(),
    injectContext: vi.fn(),
    playCue: vi.fn(),
    getAudioRoute: vi.fn(() => ({ route: "AirPods Pro", isBluetooth: true, isSpeaker: false })),
    addListener: vi.fn((name: string, listener: (payload: Record<string, unknown>) => void) => {
      const set = listeners.get(name) ?? new Set();
      set.add(listener);
      listeners.set(name, set);
      return {
        remove: () => {
          set.delete(listener);
          removed.push(name);
        },
      };
    }),
  } satisfies T3LiveVoiceNativeModule;
  const emit = (name: string, payload: Record<string, unknown>) => {
    for (const listener of listeners.get(name) ?? []) listener(payload);
  };
  const count = () => [...listeners.values()].reduce((total, set) => total + set.size, 0);
  return { native, emit, count, removed };
}

const EVENTS = [
  "phase",
  "userSpeechStarted",
  "inputTranscript",
  "outputTranscript",
  "toolCall",
  "toolCallCancelled",
  "assistantSpeaking",
  "audioLevel",
  "routeChanged",
  "liveVoiceError",
];

describe("createNativeLiveVoiceTransport", () => {
  it("subscribes to every native event and removes each subscription", () => {
    const { native, count, removed } = fakeNative();
    const transport = createNativeLiveVoiceTransport(native);

    expect([...LIVE_VOICE_NATIVE_EVENTS].sort()).toEqual([...EVENTS].sort());
    const unsubscribe = transport.subscribe(() => {});
    expect(native.addListener.mock.calls.map(([name]) => name).sort()).toEqual([...EVENTS].sort());
    expect(native.addListener).not.toHaveBeenCalledWith("error", expect.anything());
    expect(count()).toBe(10);

    unsubscribe();
    unsubscribe();
    expect(count()).toBe(0);
    expect(removed.sort()).toEqual([...EVENTS].sort());
  });

  it("forwards payloads with the event type", () => {
    const { native, emit } = fakeNative();
    const events: LiveVoiceNativeEvent[] = [];
    createNativeLiveVoiceTransport(native).subscribe((event) => events.push(event));

    emit("phase", { phase: "reconnecting", reason: "interrupted" });
    emit("phase", { phase: "connected" });
    emit("userSpeechStarted", { timestamp: 42 });
    emit("inputTranscript", { text: "check mirror", delta: "mirror", finished: false });
    emit("outputTranscript", { text: "On it.", delta: "", finished: true });
    emit("toolCall", { callId: "c1", name: "delegate", argsJson: '{"request":"x"}' });
    emit("toolCallCancelled", { callIds: ["c1", 7] });
    emit("assistantSpeaking", { speaking: true });
    emit("audioLevel", { inputLevel: 0.25, outputLevel: 0.5 });
    emit("audioLevel", { input: 2, output: -1 });
    emit("routeChanged", { route: "Speaker", isBluetooth: false, isSpeaker: true });
    emit("liveVoiceError", { message: "boom", code: "server_error", fatal: false });
    emit("liveVoiceError", { fatal: true });
    // T3WebSocketModule's `error` event shares the native event emitter namespace.
    emit("error", { message: "socket closed" });

    expect(events).toEqual([
      { type: "phase", phase: "reconnecting", reason: "interrupted" },
      { type: "phase", phase: "connected" },
      { type: "userSpeechStarted", timestamp: 42 },
      { type: "inputTranscript", text: "check mirror", finished: false },
      { type: "outputTranscript", text: "On it.", finished: true },
      { type: "toolCall", callId: "c1", name: "delegate", argsJson: '{"request":"x"}' },
      { type: "toolCallCancelled", callIds: ["c1"] },
      { type: "assistantSpeaking", speaking: true },
      { type: "audioLevel", inputLevel: 0.25, outputLevel: 0.5 },
      { type: "audioLevel", inputLevel: 1, outputLevel: 0 },
      { type: "routeChanged", route: "Speaker", isBluetooth: false, isSpeaker: true },
      { type: "error", message: "boom", fatal: false },
      { type: "error", message: "The voice call reported an error.", fatal: true },
    ]);
  });

  it("drops malformed phase and tool call payloads", () => {
    const { native, emit } = fakeNative();
    const events: LiveVoiceNativeEvent[] = [];
    createNativeLiveVoiceTransport(native).subscribe((event) => events.push(event));

    emit("phase", { phase: "dialing" });
    emit("toolCall", { name: "delegate" });

    expect(events).toEqual([]);
  });

  it("maps the native methods", async () => {
    const { native } = fakeNative();
    const transport = createNativeLiveVoiceTransport(native);

    await transport.startCall({
      apiKey: "key",
      model: "gemini-3.8-live",
      voiceName: "Aoede",
      systemInstruction: "Be brief.",
      openingContext: JSON.stringify({ threads: [] }),
      toolsJson: "[]",
      vadSensitivity: "low",
      startMuted: false,
    });
    await transport.stopCall();
    transport.setMuted(true);
    transport.setSpeaker(true);
    transport.sendToolResponse("c1", "delegate", "{}", "WHEN_IDLE");
    transport.injectContext("context", true);
    transport.playCue("connect");

    expect(native.startCall).toHaveBeenCalledWith({
      apiKey: "key",
      model: "gemini-3.8-live",
      voiceName: "Aoede",
      systemInstruction: "Be brief.",
      openingContext: JSON.stringify({ threads: [] }),
      toolsJson: "[]",
      vadSensitivity: "low",
      startMuted: false,
    });
    expect(native.stopCall).toHaveBeenCalledOnce();
    expect(native.setMuted).toHaveBeenCalledWith(true);
    expect(native.setSpeaker).toHaveBeenCalledWith(true);
    expect(native.sendToolResponse).toHaveBeenCalledWith("c1", "delegate", "{}", "WHEN_IDLE");
    expect(native.injectContext).toHaveBeenCalledWith("context", true);
    expect(native.playCue).toHaveBeenCalledWith("connect");
    expect(transport.getAudioRoute()).toEqual({
      route: "AirPods Pro",
      isBluetooth: true,
      isSpeaker: false,
    });
  });
});

describe("without the native module", () => {
  it("reports unavailable and fails only the calls that need it", async () => {
    expect(isNativeLiveVoiceAvailable()).toBe(false);
    const transport = createNativeLiveVoiceTransport();

    await expect(
      transport.startCall({
        apiKey: "key",
        model: "m",
        voiceName: "Aoede",
        systemInstruction: "",
        toolsJson: "[]",
      }),
    ).rejects.toThrow("T3LiveVoice");
    expect(() => transport.injectContext("x", true)).toThrow("T3LiveVoice");
    expect(() => transport.sendToolResponse("c", "n", "{}", "SILENT")).toThrow("T3LiveVoice");
    await expect(transport.stopCall()).resolves.toBeUndefined();
    transport.setMuted(true);
    transport.setSpeaker(false);
    transport.playCue("end");
    expect(transport.getAudioRoute()).toEqual({
      route: "Unknown",
      isBluetooth: false,
      isSpeaker: false,
    });
    const unsubscribe = transport.subscribe(() => {});
    expect(unsubscribe).not.toThrow();
  });
});

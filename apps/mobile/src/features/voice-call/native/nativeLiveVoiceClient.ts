import { requireOptionalNativeModule } from "expo";

import type {
  AudioRouteInfo,
  LiveVoiceCue,
  LiveVoiceNativeEvent,
  LiveVoiceStartConfig,
  LiveVoiceToolScheduling,
  LiveVoiceTransport,
  VoiceCallPhase,
  T3ThreadSummary,
  VoiceSettings,
} from "../core/types";

// `error` would collide with T3WebSocketModule's event of the same name, so native says `liveVoiceError`.
type NativeEventName = Exclude<LiveVoiceNativeEvent["type"], "error"> | "liveVoiceError";
type DecodedEventType<Name extends NativeEventName> = Name extends "liveVoiceError"
  ? "error"
  : Name;
type NativePayload = Readonly<Record<string, unknown>>;

/** The `T3LiveVoice` Expo module (`modules/t3-live-voice/ios/T3LiveVoiceModule.swift`). */
export interface T3LiveVoiceNativeModule {
  startCall(options: Record<string, unknown>): Promise<void>;
  clearCallbacks?(): Promise<void>;
  readonly callbackEnvironmentId?: string;
  readonly callbackGrantUrl?: string;
  configureCallback?(input: Record<string, string>): Promise<void>;
  stopCall(): Promise<void>;
  setMuted(muted: boolean): void;
  setSpeaker(enabled: boolean): void;
  sendToolResponse(callId: string, name: string, resultJson: string, scheduling: string): void;
  injectContext(text: string, turnComplete: boolean): void;
  playCue(cue: string): void;
  audioDiagnostics?(): string;
  getAudioRoute(): NativePayload;
  addListener(
    eventName: NativeEventName,
    listener: (payload: NativePayload) => void,
  ): { remove(): void };
}

const PHASES: ReadonlySet<string> = new Set<VoiceCallPhase>([
  "idle",
  "connecting",
  "connected",
  "reconnecting",
  "ended",
]);

const text = (value: unknown, fallback = ""): string =>
  typeof value === "string" ? value : fallback;
const flag = (value: unknown): boolean => value === true;
const level = (...candidates: unknown[]): number => {
  const value = candidates.find((candidate) => typeof candidate === "number");
  return typeof value === "number" && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
};

function routeInfo(payload: NativePayload | null | undefined): AudioRouteInfo {
  return {
    route: text(payload?.route, "Unknown"),
    isBluetooth: flag(payload?.isBluetooth),
    isSpeaker: flag(payload?.isSpeaker),
  };
}

// One decoder per native event; the Record keeps the list in step with `LiveVoiceNativeEvent`.
const DECODERS: {
  readonly [Name in NativeEventName]: (
    payload: NativePayload,
  ) => Extract<LiveVoiceNativeEvent, { type: DecodedEventType<Name> }> | null;
} = {
  phase: (payload) => {
    const phase = text(payload.phase);
    if (!PHASES.has(phase)) return null;
    const reason = text(payload.reason);
    return { type: "phase", phase: phase as VoiceCallPhase, ...(reason ? { reason } : {}) };
  },
  userSpeechStarted: (payload) => ({
    type: "userSpeechStarted",
    timestamp: typeof payload.timestamp === "number" ? payload.timestamp : Date.now(),
  }),
  inputTranscript: (payload) => ({
    type: "inputTranscript",
    text: text(payload.text),
    finished: flag(payload.finished),
  }),
  outputTranscript: (payload) => ({
    type: "outputTranscript",
    text: text(payload.text),
    finished: flag(payload.finished),
  }),
  toolCall: (payload) => {
    const callId = text(payload.callId);
    const name = text(payload.name);
    if (!callId || !name) return null;
    return { type: "toolCall", callId, name, argsJson: text(payload.argsJson, "{}") };
  },
  toolCallCancelled: (payload) => ({
    type: "toolCallCancelled",
    callIds: Array.isArray(payload.callIds)
      ? payload.callIds.filter((id): id is string => typeof id === "string")
      : [],
  }),
  assistantSpeaking: (payload) => ({
    type: "assistantSpeaking",
    speaking: flag(payload.speaking),
  }),
  audioLevel: (payload) => ({
    type: "audioLevel",
    inputLevel: level(payload.inputLevel, payload.input),
    outputLevel: level(payload.outputLevel, payload.output),
  }),
  routeChanged: (payload) => ({ type: "routeChanged", ...routeInfo(payload) }),
  liveVoiceError: (payload) => ({
    type: "error",
    message: text(payload.message, "The voice call reported an error."),
    fatal: flag(payload.fatal),
  }),
};

export const LIVE_VOICE_NATIVE_EVENTS = Object.keys(DECODERS) as readonly NativeEventName[];

let cachedModule: T3LiveVoiceNativeModule | null | undefined;

function loadNativeModule(): T3LiveVoiceNativeModule | null {
  if (cachedModule === undefined) {
    // Android, web and unit tests have no T3LiveVoice; null keeps them from crashing.
    cachedModule = requireOptionalNativeModule<T3LiveVoiceNativeModule>("T3LiveVoice") ?? null;
  }
  return cachedModule;
}

export async function clearPocketCallbacks(): Promise<void> {
  await loadNativeModule()?.clearCallbacks?.();
}

export async function configurePocketCallback(
  thread: T3ThreadSummary,
  trigger: string,
  settings: VoiceSettings,
): Promise<void> {
  const native = loadNativeModule();
  if (!native?.configureCallback) throw unavailable();
  const input = {
    environmentId: thread.environmentId,
    threadId: thread.threadId,
    runId: thread.callbackRunId ?? "",
    trigger,
    apiKey: settings.apiKey,
    model: settings.liveModel,
    voiceName: settings.voiceName,
  };
  if (trigger === "cancel" || !native.callbackGrantUrl) return native.configureCallback(input);
  if (native.callbackEnvironmentId !== thread.environmentId) {
    throw new Error("Callbacks are available for the paired Mini environment.");
  }
  const configure = native.configureCallback.bind(native);
  const { authorizeCallback } = await import("../t3/authorizeCallback");
  await authorizeCallback(thread.environmentId, native.callbackGrantUrl, (authorization, proof) =>
    configure({ ...input, authorization, proof }),
  );
}

export function pocketAudioDiagnostics(): string | undefined {
  return loadNativeModule()?.audioDiagnostics?.();
}

export function isNativeLiveVoiceAvailable(): boolean {
  return loadNativeModule() !== null;
}

function unavailable(): Error {
  return new Error("Pocket voice calls need an iOS build that includes the T3LiveVoice module.");
}

export function createNativeLiveVoiceTransport(
  native: T3LiveVoiceNativeModule | null = loadNativeModule(),
): LiveVoiceTransport {
  return {
    startCall: async (config: LiveVoiceStartConfig) => {
      if (!native) throw unavailable();
      const options: Record<string, unknown> = {
        apiKey: config.apiKey,
        model: config.model,
        voiceName: config.voiceName,
        systemInstruction: config.systemInstruction,
        toolsJson: config.toolsJson,
      };
      if (config.openingContext) options.openingContext = config.openingContext;
      if (config.provider === "elevenlabs") {
        options.provider = config.provider;
        options.agentId = config.agentId ?? "";
      }
      if (config.vadSensitivity !== undefined) options.vadSensitivity = config.vadSensitivity;
      if (config.silenceDurationMs !== undefined)
        options.silenceDurationMs = config.silenceDurationMs;
      if (config.startSpeaker !== undefined) options.startSpeaker = config.startSpeaker;
      if (config.startMuted !== undefined) options.startMuted = config.startMuted;
      await native.startCall(options);
    },
    stopCall: async () => {
      await native?.stopCall();
    },
    setMuted: (muted: boolean) => native?.setMuted(muted),
    setSpeaker: (enabled: boolean) => native?.setSpeaker(enabled),
    sendToolResponse: (
      callId: string,
      name: string,
      resultJson: string,
      scheduling: LiveVoiceToolScheduling,
    ) => {
      if (!native) throw unavailable();
      native.sendToolResponse(callId, name, resultJson, scheduling);
    },
    injectContext: (contextText: string, turnComplete: boolean) => {
      if (!native) throw unavailable();
      native.injectContext(contextText, turnComplete);
    },
    playCue: (cue: LiveVoiceCue) => native?.playCue(cue),
    getAudioRoute: () => routeInfo(native?.getAudioRoute()),
    subscribe: (listener: (event: LiveVoiceNativeEvent) => void) => {
      if (!native) return () => {};
      const subscriptions = LIVE_VOICE_NATIVE_EVENTS.map((name) =>
        native.addListener(name, (payload) => {
          const event = DECODERS[name]((payload ?? {}) as NativePayload);
          if (event) listener(event);
        }),
      );
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        for (const subscription of subscriptions) subscription.remove();
      };
    },
  };
}

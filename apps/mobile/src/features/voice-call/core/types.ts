import * as Schema from "effect/Schema";

export type VoiceCallPhase = "idle" | "connecting" | "connected" | "reconnecting" | "ended";
export type VadSensitivity = "low" | "default" | "high";

export type VoiceProvider = "gemini" | "elevenlabs";
export type ElevenRealtimeModel = "eleven_realtime_v1_mini" | "eleven_realtime_v1_max";

export interface VoiceSettings {
  /** Gemini key. ElevenLabs calls still use it for delegation and long-reply summaries. */
  readonly apiKey: string;
  readonly voiceProvider: VoiceProvider;
  readonly elevenApiKey: string;
  readonly elevenModel: ElevenRealtimeModel;
  /** Empty keeps the ElevenLabs agent's default voice. */
  readonly elevenVoiceId: string;
  readonly liveModel: string;
  readonly delegatorModel: string;
  readonly voiceName: string;
  readonly vadSensitivity: VadSensitivity;
  readonly silenceDurationMs: number;
}

export interface LiveVoiceStartConfig {
  readonly provider?: VoiceProvider;
  /** The provisioned ElevenLabs agent; required when `provider` is `elevenlabs`. */
  readonly agentId?: string;
  /** The live provider's key: Gemini's, or ElevenLabs' for a signed conversation URL. */
  readonly apiKey: string;
  readonly model: string;
  readonly voiceName: string;
  readonly systemInstruction: string;
  readonly openingContext?: string;
  readonly toolsJson: string;
  readonly vadSensitivity?: VadSensitivity;
  readonly silenceDurationMs?: number;
  readonly startMuted?: boolean;
  readonly startSpeaker?: boolean;
}

export interface AudioRouteInfo {
  readonly route: string;
  readonly isBluetooth: boolean;
  readonly isSpeaker: boolean;
}

export type LiveVoiceCue = "connect" | "delegating" | "result" | "end";
export type LiveVoiceToolScheduling = "WHEN_IDLE" | "INTERRUPT" | "SILENT";

// The native bridge emits cumulative text for the current speaker turn.
export type LiveVoiceNativeEvent =
  | { type: "phase"; phase: VoiceCallPhase; reason?: string }
  | { type: "userSpeechStarted"; timestamp: number }
  | { type: "inputTranscript"; text: string; finished: boolean }
  | { type: "outputTranscript"; text: string; finished: boolean }
  | { type: "toolCall"; callId: string; name: string; argsJson: string }
  | { type: "toolCallCancelled"; callIds: readonly string[] }
  | { type: "assistantSpeaking"; speaking: boolean }
  | { type: "audioLevel"; inputLevel: number; outputLevel: number }
  | ({ type: "routeChanged" } & AudioRouteInfo)
  | { type: "error"; message: string; fatal: boolean };

export interface LiveVoiceTransport {
  startCall(config: LiveVoiceStartConfig): Promise<void>;
  stopCall(): Promise<void>;
  setMuted(muted: boolean): void;
  setSpeaker(enabled: boolean): void;
  sendToolResponse(
    callId: string,
    name: string,
    resultJson: string,
    scheduling: LiveVoiceToolScheduling,
  ): void;
  injectContext(text: string, turnComplete: boolean): void;
  playCue(cue: LiveVoiceCue): void;
  getAudioRoute(): AudioRouteInfo;
  subscribe(listener: (event: LiveVoiceNativeEvent) => void): () => void;
}

export type T3ThreadStatus = "idle" | "running" | "waiting_approval" | "waiting_input" | "error";

export interface T3ThreadRef {
  readonly environmentId: string;
  readonly threadId: string;
}

export interface T3ThreadSummary extends T3ThreadRef {
  readonly callbackRunId?: string;
  readonly environmentLabel: string;
  readonly title: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly branch?: string;
  readonly model?: string;
  readonly provider?: string;
  readonly status: T3ThreadStatus;
  readonly updatedAt: number;
  readonly pendingRequestCount: number;
  readonly lastMessagePreview?: string;
  readonly lastMessageRole?: "user" | "assistant" | "system";
}

const VoiceWorkspaceErrorCode = Schema.Literals([
  "ambiguous_project",
  "ambiguous_thread",
  "not_found",
  "model_unavailable",
  "disconnected",
  "permission_denied",
  "unconfirmed",
  "invalid_input",
]);

export type VoiceWorkspaceErrorCode = typeof VoiceWorkspaceErrorCode.Type;

export class VoiceWorkspaceError extends Schema.TaggedError<
  VoiceWorkspaceError,
  { readonly brand: unique symbol }
>()("VoiceWorkspaceError", {
  code: VoiceWorkspaceErrorCode,
  spokenMessage: Schema.String,
  candidates: Schema.optionalKey(Schema.Array(Schema.String)),
}) {
  override get message(): string {
    return this.spokenMessage;
  }
}

export const isVoiceWorkspaceError = Schema.is(VoiceWorkspaceError);

export interface T3PendingRequest {
  readonly requestId: string;
  readonly kind: "approval" | "question";
  readonly title: string;
  readonly detail: string;
  readonly options?: readonly string[];
  readonly command?: string;
  readonly scope?: string;
  readonly warnings?: readonly string[];
  readonly requiresScreenReview?: boolean;
  readonly approvalOptions?: readonly {
    readonly label: string;
    readonly decision: string;
    readonly warning?: string;
  }[];
  readonly pushHooks?: {
    readonly branch: string;
    readonly files: readonly string[];
    readonly commands: readonly { readonly name: string; readonly command: string }[];
  };
  readonly fullAccessOverride?: {
    readonly reason: "ask_rule" | "provider_check";
    readonly explanation: string;
  };
  readonly questions?: readonly {
    readonly id: string;
    readonly header?: string;
    readonly prompt: string;
    readonly multiSelect?: boolean;
    readonly options?: readonly { readonly label: string; readonly description?: string }[];
  }[];
}

export interface T3ThreadMessage {
  readonly id: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly createdAt: number;
}

export interface T3ThreadDetail {
  readonly summary: T3ThreadSummary;
  readonly messages: readonly T3ThreadMessage[];
  readonly pendingRequests: readonly T3PendingRequest[];
  readonly hasMoreHistory: boolean;
}

export interface T3ProjectSummary {
  readonly environmentId: string;
  readonly environmentLabel: string;
  readonly projectId: string;
  readonly name: string;
  readonly workspaceRoot: string;
}

export interface T3ModelOption {
  readonly provider: string;
  readonly model: string;
  readonly label: string;
  readonly variants?: readonly string[];
}

export type T3ThreadWatchEvent =
  | { type: "thread_started"; thread: T3ThreadSummary }
  | {
      type: "thread_completed";
      thread: T3ThreadSummary;
      latestAssistantText: string;
      runKey: string;
    }
  | { type: "thread_failed"; thread: T3ThreadSummary; errorMessage: string; runKey: string }
  | { type: "request_pending"; thread: T3ThreadSummary; request: T3PendingRequest }
  | { type: "request_resolved"; thread: T3ThreadSummary; requestId: string };

export type VoiceMessageDelivery = "steer" | "queue";
export type VoiceMessageAdmission =
  | { readonly status: "admitted"; readonly sequence: number }
  | { readonly status: "blocked_by_local_outbox"; readonly message: string }
  | { readonly status: "unconfirmed" };

export interface VoiceDelegatorWorkspace {
  getOpeningThreads?(previousFocus: T3ThreadRef | null): readonly T3ThreadSummary[];
  getViewedThreadRef?(): T3ThreadRef | null;
  getViewedThread(): T3ThreadSummary | null;
  listProjects(signal?: AbortSignal): Promise<readonly T3ProjectSummary[]>;
  listThreads(
    input: {
      limit?: number;
      onlyActive?: boolean;
      environmentId?: string;
    },
    signal?: AbortSignal,
  ): Promise<readonly T3ThreadSummary[]>;
  searchThreads(
    input: { query: string; limit?: number },
    signal?: AbortSignal,
  ): Promise<readonly T3ThreadSummary[]>;
  readThread(
    input: {
      threadId?: string;
      environmentId?: string;
      limit?: number;
      includeFullLatest?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<T3ThreadDetail>;
  launchThread(
    input: {
      projectId?: string;
      projectQuery?: string;
      environmentId?: string;
      title?: string;
      prompt: string;
      model?: string;
      provider?: string;
    },
    signal?: AbortSignal,
  ): Promise<{ thread: T3ThreadSummary; admitted: boolean }>;
  sendMessage(
    input: {
      threadId?: string;
      environmentId?: string;
      text: string;
      delivery?: VoiceMessageDelivery;
    },
    signal?: AbortSignal,
  ): Promise<{
    thread: T3ThreadSummary;
    requestedDelivery: VoiceMessageDelivery;
    admission: VoiceMessageAdmission;
    admitted: boolean;
  }>;
  interruptThread(
    input: {
      threadId?: string;
      environmentId?: string;
    },
    signal?: AbortSignal,
  ): Promise<{ thread: T3ThreadSummary; interrupted: boolean }>;
  answerRequest(
    input: {
      threadId?: string;
      environmentId?: string;
      requestId?: string;
      decision: "approve" | "deny" | "answer";
      answerText?: string;
      answers?: Readonly<Record<string, string | readonly string[]>>;
    },
    signal?: AbortSignal,
  ): Promise<{ thread: T3ThreadSummary; answered: boolean; detail: string }>;
  listModels(
    input: {
      threadId?: string;
      environmentId?: string;
      query?: string;
    },
    signal?: AbortSignal,
  ): Promise<readonly T3ModelOption[]>;
  switchModel(
    input: {
      threadId?: string;
      environmentId?: string;
      provider?: string;
      model: string;
    },
    signal?: AbortSignal,
  ): Promise<{ thread: T3ThreadSummary; switched: boolean; changed?: boolean }>;
  openThread(
    input: {
      threadId: string;
      environmentId?: string;
    },
    signal?: AbortSignal,
  ): Promise<{ opened: boolean; thread?: T3ThreadSummary }>;
  watchThread?(ref: T3ThreadRef, baselineRunId?: string | null): void;
  subscribeThreadEvents(listener: (event: T3ThreadWatchEvent) => void): () => void;
}

export interface VoiceTranscriptEntry {
  readonly id: number;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly finished: boolean;
  readonly timestamp: number;
}

export interface ActiveDelegation {
  readonly callId: string;
  readonly request: string;
  readonly startedAt: number;
}

export interface VoiceCallSnapshot {
  readonly threadTitle?: string;
  readonly phase: VoiceCallPhase;
  readonly muted: boolean;
  readonly speaker: boolean;
  readonly route: AudioRouteInfo | null;
  readonly assistantSpeaking: boolean;
  readonly inputLevel: number;
  readonly outputLevel: number;
  readonly transcript: readonly VoiceTranscriptEntry[];
  readonly activeDelegations: readonly ActiveDelegation[];
  readonly error: string | null;
}

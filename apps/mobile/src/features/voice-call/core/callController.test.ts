import { expect, it, vi } from "vite-plus/test";

import { VoiceCallController, type VoiceCallControllerOptions } from "./callController";
import { ElevenSetupError } from "./elevenAgent";
import type {
  LiveVoiceNativeEvent,
  LiveVoiceTransport,
  T3ThreadSummary,
  T3ThreadWatchEvent,
  VoiceDelegatorWorkspace,
  VoiceSettings,
} from "./types";

const settings: VoiceSettings = {
  apiKey: "fixture-key",
  voiceProvider: "gemini",
  elevenApiKey: "",
  elevenModel: "eleven_realtime_v1_mini",
  elevenVoiceId: "",
  liveModel: "gemini-live",
  delegatorModel: "gemini-flash",
  voiceName: "Puck",
  vadSensitivity: "high",
  silenceDurationMs: 500,
};

const thread: T3ThreadSummary = {
  environmentId: "mini",
  environmentLabel: "Mini",
  threadId: "mirror",
  title: "Mirror",
  projectId: "jarvis",
  projectName: "Jarvis",
  status: "running",
  updatedAt: 1,
  pendingRequestCount: 0,
};

function setup(options: Partial<VoiceCallControllerOptions> = {}) {
  const native = new Set<(event: LiveVoiceNativeEvent) => void>();
  const threadEvents = new Set<(event: T3ThreadWatchEvent) => void>();
  const transport = {
    startCall: vi.fn<LiveVoiceTransport["startCall"]>().mockResolvedValue(undefined),
    stopCall: vi.fn<LiveVoiceTransport["stopCall"]>().mockResolvedValue(undefined),
    setMuted: vi.fn(),
    setSpeaker: vi.fn(),
    sendToolResponse: vi.fn(),
    injectContext: vi.fn(),
    playCue: vi.fn(),
    getAudioRoute: () => ({ route: "AirPods", isBluetooth: true, isSpeaker: false }),
    subscribe: (listener: (event: LiveVoiceNativeEvent) => void) => {
      native.add(listener);
      return () => {
        native.delete(listener);
      };
    },
  } satisfies LiveVoiceTransport;
  const workspace = {
    getViewedThread: () => thread,
    getOpeningThreads: vi.fn<() => readonly T3ThreadSummary[]>().mockReturnValue([thread]),
    listProjects: vi.fn(),
    listThreads: vi.fn(),
    searchThreads: vi.fn(),
    readThread: vi.fn(),
    launchThread: vi.fn(),
    sendMessage: vi.fn<VoiceDelegatorWorkspace["sendMessage"]>().mockResolvedValue({
      thread,
      requestedDelivery: "steer",
      admission: { status: "admitted", sequence: 1 },
      admitted: true,
    }),
    interruptThread: vi.fn(),
    answerRequest: vi.fn(),
    listModels: vi.fn(),
    switchModel: vi.fn(),
    openThread: vi.fn(),
    subscribeThreadEvents: (listener: (event: T3ThreadWatchEvent) => void) => {
      threadEvents.add(listener);
      return () => {
        threadEvents.delete(listener);
      };
    },
  } satisfies VoiceDelegatorWorkspace;
  const fetch = vi.fn<typeof globalThis.fetch>();
  const call = new VoiceCallController({ transport, workspace, fetch, ...options });
  return {
    call,
    transport,
    workspace,
    fetch,
    native: (event: LiveVoiceNativeEvent) => {
      for (const listener of native) listener(event);
    },
    threadEvent: (event: T3ThreadWatchEvent) => {
      for (const listener of threadEvents) listener(event);
    },
  };
}

function reply(part: object) {
  return Response.json({ candidates: [{ content: { role: "model", parts: [part] } }] });
}

function delegate(callId: string): LiveVoiceNativeEvent {
  return {
    type: "toolCall",
    name: "delegate_t3_request",
    callId,
    argsJson: JSON.stringify({ request: "Check Mirror." }),
  };
}

it("admits voice work once, holds attributed completion through speech, and recovers from condensation failure", async () => {
  vi.useFakeTimers();
  try {
    const { call, transport, workspace, fetch, native, threadEvent } = setup();
    fetch
      .mockResolvedValueOnce(
        reply({ functionCall: { name: "send_message", args: { text: "Check the audio route." } } }),
      )
      .mockResolvedValueOnce(reply({ text: "Sent the audio check to Mirror." }))
      .mockRejectedValueOnce(new Error("Flash unavailable"));
    const previous = call.getSnapshot();
    await call.start(settings);
    native({ type: "phase", phase: "connected" });
    native({ type: "userSpeechStarted", timestamp: 0 });
    native({ type: "inputTranscript", text: "Check Mirror.", finished: true });
    native(delegate("work"));
    native(delegate("work"));
    await vi.advanceTimersByTimeAsync(150);
    expect(workspace.sendMessage).toHaveBeenCalledTimes(1);
    expect(transport.sendToolResponse).toHaveBeenCalledExactlyOnceWith(
      "work",
      "delegate_t3_request",
      JSON.stringify({ spokenSummary: "T3 accepted your message for Mirror.", ok: true }),
      "WHEN_IDLE",
    );
    const completion: T3ThreadWatchEvent = {
      type: "thread_completed",
      thread,
      runKey: "completed-1",
      latestAssistantText:
        "The audio route recovered. " + "The follow-up check passed without errors. ".repeat(20),
    };
    native({ type: "assistantSpeaking", speaking: true });
    threadEvent({
      type: "request_pending",
      thread,
      request: {
        requestId: "approval-on-desktop",
        kind: "approval",
        title: "Approve the audio check?",
        detail: "Start playback",
      },
    });
    threadEvent(completion);
    threadEvent(completion);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(transport.injectContext).not.toHaveBeenCalled();
    threadEvent({ type: "request_resolved", thread, requestId: "approval-on-desktop" });
    native({ type: "assistantSpeaking", speaking: false });
    await vi.advanceTimersByTimeAsync(900);
    expect(transport.injectContext).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("Mirror"),
      true,
    );
    expect(transport.injectContext.mock.calls[0]?.[0]).toContain("The audio route recovered.");
    expect(fetch.mock.calls[2]?.[0]).toContain(
      `/models/${settings.delegatorModel}:generateContent`,
    );
    expect(transport.playCue.mock.calls).toEqual([["connect"], ["delegating"], ["result"]]);
    expect(previous.phase).toBe("idle");
    expect(previous.transcript).toEqual([]);
    expect(call.getSnapshot().transcript).toMatchObject([{ role: "user", text: "Check Mirror." }]);
    await call.stop();
    expect(call.getSnapshot().phase).toBe("ended");
  } finally {
    vi.useRealTimers();
  }
});

it("aborts a cancelled tool, detaches the old socket answer, and ignores work after hang-up", async () => {
  vi.useFakeTimers();
  try {
    const { call, transport, workspace, fetch, native } = setup();
    const resolvers: ((result: Response) => void)[] = [];
    fetch.mockImplementation(() => new Promise((resolve) => resolvers.push(resolve)));
    await call.start(settings);
    native({ type: "phase", phase: "connected" });
    native(delegate("cancelled"));
    native({ type: "toolCallCancelled", callIds: ["cancelled"] });
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    resolvers[0]?.(reply({ functionCall: { name: "send_message", args: { text: "Too late" } } }));
    native({ type: "phase", phase: "reconnecting", reason: "interrupted" });
    native(delegate("orphan"));
    native({ type: "phase", phase: "reconnecting" });
    resolvers[1]?.(reply({ functionCall: { name: "list_threads" } }));
    await vi.advanceTimersByTimeAsync(0);
    resolvers[2]?.(reply({ text: "Mirror is idle." }));
    await vi.advanceTimersByTimeAsync(500);
    expect(transport.injectContext).not.toHaveBeenCalled();
    native({ type: "phase", phase: "connected" });
    await vi.advanceTimersByTimeAsync(150);
    expect(transport.injectContext).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("Mirror is idle."),
      true,
    );
    expect(workspace.sendMessage).not.toHaveBeenCalled();
    expect(transport.sendToolResponse).not.toHaveBeenCalled();
    native(delegate("old-call"));
    await call.stop();
    await call.start(settings);
    native({ type: "phase", phase: "connected" });
    resolvers[3]?.(reply({ text: "An old answer" }));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(transport.injectContext).toHaveBeenCalledTimes(1);
    expect(call.getSnapshot().activeDelegations).toEqual([]);
    await call.stop();
  } finally {
    vi.useRealTimers();
  }
});

it("reads a named thread and steers it hands-free while speech continues, without a delegator round trip", async () => {
  vi.useFakeTimers();
  try {
    const { call, transport, workspace, fetch, native } = setup();
    const other = { ...thread, environmentId: "air", title: "Air Mirror" };
    workspace.searchThreads.mockResolvedValue([other, thread]);
    workspace.readThread.mockResolvedValue({
      summary: other,
      messages: [{ role: "assistant", text: "Use the blue adapter.", createdAt: 2 }],
      pendingRequests: [],
    });
    workspace.sendMessage.mockResolvedValue({
      thread: other,
      admission: { status: "admitted", sequence: 2 },
      admitted: true,
      requestedDelivery: "steer",
    });
    const tool = async (name: string, callId: string, args: object) => {
      native({ type: "toolCall", name, callId, argsJson: JSON.stringify(args) });
      await vi.advanceTimersByTimeAsync(0);
    };
    await call.start({ ...settings, liveModel: "gemini-4-live" });
    native({ type: "phase", phase: "connected" });
    native({ type: "assistantSpeaking", speaking: true });
    await tool("search_threads", "find", { query: "Mirror" });
    await tool("send_message", "ambiguous", { text: "Go ahead." });
    expect(workspace.sendMessage).not.toHaveBeenCalled();
    await tool("read_thread", "read", { environmentId: "air", threadId: "mirror" });
    expect(transport.sendToolResponse.mock.calls.find(([id]) => id === "read")?.[2]).toContain(
      "Use the blue adapter.",
    );
    await tool("list_threads", "recent", {});
    await tool("send_message", "follow", { text: "Order the blue adapter." });
    await tool("send_message", "follow", { text: "Order the blue adapter." });
    await tool("send_message", "different-id", { text: "Order the blue adapter." });
    expect(workspace.sendMessage).toHaveBeenCalledExactlyOnceWith(
      {
        environmentId: "air",
        threadId: "mirror",
        text: "Order the blue adapter.",
        delivery: "steer",
      },
      expect.any(AbortSignal),
    );
    await tool("search_threads", "lookup-again", { query: "Mirror" });
    await tool("send_message", "partial", { threadId: "mirror", text: "Wrong target." });
    expect(workspace.sendMessage).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
    native({ type: "userSpeechStarted", timestamp: 1 });
    await tool("send_message", "intentional-repeat", {
      text: "Order the blue adapter.",
      environmentId: "air",
      threadId: "mirror",
    });
    expect(workspace.sendMessage).toHaveBeenCalledTimes(2);
    native({ type: "assistantSpeaking", speaking: false });
    const pending = Promise.withResolvers<unknown>();
    workspace.readThread.mockReturnValueOnce(pending.promise);
    await tool("read_thread", "interrupted-read", {});
    native({ type: "phase", phase: "reconnecting" });
    pending.resolve({
      summary: other,
      messages: [{ role: "assistant", text: "Keep the blue adapter. fixture-key", createdAt: 3 }],
      pendingRequests: [],
    });
    native({ type: "phase", phase: "connected" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(transport.injectContext).toHaveBeenCalledWith(
      expect.stringContaining("Keep the blue adapter."),
      true,
    );
    expect(JSON.stringify(transport.injectContext.mock.calls)).not.toContain("fixture-key");
    workspace.launchThread.mockResolvedValue({ thread, admitted: true });
    fetch
      .mockResolvedValueOnce(
        reply({ functionCall: { name: "launch_thread", args: { prompt: "Run here." } } }),
      )
      .mockResolvedValueOnce(reply({ text: "Started." }));
    await tool("delegate_t3_request", "launch-here", { request: "Start a new thread here." });
    expect(workspace.launchThread).toHaveBeenCalledWith(
      expect.objectContaining({ environmentId: "mini", projectId: thread.projectId }),
      expect.any(AbortSignal),
    );
    workspace.openThread.mockResolvedValue({ thread, opened: true });
    fetch
      .mockResolvedValueOnce(
        reply({
          functionCall: {
            name: "open_thread",
            args: { threadId: "mirror", environmentId: "mini" },
          },
        }),
      )
      .mockResolvedValueOnce(reply({ text: "Opened Mirror." }));
    await tool("delegate_t3_request", "navigate", { request: "Open the Mini Mirror." });
    await tool("send_message", "after-navigation", { text: "Run the tests." });
    expect(workspace.sendMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ environmentId: "mini", threadId: "mirror" }),
      expect.any(AbortSignal),
    );
    await call.stop();
  } finally {
    vi.useRealTimers();
  }
});

it("answers a status round once, including parallel lookups, a retried lookup and a cancelled sibling", async () => {
  vi.useFakeTimers();
  try {
    const { call, transport, workspace, native } = setup();
    let status = "Build is running.";
    workspace.listThreads.mockResolvedValue([thread]);
    workspace.readThread.mockImplementation(async () => ({
      summary: thread,
      messages: [{ role: "assistant", text: status, createdAt: 1 }],
      pendingRequests: [],
    }));
    const ask = () => {
      native({ type: "userSpeechStarted", timestamp: 0 });
      native({ type: "inputTranscript", text: "What's happening?", finished: true });
    };
    const lookup = (name: string, callId: string) =>
      native({
        type: "toolCall",
        name,
        callId,
        argsJson: name === "read_thread" ? '{"viewed":true}' : "{}",
      });
    await call.start(settings);
    native({ type: "phase", phase: "connected" });
    ask();
    lookup("list_threads", "list");
    lookup("read_thread", "read");
    lookup("list_threads", "cancelled");
    native({ type: "toolCallCancelled", callIds: ["cancelled"] });
    await vi.advanceTimersByTimeAsync(0);
    lookup("read_thread", "retry");
    await vi.advanceTimersByTimeAsync(0);
    status = "Build passed.";
    lookup("read_thread", "change");
    await vi.advanceTimersByTimeAsync(0);
    ask();
    lookup("read_thread", "followup");
    await vi.advanceTimersByTimeAsync(0);
    expect(
      transport.sendToolResponse.mock.calls.map(([id, , , scheduling]) => [id, scheduling]),
    ).toEqual([
      ["list", "SILENT"],
      ["read", "WHEN_IDLE"],
      ["retry", "SILENT"],
      ["change", "WHEN_IDLE"],
      ["followup", "WHEN_IDLE"],
    ]);
    expect(JSON.parse(transport.sendToolResponse.mock.calls[3]![2]).data.messages[0].text).toBe(
      "Build passed.",
    );
    expect(transport.injectContext).not.toHaveBeenCalled();
    await call.stop();
  } finally {
    vi.useRealTimers();
  }
});

it("recovers parallel status results across a reconnect with only one request to speak", async () => {
  vi.useFakeTimers();
  try {
    const { call, transport, workspace, native } = setup();
    workspace.listThreads.mockResolvedValue([thread]);
    workspace.searchThreads.mockResolvedValue([thread]);
    await call.start(settings);
    native({ type: "phase", phase: "connected" });
    native({ type: "toolCall", callId: "l", name: "list_threads", argsJson: "{}" });
    native({
      type: "toolCall",
      callId: "s",
      name: "search_threads",
      argsJson: '{"query":"Mirror"}',
    });
    // Lose the socket after the first result, while the search is still executing.
    workspace.searchThreads.mockImplementationOnce(async () => {
      native({ type: "phase", phase: "reconnecting" });
      return [thread];
    });
    await vi.advanceTimersByTimeAsync(0);
    native({ type: "phase", phase: "connected" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(transport.sendToolResponse).not.toHaveBeenCalled();
    expect(transport.injectContext.mock.calls.map(([, speak]) => speak)).toEqual([false, true]);
    await call.stop();
  } finally {
    vi.useRealTimers();
  }
});

it("opens with cached work and carries a scoped previous focus into a second call without fetching or announcing a recap", async () => {
  const { call, native, transport, workspace, fetch } = setup();
  const other = {
    ...thread,
    environmentId: "air",
    title: thread.title,
    environmentLabel: "Air",
    status: "waiting_input" as const,
    pendingRequestCount: 1,
    lastMessagePreview: "Which adapter?",
    lastMessageRole: "assistant" as const,
  };
  workspace.getOpeningThreads.mockReturnValue([thread, other]);
  await call.start(settings);
  native({ type: "phase", phase: "connected" });
  const snapshot = (index: number) =>
    JSON.parse(transport.startCall.mock.calls[index]![0].openingContext!);
  expect(snapshot(0).threads).toEqual([
    expect.objectContaining({ title: "Mirror", environment: "Mini", onScreen: true }),
    expect.objectContaining({
      environment: "Air",
      status: "waiting_input",
      latestMessage: { role: "assistant", excerpt: "Which adapter?" },
    }),
  ]);
  for (const entry of snapshot(0).threads) {
    expect(entry).not.toHaveProperty("threadId");
    expect(entry).not.toHaveProperty("environmentId");
  }
  expect(workspace.listThreads).not.toHaveBeenCalled();
  expect(workspace.readThread).not.toHaveBeenCalled();
  workspace.readThread.mockResolvedValue({ summary: other, messages: [], pendingRequests: [] });
  native({
    type: "toolCall",
    name: "read_thread",
    callId: "r",
    argsJson: JSON.stringify({ threadId: "mirror", environmentId: "air" }),
  });
  await vi.waitFor(() => expect(transport.sendToolResponse).toHaveBeenCalledOnce());
  await call.stop();
  workspace.getOpeningThreads.mockReturnValue([
    thread,
    { ...other, updatedAt: 2, status: "idle", pendingRequestCount: 0 },
  ]);
  await call.start(settings);
  expect(snapshot(1).threads).toEqual([
    expect.objectContaining({
      environment: "Mini",
      onScreen: true,
      changedSincePreviousOpening: false,
      previousFocus: false,
    }),
    expect.objectContaining({
      environment: "Air",
      previousFocus: true,
      changedSincePreviousOpening: true,
    }),
  ]);
  expect(fetch).not.toHaveBeenCalled();
  expect(transport.injectContext).not.toHaveBeenCalled();
  await call.stop();
});

it("starts an ElevenLabs call on its agent and resolves spoken thread names in app code", async () => {
  vi.useFakeTimers();
  try {
    const prepareElevenAgent = vi.fn().mockResolvedValue("agent_1");
    const { call, transport, workspace, native } = setup({ prepareElevenAgent });
    const air = { ...thread, environmentId: "air", title: "Air Mirror" };
    const twin = { ...thread, environmentId: "box", title: "Mirror" };
    const tool = async (name: string, callId: string, args: object) => {
      native({ type: "toolCall", name, callId, argsJson: JSON.stringify(args) });
      await vi.advanceTimersByTimeAsync(0);
    };
    const answer = (callId: string) =>
      transport.sendToolResponse.mock.calls.find(([id]) => id === callId)?.[2] ?? "";
    const eleven = {
      ...settings,
      voiceProvider: "elevenlabs" as const,
      elevenApiKey: "eleven-fixture",
    };
    await call.start(eleven);
    expect(prepareElevenAgent).toHaveBeenCalledExactlyOnceWith(eleven, [
      "callback",
      "CTO",
      "Jarvis",
      "Mirror",
      "P&L",
      "PR",
      "T3",
    ]);
    expect(transport.startCall).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        provider: "elevenlabs",
        agentId: "agent_1",
        apiKey: "eleven-fixture",
        toolsJson: "",
      }),
    );
    native({ type: "phase", phase: "connected" });

    workspace.searchThreads.mockResolvedValue([thread, twin]);
    await tool("t3_send", "ambiguous", { thread: "Mirror", text: "Go ahead." });
    expect(workspace.sendMessage).not.toHaveBeenCalled();
    expect(answer("ambiguous")).toContain("Several threads match");
    expect(answer("ambiguous")).toContain("Mirror (Jarvis)");
    expect(answer("ambiguous")).not.toContain('"box"');

    workspace.searchThreads.mockResolvedValue([air, thread]);
    workspace.sendMessage.mockResolvedValue({
      thread: air,
      admission: { status: "admitted", sequence: 3 },
      admitted: true,
      requestedDelivery: "queue",
    });
    await tool("t3_send", "named", {
      thread: "air mirror",
      text: "Use the blue one.",
      queue: true,
    });
    expect(workspace.sendMessage).toHaveBeenCalledExactlyOnceWith(
      { environmentId: "air", threadId: "mirror", text: "Use the blue one.", delivery: "queue" },
      expect.any(AbortSignal),
    );

    workspace.readThread.mockResolvedValue({
      summary: air,
      messages: [{ role: "assistant", text: "Blue adapter ordered.", createdAt: 4 }],
      pendingRequests: [],
    });
    await tool("t3_read", "follow-up", {});
    expect(workspace.readThread).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentId: "air",
        threadId: "mirror",
        limit: 12,
        includeFullLatest: true,
      }),
      expect.any(AbortSignal),
    );
    expect(answer("follow-up")).toContain("Blue adapter ordered.");

    workspace.listThreads.mockResolvedValue([air]);
    await tool("t3_overview", "overview", { onlyActive: true });
    expect(workspace.listThreads).toHaveBeenCalledWith(
      { limit: 12, onlyActive: true },
      expect.any(AbortSignal),
    );

    const pending = Promise.withResolvers<unknown>();
    workspace.readThread.mockReturnValueOnce(pending.promise);
    await tool("t3_read", "read-across-reconnect", { thread: "air mirror" });
    native({ type: "phase", phase: "reconnecting" });
    pending.resolve({
      summary: air,
      messages: [{ role: "assistant", text: "Adapter arrives Friday.", createdAt: 5 }],
      pendingRequests: [],
    });
    native({ type: "phase", phase: "connected" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(answer("read-across-reconnect")).toBe("");
    expect(transport.injectContext).toHaveBeenLastCalledWith(
      expect.stringContaining("Adapter arrives Friday."),
      true,
    );
    await call.stop();
  } finally {
    vi.useRealTimers();
  }
});

it("ends an ElevenLabs call with the setup problem when its agent can't be prepared", async () => {
  const prepareElevenAgent = vi.fn().mockRejectedValue(
    new ElevenSetupError({
      spokenMessage: "Realtime models are not available for this workspace.",
      status: 403,
    }),
  );
  const { call, transport } = setup({ prepareElevenAgent });
  await call.start({ ...settings, voiceProvider: "elevenlabs", elevenApiKey: "eleven-fixture" });
  await vi.waitFor(() => expect(call.getSnapshot().phase).toBe("ended"));
  expect(call.getSnapshot().error).toBe("Realtime models are not available for this workspace.");
  expect(transport.startCall).not.toHaveBeenCalled();
});

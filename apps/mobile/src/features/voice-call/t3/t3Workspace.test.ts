import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { createT3VoiceDelegatorWorkspace, type VoiceWorkspaceDependencies } from "./t3Workspace";

vi.mock("expo-crypto", () => ({ randomUUID: () => "uuid" }));
vi.mock("../../../lib/rootNavigation", () => ({}));
vi.mock("../../../state/presentation", () => ({ connectedEnvironmentIdsAtom: undefined }));
vi.mock("../../../state/projects", () => ({ environmentProjects: {} }));
vi.mock("../../../state/server", () => ({}));
vi.mock("../../../state/orchestration", () => ({}));
vi.mock("../../../state/thread-outbox", () => ({}));
vi.mock("../../../state/vcs", () => ({}));
vi.mock("../../../state/threads", () => ({ environmentThreadShells: {} }));

const environmentId = EnvironmentId.make("mini");
const threadId = ThreadId.make("thread");
const projectId = ProjectId.make("project");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "model" };
const when = DateTime.makeUnsafe("2026-11-30T12:00:00Z");
const shell = {
  id: threadId,
  environmentId,
  projectId,
  title: "Voice routing",
  updatedAt: DateTime.formatIso(when),
  modelSelection,
  runtimeMode: "approval-required",
  interactionMode: "default",
  branch: null,
  providerInstanceId: instanceId,
  hasPendingApprovals: false,
  hasPendingUserInput: true,
  runtime: { status: "waiting", activeRunId: RunId.make("active-run") },
  latestRun: null,
  source: {},
} as EnvironmentThreadShell;
const project = {
  environmentId,
  id: projectId,
  title: "Pocket Calls",
  workspaceRoot: "/work/pocket-calls",
  defaultModelSelection: modelSelection,
} as EnvironmentProject;

function state(
  messages: OrchestrationV2ThreadProjection["messages"] = [],
  requests: Pick<OrchestrationV2ThreadProjection, "runtimeRequests" | "turnItems"> = {
    runtimeRequests: [],
    turnItems: [],
  },
): EnvironmentThreadState {
  return {
    data: Option.some({ messages, ...requests } as OrchestrationV2ThreadProjection),
    status: "live",
    error: Option.none(),
    history: {
      historyCursor: null,
      hasMoreHistory: true,
      loading: false,
      error: null,
      expanded: false,
      latestLocalTurnOrdinal: null,
    },
    sequence: 1,
  };
}

function fixture(
  initial: EnvironmentThreadState,
  shells: readonly EnvironmentThreadShell[] = [shell],
  visibleShells: readonly EnvironmentThreadShell[] = shells,
) {
  const registry = AtomRegistry.make();
  const detailAtom = Atom.make(initial);
  const commands = {
    startTurn: vi
      .fn<VoiceWorkspaceDependencies["commands"]["startTurn"]>()
      .mockResolvedValue({ sequence: 1 }),
    interrupt: vi.fn<VoiceWorkspaceDependencies["commands"]["interrupt"]>().mockResolvedValue(true),
    approve: vi
      .fn<VoiceWorkspaceDependencies["commands"]["approve"]>()
      .mockResolvedValue(undefined),
    answer: vi.fn<VoiceWorkspaceDependencies["commands"]["answer"]>().mockResolvedValue(undefined),
    setModel: vi
      .fn<VoiceWorkspaceDependencies["commands"]["setModel"]>()
      .mockResolvedValue(undefined),
  };
  const workspace = createT3VoiceDelegatorWorkspace({
    registry,
    threadShellsAtom: Atom.make<readonly EnvironmentThreadShell[]>(shells),
    visibleThreadShellsAtom: Atom.make(visibleShells),
    peekThreadState: (ref) =>
      ref.threadId === threadId && ref.environmentId === environmentId ? initial : undefined,
    projectsAtom: Atom.make<readonly EnvironmentProject[]>([project]),
    connectedIdsAtom: Atom.make<readonly EnvironmentId[]>([environmentId]),
    detailAtom: () => detailAtom,
    viewedThread: () => ({ environmentId, threadId }),
    environmentLabel: () => "Mac Mini",
    readConfig: () => null,
    hasQueuedMessages: async () => false,
    commands,
  });
  return { workspace, commands, registry, detailAtom };
}

it("uses the viewed thread's exact scoped identity, run and delivery mode", async () => {
  const { workspace, commands, registry } = fixture(state());
  try {
    await expect(
      workspace.sendMessage({ text: "Check recovery", delivery: "steer" }),
    ).resolves.toMatchObject({
      admitted: true,
      requestedDelivery: "steer",
      admission: { status: "admitted", sequence: 1 },
    });
    await workspace.sendMessage({ text: "Write a summary afterwards", delivery: "queue" });
    expect(
      commands.startTurn.mock.calls.map(([env, input]) => ({
        env,
        mode: input.dispatchMode,
        thread: input.threadId,
        text: input.message.text,
      })),
    ).toEqual([
      { env: "mini", mode: "steer", thread: "thread", text: "Check recovery" },
      { env: "mini", mode: "queue", thread: "thread", text: "Write a summary afterwards" },
    ]);
    await workspace.interruptThread({});
    expect(commands.interrupt).toHaveBeenCalledWith(
      "mini",
      { threadId, runId: "active-run" },
      undefined,
    );
    await expect(
      workspace.sendMessage({ environmentId: "other", text: "Wrong machine" }),
    ).rejects.toThrow();
    expect(commands.startTurn).toHaveBeenCalledTimes(2);
  } finally {
    registry.dispose();
  }
});

it("waits for live detail and submits a spoken option only to the exact pending question", async () => {
  const requestId = RuntimeRequestId.make("request-1");
  const details: Pick<OrchestrationV2ThreadProjection, "runtimeRequests" | "turnItems"> = {
    runtimeRequests: [
      {
        id: requestId,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "live", providerSessionId: ProviderSessionId.make("provider") },
        nodeId: NodeId.make("node"),
        providerTurnId: null,
        nativeRequestRef: null,
        createdAt: when,
        resolvedAt: null,
      },
    ],
    turnItems: [
      {
        type: "user_input_request",
        requestId,
        id: TurnItemId.make("item"),
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        updatedAt: when,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "running",
        title: null,
        startedAt: null,
        completedAt: null,
        threadId,
        questions: [
          {
            id: "scope",
            header: "Scope",
            question: "Which scope?",
            allowCustomAnswer: false,
            options: [{ label: "Only this project", value: "project", description: "" }],
          },
        ],
      },
    ],
  };
  const storedMessage = {
    createdBy: "user",
    creationSource: "mobile",
    threadId,
    runId: null,
    nodeId: null,
    streaming: false,
    attachments: [],
    updatedAt: when,
  } as const;
  const messages: OrchestrationV2ThreadProjection["messages"] = [
    {
      ...storedMessage,
      id: MessageId.make("answer"),
      role: "assistant",
      text: "a".repeat(10_000),
      createdAt: DateTime.makeUnsafe("2026-11-30T12:00:00.001Z"),
    },
    {
      ...storedMessage,
      id: MessageId.make("question"),
      role: "user",
      text: "Question",
      createdAt: when,
    },
  ];
  const live = state(messages, details);
  const { workspace, commands, registry, detailAtom } = fixture({ ...live, status: "cached" });
  try {
    const reading = workspace.readThread({ limit: 2, includeFullLatest: true });
    registry.set(detailAtom, live);
    const result = await reading;
    expect(result.messages.map((message) => [message.id, message.text.length])).toEqual([
      ["question", 8],
      ["answer", 8_000],
    ]);
    expect(result.hasMoreHistory).toBe(true);
    expect(result.pendingRequests).toMatchObject([{ requestId, options: ["Only this project"] }]);
    await expect(
      workspace.answerRequest({ requestId: "expired", decision: "answer", answerText: "project" }),
    ).resolves.toMatchObject({ answered: false });
    await expect(
      workspace.answerRequest({ requestId, decision: "answer", answerText: "Only this project" }),
    ).resolves.toMatchObject({ answered: true });
    expect(commands.answer.mock.calls).toEqual([
      [environmentId, { threadId, requestId, answers: { scope: "project" } }, undefined],
    ]);
  } finally {
    registry.dispose();
  }
});

it("cancels hydration before a delayed approval response can dispatch", async () => {
  const live = state();
  const { workspace, commands, registry, detailAtom } = fixture({ ...live, status: "cached" });
  const abort = new AbortController();
  try {
    const answer = workspace.answerRequest({ decision: "approve" }, abort.signal);
    abort.abort();
    await expect(answer).rejects.toMatchObject({ name: "AbortError" });
    registry.set(detailAtom, live);
    expect(commands.approve).not.toHaveBeenCalled();
  } finally {
    registry.dispose();
  }
});

it("seeds an outgoing call from connected threads, reserving space for the screen and the previous voice target", () => {
  const past = {
    ...shell,
    id: ThreadId.make("previous"),
    hasPendingUserInput: false,
    runtime: null,
  };
  const waiting = Array.from({ length: 12 }, (_, i) => ({
    ...shell,
    id: ThreadId.make("waiting-" + i),
  }));
  const { workspace, registry } = fixture(state(), [
    ...waiting,
    shell,
    past,
    { ...shell, id: ThreadId.make("archived"), archivedAt: shell.updatedAt },
    { ...shell, environmentId: EnvironmentId.make("offline") },
  ]);
  try {
    const entries = workspace.getOpeningThreads!({ environmentId, threadId: past.id });
    expect(entries).toHaveLength(6);
    expect(entries.slice(0, 2).map((t) => t.threadId)).toEqual([threadId, past.id]);
    expect(entries.slice(2).every((t) => t.status === "waiting_input")).toBe(true);
    expect(
      entries.every((t) => t.environmentId === environmentId && t.threadId !== "archived"),
    ).toBe(true);
  } finally {
    registry.dispose();
  }
});

it("opens with visible cached conversation text and leaves hidden pending work and cold threads alone", () => {
  const pendingHidden = { ...shell, id: ThreadId.make("hidden") };
  const cold = { ...shell, id: ThreadId.make("cold") };
  const message = {
    createdBy: "user" as const,
    creationSource: "mobile" as const,
    id: MessageId.make("reply"),
    threadId,
    role: "assistant" as const,
    text: "Which adapter?",
    createdAt: when,
    updatedAt: when,
    runId: null,
    nodeId: null,
    attachments: [],
    streaming: false,
  };
  const cached = {
    ...state([
      message,
      { ...message, role: "system", id: MessageId.make("system"), text: "Internal setup" },
    ]),
    status: "cached" as const,
  };
  const { workspace, registry, detailAtom } = fixture(
    cached,
    [pendingHidden, shell, cold],
    [shell, cold],
  );
  try {
    const rows = workspace.getOpeningThreads!({ environmentId, threadId: pendingHidden.id });
    expect(rows.map((t) => t.threadId)).toEqual([threadId, cold.id]);
    expect(rows[0]).toMatchObject({
      lastMessageRole: "assistant",
      lastMessagePreview: "Which adapter?",
    });
    expect(rows[1]?.lastMessagePreview).toBeUndefined();
    expect(registry.getNodes().has(detailAtom)).toBe(false);
  } finally {
    registry.dispose();
  }
});

it("keeps a longer excerpt on the previous assistant reply when includeFullLatest is set", async () => {
  const base = {
    createdBy: "user" as const,
    creationSource: "mobile" as const,
    threadId,
    runId: null,
    nodeId: null,
    streaming: false,
    attachments: [],
    updatedAt: when,
  };
  const live = state([
    {
      ...base,
      id: MessageId.make("older"),
      role: "assistant",
      text: "o".repeat(2_000),
      createdAt: DateTime.makeUnsafe("2026-11-30T12:00:00.001Z"),
    },
    {
      ...base,
      id: MessageId.make("previous"),
      role: "assistant",
      text: "p".repeat(3_000),
      createdAt: DateTime.makeUnsafe("2026-11-30T12:00:00.002Z"),
    },
    {
      ...base,
      id: MessageId.make("heartbeat"),
      role: "assistant",
      text: "Watchdog green",
      createdAt: DateTime.makeUnsafe("2026-11-30T12:00:00.003Z"),
    },
  ]);
  const { workspace, registry } = fixture(live);
  try {
    const result = await workspace.readThread({ limit: 8, includeFullLatest: true });
    expect(result.messages.map((message) => [message.id, message.text.length])).toEqual([
      ["older", 800],
      ["previous", 2_400],
      ["heartbeat", 14],
    ]);
  } finally {
    registry.dispose();
  }
});

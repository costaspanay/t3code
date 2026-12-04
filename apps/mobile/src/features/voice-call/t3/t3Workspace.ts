import type {
  InterruptThreadTurnInput,
  RespondToThreadApprovalInput,
  RespondToThreadUserInputInput,
  StartThreadTurnInput,
  UpdateThreadMetadataInput,
} from "@t3tools/client-runtime/operations";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import {
  scopeThreadShell,
  threadRuntimeIsActive,
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import {
  buildPendingUserInputAnswers,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  awaitAtomResult,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import {
  approvalTextParts,
  derivePendingThreadRequests,
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_QUESTION,
  type ThreadPendingApproval,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "@t3tools/client-runtime/state/threads";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  T3_PROJECT_FILE_NAME,
  THREAD_SEARCH_QUERY_MAX_LENGTH,
  MessageId,
  ThreadId,
  isManagedDriverAllowed,
  resolveProjectProviderInstanceEnabled,
  type ModelSelection,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2SearchThreadsResult,
  type ProjectReadFileResult,
  type ScopedThreadRef,
  type ServerConfig,
  type ServerProvider,
  type VcsListRefsResult,
} from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { buildTemporaryWorktreeBranchName } from "@t3tools/shared/git";
import { messageSearchTokens } from "@t3tools/shared/paletteSearch";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import { resolveNewThreadEnvMode, resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { randomUUID } from "expo-crypto";
import { msg } from "gt-react-native";
import { m } from "../../../i18n/messages";
import { resolveNewTaskDraftWorkspace } from "../../threads/new-task-context-presentation";
import { buildProjectThreadStartTurnInput } from "../../../lib/projectThreadStartTurn";
import { resolveNewThreadRuntimeMode } from "../../threads/thread-settings-options";
import { scopedThreadKey } from "../../../lib/scopedEntities";
import { orchestrationEnvironment } from "../../../state/orchestration";
import { projectEnvironment } from "../../../state/projects";
import { threadOutboxManager } from "../../../state/thread-outbox";
import { vcsEnvironment } from "../../../state/vcs";
import { workspaceRoutesOf } from "../../layout/workspace-overlay-routes";
import { selectWorkspaceDetail } from "../../layout/workspace/workspace-detail-selection";
import { linkToRootPath, rootNavigationRef } from "../../../lib/rootNavigation";
import { appAtomRegistry } from "../../../state/atom-registry";
import { connectedEnvironmentIdsAtom, environmentPresentations } from "../../../state/presentation";
import { environmentProjects } from "../../../state/projects";
import { serverEnvironment } from "../../../state/server";
import {
  environmentThreads,
  olderSettledThreads,
  environmentThreadShells,
  startOpeningEnvironmentThread,
  threadEnvironment,
} from "../../../state/threads";
import {
  isVoiceWorkspaceError,
  VoiceWorkspaceError,
  type VoiceWorkspaceErrorCode,
} from "../core/types";
import type {
  T3ModelOption,
  T3PendingRequest,
  T3ProjectSummary,
  T3ThreadRef,
  T3ThreadSummary,
  VoiceDelegatorWorkspace,
} from "../core/types";
import {
  resolveProjectMatch,
  searchThreads,
  searchVoiceLabels,
  voiceResultLimit,
} from "./t3ThreadSearch";
import {
  subscribeT3ThreadEvents,
  type VoiceThreadWatchDetail,
  type VoiceThreadWatchShell,
} from "./t3ThreadWatcher";

interface VoiceWorkspaceCommands {
  startTurn(
    environmentId: EnvironmentId,
    input: StartThreadTurnInput,
    signal?: AbortSignal,
  ): Promise<{ readonly sequence?: number }>;
  interrupt(
    environmentId: EnvironmentId,
    input: InterruptThreadTurnInput,
    signal?: AbortSignal,
  ): Promise<boolean>;
  approve(
    environmentId: EnvironmentId,
    input: RespondToThreadApprovalInput,
    signal?: AbortSignal,
  ): Promise<void>;
  answer(
    environmentId: EnvironmentId,
    input: RespondToThreadUserInputInput,
    signal?: AbortSignal,
  ): Promise<void>;
  setModel(
    environmentId: EnvironmentId,
    input: UpdateThreadMetadataInput & { readonly modelSelection: ModelSelection },
    signal?: AbortSignal,
  ): Promise<void>;
}

export interface VoiceWorkspaceDependencies {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly visibleThreadShellsAtom: Atom.Atom<readonly EnvironmentThreadShell[]>;
  readonly peekThreadState: (ref: ScopedThreadRef) => EnvironmentThreadState | undefined;
  readonly threadShellsAtom: Atom.Atom<readonly EnvironmentThreadShell[]>;
  readonly projectsAtom: Atom.Atom<readonly EnvironmentProject[]>;
  readonly connectedIdsAtom: Atom.Atom<readonly EnvironmentId[]>;
  readonly detailAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadState>;
  readonly environmentLabel: (environmentId: EnvironmentId) => string;
  readonly readConfig: (environmentId: EnvironmentId) => ServerConfig | null;
  readonly viewedThread: () => T3ThreadRef | null;
  readonly navigate: (ref: ScopedThreadRef) => boolean;
  readonly commands: VoiceWorkspaceCommands;
  readonly readProjectFile: (
    project: EnvironmentProject,
    signal?: AbortSignal,
  ) => Promise<ProjectReadFileResult | null>;
  readonly searchEnvironment: (
    environmentId: EnvironmentId,
    query: string,
    limit: number,
    signal?: AbortSignal,
  ) => Promise<OrchestrationV2SearchThreadsResult>;
  readonly readProjectRefs: (
    project: EnvironmentProject,
    signal?: AbortSignal,
  ) => Promise<VcsListRefsResult | null>;
  readonly projectHasOlderThreads: (project: EnvironmentProject) => boolean;
  readonly hasQueuedMessages: (ref: ScopedThreadRef) => Promise<boolean>;
}

function viewedThread(): T3ThreadRef | null {
  if (!rootNavigationRef.isReady()) return null;
  const state = rootNavigationRef.getRootState();
  if (!state) return null;
  const route = workspaceRoutesOf(state.routes.slice(0, state.index + 1)).workspace.at(-1);
  if (route?.name !== "Thread") return null;
  const { environmentId, threadId } = (route.params ?? {}) as Partial<T3ThreadRef>;
  return typeof environmentId === "string" && typeof threadId === "string"
    ? { environmentId, threadId }
    : null;
}

function navigateThread({ environmentId, threadId }: ScopedThreadRef): boolean {
  if (!rootNavigationRef.isReady()) return false;
  startOpeningEnvironmentThread(environmentId, threadId);
  const href = `/threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
  linkToRootPath(href, () =>
    selectWorkspaceDetail({ name: "Thread", params: { environmentId, threadId } }),
  );
  return true;
}

function mobileCommands(registry: AtomRegistry.AtomRegistry): VoiceWorkspaceCommands {
  async function run<W, A, E>(
    command: AtomCommand<W, A, E>,
    input: W,
    signal?: AbortSignal,
  ): Promise<A> {
    throwIfAborted(signal);
    const result = await runAtomCommand(registry, command, input, {
      reportFailure: false,
      reportDefect: false,
      signal,
    });
    throwIfAborted(signal);
    if (result._tag === "Failure") {
      throw workspaceCommandError(squashAtomCommandFailure(result));
    }
    return result.value;
  }

  function requireAdmission(receipt: { sequence: number } | null) {
    if (!receipt?.sequence) throw workspaceCommandError(null);
  }

  return {
    startTurn: (environmentId, input, signal) =>
      run(threadEnvironment.startTurn, { environmentId, input }, signal),
    interrupt: async (environmentId, input, signal) =>
      (await run(threadEnvironment.interruptTurn, { environmentId, input }, signal)).sequence > 0,
    approve: async (environmentId, input, signal) => {
      requireAdmission(
        await run(threadEnvironment.respondToApproval, { environmentId, input }, signal),
      );
    },
    answer: async (environmentId, input, signal) => {
      requireAdmission(
        await run(threadEnvironment.respondToUserInput, { environmentId, input }, signal),
      );
    },
    setModel: async (environmentId, input, signal) => {
      requireAdmission(
        await run(threadEnvironment.setModelSelection, { environmentId, input }, signal),
      );
    },
  };
}

function workspaceError(
  code: VoiceWorkspaceErrorCode,
  message: string,
  candidates?: readonly string[],
): VoiceWorkspaceError {
  return new VoiceWorkspaceError({
    code,
    spokenMessage: m(message),
    ...(candidates ? { candidates } : {}),
  });
}

function workspaceCommandError(error: unknown): VoiceWorkspaceError {
  if (isVoiceWorkspaceError(error)) return error;
  const tag = typeof error === "object" && error !== null && "_tag" in error ? error._tag : null;
  if (tag === "EnvironmentAuthorizationError") {
    return workspaceError(
      "permission_denied",
      msg("This connection does not have permission for that operation."),
    );
  }
  if (tag === "EnvironmentRpcUnavailableError") {
    return workspaceError(
      "disconnected",
      msg("The environment did not respond. Check the thread before trying again."),
    );
  }
  return workspaceError(
    "unconfirmed",
    msg("T3 Code did not confirm the operation. Check the thread before trying again."),
  );
}

function abortError(): Error {
  const error = new Error("AbortError");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

const projectionOf = (state: EnvironmentThreadState) => Option.getOrNull(state.data);

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const end = limit - 1;
  return `${text.slice(0, splitsSurrogatePair(text, end) ? end - 1 : end)}…`;
}

function summarizeApproval(approval: ThreadPendingApproval): T3PendingRequest {
  const { requestKind, detail, reason, pushHooks, options, fullAccessOverride } = approval;
  const override = fullAccessOverride
    ? fullAccessOverrideExplanation(fullAccessOverride, m)
    : undefined;
  const warnings = [reason, override, ...(options?.map(({ warning }) => warning) ?? [])].filter(
    (warning): warning is string => Boolean(warning),
  );
  const parts = detail ? approvalTextParts(detail) : null;
  const requiresScreenReview = Boolean(
    pushHooks ||
    requestKind === "permission" ||
    warnings.length ||
    !detail ||
    detail.length > 200 ||
    (options?.length && !options.some(({ decision }) => decision === "accept")) ||
    parts?.parts.some(({ named }) => named),
  );
  return {
    requestId: approval.requestId,
    kind: "approval",
    title: pushHooks
      ? m(PUSH_HOOKS_APPROVAL_QUESTION)
      : approval.appName
        ? m(msg`Approval for ${{ app: approval.appName }}`)
        : m(msg("Approval required")),
    detail: [detail, reason].filter(Boolean).join("\n") || requestKind,
    scope: requestKind,
    ...(detail && requestKind === "command" ? { command: detail } : {}),
    ...(warnings.length ? { warnings } : {}),
    ...(requiresScreenReview ? { requiresScreenReview } : {}),
    ...(options?.length
      ? { options: options.map(({ label }) => label), approvalOptions: options }
      : {}),
    ...(pushHooks ? { pushHooks } : {}),
    ...(fullAccessOverride && override
      ? { fullAccessOverride: { reason: fullAccessOverride, explanation: override } }
      : {}),
  };
}

function summarizeRequests(
  pending: ReturnType<typeof derivePendingThreadRequests>,
): T3PendingRequest[] {
  return [
    ...pending.approvals.map(summarizeApproval),
    ...pending.userInputs.map((input): T3PendingRequest => ({
      requestId: input.requestId,
      kind: "question",
      title: input.questions[0]?.header ?? m(msg("Input required")),
      detail: input.questions.map(({ question }) => question).join("\n"),
      options: input.questions.flatMap((question) => question.options.map(({ label }) => label)),
      questions: input.questions.map(({ id, header, question, multiSelect, options }) => ({
        id,
        ...(header ? { header } : {}),
        prompt: question,
        multiSelect,
        options: options.map(({ label, description }) => ({
          label,
          ...(description ? { description } : {}),
        })),
      })),
    })),
  ];
}

function buildVoiceAnswers(
  questions: ReturnType<typeof derivePendingThreadRequests>["userInputs"][number]["questions"],
  input: { answerText?: string; answers?: Readonly<Record<string, string | readonly string[]>> },
) {
  if (input.answerText !== undefined && (input.answers !== undefined || questions.length !== 1)) {
    return null;
  }
  const entries = input.answers
    ? Object.entries(input.answers)
    : input.answerText === undefined
      ? []
      : [[questions[0]!.id, input.answerText] as const];
  if (entries.length === 0) return null;
  const drafts: Array<[string, PendingUserInputDraftAnswer]> = [];
  for (const [id, value] of entries) {
    const question = questions.find((item) => item.id === id);
    if (!question || (typeof value !== "string" && !question.multiSelect)) return null;
    const selections: string[] = [];
    for (const answer of typeof value === "string" ? [value] : value) {
      const normalized = answer.trim().toLowerCase();
      if (!normalized) return null;
      const offered = question.options.filter(
        (option) =>
          option.label.trim().toLowerCase() === normalized ||
          option.value?.trim().toLowerCase() === normalized,
      );
      if (offered.length === 1) {
        selections.push(offered[0]!.value ?? offered[0]!.label.trim());
      } else if (
        offered.length === 0 &&
        typeof value === "string" &&
        question.allowCustomAnswer !== false
      ) {
        drafts.push([id, { customAnswer: value.trim() }]);
        continue;
      } else {
        return null;
      }
    }
    if (!drafts.some(([draftId]) => draftId === id)) {
      drafts.push([id, { selectedOptionValues: selections }]);
    }
  }
  return buildPendingUserInputAnswers(questions, Object.fromEntries(drafts));
}

function watchDetail(projection: OrchestrationV2ThreadProjection): VoiceThreadWatchDetail {
  const latestReplies = new Map<string, { text: string; at: number }>();
  for (const message of projection.messages) {
    if (message.role !== "assistant" || message.streaming || !message.text.trim() || !message.runId)
      continue;
    const at = DateTime.toEpochMillis(message.createdAt);
    if (at >= (latestReplies.get(message.runId)?.at ?? -Infinity)) {
      latestReplies.set(message.runId, { text: message.text, at });
    }
  }
  const errors = new Map<string, string>();
  for (const item of projection.turnItems) {
    if (item.type === "error" && item.runId) errors.set(item.runId, item.failure.message);
  }
  return {
    requests: summarizeRequests(derivePendingThreadRequests(projection)),
    runs: projection.runs.map((run) => {
      const reply = latestReplies.get(run.id)?.text;
      const errorMessage = errors.get(run.id);
      return {
        runId: run.id,
        status: run.status,
        ...(reply === undefined ? {} : { latestAssistantText: clip(reply, 8_000) }),
        ...(errorMessage === undefined ? {} : { errorMessage }),
      };
    }),
  };
}

function hasPendingApproval(shell: EnvironmentThreadShell): boolean {
  return (
    shell.hasPendingApprovals && shell.source.pendingRuntimeRequest?.kind !== "dynamic_tool_call"
  );
}

function threadStatus(shell: EnvironmentThreadShell): T3ThreadSummary["status"] {
  if (hasPendingApproval(shell)) return "waiting_approval";
  if (shell.hasPendingUserInput) return "waiting_input";
  if (threadRuntimeIsActive(shell.runtime)) return "running";
  return shell.runtime?.status === "failed" || shell.latestRun?.status === "failed"
    ? "error"
    : "idle";
}

const scope = (shell: EnvironmentThreadShell): ScopedThreadRef => ({
  environmentId: shell.environmentId,
  threadId: shell.id,
});

function requireText(text: string, message: string): string {
  const trimmed = text.trim();
  if (!trimmed) throw workspaceError("invalid_input", message);
  return trimmed;
}

function modelsFor(
  config: ServerConfig | null,
  project: EnvironmentProject | undefined,
  worktreePath?: string | null,
) {
  if (!config) return [];
  return resolveProvidersForCwd(config.providers, worktreePath ?? project?.workspaceRoot ?? null)
    .filter(
      (provider) =>
        provider.enabled &&
        provider.installed &&
        provider.status !== "disabled" &&
        provider.availability !== "unavailable" &&
        isManagedDriverAllowed(config.managedPolicy, provider.driver) &&
        resolveProjectProviderInstanceEnabled(
          config.settings,
          project?.id ?? null,
          provider.instanceId,
        ),
    )
    .flatMap((provider) => provider.models.map((model) => ({ provider, model })));
}

const selectionFor = ({
  provider,
  model,
}: ReturnType<typeof modelsFor>[number]): ModelSelection => ({
  instanceId: provider.instanceId,
  model: model.slug,
});

function selectModel(
  models: ReturnType<typeof modelsFor>,
  input: { readonly model?: string; readonly provider?: string },
  preferred?: ModelSelection | null,
): ModelSelection {
  const providerName = input.provider?.trim().toLowerCase();
  const providerMatches = (provider: ServerProvider) =>
    provider.instanceId.toLowerCase() === providerName ||
    provider.driver.toLowerCase() === providerName ||
    provider.displayName?.toLowerCase() === providerName;
  const modelName = input.model?.trim().toLowerCase();
  const exactInstance = models.some(
    ({ provider }) => provider.instanceId.toLowerCase() === providerName,
  );
  const eligible = models.filter(
    ({ provider, model }) =>
      (!providerName ||
        (exactInstance
          ? provider.instanceId.toLowerCase() === providerName
          : providerMatches(provider))) &&
      (!modelName ||
        [model.slug, model.name, model.shortName, ...(model.aliases ?? [])].some(
          (label) => label?.toLowerCase() === modelName,
        )),
  );
  const preferredModel = eligible.find(
    ({ provider, model }) =>
      provider.instanceId === preferred?.instanceId && model.slug === preferred.model,
  );
  if (preferredModel && (!providerName || exactInstance)) return preferred!;

  if (modelName) {
    const sameProvider = !providerName
      ? eligible.filter(({ provider }) => provider.instanceId === preferred?.instanceId)
      : [];
    const choices = sameProvider.length > 0 ? sameProvider : eligible;
    if (choices.length === 1) return selectionFor(choices[0]!);
    if (choices.length > 1)
      throw workspaceError(
        "model_unavailable",
        msg("Several available models match. Specify the provider instance and model ID."),
        choices.map(({ provider, model }) => `${provider.instanceId}: ${model.name}`),
      );
    throw workspaceError("model_unavailable", msg("That model is unavailable in this workspace."));
  }

  if (providerName && new Set(eligible.map(({ provider }) => provider.instanceId)).size > 1) {
    throw workspaceError(
      "model_unavailable",
      msg("Several provider instances match. Specify the provider instance ID."),
      [...new Set(eligible.map(({ provider }) => provider.instanceId))],
    );
  }
  const fallback =
    eligible.find(({ model }) => model.isDefault && !model.isLegacy) ??
    eligible.find(({ model }) => !model.isLegacy);
  if (!fallback)
    throw workspaceError("model_unavailable", msg("No available model for this workspace."));
  return selectionFor(fallback);
}

export function createT3VoiceDelegatorWorkspace(
  overrides: Partial<VoiceWorkspaceDependencies> = {},
): VoiceDelegatorWorkspace {
  const registry = overrides.registry ?? appAtomRegistry;
  const deps: VoiceWorkspaceDependencies = {
    registry,
    threadShellsAtom: environmentThreadShells.threadShellsAtom,
    visibleThreadShellsAtom: environmentThreadShells.visibleThreadShellsAtom,
    peekThreadState: ({ environmentId, threadId }) =>
      environmentThreads.peekCachedState(registry, environmentId, threadId),
    projectsAtom: environmentProjects.projectsAtom,
    connectedIdsAtom: connectedEnvironmentIdsAtom,
    detailAtom: ({ environmentId, threadId }) =>
      Atom.make((get) =>
        AsyncResult.getOrElse(
          get(environmentThreads.stateAtom(environmentId, threadId)),
          () => EMPTY_ENVIRONMENT_THREAD_STATE,
        ),
      ),
    environmentLabel: (environmentId) =>
      registry.get(environmentPresentations.presentationAtom(environmentId))?.entry.target.label ??
      environmentId,
    readConfig: (environmentId) => registry.get(serverEnvironment.configValueAtom(environmentId)),
    viewedThread,
    navigate: navigateThread,
    commands: mobileCommands(registry),
    readProjectFile: async (project, signal) => {
      if (!project.workspaceRoot) return null;
      try {
        return await Effect.runPromise(
          awaitAtomResult(
            registry,
            projectEnvironment.readFile({
              environmentId: project.environmentId,
              input: {
                cwd: project.workspaceRoot,
                relativePath: T3_PROJECT_FILE_NAME,
                allowMissing: true,
              },
            }),
          ),
          { signal },
        );
      } catch (error) {
        throwIfAborted(signal);
        const failure = workspaceCommandError(error);
        if (failure.code === "permission_denied") return null;
        throw failure;
      }
    },
    searchEnvironment: (environmentId, query, limit, signal) => {
      const before = registry.get(olderSettledThreads.olderSettledAtom(environmentId))?.before;
      const titlesOnly = messageSearchTokens(query).long.length === 0;
      if (!before && titlesOnly) return Promise.resolve({ matches: [] });
      const input = { query, limit };
      const atom = before
        ? olderSettledThreads.searchAtom(environmentId, {
            ...input,
            olderSettledBefore: before,
            environmentLabel: deps.environmentLabel(environmentId),
            ...(titlesOnly ? { titlesOnly } : {}),
          })
        : orchestrationEnvironment.threadSearch({ environmentId, input });
      return Effect.runPromise(awaitAtomResult(registry, atom), { signal });
    },
    readProjectRefs: async ({ environmentId, workspaceRoot }, signal) => {
      if (!workspaceRoot) return null;
      try {
        return await Effect.runPromise(
          awaitAtomResult(
            registry,
            vcsEnvironment.listRefs({
              environmentId,
              input: { cwd: workspaceRoot, limit: 100 },
            }),
          ),
          { signal },
        );
      } catch (error) {
        throwIfAborted(signal);
        const failure = workspaceCommandError(error);
        if (failure.code === "permission_denied") return null;
        throw failure;
      }
    },
    projectHasOlderThreads: ({ environmentId, id }) =>
      (registry.get(olderSettledThreads.olderSettledAtom(environmentId))?.counts.get(id) ?? 0) > 0,
    hasQueuedMessages: async ({ environmentId, threadId }) => {
      if (!(await threadOutboxManager.load())) {
        throw workspaceError(
          "unconfirmed",
          msg("The mobile message queue could not be checked. Check the thread before sending."),
        );
      }
      const queues = registry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom);
      return (queues[scopedThreadKey(environmentId, threadId)]?.length ?? 0) > 0;
    },
    ...overrides,
  };

  const projectList = () => registry.get(deps.projectsAtom);
  const connectedIds = () => registry.get(deps.connectedIdsAtom);
  const projectOf = (ref: Pick<EnvironmentThreadShell, "environmentId" | "projectId">) =>
    projectList().find(
      (project) => project.environmentId === ref.environmentId && project.id === ref.projectId,
    );
  const summarizeProject = (project: EnvironmentProject): T3ProjectSummary => ({
    environmentId: project.environmentId,
    environmentLabel: deps.environmentLabel(project.environmentId),
    projectId: project.id,
    name: project.title,
    workspaceRoot: project.workspaceRoot,
  });
  const summarizeThread = (shell: EnvironmentThreadShell): T3ThreadSummary => {
    const preview = shell.source.latestVisibleMessage?.text;
    return {
      ...scope(shell),
      environmentLabel: deps.environmentLabel(shell.environmentId),
      title: shell.title,
      projectId: shell.projectId,
      projectName: projectOf(shell)?.title ?? shell.projectId,
      ...(shell.branch ? { branch: shell.branch } : {}),
      provider: shell.modelSelection.instanceId,
      model: shell.modelSelection.model,
      status: threadStatus(shell),
      updatedAt: Date.parse(shell.updatedAt) || 0,
      pendingRequestCount: Number(hasPendingApproval(shell)) + Number(shell.hasPendingUserInput),
      ...(preview
        ? {
            lastMessagePreview: clip(preview, 240),
            lastMessageRole: shell.source.latestVisibleMessage?.role,
          }
        : {}),
    };
  };

  const liveShellsAtom = Atom.make((get) => {
    const connected = new Set(get(deps.connectedIdsAtom));
    return get(deps.threadShellsAtom).filter(
      (shell) =>
        connected.has(shell.environmentId) && shell.deletedAt == null && shell.archivedAt == null,
    );
  });
  const liveShells = () => registry.get(liveShellsAtom);

  const watchers = new Set<ReturnType<typeof subscribeT3ThreadEvents>>();
  const extraWatchRefsAtom = Atom.make<readonly ScopedThreadRef[]>([]);
  const watchDetailAtoms = new Map<string, Atom.Atom<EnvironmentThreadState>>();

  function watchDetailAtom(ref: ScopedThreadRef): Atom.Atom<EnvironmentThreadState> {
    const key = scopedThreadKey(ref.environmentId, ref.threadId);
    const existing = watchDetailAtoms.get(key);
    if (existing) return existing;
    const atom = deps.detailAtom(ref);
    watchDetailAtoms.set(key, atom);
    return atom;
  }

  function watchThread(ref: T3ThreadRef, baselineRunId?: string | null) {
    for (const watcher of watchers) watcher.watchThread(ref, baselineRunId);
    if (watchers.size === 0) return;
    const scope = {
      environmentId: EnvironmentId.make(ref.environmentId),
      threadId: ThreadId.make(ref.threadId),
    };
    if (lookupThread(scope)) return;
    const refs = registry.get(extraWatchRefsAtom);
    if (
      refs.some(
        ({ environmentId, threadId }) =>
          environmentId === scope.environmentId && threadId === scope.threadId,
      )
    )
      return;
    registry.set(extraWatchRefsAtom, [...refs, scope]);
  }

  function findThreadRef(input: Partial<T3ThreadRef>): ScopedThreadRef {
    const viewed = deps.viewedThread();
    const threadId = input.threadId ?? viewed?.threadId;
    const environmentId =
      input.environmentId ?? (threadId === viewed?.threadId ? viewed?.environmentId : undefined);
    if (environmentId && !connectedIds().some((id) => id === environmentId)) {
      throw workspaceError("disconnected", msg("That environment is disconnected."));
    }
    if (!threadId || (!input.threadId && environmentId !== viewed?.environmentId)) {
      throw workspaceError("not_found", msg("Select a thread first."));
    }
    if (environmentId) {
      return {
        environmentId: EnvironmentId.make(environmentId),
        threadId: ThreadId.make(threadId),
      };
    }
    const matches = liveShells().filter((shell) => shell.id === threadId);
    if (matches.length > 1) {
      throw workspaceError(
        "ambiguous_thread",
        msg("That thread ID is on multiple environments. Specify the environment."),
        matches.map((shell) => deps.environmentLabel(shell.environmentId)),
      );
    }
    if (!matches[0]) {
      throw workspaceError("not_found", msg("Specify the thread and its environment."));
    }
    return scope(matches[0]);
  }

  function lookupThread(ref: ScopedThreadRef): EnvironmentThreadShell | undefined {
    return liveShells().find(
      (shell) => shell.id === ref.threadId && shell.environmentId === ref.environmentId,
    );
  }

  function projectionContext(ref: ScopedThreadRef, projection: OrchestrationV2ThreadProjection) {
    const { thread } = projection;
    if (thread.deletedAt || thread.archivedAt) {
      throw workspaceError("not_found", msg("That thread is no longer available."));
    }
    const pending = derivePendingThreadRequests(projection);
    const latestRun = projection.runs.reduce<(typeof projection.runs)[number] | undefined>(
      (latest, run) => (!latest || run.ordinal > latest.ordinal ? run : latest),
      undefined,
    );
    const activeRun = projection.runs.findLast(
      ({ status }) =>
        status === "running" ||
        status === "starting" ||
        status === "waiting" ||
        status === "preparing",
    );
    const status: T3ThreadSummary["status"] = pending.approvals.length
      ? "waiting_approval"
      : pending.userInputs.length
        ? "waiting_input"
        : activeRun || latestRun?.status === "queued"
          ? "running"
          : latestRun?.status === "failed"
            ? "error"
            : "idle";
    const summary: T3ThreadSummary = {
      ...ref,
      environmentLabel: deps.environmentLabel(ref.environmentId),
      title: thread.title,
      projectId: thread.projectId,
      projectName:
        projectOf({ environmentId: ref.environmentId, projectId: thread.projectId })?.title ??
        thread.projectId,
      ...(thread.branch ? { branch: thread.branch } : {}),
      provider: thread.modelSelection.instanceId,
      model: thread.modelSelection.model,
      status,
      updatedAt: DateTime.toEpochMillis(thread.updatedAt),
      pendingRequestCount: pending.approvals.length + pending.userInputs.length,
    };
    return {
      summary,
      projectId: thread.projectId,
      modelSelection: thread.modelSelection,
      worktreePath: thread.worktreePath,
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
      activeRunId: activeRun?.id ?? null,
      baselineRunId: activeRun?.id ?? latestRun?.id ?? null,
    };
  }

  async function threadContext(ref: ScopedThreadRef, signal?: AbortSignal) {
    throwIfAborted(signal);
    const shell = lookupThread(ref);
    if (shell) {
      const activeRunId = threadRuntimeIsActive(shell.runtime)
        ? (shell.runtime?.activeRunId ?? null)
        : null;
      return {
        summary: summarizeThread(shell),
        projectId: shell.projectId,
        modelSelection: shell.modelSelection,
        worktreePath: shell.worktreePath,
        runtimeMode: shell.runtimeMode,
        interactionMode: shell.interactionMode,
        activeRunId,
        baselineRunId: activeRunId ?? shell.latestRun?.runId ?? null,
      };
    }
    const projection = projectionOf(await readLiveDetail(ref, signal))!;
    return projectionContext(ref, projection);
  }

  function connectedProjects(environmentId?: string) {
    const connected = new Set<string>(connectedIds());
    return projectList().filter(
      (project) =>
        connected.has(project.environmentId) &&
        (!environmentId || project.environmentId === environmentId),
    );
  }

  function findProject(input: {
    projectId?: string;
    projectQuery?: string;
    environmentId?: string;
  }) {
    if (input.environmentId && !connectedIds().some((id) => id === input.environmentId)) {
      throw workspaceError("disconnected", msg("That environment is disconnected."));
    }
    const projects = connectedProjects(input.environmentId);
    if (input.projectId) {
      const matches = projects.filter((project) => project.id === input.projectId);
      if (matches.length === 1) return matches[0]!;
      if (matches.length > 1)
        throw workspaceError(
          "ambiguous_project",
          msg("That project ID is on multiple environments. Specify the environment."),
          matches.map((project) => deps.environmentLabel(project.environmentId)),
        );
    } else if (input.projectQuery) {
      const result = resolveProjectMatch(projects.map(summarizeProject), input.projectQuery);
      if (result.kind === "match") {
        const { environmentId, projectId } = result.match;
        return projects.find(
          (project) => project.environmentId === environmentId && project.id === projectId,
        )!;
      }
      if (result.kind === "ambiguous") {
        const candidates = result.candidates.map(
          (project) => `${project.name} on ${project.environmentLabel}`,
        );
        throw workspaceError(
          "ambiguous_project",
          msg("Several projects match. Which project did you mean?"),
          candidates,
        );
      }
    } else {
      const viewed = deps.viewedThread();
      const shell =
        viewed &&
        liveShells().find(
          (thread) =>
            thread.environmentId === viewed.environmentId && thread.id === viewed.threadId,
        );
      const viewedProject =
        shell &&
        projects.find(
          (project) =>
            project.environmentId === shell.environmentId && project.id === shell.projectId,
        );
      if (viewedProject) return viewedProject;
      if (projects.length === 1) return projects[0]!;
    }
    if (!input.projectId && !input.projectQuery && projects.length > 1) {
      throw workspaceError(
        "ambiguous_project",
        msg("Which project should I use?"),
        projects
          .slice(0, 5)
          .map((project) => `${project.title} on ${deps.environmentLabel(project.environmentId)}`),
      );
    }
    throw workspaceError(
      "not_found",
      msg("Select an available project before launching a thread."),
    );
  }

  async function readLiveDetail(
    ref: ScopedThreadRef,
    signal?: AbortSignal,
  ): Promise<EnvironmentThreadState> {
    throwIfAborted(signal);
    const atom = deps.detailAtom(ref);
    const release = registry.mount(atom);
    let unsubscribe: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const state = await new Promise<EnvironmentThreadState>((resolve, reject) => {
        onAbort = () => reject(abortError());
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) {
          onAbort();
          return;
        }
        timer = setTimeout(
          () =>
            reject(
              workspaceError(
                "unconfirmed",
                msg("The live thread did not load. Open the thread to check its status."),
              ),
            ),
          3_000,
        );
        function inspect(state: EnvironmentThreadState) {
          if (state.status === "live" && Option.isSome(state.data)) {
            resolve(state);
          } else if (state.status === "deleted") {
            reject(workspaceError("not_found", msg("That thread is no longer available.")));
          } else if (Option.isSome(state.error)) {
            reject(workspaceError("unconfirmed", msg("The live thread could not be loaded.")));
          }
        }
        unsubscribe = registry.subscribe(atom, inspect);
        inspect(registry.get(atom));
      });
      throwIfAborted(signal);
      return state;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      unsubscribe?.();
      release();
    }
  }

  return {
    getViewedThreadRef: deps.viewedThread,
    getOpeningThreads(previousFocus) {
      const connected = new Set(connectedIds());
      const shells = registry
        .get(deps.visibleThreadShellsAtom)
        .filter(
          (shell) =>
            connected.has(shell.environmentId) &&
            shell.archivedAt == null &&
            shell.deletedAt == null,
        );
      const selected = new Set<EnvironmentThreadShell>();
      for (const ref of [deps.viewedThread(), previousFocus]) {
        const match =
          ref &&
          shells.find((row) => row.id === ref.threadId && row.environmentId === ref.environmentId);
        if (match) selected.add(match);
      }
      const recent = [...shells].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      for (const group of [
        recent.filter((s) => hasPendingApproval(s) || s.hasPendingUserInput),
        recent,
      ]) {
        for (const row of group) {
          selected.add(row);
          if (selected.size === 6) break;
        }
        if (selected.size === 6) break;
      }
      return Array.from(selected, (shell) => {
        const summary = summarizeThread(shell);
        if (summary.lastMessagePreview) return summary;
        const state = deps.peekThreadState(scope(shell));
        if (!state || state.status === "deleted") return summary;
        const projection = projectionOf(state);
        let latest: OrchestrationV2ThreadProjection["messages"][number] | undefined;
        for (const message of projection?.messages ?? []) {
          if (
            message.threadId !== shell.id ||
            message.role === "system" ||
            message.workflowScript ||
            message.streaming ||
            !message.text.trim()
          )
            continue;
          if (
            !latest ||
            DateTime.toEpochMillis(message.createdAt) >= DateTime.toEpochMillis(latest.createdAt)
          )
            latest = message;
        }
        return latest
          ? { ...summary, lastMessagePreview: clip(latest.text, 240), lastMessageRole: latest.role }
          : summary;
      });
    },
    getViewedThread() {
      const viewed = deps.viewedThread();
      const shell =
        viewed &&
        registry
          .get(deps.threadShellsAtom)
          .find(
            (thread) =>
              thread.id === viewed.threadId && thread.environmentId === viewed.environmentId,
          );
      return shell ? summarizeThread(shell) : null;
    },

    async listProjects(signal) {
      throwIfAborted(signal);
      return connectedProjects().map(summarizeProject);
    },

    async listThreads({ limit, onlyActive, environmentId }, signal) {
      throwIfAborted(signal);
      const activeRank = ({ status }: T3ThreadSummary) =>
        status === "waiting_approval" || status === "waiting_input"
          ? 2
          : status === "running"
            ? 1
            : 0;
      return liveShells()
        .filter((shell) => !environmentId || shell.environmentId === environmentId)
        .map(summarizeThread)
        .filter((summary) => !onlyActive || activeRank(summary) > 0)
        .sort(
          (left, right) => activeRank(right) - activeRank(left) || right.updatedAt - left.updatedAt,
        )
        .slice(0, voiceResultLimit(limit, 20, 100));
    },

    async searchThreads({ query, limit }, signal) {
      throwIfAborted(signal);
      const max = voiceResultLimit(limit, 12, 50);
      const normalized = query.trim().slice(0, THREAD_SEARCH_QUERY_MAX_LENGTH).trim();
      const ids = connectedIds();
      const results =
        normalized.length >= 2
          ? await Promise.allSettled(
              ids.map((id) => deps.searchEnvironment(id, normalized, max, signal)),
            )
          : [];
      throwIfAborted(signal);
      const scoped = liveShells().map(summarizeThread);
      const rows = new Map(
        scoped.map((thread) => [
          scopedThreadKey(EnvironmentId.make(thread.environmentId), ThreadId.make(thread.threadId)),
          thread,
        ]),
      );
      const serverMatches = new Map<string, T3ThreadSummary>();
      for (const [index, result] of results.entries()) {
        if (result.status === "rejected") continue;
        const environmentId = ids[index]!;
        if (!connectedIds().includes(environmentId)) continue;
        for (const row of result.value.threads ?? []) {
          if (row.archivedAt || row.deletedAt) continue;
          const key = scopedThreadKey(environmentId, row.id);
          const thread = rows.get(key) ?? summarizeThread(scopeThreadShell(environmentId, row));
          rows.set(key, thread);
          serverMatches.set(key, thread);
        }
        for (const match of result.value.matches) {
          const key = scopedThreadKey(environmentId, match.threadId);
          const thread = rows.get(key);
          if (thread) serverMatches.set(key, { ...thread, lastMessagePreview: match.snippet });
        }
      }
      const matches = searchThreads([...rows.values()], normalized, max);
      if (
        matches.length === 0 &&
        results.length &&
        results.every(({ status }) => status === "rejected")
      ) {
        throw workspaceCommandError(results.find((result) => result.status === "rejected")?.reason);
      }
      for (const thread of matches) {
        const key = scopedThreadKey(
          EnvironmentId.make(thread.environmentId),
          ThreadId.make(thread.threadId),
        );
        serverMatches.delete(key);
      }
      return [...matches, ...serverMatches.values()].slice(0, max);
    },

    async readThread(input, signal) {
      throwIfAborted(signal);
      const ref = findThreadRef(input);
      const state = await readLiveDetail(ref, signal);
      const projection = projectionOf(state)!;
      const messages = projection.messages
        .filter((message) => message.role !== "system" && !!message.text)
        .sort(
          (left, right) =>
            DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
        );
      const limit = voiceResultLimit(input.limit, 8, 30);
      const assistantMessages = messages.filter((message) => message.role === "assistant");
      const latest = assistantMessages.at(-1);
      const previousAssistant = assistantMessages.at(-2);
      const recent = messages.slice(-limit);
      const excerpts =
        input.includeFullLatest && latest && !recent.includes(latest)
          ? [latest, ...recent.slice(1)]
          : recent;
      const pending = summarizeRequests(derivePendingThreadRequests(projection));
      const shell = lookupThread(ref);
      const context = shell
        ? {
            summary: summarizeThread(shell),
            baselineRunId: shell.runtime?.activeRunId ?? shell.latestRun?.runId,
          }
        : projectionContext(ref, projection);
      const summary = context.summary;
      return {
        summary: {
          ...summary,
          ...(context.baselineRunId ? { callbackRunId: context.baselineRunId } : {}),
          pendingRequestCount: pending.length,
        },
        pendingRequests: pending,
        hasMoreHistory: state.history.hasMoreHistory || messages.length > limit,
        messages: excerpts.map((message) => ({
          id: message.id,
          role: message.role,
          createdAt: DateTime.toEpochMillis(message.createdAt),
          text: clip(
            message.text,
            input.includeFullLatest && message === latest
              ? 8_000
              : input.includeFullLatest && message === previousAssistant
                ? 2_400
                : 800,
          ),
        })),
      };
    },

    async launchThread(input, signal) {
      throwIfAborted(signal);
      const prompt = requireText(input.prompt, msg("Enter a prompt before creating a thread."));
      const project = findProject(input);
      const config = deps.readConfig(project.environmentId);
      const scratch = isScratchProject(project, config?.scratchWorkspaceRoot);
      const file = scratch ? null : await deps.readProjectFile(project, signal);
      const projectSettings = resolveProjectSettings(
        config?.settings ?? DEFAULT_SERVER_SETTINGS,
        project.id,
        project,
        file?.exists && !file.truncated ? parseT3ProjectFile(file.contents) : null,
      );
      const { settings } = projectSettings;
      const workspaceMode = scratch
        ? "local"
        : resolveNewThreadEnvMode({
            projectSettings,
            workspaceRoot: project.workspaceRoot,
            newProjectsRoot: config?.newProjectsRoot,
            projectHasThreads:
              registry
                .get(deps.threadShellsAtom)
                .some(
                  (shell) =>
                    shell.environmentId === project.environmentId && shell.projectId === project.id,
                ) || deps.projectHasOlderThreads(project),
          });
      const refs =
        workspaceMode === "worktree" ? await deps.readProjectRefs(project, signal) : null;
      const workspace = resolveNewTaskDraftWorkspace({
        selection: undefined,
        canChooseWorkspace: !scratch,
        defaultMode: workspaceMode,
        defaultModeSettled: true,
        isGitRepo: refs?.isRepo ?? true,
        tracksGitRepositories: (project.trackedFolders?.length ?? 0) > 0,
        branches: refs?.refs ?? [],
        projectCwd: project.workspaceRoot,
      });
      if (workspaceMode === "worktree" && workspace.mode !== "worktree") {
        throw workspaceError(
          "invalid_input",
          msg("This project is set to use a worktree, but it has no Git repository to prepare."),
        );
      }
      const modelSelection = selectModel(
        modelsFor(config, project),
        input,
        settings.defaultModelSelection,
      );
      const title = clip(input.title?.trim() || prompt.split(/\s+/u).join(" "), 72);
      const threadId = ThreadId.make(randomUUID());
      const ref = { environmentId: project.environmentId, threadId };
      const createdAt = new Date().toISOString();
      const launch = buildProjectThreadStartTurnInput({
        threadId,
        messageId: randomUUID(),
        commandId: randomUUID(),
        createdAt,
        projectId: project.id,
        projectCwd: project.workspaceRoot,
        workspaceMode: workspace.mode,
        branch: workspace.branch,
        worktreePath: workspace.worktreePath,
        text: prompt,
        titleText: title,
        uploadedAttachments: [],
        modelSelection,
        runtimeMode: resolveNewThreadRuntimeMode(
          undefined,
          settings.defaultRuntimeMode,
          config?.managedPolicy,
        ),
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        startFromOrigin: refs?.isRepo !== false && settings.newWorktreesStartFromOrigin,
        worktreeBranchName:
          workspace.mode === "worktree" ? buildTemporaryWorktreeBranchName(randomUUID) : "",
      });
      const { titleSeed: _titleSeed, ...fixedTitleLaunch } = launch;
      const command: StartThreadTurnInput = {
        ...fixedTitleLaunch,
        bootstrap: {
          ...launch.bootstrap,
          createThread: { ...launch.bootstrap.createThread, title },
        },
        resendAfterSocketLoss: false,
      };
      throwIfAborted(signal);
      for (const watcher of watchers) watcher.watchThread(ref, null);
      throwIfAborted(signal);
      const receipt = await deps.commands.startTurn(ref.environmentId, command, signal);
      const live = lookupThread(ref);
      return {
        admitted: receipt.sequence !== 0,
        thread: live
          ? summarizeThread(live)
          : {
              ...ref,
              environmentLabel: deps.environmentLabel(ref.environmentId),
              projectId: project.id,
              projectName: project.title,
              title,
              model: modelSelection.model,
              provider: modelSelection.instanceId,
              status: "running",
              updatedAt: Date.parse(createdAt),
              pendingRequestCount: 0,
              lastMessagePreview: clip(prompt, 240),
            },
      };
    },

    async sendMessage(input, signal) {
      throwIfAborted(signal);
      const text = requireText(input.text, msg("Enter a message before sending."));
      const ref = findThreadRef(input);
      const {
        summary: thread,
        runtimeMode,
        interactionMode,
        baselineRunId,
      } = await threadContext(ref, signal);
      const requestedDelivery = input.delivery ?? "steer";
      const blocked = await deps.hasQueuedMessages(ref);
      throwIfAborted(signal);
      if (blocked) {
        return {
          thread,
          requestedDelivery,
          admitted: false,
          admission: {
            status: "blocked_by_local_outbox",
            message: m(
              msg(
                "This thread has unsent messages ahead of yours in the mobile outbox. Your voice message was not sent.",
              ),
            ),
          },
        };
      }
      const current = lookupThread(ref);
      watchThread(
        ref,
        current
          ? (current.runtime?.activeRunId ?? current.latestRun?.runId ?? null)
          : baselineRunId,
      );
      const command: StartThreadTurnInput = {
        threadId: ref.threadId,
        creationSource: "mobile",
        message: { messageId: MessageId.make(randomUUID()), role: "user", text, attachments: [] },
        runtimeMode,
        interactionMode,
        dispatchMode: requestedDelivery,
        resendAfterSocketLoss: false,
      };
      throwIfAborted(signal);
      const { sequence } = await deps.commands.startTurn(ref.environmentId, command, signal);
      return sequence && sequence > 0
        ? { thread, requestedDelivery, admitted: true, admission: { status: "admitted", sequence } }
        : { thread, requestedDelivery, admitted: false, admission: { status: "unconfirmed" } };
    },

    async interruptThread(input, signal) {
      throwIfAborted(signal);
      const ref = findThreadRef(input);
      const { summary: thread, activeRunId } = await threadContext(ref, signal);
      throwIfAborted(signal);
      const interrupted =
        activeRunId !== null &&
        (await deps.commands.interrupt(
          ref.environmentId,
          { threadId: ref.threadId, runId: activeRunId },
          signal,
        ));
      return { thread, interrupted };
    },

    async answerRequest(input, signal) {
      throwIfAborted(signal);
      const ref = findThreadRef(input);
      const { environmentId, threadId } = ref;
      const projection = projectionOf(await readLiveDetail(ref, signal))!;
      const pending = derivePendingThreadRequests(projection);
      const all = [...pending.approvals, ...pending.userInputs];
      const request = input.requestId
        ? all.find(({ requestId }) => requestId === input.requestId)
        : all.length === 1
          ? all[0]
          : undefined;
      const shell = lookupThread(ref);
      const thread = {
        ...(shell ? summarizeThread(shell) : projectionContext(ref, projection).summary),
        pendingRequestCount: all.length,
      };
      const declined = (detail: string) => ({ thread, answered: false, detail: m(detail) });
      if (!request) {
        return declined(
          all.length > 1 && !input.requestId
            ? msg("Several requests are pending. Specify which request to answer.")
            : msg("That request is no longer pending."),
        );
      }
      if (request.responseCapability === "not_resumable")
        return declined(msg("That request can no longer be answered."));
      const requestId = request.requestId;
      if ("questions" in request) {
        if (input.decision !== "answer")
          return declined(msg("This request needs a written answer."));
        const answers = buildVoiceAnswers(request.questions, input);
        if (!answers) {
          return declined(msg("Provide a valid answer or selection for each required question."));
        }
        throwIfAborted(signal);
        await deps.commands.answer(environmentId, { threadId, requestId, answers }, signal);
      } else {
        if (input.decision === "answer")
          return declined(msg("This request needs an approval decision."));
        if (input.decision === "approve" && summarizeApproval(request).requiresScreenReview) {
          throwIfAborted(signal);
          const opened = deps.navigate(ref);
          return declined(
            opened
              ? msg(
                  "I opened the thread so you can review the exact approval details on your phone.",
                )
              : msg("Open the thread to review the exact approval details on your phone."),
          );
        }
        const decision = input.decision === "approve" ? "accept" : "decline";
        if (
          request.options?.length &&
          !request.options.some((option) => option.decision === decision)
        ) {
          return declined(msg("Open the thread to choose one of the available approval options."));
        }
        throwIfAborted(signal);
        await deps.commands.approve(environmentId, { threadId, requestId, decision }, signal);
      }
      return { thread, answered: true, detail: m(msg("Response submitted.")) };
    },

    async listModels(input, signal) {
      throwIfAborted(signal);
      const viewed = deps.viewedThread();
      const ref =
        input.threadId ||
        (viewed && (!input.environmentId || input.environmentId === viewed.environmentId))
          ? findThreadRef(input)
          : null;
      const context = ref ? await threadContext(ref, signal) : null;
      const ids = ref
        ? [ref.environmentId]
        : connectedIds().filter(
            (environmentId) => !input.environmentId || input.environmentId === environmentId,
          );
      const unique = new Map<string, { option: T3ModelOption; labels: string }>();
      for (const environmentId of ids) {
        for (const { provider, model } of modelsFor(
          deps.readConfig(environmentId),
          context ? projectOf({ environmentId, projectId: context.projectId }) : undefined,
          context?.worktreePath,
        )) {
          const key = JSON.stringify([provider.instanceId, model.slug]);
          const variants =
            model.capabilities?.optionDescriptors?.flatMap((descriptor) =>
              descriptor.type === "select" ? descriptor.options.map(({ id }) => id) : [],
            ) ?? [];
          unique.set(key, {
            option: {
              provider: provider.instanceId,
              model: model.slug,
              label: model.name,
              ...(variants.length ? { variants: [...new Set(variants)] } : {}),
            },
            labels: [
              provider.instanceId,
              provider.displayName,
              provider.driver,
              model.slug,
              model.name,
              ...(model.aliases ?? []),
            ]
              .filter(Boolean)
              .join(" "),
          });
        }
      }
      const models = [...unique.values()];
      return (
        input.query?.trim()
          ? searchVoiceLabels(models, input.query, ({ labels }) => labels)
          : models
      ).map(({ option }) => option);
    },

    async switchModel(input, signal) {
      throwIfAborted(signal);
      const ref = findThreadRef(input);
      const context = await threadContext(ref, signal);
      const modelSelection = selectModel(
        modelsFor(
          deps.readConfig(ref.environmentId),
          projectOf({ environmentId: ref.environmentId, projectId: context.projectId }),
          context.worktreePath,
        ),
        input,
        context.modelSelection,
      );
      const changed =
        modelSelection.instanceId !== context.modelSelection.instanceId ||
        modelSelection.model !== context.modelSelection.model;
      throwIfAborted(signal);
      if (changed) {
        await deps.commands.setModel(
          ref.environmentId,
          { threadId: ref.threadId, modelSelection },
          signal,
        );
      }
      return {
        thread: {
          ...context.summary,
          provider: modelSelection.instanceId,
          model: modelSelection.model,
        },
        switched: true,
        changed,
      };
    },

    async openThread(input, signal) {
      throwIfAborted(signal);
      const ref = findThreadRef(input);
      const { summary: thread } = await threadContext(ref, signal);
      throwIfAborted(signal);
      return { opened: deps.navigate(ref), thread };
    },

    watchThread,

    subscribeThreadEvents(listener) {
      const watchShellsAtom = Atom.make((get): VoiceThreadWatchShell[] => {
        const live = get(liveShellsAtom);
        const present = new Set(
          live.map((shell) => scopedThreadKey(shell.environmentId, shell.id)),
        );
        const connected = get(deps.connectedIdsAtom);
        const extra = get(extraWatchRefsAtom).flatMap((ref): VoiceThreadWatchShell[] => {
          if (
            !connected.includes(ref.environmentId) ||
            present.has(scopedThreadKey(ref.environmentId, ref.threadId))
          )
            return [];
          const state = get(watchDetailAtom(ref));
          const projection = state.status === "live" ? projectionOf(state) : null;
          if (!projection || projection.thread.deletedAt || projection.thread.archivedAt) return [];
          const context = projectionContext(ref, projection);
          return [
            {
              thread: context.summary,
              runId: context.baselineRunId,
              running: context.activeRunId !== null,
            },
          ];
        });
        return [
          ...live.map((shell): VoiceThreadWatchShell => {
            const running = threadRuntimeIsActive(shell.runtime);
            const errorMessage = shell.runtime?.lastError;
            return {
              thread: summarizeThread(shell),
              runId:
                (running ? shell.runtime?.activeRunId : undefined) ??
                shell.latestRun?.runId ??
                null,
              running,
              ...(errorMessage ? { errorMessage } : {}),
            };
          }),
          ...extra,
        ];
      });
      const watcher = subscribeT3ThreadEvents(
        {
          readShells: () => registry.get(watchShellsAtom),
          subscribeShells: (onShells) => registry.subscribe(watchShellsAtom, onShells),
          subscribeDetail: (ref, onDetail) => {
            const atom = watchDetailAtom({
              environmentId: EnvironmentId.make(ref.environmentId),
              threadId: ThreadId.make(ref.threadId),
            });
            return registry.subscribe(
              atom,
              (state) => {
                const projection = state.status === "live" ? projectionOf(state) : null;
                if (projection) onDetail(watchDetail(projection));
              },
              { immediate: true },
            );
          },
        },
        (event) => {
          listener(
            event.type === "thread_failed" && !event.errorMessage
              ? { ...event, errorMessage: m(msg("The run failed.")) }
              : event,
          );
        },
      );
      watchers.add(watcher);
      return () => {
        watchers.delete(watcher);
        watcher();
        if (watchers.size === 0) {
          registry.set(extraWatchRefsAtom, []);
          watchDetailAtoms.clear();
        }
      };
    },
  };
}

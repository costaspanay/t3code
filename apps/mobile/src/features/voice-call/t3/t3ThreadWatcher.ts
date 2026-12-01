import type { OrchestrationV2RunStatus } from "@t3tools/contracts";
import type {
  T3PendingRequest,
  T3ThreadRef,
  T3ThreadSummary,
  T3ThreadWatchEvent,
} from "../core/types";

export interface VoiceThreadWatchShell {
  readonly thread: T3ThreadSummary;
  readonly runId: string | null;
  readonly running: boolean;
  readonly pendingRequestId?: string;
  readonly errorMessage?: string;
}

export interface VoiceThreadWatchDetail {
  readonly requests: readonly T3PendingRequest[];
  readonly runs: readonly {
    readonly runId: string;
    readonly status: OrchestrationV2RunStatus;
    readonly latestAssistantText?: string;
    readonly errorMessage?: string;
  }[];
}

export interface VoiceThreadWatchSource {
  readShells(): readonly VoiceThreadWatchShell[];
  subscribeShells(listener: (shells: readonly VoiceThreadWatchShell[]) => void): () => void;
  subscribeDetail(ref: T3ThreadRef, listener: (detail: VoiceThreadWatchDetail) => void): () => void;
}

interface WatchedThread {
  shell: VoiceThreadWatchShell;
  detail: VoiceThreadWatchDetail | undefined;
  subscription: { release?: () => void } | undefined;
  readonly pendingRuns: Set<string>;
  readonly seenRuns: Set<string>;
  readonly pendingRequests: Set<string>;
  readonly resolvedRequests: Set<string>;
}

const threadKey = ({ environmentId, threadId }: T3ThreadRef) =>
  JSON.stringify([environmentId, threadId]);

export function subscribeT3ThreadEvents(
  source: VoiceThreadWatchSource,
  listener: (event: T3ThreadWatchEvent) => void,
): (() => void) & { watchThread(ref: T3ThreadRef, baselineRunId?: string | null): void } {
  const baselines = new Map<string, string | null>();
  const threads = new Map<string, WatchedThread>();
  let disposed = false;

  function emit(event: T3ThreadWatchEvent) {
    if (!disposed) listener(event);
  }

  function processDetail(watched: WatchedThread, detail: VoiceThreadWatchDetail) {
    const { shell } = watched;
    const thread = { ...shell.thread, pendingRequestCount: detail.requests.length };
    for (const run of detail.runs) {
      if (!watched.pendingRuns.has(run.runId) || (shell.running && shell.runId === run.runId)) {
        continue;
      }
      switch (run.status) {
        case "completed":
          watched.pendingRuns.delete(run.runId);
          emit({
            type: "thread_completed",
            thread,
            runKey: run.runId,
            latestAssistantText: run.latestAssistantText ?? "",
          });
          break;
        case "failed":
          watched.pendingRuns.delete(run.runId);
          emit({
            type: "thread_failed",
            thread,
            runKey: run.runId,
            errorMessage:
              run.errorMessage ??
              (shell.runId === run.runId ? shell.errorMessage : undefined) ??
              "",
          });
          break;
        case "interrupted":
        case "cancelled":
        case "rolled_back":
          watched.pendingRuns.delete(run.runId);
          break;
      }
    }
  }

  function updateRequests(watched: WatchedThread, requests: readonly T3PendingRequest[]) {
    const latest = new Set(requests.map(({ requestId }) => requestId));
    for (const requestId of watched.pendingRequests) {
      if (latest.has(requestId)) continue;
      watched.pendingRequests.delete(requestId);
      watched.resolvedRequests.add(requestId);
      emit({ type: "request_resolved", thread: watched.shell.thread, requestId });
    }
    for (const request of requests) {
      const id = request.requestId;
      if (watched.pendingRequests.has(id) || watched.resolvedRequests.has(id)) continue;
      watched.pendingRequests.add(id);
      emit({ type: "request_pending", thread: watched.shell.thread, request });
    }
  }

  function stopDetail(watched: WatchedThread) {
    const { subscription } = watched;
    watched.subscription = undefined;
    watched.detail = undefined;
    subscription?.release?.();
  }

  function needsDetail(watched: WatchedThread): boolean {
    return (
      watched.shell.running ||
      watched.shell.thread.pendingRequestCount > 0 ||
      watched.pendingRuns.size > 0 ||
      watched.pendingRequests.size > 0
    );
  }

  function updateShells(shells: readonly VoiceThreadWatchShell[], initial = false) {
    if (disposed) return;
    const present = new Set(shells.map(({ thread }) => threadKey(thread)));
    for (const [key, watched] of threads) {
      if (present.has(key)) continue;
      stopDetail(watched);
    }

    for (const shell of shells) {
      if (disposed) return;
      const key = threadKey(shell.thread);
      let watched = threads.get(key);
      const previousShell = watched?.shell;
      const hasBaseline = baselines.has(key);
      const baseline = hasBaseline ? baselines.get(key) : previousShell?.runId;
      if (!watched) {
        watched = {
          shell,
          detail: undefined,
          subscription: undefined,
          pendingRuns: new Set(),
          seenRuns: new Set(),
          pendingRequests: new Set(),
          resolvedRequests: new Set(),
        };
        threads.set(key, watched);
      }
      watched.shell = shell;
      if (shell.thread.pendingRequestCount === 0 && previousShell?.thread.pendingRequestCount) {
        updateRequests(watched, []);
      }

      const { runId } = shell;
      if (
        runId &&
        (shell.running || (runId !== baseline && (hasBaseline || previousShell !== undefined)))
      ) {
        if (!watched.seenRuns.has(runId)) {
          watched.seenRuns.add(runId);
          watched.pendingRuns.add(runId);
          if (!initial && shell.running) emit({ type: "thread_started", thread: shell.thread });
        }
      } else if (runId) {
        watched.seenRuns.add(runId);
      }

      if (watched.detail) processDetail(watched, watched.detail);
      if (!needsDetail(watched)) {
        stopDetail(watched);
      } else if (!watched.subscription && !disposed) {
        const entry = watched;
        const subscription: NonNullable<WatchedThread["subscription"]> = {};
        entry.subscription = subscription;
        // The source may deliver its first projection synchronously.
        const release = source.subscribeDetail(shell.thread, (detail) => {
          if (disposed || entry.subscription !== subscription) return;
          entry.detail = detail;
          updateRequests(entry, detail.requests);
          processDetail(entry, detail);
          if (!needsDetail(entry)) stopDetail(entry);
        });
        if (entry.subscription === subscription) subscription.release = release;
        else release();
      }
    }
  }

  updateShells(source.readShells(), true);
  const releaseShells = source.subscribeShells(updateShells);
  const release = () => {
    if (disposed) return;
    disposed = true;
    releaseShells();
    for (const watched of threads.values()) stopDetail(watched);
    threads.clear();
    baselines.clear();
  };
  return Object.assign(release, {
    watchThread(ref: T3ThreadRef, baselineRunId?: string | null) {
      if (disposed) return;
      const key = threadKey(ref);
      const current = threads.get(key)?.shell;
      if (baselineRunId === undefined && (!current || baselines.has(key))) return;
      baselines.set(key, baselineRunId === undefined ? (current?.runId ?? null) : baselineRunId);
      updateShells(source.readShells());
    },
  });
}

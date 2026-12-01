import { expect, it, vi } from "vite-plus/test";
import type { T3PendingRequest, T3ThreadRef, T3ThreadWatchEvent } from "../core/types";
import {
  subscribeT3ThreadEvents,
  type VoiceThreadWatchDetail,
  type VoiceThreadWatchShell,
} from "./t3ThreadWatcher";

const request: T3PendingRequest = {
  requestId: "ask",
  kind: "question",
  title: "Which branch?",
  detail: "Choose a target branch",
};

function fixture() {
  let onShells: (shells: readonly VoiceThreadWatchShell[]) => void = () => {};
  const details = new Map<string, (detail: VoiceThreadWatchDetail) => void>();
  const events: T3ThreadWatchEvent[] = [];
  const releaseShells = vi.fn();
  const releaseDetail = vi.fn();
  const subscribeDetail = vi.fn(
    (ref: T3ThreadRef, listener: (detail: VoiceThreadWatchDetail) => void) => {
      details.set(ref.environmentId, listener);
      return () => {
        details.delete(ref.environmentId);
        releaseDetail();
      };
    },
  );
  const dispose = subscribeT3ThreadEvents(
    {
      readShells: () => [shell(null, "idle")],
      subscribeShells: (listener) => {
        onShells = listener;
        return releaseShells;
      },
      subscribeDetail,
    },
    (event) => events.push(event),
  );
  return {
    events,
    dispose,
    subscribeDetail,
    releaseShells,
    releaseDetail,
    publishShells: (...shells: VoiceThreadWatchShell[]) => onShells(shells),
    publishDetail: (environmentId: string, detail: VoiceThreadWatchDetail) =>
      details.get(environmentId)?.(detail),
  };
}

function shell(
  runId: string | null,
  status: VoiceThreadWatchShell["thread"]["status"],
  environmentId = "mini",
): VoiceThreadWatchShell {
  return {
    thread: {
      threadId: "thread",
      title: "Call bridge",
      environmentLabel: environmentId,
      environmentId,
      projectId: "project",
      projectName: "T3",
      status,
      updatedAt: 5,
      pendingRequestCount: status === "waiting_input" ? 1 : 0,
    },
    runId,
    running: status === "running" || status === "waiting_input",
  };
}

it("keeps the old run pinned across a queued run and reports its own final answer once", () => {
  const source = fixture();
  source.publishShells(shell("run-1", "running"));
  source.publishShells(shell("run-2", "running"));
  source.publishDetail("mini", {
    requests: [],
    runs: [{ runId: "run-1", status: "completed", latestAssistantText: "First reply" }],
  });
  source.publishShells(shell("run-2", "idle"));
  const detail = {
    requests: [],
    runs: [
      { runId: "run-1", status: "completed", latestAssistantText: "First reply" },
      { runId: "run-2", status: "completed", latestAssistantText: "Second reply" },
    ] as const,
  };
  source.publishDetail("mini", detail);
  source.publishDetail("mini", detail);
  expect(source.events.map((event) => event.type)).toEqual([
    "thread_started",
    "thread_started",
    "thread_completed",
    "thread_completed",
  ]);
  expect(source.events[2]).toMatchObject({ latestAssistantText: "First reply", runKey: "run-1" });
  expect(source.events[3]).toMatchObject({ latestAssistantText: "Second reply", runKey: "run-2" });
  source.dispose();
  expect(source.releaseShells).toHaveBeenCalledTimes(1);
  expect(source.releaseDetail).toHaveBeenCalledTimes(1);
});

it("keeps duplicate request ids independent across environments and ignores replay after reconnect", () => {
  const source = fixture();
  const local = shell("run", "waiting_input");
  const remote = shell("run", "waiting_input", "air");
  source.publishShells(local, remote);
  const pending = { requests: [request], runs: [] };
  source.publishDetail("mini", pending);
  source.publishDetail("air", pending);
  source.publishShells(local);
  source.publishShells(local, remote);
  source.publishDetail("air", pending);
  const requests = source.events.flatMap((event) =>
    event.type === "request_pending" ? [event.thread.environmentId] : [],
  );
  expect(requests).toEqual(["mini", "air"]);
  source.dispose();
  source.publishShells(remote);
  expect(source.subscribeDetail).toHaveBeenCalledTimes(3);
});

it("waits for the failed run projection and does not echo an interrupted run as completion", () => {
  const source = fixture();
  source.publishShells(shell("stopped", "running"));
  source.publishShells(shell("stopped", "idle"));
  source.publishDetail("mini", {
    requests: [],
    runs: [{ runId: "stopped", status: "interrupted" }],
  });
  source.publishShells(shell("failed", "running"));
  source.publishShells(shell("failed", "error"));
  expect(source.events.map((event) => event.type)).toEqual(["thread_started", "thread_started"]);
  source.publishDetail("mini", {
    requests: [],
    runs: [{ runId: "failed", status: "failed", errorMessage: "Provider disconnected" }],
  });
  expect(source.events.at(-1)).toMatchObject({
    type: "thread_failed",
    runKey: "failed",
    errorMessage: "Provider disconnected",
  });
  source.dispose();
});

it("hydrates a newly settled run even when the shell never reports it running", () => {
  const source = fixture();
  source.publishShells(shell("run-fast", "idle"));
  source.publishDetail("mini", {
    requests: [],
    runs: [{ runId: "run-fast", status: "completed", latestAssistantText: "Fast reply" }],
  });
  expect(source.events).toEqual([
    expect.objectContaining({
      type: "thread_completed",
      runKey: "run-fast",
      latestAssistantText: "Fast reply",
    }),
  ]);
  source.dispose();
});

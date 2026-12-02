import { expect, it } from "vite-plus/test";

import { ReplyWatch } from "./replyWatch";
import type { T3ThreadSummary, T3ThreadWatchEvent } from "./types";

const mirror: T3ThreadSummary = {
  environmentId: "home",
  environmentLabel: "Home",
  threadId: "mirror",
  title: "Mirror",
  projectId: "jarvis",
  projectName: "Jarvis",
  status: "idle",
  updatedAt: 0,
  pendingRequestCount: 0,
};

function completed(
  runKey: string,
  latestAssistantText = "The bridge verified the connection and resumed playback.",
): T3ThreadWatchEvent {
  return { type: "thread_completed", thread: mirror, latestAssistantText, runKey };
}

it("catches a result that raced launch admission, scoped to its environment and run", () => {
  const watch = new ReplyWatch();
  const event = completed("one");
  expect(watch.onEvent(event)).toBeUndefined();
  expect(watch.touch({ ...mirror, environmentId: "remote" })).toBeUndefined();
  const update = watch.touch(mirror);
  expect(update?.thread.title).toBe("Mirror");
  expect(update?.text).toBe("The bridge verified the connection and resumed playback.");
  expect(watch.onEvent(event)).toBeUndefined();
  expect(watch.onEvent(completed("two"))?.dedupKey).not.toBe(update?.dedupKey);
});

it("suppresses the reply just read without hiding a distinct later run or a pending question", () => {
  let now = 0;
  const watch = new ReplyWatch({ now: () => now, readGraceMs: 5_000 });
  watch.touch(mirror);
  const event = completed("one");
  const queued = watch.onEvent(event);
  const latest = "The bridge verified the connection and resumed playback.";
  watch.noteRead(mirror, latest);
  expect(queued && watch.shouldDeliver(queued)).toBe(false);
  expect(watch.onEvent(completed("two", "The follow-up build failed."))?.text).toBe(
    "The follow-up build failed.",
  );
  now += 5_001;
  expect(watch.onEvent(completed("three", latest))).toBeDefined();
  const pending: T3ThreadWatchEvent = {
    type: "request_pending",
    thread: { ...mirror, environmentId: "remote" },
    request: { requestId: "r1", kind: "question", title: "Choose a host", detail: "Which host?" },
  };
  const notice = watch.onEvent(pending);
  expect(notice).toMatchObject({
    kind: "request",
    text: "Choose a host. Which host?",
  });
  watch.noteDelivered(notice!);
  expect(watch.onEvent(pending)).toBeUndefined();
});

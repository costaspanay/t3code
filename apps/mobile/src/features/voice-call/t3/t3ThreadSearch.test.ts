import { expect, it } from "vite-plus/test";
import type { T3ThreadSummary } from "../core/types";
import { resolveThreadMatch, searchProjects, searchThreads } from "./t3ThreadSearch";

function thread(
  threadId: string,
  title: string,
  extra: Partial<T3ThreadSummary> = {},
): T3ThreadSummary {
  return {
    threadId,
    title,
    projectId: "mobile",
    projectName: "Pocket Calls",
    environmentId: "mini",
    environmentLabel: "Mac Mini",
    updatedAt: 1,
    status: "idle",
    pendingRequestCount: 0,
    ...extra,
  };
}

it("finds reordered, split and misheard words without selecting an unrelated active thread", () => {
  const target = thread("voice", "GeminiLive reconnect-audio");
  const distractor = thread("camera", "Camera permissions", { status: "running", updatedAt: 50 });
  expect(searchThreads([distractor, target], "audio, reconect gemini LIVE")).toEqual([target]);
  expect(resolveThreadMatch([distractor, target], "audio reconect gemini")).toEqual({
    kind: "match",
    match: target,
  });
  expect(resolveThreadMatch([target], "database")).toEqual({ kind: "none" });
});

it("requires a choice for the same title across machines even when one is working", () => {
  const first = thread("local", "Fix voice transcription");
  const second = thread("remote", first.title, { environmentId: "air", status: "running" });
  expect(resolveThreadMatch([first, second], "voice transcription")).toEqual({
    kind: "ambiguous",
    candidates: [second, first],
  });
  expect(resolveThreadMatch([first, second], "local")).toEqual({ kind: "match", match: first });
});

it("finds projects through their workspace path independently of the display title", () => {
  const project = {
    environmentId: "mini",
    environmentLabel: "Mac Mini",
    projectId: "project",
    name: "Mobile",
    workspaceRoot: "/work/ios-gemini-pocket-calls",
  };
  expect(searchProjects([project], "pocket gemini calls")).toEqual([project]);
});

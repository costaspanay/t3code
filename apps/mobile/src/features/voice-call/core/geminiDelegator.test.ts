import { expect, it, vi } from "vite-plus/test";

import { GeminiDelegator, MAX_TOOL_ROUNDS } from "./geminiDelegator";
import type { T3ThreadSummary, VoiceDelegatorWorkspace } from "./types";

const viewed: T3ThreadSummary = {
  environmentId: "mini",
  environmentLabel: "Mini",
  threadId: "mirror",
  title: "Mirror",
  projectId: "jarvis",
  projectName: "Jarvis",
  status: "running",
  updatedAt: 10,
  pendingRequestCount: 0,
};

function workspace(): VoiceDelegatorWorkspace {
  return {
    getViewedThread: () => viewed,
    listProjects: vi.fn().mockResolvedValue([]),
    listThreads: vi.fn().mockResolvedValue([]),
    searchThreads: vi.fn().mockResolvedValue([]),
    readThread: vi.fn().mockResolvedValue({
      summary: viewed,
      messages: [{ id: "m1", role: "assistant", text: "I verified the route.", createdAt: 5 }],
      pendingRequests: [],
      hasMoreHistory: true,
    }),
    launchThread: vi.fn(),
    sendMessage: vi.fn().mockResolvedValue({
      thread: viewed,
      admitted: true,
      requestedDelivery: "queue",
      admission: { status: "admitted", sequence: 1 },
    }),
    interruptThread: vi.fn(),
    answerRequest: vi.fn(),
    listModels: vi.fn().mockResolvedValue([]),
    switchModel: vi.fn(),
    openThread: vi.fn(),
    subscribeThreadEvents: vi.fn(),
  };
}

const input = { apiKey: "fixture-key", model: "models/gemini-flash", viewedThread: viewed };

function candidate(...parts: readonly object[]) {
  return Response.json({ candidates: [{ content: { role: "model", parts } }] });
}

it("replays signed Gemini parts and carries typed, environment-scoped tool results back to the model", async () => {
  const work = workspace();
  const touch = vi.fn();
  const read = vi.fn();
  const modelPart = {
    functionCall: { id: "f1", name: "read_thread", args: { includeFullLatest: true } },
    thoughtSignature: "opaque",
  };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(candidate(modelPart))
    .mockResolvedValueOnce(
      candidate(
        { text: "I verified the route.", thought: true },
        { text: "Mirror verified the audio route." },
      ),
    );

  expect(
    await new GeminiDelegator({ workspace: work, fetch }).delegate({
      ...input,
      request: "What did it say?",
      onThreadTouched: touch,
      onThreadRead: read,
    }),
  ).toEqual({ ok: true, spokenSummary: "Mirror verified the audio route." });

  expect(work.readThread).toHaveBeenCalledExactlyOnceWith({
    threadId: "mirror",
    environmentId: "mini",
    includeFullLatest: true,
  });
  expect(touch).toHaveBeenCalledWith({ threadId: "mirror", environmentId: "mini" });
  expect(read).toHaveBeenCalledWith(
    { threadId: "mirror", environmentId: "mini" },
    "I verified the route.",
  );
  const [url, options] = fetch.mock.calls[1] ?? [];
  expect(url).toBe(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-flash:generateContent",
  );
  expect(options?.headers).toMatchObject({ "x-goog-api-key": "fixture-key" });
  expect(JSON.parse(String(options?.body)).contents.slice(1)).toMatchObject([
    { role: "model", parts: [modelPart] },
    {
      role: "user",
      parts: [
        {
          functionResponse: {
            id: "f1",
            name: "read_thread",
            response: { result: { hasMoreHistory: true } },
          },
        },
      ],
    },
  ]);
});

it("does not retry an uncertain mutation and stops at the tool round budget", async () => {
  const work = workspace();
  vi.mocked(work.sendMessage).mockRejectedValue(new Error("secret socket stack"));
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
    candidate({
      functionCall: { name: "send_message", args: { text: "Check the route", delivery: "queue" } },
    }),
  );
  const result = await new GeminiDelegator({ workspace: work, fetch }).delegate({
    ...input,
    request: "Once the current work finishes, check the route.",
  });
  expect(result.ok).toBe(false);
  expect(result.spokenSummary).not.toContain("secret");
  expect(work.sendMessage).toHaveBeenCalledExactlyOnceWith({
    threadId: "mirror",
    environmentId: "mini",
    text: "Check the route",
    delivery: "queue",
  });
  expect(fetch).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS + 1);
});

it("honors cancellation before dispatching a tool and returns a safe summary on API failure", async () => {
  const work = workspace();
  const abort = new AbortController();
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementationOnce(async () => {
      abort.abort();
      return candidate({ functionCall: { name: "interrupt_thread" } });
    })
    .mockRejectedValue(new Error("fixture-key and private stack"));
  const delegator = new GeminiDelegator({ workspace: work, fetch });
  await expect(
    delegator.delegate({
      ...input,
      request: "Stop Mirror",
      signal: abort.signal,
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(work.interruptThread).not.toHaveBeenCalled();
  const result = await delegator.delegate({ ...input, request: "How is Mirror?" });
  expect(result.ok).toBe(false);
  expect(result.spokenSummary).not.toContain("fixture-key");
});

it("does not confirm a requested mutation from unsupported Gemini prose", async () => {
  const work = workspace();
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementation(async () => candidate({ text: "I stopped the Mirror thread." }));
  const result = await new GeminiDelegator({ workspace: work, fetch }).delegate({
    ...input,
    request: "Stop Mirror",
  });
  expect(work.interruptThread).not.toHaveBeenCalled();
  expect(result.ok).toBe(false);
  expect(result.spokenSummary).not.toContain("I stopped");
});

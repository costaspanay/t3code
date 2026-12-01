import { expect, it, vi } from "vite-plus/test";

import { QuietGate } from "./quietGate";

it("honors both speakers, then delivers answers, requests, and deduplicated updates in order", async () => {
  vi.useFakeTimers();
  try {
    const heard: string[] = [];
    const gate = new QuietGate((item) => heard.push(item.dedupKey));
    gate.noteUserSpeechStarted();
    gate.setAssistantSpeaking(true);
    gate.enqueue({ kind: "update", dedupKey: "done" });
    gate.enqueue({ kind: "request", dedupKey: "approval" });
    gate.enqueue({ kind: "answer", dedupKey: "answer" });
    gate.enqueue({ kind: "update", dedupKey: "done" });
    await vi.advanceTimersByTimeAsync(300);
    gate.noteUserSpeechFinished();
    await vi.advanceTimersByTimeAsync(400);
    expect(heard).toEqual([]);
    gate.setAssistantSpeaking(false);
    await vi.advanceTimersByTimeAsync(149);
    expect(heard).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(heard).toEqual(["answer"]);
    await vi.advanceTimersByTimeAsync(900);
    expect(heard).toEqual(["answer", "approval"]);
    await vi.advanceTimersByTimeAsync(900);
    expect(heard).toEqual(["answer", "approval", "done"]);
    gate.enqueue({ kind: "update", dedupKey: "done" });
    gate.dispose();
    await vi.runAllTimersAsync();
    expect(heard).toEqual(["answer", "approval", "done"]);
  } finally {
    vi.useRealTimers();
  }
});

it("retains work across a pause, drops withdrawn items, and caps a foreground hold", async () => {
  vi.useFakeTimers();
  try {
    const heard: string[] = [];
    const gate = new QuietGate((item) => heard.push(item.dedupKey), { foregroundHoldMs: 2_500 });
    gate.setPaused(true);
    gate.setForegroundActive(true);
    gate.enqueue({ kind: "update", dedupKey: "completion" });
    gate.enqueue({ kind: "answer", dedupKey: "withdrawn" });
    gate.remove("withdrawn");
    await vi.advanceTimersByTimeAsync(1_300);
    gate.setPaused(false);
    await vi.advanceTimersByTimeAsync(1_199);
    expect(heard).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(heard).toEqual(["completion"]);
    gate.dispose();
  } finally {
    vi.useRealTimers();
  }
});

import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { VoiceCallPhase } from "../core/types";

const audio = vi.hoisted(() => ({
  setMode: vi.fn(async (_mode: Record<string, unknown>) => {}),
  setActive: vi.fn(async (_active: boolean) => {}),
  setOwner: vi.fn((_owned: boolean) => {}),
}));

vi.mock("expo-audio", () => ({
  AudioModule: { setAudioSessionOwner: audio.setOwner },
  setAudioModeAsync: audio.setMode,
  setIsAudioActiveAsync: audio.setActive,
}));

async function load() {
  vi.resetModules();
  const session = await import("../../../lib/audioSession");
  const { holdCallAudioUntilStopped } = await import("./callAudioLease");
  return { ...session, holdCallAudioUntilStopped };
}

function fakeCall(initial: VoiceCallPhase) {
  let phase = initial;
  const listeners = new Set<() => void>();
  let finishStop: () => void = () => {};
  const stop = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finishStop = resolve;
      }),
  );
  return {
    call: {
      getPhase: () => phase,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      stop,
    },
    setPhase: (next: VoiceCallPhase) => {
      phase = next;
      for (const listener of listeners) listener();
    },
    finishStop: () => finishStop(),
    listenerCount: () => listeners.size,
  };
}

describe("Pocket Call audio session lease", () => {
  beforeEach(() => {
    audio.setMode.mockClear();
    audio.setActive.mockClear();
    audio.setOwner.mockClear();
  });

  it("keeps dictation teardown from touching the session under a call", async () => {
    const session = await load();
    const dictation = session.acquireAudioSession("recording");
    await session.activateAudioSession(dictation);
    audio.setMode.mockClear();
    audio.setActive.mockClear();

    const lease = await session.acquireCallAudioSession();
    expect(lease && session.isAudioSessionOwner(lease)).toBe(true);
    await session.releaseAudioSession(dictation);

    expect(audio.setMode).not.toHaveBeenCalled();
    expect(audio.setActive).not.toHaveBeenCalled();
    expect(audio.setOwner).not.toHaveBeenCalledWith(false);
  });

  it("refuses dictation and media while a call holds the session", async () => {
    const session = await load();
    const lease = await session.acquireCallAudioSession();
    audio.setMode.mockClear();

    const dictation = session.acquireAudioSession("recording");
    expect(session.isAudioSessionOwner(dictation)).toBe(false);
    await expect(session.activateAudioSession(dictation)).rejects.toThrow("Pocket Call");
    await session.releaseAudioSession(dictation);

    const pause = vi.fn();
    const media = session.createAudioPlaybackSession({ play: vi.fn(), pause });
    await media.play();
    expect(media.requested).toBe(false);
    expect(pause).toHaveBeenCalledWith(false);

    expect(audio.setMode).not.toHaveBeenCalled();
    expect(lease && session.isAudioSessionOwner(lease)).toBe(true);
  });

  it("releases the lease only after the call stops natively", async () => {
    const session = await load();
    const lease = await session.acquireCallAudioSession();
    if (!lease) throw new Error("expected a lease");
    const fake = fakeCall("connecting");
    session.holdCallAudioUntilStopped(lease, fake.call);

    fake.setPhase("connected");
    expect(fake.call.stop).not.toHaveBeenCalled();
    fake.setPhase("ended");
    fake.setPhase("ended");
    expect(fake.call.stop).toHaveBeenCalledOnce();
    expect(fake.listenerCount()).toBe(0);
    await Promise.resolve();
    expect(session.isAudioSessionOwner(lease)).toBe(true);

    const released = new Promise<void>((resolve) =>
      audio.setOwner.mockImplementationOnce((owned) => {
        if (!owned) resolve();
      }),
    );
    fake.finishStop();
    await released;
    expect(session.isAudioSessionOwner(lease)).toBe(false);
    expect(session.isAudioSessionOwner(session.acquireAudioSession("playback"))).toBe(true);
  });

  it("leaves a newer call's lease in place when an older call finishes stopping", async () => {
    const session = await load();
    const older = await session.acquireCallAudioSession();
    if (!older) throw new Error("expected a lease");
    const fake = fakeCall("ended");
    session.holdCallAudioUntilStopped(older, fake.call);
    const newer = await session.acquireCallAudioSession();

    fake.finishStop();
    await session.releaseAudioSession(older);

    expect(newer && session.isAudioSessionOwner(newer)).toBe(true);
    expect(audio.setOwner).not.toHaveBeenCalledWith(false);
  });
});

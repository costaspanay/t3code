import { releaseAudioSession, type AudioSessionToken } from "../../../lib/audioSession";
import type { VoiceCallPhase } from "../core/types";
import { pocketCallActive } from "./voiceCallStore";

interface StoppableCall {
  readonly getPhase: () => VoiceCallPhase;
  readonly subscribe: (listener: () => void) => () => void;
  /** With no live session this resolves once the previous call's native teardown finishes. */
  readonly stop: () => Promise<void>;
}

/** Keeps the app's audio session lease until the call has stopped natively, then releases it. */
export function holdCallAudioUntilStopped(lease: AudioSessionToken, call: StoppableCall): void {
  let held = true;
  let unsubscribe: (() => void) | undefined;
  const check = () => {
    if (!held || pocketCallActive(call.getPhase())) return;
    held = false;
    unsubscribe?.();
    void call
      .stop()
      .catch(() => {})
      .finally(() => void releaseAudioSession(lease).catch(() => {}));
  };
  unsubscribe = call.subscribe(check);
  check();
}

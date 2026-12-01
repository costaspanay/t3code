import { createContext, use, useSyncExternalStore } from "react";

import type { PocketCallSnapshot, VoiceCallStore } from "./voiceCallStore";

export interface VoiceCallContextValue {
  readonly store: VoiceCallStore;
  /** The T3LiveVoice native module is in this build (iOS only). */
  readonly isAvailable: boolean;
  /** A Gemini API key is saved in the Keychain. */
  readonly isConfigured: boolean;
  readonly expanded: boolean;
  readonly errorDismissed: boolean;
  readonly startCall: () => void;
  readonly stopCall: () => void;
  readonly toggleMute: () => void;
  readonly toggleSpeaker: () => void;
  readonly openSettings: () => void;
  readonly setExpanded: (expanded: boolean) => void;
  readonly dismissError: () => void;
}

// Kept apart from the provider so headers can read it without loading the call machinery.
export const VoiceCallContext = createContext<VoiceCallContextValue | null>(null);

/**
 * The call's state and actions. `snapshot` changes when anything but the audio levels changes;
 * read levels through `store.subscribeLevels`.
 */
export function useVoiceCall(): VoiceCallContextValue & { readonly snapshot: PocketCallSnapshot } {
  const context = use(VoiceCallContext);
  if (!context) throw new Error("useVoiceCall must be used inside <VoiceCallProvider>.");
  const snapshot = useSyncExternalStore(context.store.subscribe, context.store.getSnapshot);
  return { ...context, snapshot };
}

/** A one-tap Call action for headers; null where pocket calls can't run. */
export function usePocketCallTrigger(): { readonly onPress: () => void } | null {
  const context = use(VoiceCallContext);
  if (!context?.isAvailable) return null;
  return { onPress: context.startCall };
}

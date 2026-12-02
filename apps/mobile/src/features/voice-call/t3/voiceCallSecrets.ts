import { Atom, type AtomRegistry } from "effect/reactivity";
import { appAtomRegistry } from "../../../state/atom-registry";
import type { VoiceSettings } from "../core/types";

export type VoiceCallPreferences = Omit<VoiceSettings, "apiKey">;

export const VOICE_CALL_VOICES = ["Aoede", "Puck", "Charon", "Kore", "Fenrir"] as const;
export const VOICE_CALL_LIVE_MODELS = [
  "gemini-4-live",
  "gemini-3.8-live",
  "gemini-2.5-flash-native-audio-preview-12-2025",
] as const;

export const DEFAULT_VOICE_CALL_PREFERENCES: VoiceCallPreferences = Object.freeze({
  liveModel: VOICE_CALL_LIVE_MODELS[0],
  delegatorModel: "gemini-3.8-flash",
  voiceName: VOICE_CALL_VOICES[0],
  vadSensitivity: "default",
  silenceDurationMs: 650,
});

const API_KEY = "t3code.voice-call.gemini-api-key.v1";
const PREFERENCES_KEY = "t3code.voice-call.preferences.v1";

export const voiceCallSettingsAtom = Atom.make(DEFAULT_VOICE_CALL_PREFERENCES).pipe(
  Atom.keepAlive,
  Atom.withLabel("voice-call:preferences"),
);
export const voiceCallApiKeyConfiguredAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("voice-call:key-configured"),
);

let pending: Promise<void> = Promise.resolve();

function serialized<A>(operation: () => Promise<A>): Promise<A> {
  const result = pending.then(operation);
  pending = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function secureStorage() {
  const store = await import("expo-secure-store");
  if (!(await store.isAvailableAsync())) throw new Error("SecureStore is unavailable");
  const { whenProtectedDataAvailable } = await import("../../../lib/protectedData");
  await whenProtectedDataAvailable();
  const options = { keychainAccessible: store.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
  return {
    read: (key: string) => store.getItemAsync(key, options),
    write: (key: string, value: string) => store.setItemAsync(key, value, options),
    remove: (key: string) => store.deleteItemAsync(key, options),
  };
}

function normalizePreferences(value: Partial<VoiceCallPreferences>): VoiceCallPreferences {
  const defaults = DEFAULT_VOICE_CALL_PREFERENCES;
  const text = (candidate: unknown, fallback: string) =>
    typeof candidate === "string" && candidate.trim() ? candidate.trim() : fallback;
  const sensitivity = value.vadSensitivity;
  const silence = value.silenceDurationMs;
  return {
    liveModel: text(value.liveModel, defaults.liveModel),
    delegatorModel: text(value.delegatorModel, defaults.delegatorModel),
    voiceName: text(value.voiceName, defaults.voiceName),
    vadSensitivity: sensitivity === "low" || sensitivity === "high" ? sensitivity : "default",
    silenceDurationMs:
      typeof silence === "number" && Number.isFinite(silence) && silence > 0
        ? Math.min(5_000, Math.max(100, Math.round(silence)))
        : defaults.silenceDurationMs,
  };
}

function parsePreferences(raw: string | null): VoiceCallPreferences {
  if (raw === null) return DEFAULT_VOICE_CALL_PREFERENCES;
  try {
    const data = JSON.parse(raw) as
      | (Partial<VoiceCallPreferences> & { modelVersion?: number })
      | null;
    if (data?.modelVersion === undefined && data?.liveModel === "gemini-3.8-live") {
      return normalizePreferences({ ...data, liveModel: DEFAULT_VOICE_CALL_PREFERENCES.liveModel });
    }
    return normalizePreferences(data ?? {});
  } catch {
    return DEFAULT_VOICE_CALL_PREFERENCES;
  }
}

export function readGeminiCatalogKey(): Promise<string> {
  return serialized(async () => (await (await secureStorage()).read(API_KEY))?.trim() ?? "");
}

/** The API key stays outside reactive state and is returned only to the caller starting a call. */
export function loadVoiceCallSettings(
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
): Promise<VoiceSettings> {
  return serialized(async () => {
    const store = await secureStorage().catch(() => null);
    const [storedKey, storedPreferences] = await Promise.all([
      store?.read(API_KEY).catch(() => null),
      store?.read(PREFERENCES_KEY).catch(() => undefined),
    ]);
    const apiKey = storedKey?.trim() ?? "";
    const preferences =
      storedPreferences === undefined
        ? registry.get(voiceCallSettingsAtom)
        : parsePreferences(storedPreferences);
    registry.set(voiceCallSettingsAtom, preferences);
    registry.set(voiceCallApiKeyConfiguredAtom, apiKey.length > 0);
    return { ...preferences, apiKey };
  });
}

export function saveVoiceCallApiKey(
  value: string,
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
): Promise<void> {
  return serialized(async () => {
    const key = value.trim();
    if (!key) throw new Error("Enter a Gemini API key.");
    try {
      await (await secureStorage()).write(API_KEY, key);
    } catch {
      throw new Error("Could not save the Gemini API key.");
    }
    registry.set(voiceCallApiKeyConfiguredAtom, true);
  });
}

export function clearVoiceCallApiKey(
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
): Promise<void> {
  return serialized(async () => {
    try {
      await (await secureStorage()).remove(API_KEY);
    } catch {
      throw new Error("Could not clear the Gemini API key.");
    }
    const { clearPocketCallbacks } = await import("../native/nativeLiveVoiceClient");
    await clearPocketCallbacks();
    registry.set(voiceCallApiKeyConfiguredAtom, false);
  });
}

export function saveVoiceCallPreferences(
  patch: Partial<VoiceCallPreferences>,
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
): Promise<VoiceCallPreferences> {
  return serialized(async () => {
    let next: VoiceCallPreferences;
    try {
      const store = await secureStorage();
      next = normalizePreferences({
        ...parsePreferences(await store.read(PREFERENCES_KEY)),
        ...patch,
      });
      await store.write(PREFERENCES_KEY, JSON.stringify({ ...next, modelVersion: 2 }));
    } catch {
      throw new Error("Could not save voice call preferences.");
    }
    registry.set(voiceCallSettingsAtom, next);
    return next;
  });
}

import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import {
  clearVoiceCallApiKey,
  loadVoiceCallSettings,
  saveVoiceCallApiKey,
  saveVoiceCallPreferences,
  voiceCallApiKeyConfiguredAtom,
  voiceCallSettingsAtom,
} from "./voiceCallSecrets";

const mocks = vi.hoisted(() => ({
  available: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  remove: vi.fn(),
  clearCallbacks: vi.fn(async () => {}),
}));

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({ clearCallbacks: mocks.clearCallbacks }),
}));
vi.mock("expo-secure-store", () => ({
  isAvailableAsync: mocks.available,
  getItemAsync: mocks.read,
  setItemAsync: mocks.write,
  deleteItemAsync: mocks.remove,
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: "device-only",
}));
vi.mock("../../../lib/protectedData", () => ({ whenProtectedDataAvailable: async () => {} }));
vi.mock("../../../state/atom-registry", async () => {
  const { AtomRegistry } = await import("effect/reactivity");
  return { appAtomRegistry: AtomRegistry.make() };
});

function storage() {
  const entries = new Map<string, string>();
  mocks.available.mockResolvedValue(true);
  mocks.read.mockImplementation(async (key: string) => entries.get(key) ?? null);
  mocks.write.mockImplementation(async (key: string, value: string) => {
    entries.set(key, value);
  });
  mocks.remove.mockImplementation(async (key: string) => {
    entries.delete(key);
  });
  return entries;
}

it("serializes key and preference writes, and only exposes key presence to settings subscribers", async () => {
  const entries = storage();
  const registry = AtomRegistry.make();
  try {
    await Promise.all([
      saveVoiceCallApiKey(" test-only-key ", registry),
      saveVoiceCallPreferences({ voiceName: "Kore" }, registry),
      saveVoiceCallPreferences({ silenceDurationMs: 800 }, registry),
    ]);
    expect(registry.get(voiceCallApiKeyConfiguredAtom)).toBe(true);
    expect(registry.get(voiceCallSettingsAtom)).toMatchObject({
      voiceName: "Kore",
      silenceDurationMs: 800,
    });
    expect(registry.get(voiceCallSettingsAtom)).not.toHaveProperty("apiKey");
    expect([...entries.values()].filter((value) => value.includes("test-only-key"))).toEqual([
      "test-only-key",
    ]);
    await expect(loadVoiceCallSettings(registry)).resolves.toMatchObject({
      apiKey: "test-only-key",
      voiceName: "Kore",
      silenceDurationMs: 800,
    });
    await clearVoiceCallApiKey(registry);
    expect(mocks.clearCallbacks).toHaveBeenCalledOnce();
    expect(registry.get(voiceCallApiKeyConfiguredAtom)).toBe(false);
    await expect(loadVoiceCallSettings(registry)).resolves.toMatchObject({
      apiKey: "",
      voiceName: "Kore",
    });
  } finally {
    registry.dispose();
  }
});

it("falls back on unavailable Keychain reads and can recover without pretending a failed write worked", async () => {
  storage();
  const registry = AtomRegistry.make();
  try {
    mocks.available.mockResolvedValue(false);
    await expect(loadVoiceCallSettings(registry)).resolves.toMatchObject({
      apiKey: "",
      vadSensitivity: "default",
      silenceDurationMs: 650,
    });
    await expect(saveVoiceCallApiKey("test-only-key", registry)).rejects.toThrow();
    expect(registry.get(voiceCallApiKeyConfiguredAtom)).toBe(false);
    mocks.available.mockResolvedValue(true);
    await saveVoiceCallApiKey("test-only-key", registry);
    mocks.write.mockRejectedValueOnce(new Error("test-only-key"));
    await expect(saveVoiceCallApiKey("another-test-key", registry)).rejects.toThrow(
      "Could not save the Gemini API key",
    );
    await expect(loadVoiceCallSettings(registry)).resolves.toMatchObject({
      apiKey: "test-only-key",
    });
  } finally {
    registry.dispose();
  }
});

it("upgrades the saved legacy default once and preserves a later intentional switch back", async () => {
  const entries = storage();
  const registry = AtomRegistry.make();
  try {
    entries.set(
      "t3code.voice-call.preferences.v1",
      JSON.stringify({
        liveModel: "gemini-3.8-live",
        elevenModel: "eleven_realtime_v1_mini",
        voiceName: "Kore",
        delegatorModel: "my-delegator",
      }),
    );
    await expect(loadVoiceCallSettings(registry)).resolves.toMatchObject({
      liveModel: "gemini-4-live",
      elevenModel: "eleven_realtime_v1_max",
      voiceName: "Kore",
      delegatorModel: "my-delegator",
    });
    await saveVoiceCallPreferences(
      { liveModel: "gemini-3.8-live", elevenModel: "eleven_realtime_v1_mini" },
      registry,
    );
    await expect(loadVoiceCallSettings(registry)).resolves.toMatchObject({
      liveModel: "gemini-3.8-live",
      elevenModel: "eleven_realtime_v1_mini",
    });
  } finally {
    registry.dispose();
  }
});

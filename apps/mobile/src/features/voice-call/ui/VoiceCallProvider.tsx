import { useAtomValue } from "@effect/atom-react";
import { requestRecordingPermissionsAsync } from "expo-audio";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Linking } from "react-native";

import * as Dialog from "../../../components/ui/Dialog";
import { acquireCallAudioSession, releaseAudioSession } from "../../../lib/audioSession";
import { rootNavigationRef } from "../../../lib/rootNavigation";
import { openSettings as openSettingsPage } from "../../settings/settings-navigation";
import { VoiceCallController } from "../core/callController";
import {
  configurePocketCallback,
  createNativeLiveVoiceTransport,
  isNativeLiveVoiceAvailable,
} from "../native/nativeLiveVoiceClient";
import { createT3VoiceDelegatorWorkspace } from "../t3/t3Workspace";
import {
  loadVoiceCallSettings,
  prepareElevenAgent,
  voiceCallApiKeyConfiguredAtom,
  voiceCallElevenKeyConfiguredAtom,
  voiceCallSettingsAtom,
} from "../t3/voiceCallSecrets";
import { holdCallAudioUntilStopped } from "./callAudioLease";
import { PocketCallOverlay } from "./PocketCallOverlay";
import { VoiceCallContext, type VoiceCallContextValue } from "./voiceCallContext";
import {
  createVoiceCallStore,
  pocketCallActive,
  pocketCallOnSpeaker,
  type VoiceCallStore,
} from "./voiceCallStore";

let shared:
  | { readonly controller: VoiceCallController; readonly store: VoiceCallStore }
  | undefined;

// One call per app: the native module owns a single audio session.
function sharedVoiceCall() {
  if (!shared) {
    const controller = new VoiceCallController({
      transport: createNativeLiveVoiceTransport(),
      configureCallback: configurePocketCallback,
      prepareElevenAgent,
      workspace: createT3VoiceDelegatorWorkspace(),
    });
    shared = { controller, store: createVoiceCallStore(controller) };
  }
  return shared;
}

function openVoiceSettings() {
  openSettingsPage(rootNavigationRef, "SettingsVoice");
}

export function VoiceCallProvider(props: { readonly children: ReactNode }) {
  const gt = useGT();
  const { controller, store } = sharedVoiceCall();
  const isAvailable = isNativeLiveVoiceAvailable();
  const geminiConfigured = useAtomValue(voiceCallApiKeyConfiguredAtom);
  const elevenConfigured = useAtomValue(voiceCallElevenKeyConfiguredAtom);
  const eleven = useAtomValue(voiceCallSettingsAtom).voiceProvider === "elevenlabs";
  // ElevenLabs speaks; Gemini still runs delegated requests and reply summaries.
  const isConfigured = geminiConfigured && (!eleven || elevenConfigured);
  const [expanded, setExpanded] = useState(false);
  const [errorDismissed, setErrorDismissed] = useState(false);
  // Bumped by every start, stop and unmount so a start still awaiting can tell it was superseded.
  const startAttemptRef = useRef(0);
  const starting = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the Keychain once so Call buttons know whether a Gemini key is saved
  useEffect(() => {
    void loadVoiceCallSettings().catch(() => {});
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- abandons a start still awaiting the Keychain or permissions when the provider unmounts
  useEffect(
    () => () => {
      startAttemptRef.current += 1;
      starting.current = false;
    },
    [],
  );

  const openSettings = () => {
    setExpanded(false);
    openVoiceSettings();
  };

  const begin = async (attempt: number) => {
    const current = () => startAttemptRef.current === attempt;
    if (!isAvailable) {
      Dialog.alert(
        gt`Pocket calls unavailable`,
        gt`Pocket voice calls need the iOS app with Gemini Live support.`,
      );
      return;
    }
    const settings = await loadVoiceCallSettings();
    if (!current()) return;
    if (settings.voiceProvider === "elevenlabs" && !settings.elevenApiKey) {
      Dialog.alert(
        gt`Add your ElevenLabs API key`,
        gt`ElevenLabs pocket calls use your own ElevenLabs key. Save it in Settings > Voice.`,
        [
          { text: gt`Not now`, style: "cancel" },
          { text: gt`Open Voice settings`, onPress: openSettings },
        ],
      );
      return;
    }
    if (!settings.apiKey) {
      Dialog.alert(
        gt`Add your Gemini API key`,
        gt`Pocket calls talk to Gemini Live with your own API key. Save it in Settings > Voice.`,
        [
          { text: gt`Not now`, style: "cancel" },
          { text: gt`Open Voice settings`, onPress: openSettings },
        ],
      );
      return;
    }
    const permission = await requestRecordingPermissionsAsync().catch(() => null);
    if (!current()) return;
    if (!permission?.granted) {
      Dialog.alert(
        gt`Microphone access needed`,
        gt`Allow microphone access for T3 Code to talk to your agents.`,
        [
          { text: gt`Not now`, style: "cancel" },
          { text: gt`Open Settings`, onPress: () => void Linking.openSettings() },
        ],
      );
      return;
    }
    const lease = await acquireCallAudioSession();
    if (!lease) return;
    if (!current()) {
      void releaseAudioSession(lease).catch(() => {});
      return;
    }
    // Failures come back as an ended snapshot with an error, which the overlay shows.
    setErrorDismissed(false);
    setExpanded(true);
    void controller.start(settings);
    holdCallAudioUntilStopped(lease, {
      getPhase: () => store.getSnapshot().phase,
      subscribe: store.subscribe,
      stop: () => controller.stop(),
    });
  };

  const startCall = () => {
    if (pocketCallActive(store.getSnapshot().phase)) {
      setExpanded(true);
      return;
    }
    if (starting.current) return;
    const attempt = ++startAttemptRef.current;
    starting.current = true;
    void begin(attempt)
      .catch(() => {
        if (startAttemptRef.current === attempt)
          Dialog.alert(gt`Couldn’t start the call`, gt`Something went wrong. Try again.`);
      })
      .finally(() => {
        if (startAttemptRef.current === attempt) starting.current = false;
      });
  };

  const value: VoiceCallContextValue = {
    store,
    isAvailable,
    isConfigured,
    expanded,
    errorDismissed,
    startCall,
    stopCall: () => {
      startAttemptRef.current += 1;
      starting.current = false;
      setExpanded(false);
      void controller.stop();
    },
    toggleMute: () => controller.setMuted(!store.getSnapshot().muted),
    toggleSpeaker: () => controller.setSpeaker(!pocketCallOnSpeaker(store.getSnapshot())),
    openSettings,
    setExpanded,
    dismissError: () => {
      setExpanded(false);
      setErrorDismissed(true);
    },
  };

  return (
    <VoiceCallContext value={value}>
      {props.children}
      <PocketCallOverlay />
    </VoiceCallContext>
  );
}

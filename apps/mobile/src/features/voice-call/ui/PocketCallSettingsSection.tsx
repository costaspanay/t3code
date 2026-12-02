import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Platform, Pressable, View } from "react-native";

import { Button } from "../../../components/ui/Button";
import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { SymbolView } from "../../../components/ui/AppSymbol";
import * as Dialog from "../../../components/ui/Dialog";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { cn } from "../../../lib/cn";
import { SettingsSection } from "../../settings/components/SettingsSection";
import type { VadSensitivity } from "../core/types";
import {
  VOICE_CALL_VOICES,
  clearVoiceCallApiKey,
  saveVoiceCallApiKey,
  saveVoiceCallPreferences,
  voiceCallSettingsAtom,
  type VoiceCallPreferences,
} from "../t3/voiceCallSecrets";
import { pocketAudioDiagnostics } from "../native/nativeLiveVoiceClient";
import { useVoiceCall } from "./voiceCallContext";
import { pocketCallActive } from "./voiceCallStore";

import { GeminiModelMenus, GeminiVoiceLibrary } from "./GeminiCatalogSettings";

function Chip(props: {
  readonly label: string;
  readonly selected: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={props.label}
      accessibilityState={{ checked: props.selected }}
      onPress={props.onPress}
      className={cn(
        "rounded-full border px-3.5 py-1.5 active:opacity-70",
        props.selected ? "border-primary bg-primary" : "border-border bg-subtle",
      )}
    >
      <Text
        className={cn(
          "text-sm font-t3-medium",
          props.selected ? "text-primary-foreground" : "text-foreground",
        )}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

function RowBlock(props: { readonly separated?: boolean; readonly children: ReactNode }) {
  return (
    <View className={cn("gap-2.5 px-4 py-3", props.separated && "border-t border-border-subtle")}>
      {props.children}
    </View>
  );
}

export function PocketCallSettingsSection() {
  const gt = useGT();
  const call = useVoiceCall();
  const preferences = useAtomValue(voiceCallSettingsAtom);
  const [editingKey, setEditingKey] = useState(false);
  const [keyDraft, setKeyDraft] = useState("");
  const [savingKey, setSavingKey] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [keyRevision, setKeyRevision] = useState(0);
  const inCall = pocketCallActive(call.snapshot.phase);

  // A collapsed editor must not keep a typed key in memory.
  const toggleKeyEditor = () => {
    setKeyDraft("");
    setEditingKey(!editingKey);
  };

  const save = (patch: Partial<VoiceCallPreferences>) => {
    void saveVoiceCallPreferences(patch).catch(() =>
      Dialog.alert(gt`Couldn’t save voice call settings`, gt`Your change wasn’t saved. Try again.`),
    );
  };

  const saveKey = () => {
    if (!keyDraft.trim() || savingKey) return;
    setSavingKey(true);
    saveVoiceCallApiKey(keyDraft)
      .then(() => {
        setKeyRevision((n) => n + 1);
        setKeyDraft("");
        setEditingKey(false);
      })
      .catch(() =>
        Dialog.alert(
          gt`Couldn’t save the API key`,
          gt`The Gemini API key wasn’t saved to the Keychain. Try again.`,
        ),
      )
      .finally(() => setSavingKey(false));
  };

  const removeKey = () => {
    Dialog.confirm({
      title: gt`Remove the Gemini API key?`,
      message: gt`Pocket calls stop working until you add a key again.`,
      confirmText: gt`Remove`,
      destructive: true,
      onConfirm: () => {
        void clearVoiceCallApiKey()
          .then(() => {
            setKeyDraft("");
            setEditingKey(false);
          })
          .catch(() =>
            Dialog.alert(
              gt`Couldn’t remove the API key`,
              gt`The Gemini API key is still saved. Try again.`,
            ),
          );
      },
    });
  };

  const sensitivities: readonly { value: VadSensitivity; label: string }[] = [
    { value: "low", label: gt({ context: "voice detection sensitivity" })`Low` },
    { value: "default", label: gt({ context: "voice detection sensitivity" })`Default` },
    { value: "high", label: gt({ context: "voice detection sensitivity" })`High` },
  ];
  const sensitivityHint =
    preferences.vadSensitivity === "low"
      ? gt`Best for noisy walks. Gemini needs clearer speech to respond.`
      : preferences.vadSensitivity === "high"
        ? gt`Best for a quiet room. Picks up softer speech.`
        : gt`Balanced for most places.`;

  // The native call module ships on iOS only.
  if (Platform.OS !== "ios") return null;
  return (
    <SettingsSection
      title={gt`Pocket Voice Calls (Gemini Live)`}
      footer={
        call.isAvailable
          ? gt`Talk to your T3 agents hands-free. Audio goes to Google Gemini with your own key.`
          : gt`Pocket calls need the iOS app build with Gemini Live support.`
      }
    >
      <Pressable
        accessibilityRole="button"
        accessibilityHint={gt`Edits the Gemini API key`}
        accessibilityState={{ expanded: editingKey }}
        onPress={toggleKeyEditor}
        className="active:opacity-70"
      >
        <ListRowLayout
          icon={{ ios: "key.fill", android: "lock" }}
          label={gt`Gemini API key`}
          description={call.isConfigured ? gt`Configured (saved in Keychain)` : gt`Not set`}
          accessory={
            <SymbolView
              name={editingKey ? "chevron.up" : "chevron.down"}
              size={14}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
          }
        />
      </Pressable>
      {editingKey ? (
        <RowBlock>
          <AppTextInput
            accessibilityLabel={gt`Gemini API key`}
            placeholder={
              call.isConfigured
                ? gt`Saved key · enter a new one to replace`
                : gt`Paste your Gemini API key`
            }
            value={keyDraft}
            onChangeText={setKeyDraft}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            importantForAutofill="no"
            maxLength={512}
            editable={!savingKey}
            returnKeyType="done"
            onSubmitEditing={saveKey}
          />
          <View className="flex-row gap-2">
            <Button
              label={gt`Save Key`}
              tone="primary"
              size="compact"
              loading={savingKey}
              disabled={!keyDraft.trim()}
              onPress={saveKey}
            />
            {call.isConfigured ? (
              <Button label={gt`Remove`} tone="danger" size="compact" onPress={removeKey} />
            ) : null}
          </View>
        </RowBlock>
      ) : null}

      <RowBlock separated>
        <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
          {gt({ context: "the Gemini voice that speaks" })`Voice`}
        </Text>
        <View className="flex-row flex-wrap gap-2">
          {VOICE_CALL_VOICES.map((voice) => (
            <Chip
              key={voice}
              label={voice}
              selected={preferences.voiceName === voice}
              onPress={() => save({ voiceName: voice })}
            />
          ))}
        </View>
        {preferences.liveModel.replace(/^models\//u, "").startsWith("gemini-4-live") && (
          <GeminiVoiceLibrary
            key={keyRevision}
            configured={call.isConfigured}
            voice={preferences.voiceName}
            save={(voiceName) => save({ voiceName })}
          />
        )}
      </RowBlock>

      <RowBlock separated>
        <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
          {gt`Voice detection sensitivity`}
        </Text>
        <View className="flex-row flex-wrap gap-2">
          {sensitivities.map((option) => (
            <Chip
              key={option.value}
              label={option.label}
              selected={preferences.vadSensitivity === option.value}
              onPress={() => save({ vadSensitivity: option.value })}
            />
          ))}
        </View>
        <Text textRole="footnote" className="text-foreground-muted">
          {sensitivityHint}
        </Text>
      </RowBlock>

      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: advanced }}
        onPress={() => setAdvanced((open) => !open)}
        className="border-t border-border-subtle active:opacity-70"
      >
        <ListRowLayout
          icon="slider.horizontal.3"
          label={gt({ context: "AI models used for voice calls" })`Models`}
          description={gt`${{ live: preferences.liveModel }} · ${{ delegator: preferences.delegatorModel }}`}
          accessory={
            <SymbolView
              name={advanced ? "chevron.up" : "chevron.down"}
              size={14}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
          }
        />
      </Pressable>
      {advanced ? (
        <RowBlock>
          <GeminiModelMenus
            key={keyRevision}
            configured={call.isConfigured}
            preferences={preferences}
            save={save}
          />
        </RowBlock>
      ) : null}

      <RowBlock separated>
        <Button
          label={inCall ? gt`Show Pocket Call` : gt`Start Pocket Call`}
          icon={{ ios: "waveform", android: "chat" }}
          tone="primary"
          fullWidth
          disabled={!call.isAvailable || !call.isConfigured}
          onPress={call.startCall}
        />
        <Button
          label={gt`Diagnostics`}
          icon="stethoscope"
          fullWidth
          onPress={() => Dialog.alert(gt`Diagnostics`, pocketAudioDiagnostics())}
        />
      </RowBlock>
    </SettingsSection>
  );
}

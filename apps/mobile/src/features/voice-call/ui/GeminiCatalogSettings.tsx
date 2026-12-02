import { useGT } from "gt-react-native";
import { useCallback, useMemo, useState } from "react";
import { Linking, Pressable, View } from "react-native";
import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { useEnvironmentQuery } from "../../../state/query";
import { Menu } from "../../../components/ui/Menu";
import {
  listGeminiModels,
  listGeminiVoices,
  type CatalogChoice,
  type VoiceKind,
} from "../core/geminiCatalog";
import {
  readGeminiCatalogKey,
  VOICE_CALL_LIVE_MODELS,
  VOICE_CALL_VOICES,
  type VoiceCallPreferences,
} from "../t3/voiceCallSecrets";

class CatalogUnavailable extends Schema.TaggedError<CatalogUnavailable>()(
  "CatalogUnavailable",
  {},
) {}

function useCatalogPage<T>(
  load: (key: string, signal: AbortSignal) => Promise<T>,
  configured: boolean,
  delay = 0,
) {
  const atom = useMemo(
    () =>
      Atom.make(
        Effect.sleep(delay).pipe(
          Effect.andThen(
            Effect.tryPromise({
              try: (signal) => readGeminiCatalogKey().then((key) => load(key, signal)),
              catch: () => new CatalogUnavailable(),
            }),
          ),
          Effect.timeout("15 seconds"),
        ),
      ),
    [load, delay],
  );
  const result = useEnvironmentQuery(configured ? atom : null);
  return {
    data: result.data,
    failed: result.error !== null,
    loading: result.isPending,
    retry: result.refresh,
  };
}

function asChoices(ids: readonly string[]) {
  return ids.map((id) => ({ id, label: id }));
}

function ModelMenu(props: {
  label: string;
  value: string;
  choices: readonly CatalogChoice[];
  save: (id: string) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <View className="gap-2">
      <Text textRole="footnote" className="text-foreground-muted">
        {props.label}
      </Text>
      <Menu
        title={props.label}
        actions={[
          ...props.choices.map((c) => ({
            id: c.id,
            title: c.label,
            subtitle: c.id,
            state: c.id === props.value ? ("on" as const) : ("off" as const),
          })),
          { id: "custom", title: gt`Enter model ID` },
        ]}
        onPressAction={({ nativeEvent }) => {
          if (nativeEvent.event === "custom") setDraft(props.value);
          else {
            setDraft(null);
            props.save(nativeEvent.event);
          }
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={props.label}
          className="min-h-11 justify-center"
        >
          <Text className="text-primary-text">{props.value} ▾</Text>
        </Pressable>
      </Menu>
      {draft !== null && (
        <View className="gap-2">
          <AppTextInput
            accessibilityLabel={gt`Model ID`}
            value={draft}
            onChangeText={setDraft}
            autoCapitalize="none"
            autoCorrect={false}
          />
          <Button
            size="compact"
            label={gt`Save`}
            disabled={!draft.trim()}
            onPress={() => {
              props.save(draft.trim());
              setDraft(null);
            }}
          />
        </View>
      )}
    </View>
  );
}

export function GeminiModelMenus(props: {
  configured: boolean;
  preferences: VoiceCallPreferences;
  save: (patch: Partial<VoiceCallPreferences>) => void;
}) {
  const gt = useGT();
  const page = useCatalogPage(listGeminiModels, props.configured);
  return (
    <View className="gap-2">
      <ModelMenu
        label={gt`Live model`}
        value={props.preferences.liveModel}
        choices={page.data?.live ?? asChoices(VOICE_CALL_LIVE_MODELS)}
        save={(liveModel) => {
          const legacy = !liveModel.replace(/^models\//u, "").startsWith("gemini-4-live");
          const resetVoice =
            legacy &&
            !(VOICE_CALL_VOICES as readonly string[]).includes(props.preferences.voiceName);
          props.save(resetVoice ? { liveModel, voiceName: "Aoede" } : { liveModel });
        }}
      />
      <ModelMenu
        label={gt`Delegator model`}
        value={props.preferences.delegatorModel}
        choices={
          page.data?.regular ??
          asChoices(["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.5-flash-lite"])
        }
        save={(delegatorModel) => props.save({ delegatorModel })}
      />
      {page.failed && (
        <Text textRole="footnote">{gt`Couldn’t load the project’s models. Showing suggested models.`}</Text>
      )}
      {props.configured && (
        <Button
          size="compact"
          label={gt`Refresh models`}
          loading={page.loading}
          onPress={page.retry}
        />
      )}
    </View>
  );
}

export function GeminiVoiceLibrary(props: {
  configured: boolean;
  voice: string;
  save: (voice: string) => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const [kind, setKind] = useState<VoiceKind>("prebuilt");
  const [query, setQuery] = useState("");
  const [tokens, setTokens] = useState<string[]>([]);
  const [custom, setCustom] = useState("");
  const [linkFailed, setLinkFailed] = useState(false);
  const pageToken = tokens.at(-1);
  const load = useCallback(
    (key: string, signal: AbortSignal) =>
      listGeminiVoices(
        key,
        { type: kind, search: query, ...(pageToken ? { pageToken } : {}) },
        signal,
      ),
    [kind, query, pageToken],
  );
  const page = useCatalogPage(load, expanded && props.configured, 250);
  const choose = (voice: string) => {
    props.save(voice);
    setCustom("");
    setExpanded(false);
  };
  const name = props.voice.startsWith("voicekey_") ? gt`Private voice key` : props.voice;
  return (
    <View className="gap-2">
      <Button
        size="compact"
        label={gt`Voice library · ${{ voice: name }}`}
        onPress={() => setExpanded(!expanded)}
      />
      {expanded && (
        <>
          <View className="flex-row flex-wrap gap-2">
            {(["prebuilt", "replicated"] as const).map((type) => (
              <Button
                key={type}
                size="compact"
                tone={kind === type ? "primary" : "secondary"}
                label={type === "prebuilt" ? gt`Preset voices` : gt`My voices`}
                onPress={() => {
                  setKind(type);
                  setQuery("");
                  setTokens([]);
                }}
              />
            ))}
          </View>
          <AppTextInput
            placeholder={gt`Search by voice name or description`}
            accessibilityLabel={gt`Search voices`}
            value={query}
            maxLength={400}
            onChangeText={(q) => {
              setQuery(q);
              setTokens([]);
            }}
          />
          {page.loading && <Text textRole="footnote">{gt`Loading voices…`}</Text>}
          {!props.configured && (
            <Text textRole="footnote">{gt`Save a Gemini API key to browse voices.`}</Text>
          )}
          {page.failed && (
            <Button
              size="compact"
              label={gt`Couldn’t load voices. Try again`}
              onPress={page.retry}
            />
          )}
          {page.data?.choices.length === 0 && (
            <Text textRole="footnote">{gt`No matching voices`}</Text>
          )}
          {page.data?.choices.map((voice) => (
            <Pressable
              key={voice.id}
              accessibilityRole="radio"
              accessibilityState={{ checked: voice.id === props.voice }}
              className="min-h-11 justify-center"
              onPress={() => choose(voice.id)}
            >
              <Text>{voice.label}</Text>
              {voice.description && (
                <Text numberOfLines={2} textRole="footnote" className="text-foreground-muted">
                  {voice.description}
                </Text>
              )}
            </Pressable>
          ))}
          <View className="flex-row gap-2">
            {tokens.length > 0 && (
              <Button
                size="compact"
                label={gt`Previous page`}
                onPress={() => setTokens((ts) => ts.slice(0, -1))}
              />
            )}
            {page.data?.next && (
              <Button
                size="compact"
                label={gt`Next page`}
                onPress={() => {
                  const next = page.data?.next;
                  if (next && !tokens.includes(next)) setTokens([...tokens, next]);
                }}
              />
            )}
          </View>
          {kind === "replicated" && (
            <>
              <Text textRole="footnote">{gt`Gemini 4 Live requires a Tier 3 project for replicated voices. Record your voice and consent in Google AI Studio.`}</Text>
              <Button
                size="compact"
                label={gt`Create or audition a voice in AI Studio`}
                onPress={() => {
                  void Linking.openURL("https://aistudio.google.com/generate-speech").catch(() =>
                    setLinkFailed(true),
                  );
                }}
              />
              {linkFailed && <Text selectable>https://aistudio.google.com/generate-speech</Text>}
              <AppTextInput
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                accessibilityLabel={gt`Replicated voice ID or key`}
                placeholder={gt`Replicated voice ID or key`}
                value={custom}
                onChangeText={setCustom}
              />
              <Button
                size="compact"
                label={gt`Use this voice`}
                disabled={!/^voice(?:key)?_\S+$/u.test(custom.trim())}
                onPress={() => choose(custom.trim())}
              />
              {props.configured && (
                <Button size="compact" label={gt`Refresh voices`} onPress={page.retry} />
              )}
            </>
          )}
        </>
      )}
    </View>
  );
}

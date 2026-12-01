import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  useWindowDimensions,
  View,
  type ScrollViewInstance,
} from "react-native";
import Animated, {
  FadeIn,
  FadeOut,
  ReduceMotion,
  SlideInDown,
  SlideOutDown,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { FullWindowOverlay } from "react-native-screens";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { SymbolView, type AppSymbolName } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { cn } from "../../../lib/cn";
import { useVoiceCall } from "./voiceCallContext";
import {
  formatCallDuration,
  pocketCallActive,
  pocketCallOnSpeaker,
  pocketCallRouteKind,
  pocketCallStatus,
  pocketCallVisible,
  type PocketCallRouteKind,
  type PocketCallSnapshot,
  type PocketCallStatus,
  type VoiceCallStore,
} from "./voiceCallStore";

// The dictation pill sits at the same right edge; the call pill stacks above it.
const PILL_HEIGHT = 40;
const DICTATION_PILL_CLEARANCE = 36 + 12;
const IOS_BOTTOM_CHROME_CLEARANCE = 64;
const ENTERING = FadeIn.duration(180).reduceMotion(ReduceMotion.System);
const EXITING = FadeOut.duration(140).reduceMotion(ReduceMotion.System);
const SHEET_ENTERING = SlideInDown.duration(260).reduceMotion(ReduceMotion.System);
const SHEET_EXITING = SlideOutDown.duration(200).reduceMotion(ReduceMotion.System);

const ROUTE_ICONS: Record<PocketCallRouteKind, AppSymbolName> = {
  airpods: { ios: "airpods", android: "smartphone" },
  bluetooth: "headphones",
  headphones: "headphones",
  speaker: { ios: "speaker.wave.2.fill", android: "smartphone" },
  phone: "iphone",
};
const IS_PAD = Platform.OS === "ios" && Platform.isPad;
const MUTED_ICON: AppSymbolName = { ios: "mic.slash.fill", android: "close" };
const END_ICON: AppSymbolName = { ios: "phone.down.fill", android: "close" };

export function PocketCallOverlay() {
  const call = useVoiceCall();
  if (!pocketCallVisible(call.snapshot, call.errorDismissed)) return null;
  const content = (
    <View pointerEvents="box-none" className="absolute inset-0">
      {call.expanded ? <PocketCallSheet /> : <PocketCallPill />}
    </View>
  );
  // A modal container would hide the rest of the app from VoiceOver while only the pill shows.
  return Platform.OS === "ios" ? (
    <FullWindowOverlay unstable_accessibilityContainerViewIsModal={call.expanded}>
      {content}
    </FullWindowOverlay>
  ) : (
    content
  );
}

function useStatusLabel(status: PocketCallStatus): string {
  const gt = useGT();
  switch (status) {
    case "connecting":
      return gt("Connecting…");
    case "reconnecting":
      return gt("Reconnecting…");
    case "thinking":
      return gt("Thinking…");
    case "speaking":
      return gt("Speaking", { $context: "the voice assistant is talking" });
    case "muted":
      return gt("Muted");
    case "listening":
      return gt("Listening");
    case "ended":
      return gt("Call ended");
  }
}

function useRouteLabel(snapshot: PocketCallSnapshot): string {
  const gt = useGT();
  const kind = pocketCallRouteKind(snapshot.route);
  if (kind === "speaker") return gt("Speaker", { $context: "audio output" });
  if (kind === "phone") return IS_PAD ? gt("iPad") : gt("iPhone");
  return snapshot.route?.route ?? gt("Bluetooth");
}

/** Time since the call connected, ticking once a second while the call is live. */
function useCallDuration(snapshot: PocketCallSnapshot): string | null {
  const connectedAt = pocketCallActive(snapshot.phase) ? snapshot.connectedAt : null;
  const [now, setNow] = useState(Date.now);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a one-second timer keeps the call clock current while a call is connected
  useEffect(() => {
    if (connectedAt === null) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [connectedAt]);
  return connectedAt === null ? null : formatCallDuration(now - connectedAt);
}

function useCallLevel(store: VoiceCallStore): SharedValue<number> {
  const level = useSharedValue(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- feeds native audio levels into the pulse animation without re-rendering
  useEffect(
    () =>
      store.subscribeLevels((next) => {
        level.set(withTiming(next, { duration: 120, reduceMotion: ReduceMotion.System }));
      }),
    [store, level],
  );
  return level;
}

function LevelBar(props: { readonly level: SharedValue<number>; readonly weight: number }) {
  const { level, weight } = props;
  const style = useAnimatedStyle(() => ({
    transform: [{ scaleY: 0.25 + Math.min(1, level.get() * weight) * 0.75 }],
  }));
  return <Animated.View className="h-4 w-[3px] rounded-full bg-primary" style={style} />;
}

function CallActivity(props: {
  readonly status: PocketCallStatus;
  readonly store: VoiceCallStore;
}) {
  const level = useCallLevel(props.store);
  if (props.status === "connecting" || props.status === "reconnecting") {
    return <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />;
  }
  if (props.status === "thinking") {
    return <AppActivityIndicator size="small" colorClassName="accent-primary-text" />;
  }
  if (props.status === "ended") {
    return (
      <SymbolView
        name="exclamationmark.triangle"
        size={15}
        tintColorClassName="accent-danger-foreground"
        type="monochrome"
      />
    );
  }
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className={cn("flex-row items-center gap-[2px]", props.status === "muted" && "opacity-40")}
    >
      <LevelBar level={level} weight={1.6} />
      <LevelBar level={level} weight={2.6} />
      <LevelBar level={level} weight={1.2} />
    </View>
  );
}

function RoundButton(props: {
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly onPress: () => void;
  readonly tone?: "default" | "danger" | "active";
  readonly size?: number;
}) {
  const size = props.size ?? 30;
  const tone = props.tone ?? "default";
  return (
    <Pressable
      accessibilityLabel={props.label}
      accessibilityRole="button"
      accessibilityState={tone === "active" ? { selected: true } : undefined}
      hitSlop={6}
      onPress={props.onPress}
      className={cn(
        "items-center justify-center rounded-full active:opacity-70",
        tone === "danger"
          ? "bg-danger-foreground"
          : tone === "active"
            ? "bg-foreground"
            : "bg-subtle-strong",
      )}
      style={{ width: size, height: size }}
    >
      <SymbolView
        name={props.icon}
        size={Math.round(size * 0.42)}
        weight="semibold"
        type="monochrome"
        tintColorClassName={
          tone === "danger" || tone === "active" ? "accent-screen" : "accent-foreground"
        }
      />
    </Pressable>
  );
}

function PocketCallPill() {
  const gt = useGT();
  const call = useVoiceCall();
  const { snapshot } = call;
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const status = pocketCallStatus(snapshot);
  const statusLabel = useStatusLabel(status);
  const duration = useCallDuration(snapshot);
  const ended = status === "ended";
  const bottom =
    Math.max(insets.bottom, 12) + IOS_BOTTOM_CHROME_CLEARANCE + DICTATION_PILL_CLEARANCE;

  return (
    <Animated.View
      entering={ENTERING}
      exiting={EXITING}
      className="absolute flex-row items-center gap-2 rounded-l-full border border-r-0 border-border bg-card pl-1.5 pr-2 shadow-md shadow-black/10"
      style={{
        bottom,
        right: insets.right,
        height: PILL_HEIGHT,
        maxWidth: width - insets.left - insets.right - 32,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          ended
            ? (snapshot.error ?? statusLabel)
            : gt("Pocket call, {status}", { status: statusLabel })
        }
        accessibilityHint={gt("Shows call controls and live captions")}
        className="min-w-0 shrink flex-row items-center gap-2 self-stretch pl-1.5 active:opacity-70"
        onPress={() => call.setExpanded(true)}
      >
        <CallActivity status={status} store={call.store} />
        <Text
          numberOfLines={1}
          className={cn(
            "shrink text-xs font-t3-medium",
            ended ? "text-danger-foreground" : "text-foreground",
          )}
        >
          {ended ? (snapshot.error ?? statusLabel) : statusLabel}
        </Text>
        {duration ? (
          <Text className="text-xs tabular-nums text-foreground-muted">{duration}</Text>
        ) : null}
        {ended ? null : (
          <SymbolView
            name={ROUTE_ICONS[pocketCallRouteKind(snapshot.route)]}
            size={14}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
        )}
      </Pressable>
      {ended ? (
        <RoundButton icon="xmark" label={gt("Dismiss")} onPress={call.dismissError} />
      ) : (
        <>
          <RoundButton
            icon={snapshot.muted ? MUTED_ICON : "mic"}
            label={snapshot.muted ? gt("Unmute") : gt("Mute")}
            tone={snapshot.muted ? "active" : "default"}
            onPress={call.toggleMute}
          />
          <RoundButton
            icon={END_ICON}
            label={gt("End call")}
            tone="danger"
            onPress={call.stopCall}
          />
        </>
      )}
    </Animated.View>
  );
}

function PocketCallSheet() {
  const gt = useGT();
  const call = useVoiceCall();
  const { snapshot } = call;
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const status = pocketCallStatus(snapshot);
  const statusLabel = useStatusLabel(status);
  const routeLabel = useRouteLabel(snapshot);
  const duration = useCallDuration(snapshot);
  const ended = status === "ended";
  const scroll = useRef<ScrollViewInstance>(null);
  const routeKind = pocketCallRouteKind(snapshot.route);
  const headset =
    routeKind === "airpods" || routeKind === "bluetooth" || routeKind === "headphones";
  const onSpeaker = pocketCallOnSpeaker(snapshot);
  const headerLabel = ended
    ? statusLabel
    : snapshot.phase === "connected"
      ? gt("Live · {route}", { route: routeLabel })
      : gt("{status} · {route}", { status: statusLabel, route: routeLabel });
  const minimize = () => call.setExpanded(false);

  return (
    <>
      <Animated.View entering={ENTERING} exiting={EXITING} className="absolute inset-0">
        <Pressable
          accessibilityLabel={gt("Minimize call")}
          accessibilityRole="button"
          className="flex-1 bg-backdrop"
          onPress={minimize}
        />
      </Animated.View>
      <Animated.View
        entering={SHEET_ENTERING}
        exiting={SHEET_EXITING}
        className="absolute bottom-0 left-0 right-0 rounded-t-3xl border-continuous bg-sheet-solid shadow-lg shadow-black/20"
        style={{
          height: Math.min(height * 0.72, 640),
          paddingBottom: Math.max(insets.bottom, 16),
          paddingLeft: insets.left,
          paddingRight: insets.right,
        }}
      >
        <Pressable
          accessibilityLabel={gt("Minimize call")}
          accessibilityRole="button"
          className="items-center pb-1 pt-2.5 active:opacity-70"
          onPress={minimize}
        >
          <View className="h-1.5 w-10 rounded-full bg-subtle-strong" />
        </Pressable>

        <View className="flex-row items-center gap-3 px-5 pb-3 pt-1">
          <View className="min-w-0 flex-1 flex-row items-center gap-2 self-start rounded-full bg-subtle px-3 py-1.5">
            <CallActivity status={status} store={call.store} />
            <Text
              numberOfLines={1}
              className={cn(
                "shrink text-sm font-t3-medium",
                ended ? "text-danger-foreground" : "text-foreground",
              )}
            >
              {headerLabel}
            </Text>
          </View>
          {duration ? (
            <Text className="text-sm tabular-nums text-foreground-muted">{duration}</Text>
          ) : null}
          <RoundButton
            icon="chevron.down"
            label={gt("Minimize call")}
            onPress={minimize}
            size={34}
          />
        </View>

        {snapshot.activeDelegations.length > 0 ? (
          <View className="mx-5 mb-3 gap-2 rounded-2xl bg-subtle px-4 py-3">
            {snapshot.activeDelegations.map((delegation) => (
              <View key={delegation.callId} className="flex-row items-center gap-3">
                <AppActivityIndicator size="small" colorClassName="accent-primary-text" />
                <Text numberOfLines={2} className="min-w-0 flex-1 text-sm text-foreground">
                  {delegation.request}
                </Text>
              </View>
            ))}
          </View>
        ) : null}

        {snapshot.error ? (
          <View className="mx-5 mb-3 flex-row items-center gap-3 rounded-2xl border border-danger-border bg-danger px-4 py-3">
            <SymbolView
              name="exclamationmark.triangle"
              size={16}
              tintColorClassName="accent-danger-foreground"
              type="monochrome"
            />
            <Text className="min-w-0 flex-1 text-sm text-danger-foreground">{snapshot.error}</Text>
          </View>
        ) : status === "reconnecting" ? (
          <View className="mx-5 mb-3 flex-row items-center gap-3 rounded-2xl border border-warning-border bg-warning px-4 py-3">
            <AppActivityIndicator size="small" colorClassName="accent-warning-foreground" />
            <Text className="min-w-0 flex-1 text-sm text-warning-foreground">
              {gt("Connection dropped. Reconnecting to Gemini…")}
            </Text>
          </View>
        ) : null}

        <ScrollView
          ref={scroll}
          className="flex-1"
          contentContainerClassName="gap-3 px-5 pb-4"
          onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: true })}
        >
          {snapshot.transcript.length === 0 ? (
            <Text className="pt-6 text-center text-sm text-foreground-muted">
              {status === "connecting"
                ? gt("Connecting to Gemini Live…")
                : gt("Live captions appear here as you talk.")}
            </Text>
          ) : (
            snapshot.transcript.map((entry) => (
              <View
                key={entry.id}
                className={cn(
                  "max-w-[85%] rounded-2xl px-3.5 py-2.5",
                  entry.role === "user" ? "self-end bg-primary" : "self-start bg-subtle",
                )}
              >
                <Text
                  textRole="body"
                  className={cn(
                    entry.role === "user" ? "text-primary-foreground" : "text-foreground",
                    !entry.finished && "opacity-70",
                  )}
                >
                  {entry.text}
                </Text>
              </View>
            ))
          )}
        </ScrollView>

        {ended ? (
          <View className="flex-row items-center justify-center gap-3 px-5 pt-3">
            <RoundButton icon="xmark" label={gt("Close")} onPress={call.dismissError} size={56} />
          </View>
        ) : (
          <View className="flex-row items-start justify-center gap-10 px-5 pt-3">
            <DockButton
              icon={snapshot.muted ? MUTED_ICON : "mic"}
              label={snapshot.muted ? gt("Unmute") : gt("Mute")}
              tone={snapshot.muted ? "active" : "default"}
              onPress={call.toggleMute}
            />
            <DockButton
              icon={onSpeaker ? ROUTE_ICONS.speaker : ROUTE_ICONS[headset ? routeKind : "phone"]}
              label={
                onSpeaker
                  ? gt("Speaker", { $context: "audio output" })
                  : headset || IS_PAD
                    ? routeLabel
                    : gt("Earpiece")
              }
              tone={onSpeaker ? "active" : "default"}
              onPress={call.toggleSpeaker}
            />
            <DockButton icon={END_ICON} label={gt("End")} tone="danger" onPress={call.stopCall} />
          </View>
        )}
      </Animated.View>
    </>
  );
}

function DockButton(props: {
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly tone: "default" | "danger" | "active";
  readonly onPress: () => void;
}) {
  return (
    <View className="w-20 items-center gap-1.5">
      <RoundButton
        icon={props.icon}
        label={props.label}
        tone={props.tone}
        onPress={props.onPress}
        size={60}
      />
      <Text numberOfLines={1} className="text-xs text-foreground-muted">
        {props.label}
      </Text>
    </View>
  );
}

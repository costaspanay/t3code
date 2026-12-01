import { useCallback, useEffect, useRef } from "react";
import { AppState, View } from "react-native";
import WebView from "react-native-webview";

import type { PocketCallStatus, VoiceCallStore } from "./voiceCallStore";

const orbDocument = require("../../../../modules/t3-live-voice/orb/wisp.html");

export function CallOrb({
  size,
  status,
  store,
}: {
  readonly size: number;
  readonly status: PocketCallStatus;
  readonly store: VoiceCallStore;
}) {
  const view = useRef<WebView<object>>(null);
  const loaded = useRef(false);
  const send = useCallback(() => {
    if (!loaded.current) return;
    const { inputLevel, outputLevel } = store.getLevels();
    const args = [
      status,
      inputLevel,
      outputLevel,
      AppState.currentState === "active",
      store.getSnapshot().muted,
    ];
    view.current?.injectJavaScript(`window.updateOrb?.(...${JSON.stringify(args)});true;`);
  }, [status, store]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forwards audio levels and foreground changes into the mounted WebView
  useEffect(() => {
    send();
    const unsubscribe = store.subscribeLevels(send);
    const subscription = AppState.addEventListener("change", send);
    return () => {
      unsubscribe();
      subscription.remove();
    };
  }, [send, store]);
  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{ width: size, height: size }}
    >
      <WebView<object>
        ref={view}
        source={orbDocument}
        originWhitelist={["file://*", "about:blank", ...(__DEV__ ? ["http://*", "https://*"] : [])]}
        onLoadStart={() => {
          loaded.current = false;
        }}
        onLoadEnd={() => {
          loaded.current = true;
          send();
        }}
        onContentProcessDidTerminate={() => view.current?.reload()}
        scrollEnabled={false}
        showsVerticalScrollIndicator={false}
        style={{ backgroundColor: "transparent" }}
        containerStyle={{ backgroundColor: "transparent" }}
      />
    </View>
  );
}

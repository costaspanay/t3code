import { getMessages, mSource, onLocaleChange, type M } from "gt-react-native";

// Pocket calls speak and summarize outside React, synchronously, so they keep the resolver for the
// app's language once its catalog has loaded, and use English source text until then.
let resolver: M = mSource;
let watching = false;

function refresh() {
  getMessages().then(
    (loaded) => {
      resolver = loaded;
    },
    () => {
      resolver = mSource;
    },
  );
}

/** Renders a `msg()` message in the language on screen, at call time, for Pocket call code. */
export const m = ((message, values) => {
  if (!watching) {
    watching = true;
    onLocaleChange(refresh);
    refresh();
  }
  return resolver(message, values);
}) as M;

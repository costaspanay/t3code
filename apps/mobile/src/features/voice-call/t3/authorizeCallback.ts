import { executeConnectedEnvironmentHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";
import { createEnvironmentCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import { connectionAtomRuntime } from "../../../connection/runtime";
import { appAtomRegistry } from "../../../state/atom-registry";

class PocketCallbackEnrollmentError extends Schema.TaggedError<PocketCallbackEnrollmentError>()(
  "PocketCallbackEnrollmentError",
  {},
) {}

interface Enrollment {
  readonly url: string;
  readonly schedule: (authorization: string, proof: string) => Promise<void>;
}

const enroll = createEnvironmentCommand(connectionAtomRuntime, {
  label: "authorizePocketCallback",
  execute: (input: Enrollment) =>
    executeConnectedEnvironmentHttpRequest({
      method: "GET",
      group: "auth",
      // The native module supplies the paired Mac's fixed URL, including when the active route is LAN.
      url: () => input.url,
      timeoutMs: 30_000,
      request: ({ headers }) =>
        Effect.tryPromise({
          try: async () => {
            if (!headers.authorization?.startsWith("DPoP ") || !headers.dpop) {
              throw new PocketCallbackEnrollmentError();
            }
            await input.schedule(headers.authorization, headers.dpop);
          },
          catch: () => new PocketCallbackEnrollmentError(),
        }),
    }),
});

export async function authorizeCallback(
  environmentId: string,
  url: string,
  schedule: Enrollment["schedule"],
) {
  const result = await runAtomCommand(
    appAtomRegistry,
    enroll,
    {
      environmentId: EnvironmentId.make(environmentId),
      input: { url, schedule },
    },
    { reportFailure: false, reportDefect: false },
  );
  if (result._tag === "Failure")
    throw new Error("Could not authorize the callback with the paired Mac.");
}

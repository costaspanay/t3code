# Pocket Voice callbacks

Ask Pocket Voice to call when a specific T3 run finishes, needs input, or whichever happens first. The request lasts one day. Say “cancel the callback for this thread” to withdraw it. End the outgoing call to release the watch. If the phone loses its connection, the Mac releases it after 90 seconds without a heartbeat.

The companion runs independently of T3 Desktop. It reads the environment ID and opens the T3 projection database read-only. It stores watches separately. Apple receives an opaque call UUID. After Answer, the phone fetches the reason over private HTTPS. The incoming Gemini conversation can read the result and send an explicitly requested follow-up to the same thread through the installed T3 CLI. Review approvals and pending forms in T3. The iPhone stores a per-callback Gemini credential in device-only Keychain storage accessible after first unlock so a cold launch can answer with the screen locked.

Run service.py with Python 3 on the paired Mac. Set POCKET_OWNER to the allowed Tailscale login and POCKET_VOIP_TOPIC to the app's VoIP topic. POCKET_DATA defaults to ~/.local/share/pocket-voice-callbacks and must contain voip-provider.pem and provider.key readable only by the service owner. POCKET_T3_HOME defaults to ~/.t3. For a tailnet-only installation, publish the loopback listener (POCKET_PORT, default 37891) via private Tailscale Serve. The proxy must strip client-supplied identity headers and authenticate the owner. Other users on the Mac with loopback access are within the trust boundary. Set T3_POCKET_CALLBACK_URL to that private HTTPS /callback URL during Expo prebuild. Keep the private key on the sender.

Run the repeatable service scenario with `python3 scenario.py`. It uses an isolated T3 fixture and a simulated APNs gateway. A production lock-screen check additionally requires the signed app, connectivity to the paired Mac, a prior microphone grant, and a live PushKit registration.

## OpenTunnel on the paired Mac

Run the named OpenTunnel client profile and Caddy as launch agents on the Mac that runs T3. Create a named OpenTunnel route to `127.0.0.1:37892` with `--proxy-protocol v2`. Store that route’s exact hostname in `$POCKET_DATA/tunnel/host` and set `POCKET_PUBLIC_HOST` to it in Caddy’s environment. Run Caddy with the adjacent Caddyfile. T3 listens on port 3773 and the companion on port 37891. The gateway forwards the mobile routes and strips incoming identity headers. Keep the companion off public listeners.

Set `T3_POCKET_CALLBACK_URL=https://<hostname>/pocket/callback` and `T3_POCKET_CALLBACK_ENVIRONMENT_ID` to the Mac’s T3 environment ID during iOS prebuild. In the app, add a route to the existing environment using a fresh T3 pairing QR for the HTTPS origin. When scheduling, the app signs a session request for that origin with its paired device key. The Mac checks the live T3 session and grants one credential for that callback. The phone keeps it in device-only Keychain alongside the callback ticket. The Mac stores its digest and checks the session’s scopes, expiration and revocation before each operation and ring.

## Internal iPhone build

From a fresh worktree with the frozen workspace dependencies installed, run
`apps/mobile/pocket-callbacks/build-internal-ios.sh BUILD /absolute/path/to/new-output`.
Use the next build number from App Store Connect. The script exports a signed internal-only
IPA with the personal bundle ID, disables upstream OTA updates, and reads both callback
settings from the Mini’s release.env. The archive and export use local signing assets.
The script stops after export.

The native dependency resolutions used for this build are in `ios-release/`.
When upstream changes a native dependency, regenerate the affected lock in a fresh
prebuild and review the resolution changes before archiving.

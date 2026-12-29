# Desktop app

Electron shell for the hosted Inbox Zero web app.

## Run

Against production:

```sh
pnpm --filter @inboxzero/desktop dev
```

Against a local web app:

```sh
INBOX_ZERO_APP_URL=http://localhost:3000 pnpm --filter @inboxzero/desktop dev
```

Sign-in uses the system browser and returns through `inboxzero://`. The web app's `DESKTOP_AUTH_ORIGIN` defaults to this scheme.

## Multiple windows

File → New Window (⌘N / Ctrl+N) opens another mailbox window. ⌘-click or Ctrl-click an account in the switcher to open that inbox in its own window. Each window keeps its own account and size; they are restored on the next launch.

Clicking a new-mail notification focuses a window already showing that account, or opens one if needed.

## Mail badge and notifications

The macOS Dock badge shows the combined unread inbox count across connected accounts, refreshed about once a minute and on focus. Linux uses the supported launcher badge; Windows does not currently display a numeric badge.

New unread inbox mail produces a native notification while the app is in the background. It shows the sender and subject, and clicking it opens that thread. A sign-in email shows its verification code as the title, with the sender kept in the body, when the code is in the subject; clicking that notification, or its Copy code button, copies the code without opening the app. The clipboard is never written on arrival. Mail from before app startup or more than five minutes ago is suppressed, and repeated sync results do not replay alerts. Notifications follow the existing mailbox sync schedule (normally about a minute), rather than a server push channel.

The app must remain running; hiding the Mac window is supported, fully quitting stops updates. macOS notifications require a signed app and notification permission in System Settings. Use the OS notification settings to disable alerts or sounds. Both the desktop release and hosted web changes are needed; older desktop versions safely ignore the new integration.

## Record diagnostics

Help → Record Diagnostics… captures 30 seconds of performance data while the user reproduces a slowdown (clicking the progress notification stops early). It writes an `Inbox-Zero-Diagnostics-<timestamp>` folder to Downloads and reveals it:

- `trace.json.gz`: a Chromium trace of the main and renderer processes (timeline, task, IPC, and sampled JS stack categories). Open it in the DevTools Performance panel or [Perfetto](https://ui.perfetto.dev). Paint, layer, and screenshot categories are excluded, and URL query strings are stripped.
- `diagnostics.json`: app, Electron, and OS versions, per-process CPU and memory, system memory, mail database file sizes, and local mail engine sync and queue counts. It contains no messages, subjects, or addresses.

When Sentry is configured, the app offers to send both files as attachments on a `User diagnostics` event (tag `area: diagnostics`) and shows the event ID for the user to quote to support.

## Package

```sh
pnpm --filter @inboxzero/desktop dist:mac
pnpm --filter @inboxzero/desktop dist:win
pnpm --filter @inboxzero/desktop dist:linux
```

Installers land in `apps/desktop/release/`. macOS packaging requires a Developer ID certificate and notarization credentials.

### Bundle the macOS menu bar helper

Obtain a signed universal `InboxZeroMenuBar.app` from the macOS app maintainer.
The helper is built in the separate Swift client workspace, which requires
repository access. If you have access, use a revision that supports
`--auth-status` and `--auth-disconnect`. From that checkout's `ios/` directory, run
`MENUBAR_PROVISIONING_PROFILE=/path/to/profile.provisionprofile scripts/build-menubar-helper.sh`
with a Developer ID provisioning profile for the helper. The script produces
`ios/build/menubar/InboxZeroMenuBar.app`. Stage the signed bundle in
`apps/desktop/build/menubar/` before running the macOS packaging command. The
packager places it in `Inbox Zero.app/Contents/Library/LoginItems/` and preserves
the helper signature and entitlements so the outer app's notarization can cover both.
The hosted Desktop Release workflow stages an encrypted, checksum-pinned copy of
the signed bundle. It uses the `MENUBAR_ARTIFACT_KEY` secret in the
`desktop-release` environment to unpack it. To update the helper, archive the new
signed app with `ditto -c -k --keepParent` and generate a new key with
`/usr/bin/openssl rand -hex 32`. Encrypt the archive with
`/usr/bin/openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt` using that key.
Upload the ciphertext under a new asset name to `desktop-updates` and save the key
under a new secret name in the `desktop-release` environment. Update the asset name,
SHA-256, and secret reference in the workflow together. Packaging checks the
embedded signature and production entitlements on both Mac architectures.

On startup or after sign-in, the Mac desktop app checks the helper's Keychain
session and sends it a single-use PKCE code over stdin when it needs to reconnect.
Desktop verifies that the helper has the expected bundle identifier and a
Developer ID signature from the desktop app's signing team. It verifies the
running helper process again before sending the handoff through stdin.
The helper can run after the desktop app closes. Signing out of desktop disconnects
a session created by desktop handoff. A session created by signing in directly in
the helper stays independent. If the backend rejects handoff for an email-code
session, desktop offers to open the helper for Google or Microsoft sign-in.

## Release

Push a `desktop-v*` tag to build and publish a release, or run the [Desktop Release workflow](../../.github/workflows/desktop-release.yml) manually with optional publishing. It packages macOS (DMG/ZIP) and Windows (NSIS) for arm64 and x64, and Linux (AppImage) for x64.

The macOS release requires these GitHub secrets:

- `MAC_CSC_LINK` / `MAC_CSC_KEY_PASSWORD` — Developer ID Application `.p12` (base64) for signed Mac builds
- `APPLE_API_KEY_ID` / `APPLE_API_ISSUER` / `APPLE_API_KEY_P8` / `APPLE_TEAM_ID` — Apple credentials used to notarize the signed build

The Windows release is signed with Azure Artifact Signing and fails if signing doesn't happen. It requires:

- `AZURE_SIGNING_TENANT_ID` / `AZURE_SIGNING_CLIENT_ID` secrets: an Entra app registration with the Certificate Profile Signer role on the signing account. It has no client secret; the job logs in through GitHub OIDC, so the app needs a federated credential for subject `repo:elie222/inbox-zero:environment:desktop-release`
- `AZURE_SIGNING_PUBLISHER_NAME` / `AZURE_SIGNING_ENDPOINT` / `AZURE_SIGNING_ACCOUNT_NAME` / `AZURE_SIGNING_CERTIFICATE_PROFILE` variables: the certificate's subject CN, the account's regional endpoint (for example `https://eus.codesigning.azure.net/`), the signing account name, and the certificate profile name

Local `pnpm dist:win` builds stay unsigned.

Error reporting from the main process (including renderer, GPU, and native crashes) uses the optional `DESKTOP_SENTRY_DSN` secret, injected at build time as `INBOX_ZERO_SENTRY_DSN`. Builds without it, including local development, don't report to Sentry.

Auto-update metadata (`latest-mac.yml` / `latest.yml`) is published to the `desktop-updates` release; installers stay on `desktop-v*` releases.

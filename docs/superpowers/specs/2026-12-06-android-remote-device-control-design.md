# Android: drive Claude sessions on your desktops (phase 4)

Status: draft for approval. Date: 2026-12-06. Parent spec: [2026-12-05-remote-device-control-design.md](./2026-12-05-remote-device-control-design.md), section 6 and phase 4.

## Intent

Desktop-to-desktop control is built and was tested by hand on two desktops. The phone should do the same: choose one of the user's machines, see only that machine's projects and sessions, browse its folders, start a session there with a chosen model, effort and thinking mode, send prompts, cancel, and answer the session's questions, permission requests and workspace-trust prompts.

The phone is the controller the user has when away from the desks, so a create the phone starts must not stall on something only the host's own window can answer: the phone either answers the trust prompt or the create fails fast with a reason.

## Goals

- The session list shows only the selected host's sessions. Rows with no host stamp are grouped as "Other or older" and never mixed into a host's own list.
- The project list is the selected host's own list (`host-projects`), addressed by the host's own path.
- A folder picker backed by `host-directory` starts a session in any folder on the host.
- Create sends model, effort level and thinking mode. Prompt send reaches the selected host.
- Workspace-trust requests raised by a host for a create started on the phone are answerable from the phone.
- Every new wire type has a fixture in `packages/collab-protocol/fixtures` and decodes in the Kotlin `WireFixtureTest` in the same commit as the type.

## Non-goals

- iOS (phase 5; it gets its own plan, and the fixtures and codec design here are written so it can reuse them).
- Passphrase or QR changes. The phone keeps one QR pairing and reads every desktop that shares the seed.
- Offline hosts. A request to an offline host fails with a clear message.
- Any collab-server change.
- A file tree, terminal or editing on the host.

## Anti-goals

- Hiding rows that are visible today. Rows without a host stamp stay reachable.
- A new confirmation gate or a narrowed permission. A phone-started session runs under the host's existing permission settings.
- Comparing a phone path with a host path anywhere. The phone only ever sends paths the host gave it.

## Findings that shape the design

- Already on Android: a host picker (`ComputerPicker`), `hostDeviceId` on session rows, a host filter in `SessionListGrouping`, `targetDeviceId` on create, control and worktree messages, and control messages that resolve their target from the session row.
- Missing: the sealed-payload codec the desktop uses for `host-projects-*`, `host-directory-*` and `workspace-trust-*` (`encryptedControlChannel.ts`: `{v:1, requestId, sealed}` where `sealed` is base64 of a random 12-byte IV plus AES-GCM ciphertext of the JSON payload, keyed with the account sync key; a payload using the fixed project-id IV is rejected); an inbound handler for `sessionControlBroadcast` (it currently falls through to "Unhandled index message type", and `sessionControlBroadcast.desktop.json` is listed in the fixture test's `NOT_ON_ANDROID`); fixtures for the catalog and trust messages; effort and thinking in `SessionCreationOptions`.
- Catalog requests are `sessionControl` messages and need a session ID. The desktop controller uses the host's most recently active synced session, with a per-request mode that uses the request ID, and accepts only responses whose `sentByDeviceId` is the host and whose `requestId` matches. A host with no synced session cannot carry a request in the default mode. Whether the server relays per-request IDs is still unverified (parent spec, "Verification still needed").
- `workspace-trust-request` is broadcast by the host with the create request's ID as both `requestId` and session ID. The controller that started that create sends `workspace-trust-ack` to the host at once, meaning "a controller is present". If no ack arrives within `WORKSPACE_TRUST_ACK_TIMEOUT_MS` (10 seconds) the host fails the create as `no-responder`; the ack arms a `WORKSPACE_TRUST_TIMEOUT_MS` (5 minute) wait for `workspace-trust-response`. The host also settles as trusted if the user grants trust in its own window. The desktop controller ignores trust requests that do not match one of its pending creates or that come from another host, and extends the pending create's timeout to the trust timeout plus 30 seconds. There is no host-to-controller "answered elsewhere" message. The four choices are `agent-verified`, `allow-everything`, `allow-edits-only` and `ask-every-time`.
- `.claude/rules/mobile-sync.md` binds this work: every send returns an outcome the caller reads, fixtures land with the type, tests are written failing first, and `SyncManager.kt` (696 lines) does not grow.
- Prompt send publishes `queuedPrompts` on the index and no control message. The desktop controller does the same (`RemoteSessionMirror.queueRemotePrompt` pushes `queuedPrompts` through the index and sends no `sessionControl` nudge), and the host picks the prompts up from the index broadcast. The parent spec's mention of a nudge has no counterpart in the code, so Android sends none.

## Approaches

1. Mirror the desktop controller (chosen). A dedicated catalog client speaks the same sealed channel, matches responses by host and request ID, and uses the same carrier strategy.
2. Derive projects from the server index filtered by `hostDeviceId`, no new channel. Rejected: cannot browse folders, hides folders with no sessions, and the user chose the full-scope option.

Build order, by vertical slice, each shippable and each failing-test-first:

1. Wire types, fixtures, sealed codec, inbound `sessionControlBroadcast` path.
2. Strict host filter and the "Other or older" group.
3. Catalog client, host-scoped project list, folder picker.
4. Effort and thinking controls, host-targeted prompt send.
5. Workspace-trust prompts.

## Design

### Wire and codec

- `collab-protocol` gets fixtures for the plaintext envelopes of `host-projects-request`, `host-projects-response`, `host-directory-request`, `host-directory-response`, `workspace-trust-request`, `workspace-trust-response` and `workspace-trust-ack`, plus a decrypted-payload fixture for each, so both the envelope and the sealed content are covered. Sealed fixtures use a fixed test key so Kotlin, Swift and TypeScript can open the same bytes.
- Android gets Kotlin types for the same payloads (`HostProject`, `HostDirectoryResult` with the 500-entry cap, trust request, response and ack) and a codec that seals and opens `{v, requestId, sealed}` with `CryptoManager`'s key, a random IV per message, and the same rejection rules as the desktop: wrong version, short ciphertext, fixed project-id IV, request ID mismatch inside the plaintext.
- `IndexMessageHandler` routes `sessionControlBroadcast` to a registry of listeners. The existing `NOT_ON_ANDROID` entry for `sessionControlBroadcast.desktop.json` is removed once Android decodes it.
- Sending goes through the existing request registry pattern (`SyncRequestRegistry`): a timeout, a result, and a place for the failure to land.

### Session list

- `SessionListFilter` keeps `hostDeviceId`. A session is in the host's list only if `session.hostDeviceId == host`. The `includeUnattributedSessions` flag and `WorkspaceNavigation.knownDesktopIds` are removed.
- Rows with `hostDeviceId == null` form one group, "Other or older", at the end of the list, shown under every host selection because their origin is unknown. Actions on those rows behave as today (the session's host is unknown, so control messages broadcast).
- With no host selected (for example, only a headless host is known), all rows show as one list, as today.

### Host-scoped projects and folder picker

- A catalog client in `sync/` exposes `hostProjects(host)` and `hostDirectory(host, path?, includeHidden)`. It never lives in `SyncManager`.
- The project screen shows the selected host's projects: name, open indicator, last activity, newest first. Paths are opaque and shown only as the host's own display name; the name is the host's, so Windows and POSIX paths need no splitting on the phone.
- Offline host: the project screen shows that host's projects derived read-only from its stamped sessions in Room, with the clear "machine is offline" message on any attempt to start a session. Host-projects results are cached in memory only, per host, for the app run.
- Folder picker: starts at the host's roots, shows directories only, a parent action, a "show hidden folders" toggle, and a "showing the first 500" notice when `truncated`. "Use this folder" starts the create flow with the host path as the project ID.
- Request errors (offline, no answer, host error text) appear in the picker and the project screen, not as silent empty lists.

### Create and prompts

- `SessionCreationOptions` gains `effortLevel` and `thinkingMode`; `buildCreateSessionRequest` sets them. The model dialog gets effort and thinking controls, pre-selected from values remembered on the phone (the same pattern as the remembered model).
- Prompt send is unchanged: it queues the prompt on the index for the session's host, as the desktop controller does.
- Cancel and `prompt_response` keep resolving the host from the session row, which equals the selected host for every attributed session.

### Workspace trust

- Mirrors the desktop controller. A trust request is handled only if it comes from the create's host and its `requestId` matches a create this phone has pending. Anything else is ignored.
- On a match the phone sends `workspace-trust-ack` to the host at once, extends the pending create's timeout to the trust timeout plus 30 seconds, and shows a dialog naming the workspace with the four choices and a decline.
- The phone then sends `workspace-trust-response` (`trust` with the chosen choice, or `decline`) targeted at the host, and reads the send outcome. A failed send is shown with a retry while the request is still within its 5-minute window.
- Trust prompts are foreground-only. The user has just started the create on the phone, so the phone is normally foregrounded. If the phone cannot ack within 10 seconds (backgrounded, socket dropped) the host fails the create as `no-responder`, which the phone reports as a failed create with a reason. That is the host's existing fail-fast behavior; nothing stalls and no push path or foreground service is added.
- If the user answers in the host's own window first, the host settles and the phone's dialog stays until its next create-state update closes it; a late response is ignored by the host.

## Constraints

- Sync-layer code owns the sync; no slice depends on a screen being mounted.
- `SyncManager.kt` does not grow; new behavior goes in new files.
- Android Gradle unit tests run with JDK 17 or later and `ANDROID_HOME` set. No emulator or phone is available to the builder, so on-device behavior is verified by hand by the user and the plan names those checks.

## Decisions taken without the user

- "Other or older" stays visible under every host selection, as a separate group, rather than hidden. Reason: hiding rows that are visible today is a restriction nobody asked for.
- The offline project fallback uses the host's stamped sessions in Room.
- Trust prompts are foreground-only and mirror the desktop's ack-first protocol. Multi-controller dismissal does not exist and is not added, because it would be a protocol and desktop change nobody asked for.
- Effort and thinking defaults on the phone are remembered locally, not synced. Valid values are whatever `isEffortLevel` and `isThinkingMode` in `packages/runtime/src/ai/server/effortLevels.ts` accept; the phone reads them from the same list in the fixtures, and hosts ignore unknown values.
- Carrier session: try the host's most recently active synced session first, then fall back to the per-request ID, so a host with no synced session is still tried. A failure is reported as "no answer from the machine", not as a specific cause.
- Matching a host project to its sessions uses a normalized comparison key built only from host-supplied paths: separators folded to one form, trailing separators removed, and case-folded drive letters on Windows-style paths. The original path is what is displayed and sent. This never compares a phone path with a host path. Unit tests use Windows and POSIX forms.
- Projects that only have "Other or older" rows appear on the project screen as one extra "Other or older" entry, derived from Room as today.

## Left to the builder

- Exact screen layout and copy for the folder picker, trust dialog and "Other or older" group.
- The carrier fallback order if no synced session exists for the host.
- Where the in-memory host cache lives.
- The exact normalization helper.

## Verification still needed

- On a real phone and two desktops: catalog round trip, folder browse into a never-synced folder, create with effort and thinking, a trust prompt answered from the phone with the desktop's own dialog dismissed by the ack.
- That a prompt sent from the phone to a session on the selected host is picked up by that host.
- That a phone-started create in a never-trusted folder succeeds end to end: ack within 10 seconds, the dialog, the response, and the session starting.
- Whether the server relays catalog requests with a per-request session ID (needed for a host with no synced session).

## Addendum: changing a session's settings mid-session (2026-12-06)

Decided with the user after on-device use: a controller can change model, effort and thinking mode of a running remote session, and the change sticks to the session on the host, as it does locally.

- The per-prompt `options` slot on a queued prompt gains `thinkingMode`, on every side with its fixtures. A controller sends only what the user changed, once with the next prompt.
- The Electron host applies a new prompt's `options` to its session before storing the prompt: model (same provider only; another provider is refused and logged), mode, effort (clamped to the model's ceiling) and thinking mode. Values equal to the session's are not written. A failure to apply never blocks the prompt. Replays of an already-stored prompt do not re-apply.
- The Mac controller used to send its default options with every prompt, which the host ignored. With the host applying them that would overwrite the session on every prompt, so it now tracks which options the user changed.
- Android adds a model, effort and thinking control to the session composer: the models offered are the session's own provider's, effort and thinking apply to agent providers only, and "Unchanged" sends nothing.
- Not done: the session's current effort and thinking are not synced to controllers, so a controller shows what it last chose, not what the host holds. The headless host still applies options per turn only. A change sent while a turn is running applies at once and drops the cached provider, as picking it locally mid-turn does.


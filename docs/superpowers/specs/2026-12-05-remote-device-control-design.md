# Remote device control: drive Claude sessions on your other machines

Status: draft for approval. Date: 2026-12-05.

## Intent

One account, three machines: a phone, a Mac and a Windows PC. From any of them the user wants to open any other machine's projects and start and drive Claude sessions there. A project is identified by the host machine's own folder. It is never matched to a local project by path, so a Mac path and a PC path never need to agree.

Why now: the "device" dropdown on the phone and the "Execution machine" dropdown on the desktop exist but only work when the controller and the host happen to share the same project path. On a Mac and a Windows PC they never do. Switching the phone's dropdown from Mac to PC shows the same sessions, and the PC's rows are unreadable (the "34 sessions could not be read with this device key" banner).

## Goals

- Mac controls PC, PC controls Mac, phone controls both.
- Each machine publishes its own list of projects. A controller picks "machine X, project P" and works in it.
- A controller can browse the host's filesystem and start a session in any folder, not only in projects the host already knows.
- From a controller the user can: see the host's sessions for a project, create a session, send a prompt, cancel a turn, and answer the session's permission requests and questions.
- Sessions created remotely sync back to the controller even when the folder is not in the host's sync-enabled project list.
- The Mac and the PC can read each other's synced data, which requires one shared encryption seed across the user's devices.
- The PC's existing synced sessions stay readable on the Mac and the phone after the PC joins the shared key (decided by the user). Joining must not leave them as unreadable rows.

## Non-goals

- Mapping local paths to remote paths, or matching projects by git remote, for this feature.
- Remote file editing, a remote file tree, a remote terminal or a screen share. The remote view is sessions only: a session list, a transcript, a composer and prompts.
- Creating git worktrees on a remote host (already unsupported by the desktop remote-session path; stays unsupported).
- Controlling an offline host. A request to an offline machine fails with a clear message.
- Any change to the collab server.
- A passphrase-based way to join devices. The phone keeps QR pairing in this project (see Phasing).

## Anti-goals

- Any code in the remote flow that compares a controller path with a host path.
- Adding a restriction nobody asked for: no new confirmation gates, no disabled auto-approve, no narrowed permission. A remote session runs under the host's existing permission settings, the same as a session created on the host.
- Weakening zero-knowledge sync: no seed or seed-derived secret is stored on or sent through the server.

## Findings that shape the design

- The project ID on the wire is the plain workspace path, AES-encrypted with a fixed IV. The host uses it directly: it finds a window with that path or opens the folder if it exists (`mobileCreateRequestHandlers.ts`).
- The desktop already has a remote-session client (`RemoteSessionMirror.ts`, the "Execution machine" dropdown, IPC `ai:remoteHosts`, `ai:createRemoteSession`, `ai:queueRemotePrompt`, `ai:cancelRemoteSession`). It sends the viewer's own path as the project ID and shows a remote session only when its project ID equals the viewer's open workspace (`RemoteSessionMirror.ts`, exact `===` comparisons). It cannot answer permission requests. It was built for the Cloudflare sandbox and headless host; it has not been verified against a second Electron desktop.
- Control messages are targeted with `targetDeviceId`. Prompts travel as `queuedPrompts` in the session's index metadata plus a `sessionControl` nudge. The host already handles `cancel`, `prompt_response` (`ask_user_question`, `exit_plan_mode`, `tool_permission`, `git_commit`, `request_user_input`) and `archive` in `MobileSessionControlHandler.ts`.
- `workspace-context-request` (file and command suggestions) is answered only by the headless host (`packages/node/src/serve/serveRuntime.ts`). No Electron code answers it.
- The project list is not per device. `ProjectIndexEntry` has no device field, and projects are derived server-side from session rows.
- `hostDeviceId` on a session index row is stamped only for sessions the host creates from a remote request. All 165 rows on the test phone have no host stamp, so the phone treats them as unattributed and lists them under every known desktop.
- Sessions sync only if their project is in `sessionSync.enabledProjects` (`projectSyncFilter.ts`).
- Each install generates its own encryption seed, kept in the OS keychain and never sent to a server. It is shared only by QR to a phone. No desktop-to-desktop path exists. A headless or sandbox node receives the seed from the desktop that provisions it. The Mac and the PC therefore cannot decrypt each other's rows.
- The collab server (`nimbalyst-collab`) is not checked out on this machine and the user cannot change it. Nothing server-side was inspected, and this design must work with the server's existing contract.

## Approaches considered

1. Device-scoped project identity (chosen). Each host publishes its own project list. A controller addresses a project as `(hostDeviceId, hostPath)` and never compares paths. Builds on the existing remote-session code.
2. Path mapping or git-remote matching. Rejected: it keeps the coupling the user wants gone and fails for folders with no local counterpart.
3. Remote screen or terminal. Rejected: it is not session control and bypasses transcript and prompt handling.

For key sharing, three options were considered: a desktop-to-desktop seed transfer by QR or code, a passphrase-wrapped seed stored on the server, and per-device keys with a key ring on every controller. The user first chose the passphrase-wrapped seed, then said the collab server cannot be changed, which rules it out. The desktop-to-desktop seed transfer is chosen. Per-device keys were rejected as the largest change: four pairings for three machines and a key choice at every encrypt and decrypt site.

## Design

### 1. Shared key through a desktop-to-desktop seed transfer (prerequisite)

The user cannot change the collab server, so key sharing uses no server storage. The seed moves directly between the user's own machines, as it does today for a phone, and never touches the server. Zero-knowledge sync is unchanged.

- Source. On a desktop that already holds the seed, Settings > Sync gets "Share sync key with another desktop". It shows a QR code and a copyable code, built from the same credential payload the phone pairing uses (`CredentialService.ts`, `QRPairingModal.tsx`). The code is single use, expires, and is shown only while the dialog is open. A seed in a copied code is as sensitive as the seed itself, so the dialog says so.
- Joiner. A signed-in desktop gets "Join sync from another desktop": scan or paste the code. The desktop adopts the seed.
- Replacing the seed. The joiner's old seed is kept as a recoverable artifact in the credential store, and the replacement event is emitted before the credentials change (`.claude/rules/destructive-data-paths.md`). Local session history is untouched. A failed or cancelled join leaves the old seed in force.
- Which seed is shared. The desktop the phone is paired to should be the source, so the phone needs no re-pairing. If the phone holds a different seed than the source, it re-pairs by QR.
- Migration on join. The PC's local database is the source of truth, and the copies on the server are a cache. Right after adopting the shared seed, the joiner force-republishes every session still inside the sync retention windows under the new key: the index row for each session active in the last 30 days, and the transcript for each active in the last 7 days. This is an explicit migration pass, not the incidental republish that reconcile does for rows it cannot read, and it ignores the timestamp and message-count comparisons that normally skip a session. It runs in batches, resumes after a restart, and shows progress. Unreadable server rows never block publication (`personalSyncWriteGate.ts`).
- Verification after migration. The joiner re-reads the index and reports how many of its own sessions are still unreadable. A non-zero count means the server did not replace the old-key row, and the contingency below applies.
- Contingency if the server does not replace old-key rows when the same session ID arrives under the new key (not checkable from this repository; see Verification still needed). The desktop controller also accepts the joiner's previous seed as a read-only legacy key, handed over through the same code flow ("Also share my previous key"). It is used only to decrypt rows that fail under the current seed. The phone cannot hold a second key in this project, so on the phone those rows stay hidden until the 30-day retention removes them. This contingency is built only if the spike shows it is needed.
- What migration cannot recover. A session older than 30 days, and a transcript older than 7 days, is not on the server for any device, whatever the seed. Those stay on the PC. This is retention, not the seed change, and the Mac's own old sessions are in the same position.
- Not in scope: a passphrase-wrapped copy of the seed on the server. It would let new devices join without the source being present, but it needs a collab-server endpoint and a security review of weakening zero-knowledge. It stays a possible later addition if the server can be changed.

### 2. Host catalog: projects and folders

The controller needs two reads from a host: its projects and a directory listing. Both go as targeted, encrypted requests and responses between devices (the same pattern as `workspace-context-request`). This avoids changing the server's project index. The cost is that a host must be online to be browsed, which is already a precondition for running a session.

- `host-projects`: returns the host's known projects: path, display name, whether it is open, last activity. The source is the desktop's recent and open workspaces. The display name is the last path segment split on both `/` and `\`.
- `host-directory`: input is a host path (or a request for roots); output is the child directories (directories only), the parent path, and the roots (home and filesystem root on macOS, drive letters on Windows). Paths are in the host's native format and are opaque to the controller. Responses are capped and paged. Hidden folders are excluded unless requested.
- Handlers live in Electron main, registered statically (`packages/electron/MAIN_PROCESS_INIT.md`).
- Whether the existing server relays control messages that are not tied to a real session is unknown and cannot be fixed server-side. The first step of phase 2 is a spike against the live server. If it rejects them, the carrier is a session ID the host already owns, which the host resolves to answer the request.

### 3. Create, control and prompt relay

- Create: the existing `createSessionRequest` with `projectId` set to the host path and `targetDeviceId` set to the host. The host already opens a folder that exists on disk. The controller never sends its own path.
- Prompt and cancel: unchanged mechanisms (`queuedPrompts` plus nudge, `sessionControl` cancel).
- Interactive prompts: the controller shows pending permission requests, plan approvals and questions from the remote transcript and answers through `prompt_response`, which the host already handles. The desktop controller gains the missing send path and UI. The headless host's "interactive prompts not answerable" gap is out of scope.
- Never-trusted folders: today a project with no stored permission mode makes the host show a trust prompt in its own window, which would stall a remote session nobody is watching. The trust prompt is relayed to the controller as an answerable prompt, the same prompt answered remotely (decided by the user). No auto-trust and no refusal. This needs a new `prompt_response` kind for trust and a host path that raises the prompt through the sync channel instead of only a window dialog.
- The provider is no longer hard-coded to `claude-code`; the controller passes the user's selection.

### 4. Sync of remotely created sessions

A session created through a remote request is marked as remote-created. The host publishes it to the session index regardless of `enabledProjects`. The setting itself is never modified, and other sessions in that folder keep following the enabled list. The host stamps its own device ID on every session it publishes, not only on remote-created ones, so controllers can attribute all of its sessions. Existing unstamped rows stay unattributed until their owning desktop republishes them.

### 5. Desktop controller

- A "Remote machines" entry lists the account's other desktops. Choosing one shows its projects from `host-projects` and a "Browse folders" action backed by `host-directory`.
- Opening a remote project shows a sessions-only view: session list, transcript, composer, pending prompts. It is a distinct view, not a workspace window, so no per-workspace state is created for a path that does not exist locally. Renderer state follows the repository's rules: central listeners update atoms and components read atoms.
- `RemoteSessionMirror` is re-keyed from the viewer's workspace path to `(hostDeviceId, projectId)`. The existing "Execution machine" dropdown keeps working for a project that exists on both machines at the same path; the new entry is the path-independent way in.
- Windows hosts: the name fallback that splits only on `/` is fixed.

### 6. Phone

- Android: store one pairing but select the host from the device list, filter the session list strictly by the selected host, and show unattributed rows in a separate "other or older" group instead of under every desktop. Create, prompt, cancel and answer-prompt messages target the selected host and use the host's project path from `host-projects`. The folder picker uses `host-directory`.
- iOS follows the same behavior after Android. It already filters desktops and headless hosts and targets control messages at the session's host.
- Both phones keep QR pairing in this project. Because the Mac and the PC share one seed after step 1, one pairing reads both.

## Phasing

1. Desktop-to-desktop seed transfer and migration on join (key sharing). Starts with the replace-row spike.
2. Host catalog, host stamping, remote-created session sync, prompt relay.
3. Desktop controller UI (delivers Mac to PC and PC to Mac).
4. Android.
5. iOS.

Steps 2 and 3 can only be tested end to end once step 1 lets two desktops decrypt each other's data.

## Decisions taken without the user

- The catalog goes over device-to-device messages, not the server's project index.
- Directory browsing lists directories only.
- Remote-created sessions are flagged per session, not per folder.
- The remote view is sessions only.
- Phases 2 and 3 are developed against a shared seed installed by hand on both test desktops, so they do not wait for phase 1.
- Mirrored remote sessions are held in memory and re-read from the session index on demand. No local database schema change and no per-workspace rows for remote paths.
- A Windows host is a hard requirement because it is the motivating case. Unit tests use native Windows and POSIX path formats; end-to-end verification is run by hand against the user's PC.
- The plan is actionable through phase 3. Phases 4 and 5 (Android, iOS) are outlined and get their own plans.
- Folders with no prior rows: the controller reads such a session through the normal index and transcript sync after the host publishes it. The catalog does not depend on the server's project index. This is listed under verification, not assumed.
- No host-side approval gate was added for remote session creation or folder browsing. Anyone with the account login and the shared seed can start a session on any host and browse its folders. A remote session runs under the host's normal permission settings. If the user wants a host-side switch for this, it is a separate decision.

## Left to the builder

- The key-derivation function and its parameters.
- The exact `host-projects` and `host-directory` payload fields, paging and caps.
- Whether control messages without a session ID are relayed (otherwise the synthetic ID).
- How unattributed legacy rows are regrouped on the phone.
- Test strategy: unit tests for the catalog handlers, the key wrap and unwrap round trip, the re-keyed mirror and the sync-gate exception, written failing first; a two-desktop end-to-end check once step 1 exists.

## Verification still needed

- Against the live server, with no ability to change it: relay of control messages not tied to a real session, whether a row written under the joiner's old seed is replaced when the same session ID is republished under the new seed (run on a second dev instance of the same account, `pnpm run dev:user2`, before the join flow is built), and whether a session created in a never-synced folder is readable by the controller through the normal index.
- That the existing desktop remote-session path works against an Electron host at all; it was built for the sandbox host.

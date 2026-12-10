# TWC Stafford Music Scheduler

**TWC Spotify Scheduler** is the Windows desktop app for administering music schedules, Quiet Hours, announcements and advertisements. **TWC Spotify Client** is a separate Windows app for connecting to the Scheduler, controlling its Spotify playback and playing assigned audio on a Client computer. The Scheduler owns Spotify authorisation, schedule execution, the local certificate authority and Client authorisation. The Client connects from a separate Windows PC, synchronises assigned configuration and plays scheduled files and the live Windows audio stream. Both are built with Electron. The Scheduler uses React, TypeScript and Vite. See [Read Me.txt](Read%20Me.txt) for the operator guide.

> **Spotify workplace use is a release blocker.** Spotify's Developer Policy restricts apps targeted at businesses and public playback from a business. This project does not establish permission for commercial or in-store use. Obtain the required authorisation before deploying the Spotify integration in that setting, or use an appropriately licensed commercial music service. [Spotify Developer Policy](https://developer.spotify.com/policy)

## Table of contents

- [Install and set up the Scheduler](#install-and-set-up-the-scheduler)
- [Use the Scheduler](#use-the-scheduler)
- [Back up and restore](#back-up-and-restore)
- [Install and pair the Client](#install-and-pair-the-client)
- [Manage Clients and synchronisation](#manage-clients-and-synchronisation)
- [Network and data security](#network-and-data-security)
- [Releases and updates](#releases-and-updates)
- [Troubleshooting](#troubleshooting)
- [Development and local builds](#development-and-local-builds)
- [Implementation status](#implementation-status)

## Install and set up the Scheduler

1. From the project release page, use the Scheduler release tagged `v<version>` and run `TWC-Stafford-Music-Scheduler-Setup-<version>.exe`. [GitHub Releases](https://github.com/jldems-dev/TWC-Spotify-Scheduler/releases)
2. Create a Spotify app with Web API access. In the Spotify app settings, register this exact redirect URI. [Spotify Developer Dashboard](https://developer.spotify.com/dashboard)

   ```text
   http://127.0.0.1:8888/callback
   ```
3. In **Settings > Spotify**, enter the app's **Spotify Client ID** and select **Connect Spotify**. Finish authorisation in your browser. The Scheduler uses Authorization Code with PKCE and listens for the callback on loopback port 8888. The Spotify flow uses a Client ID and does not require a Spotify client secret.
4. Install Spotify Desktop on the Main Scheduler PC and sign in with the authorised account. Client PCs do not need Spotify Desktop. Start playback on the intended device if needed so Spotify exposes an active device, then check **Playback Device** on the Scheduler Home page. Spotify requires a Premium account for Web API access, and device support for actions such as volume control varies. [Download Spotify](https://www.spotify.com/download/windows/) · [Spotify Web API](https://developer.spotify.com/documentation/web-api)
5. Open **Playlists**, select **Refresh Playlists** if needed, then choose **Set Default** beside the playlist you want to use. Create your first schedule under **Schedule**.

Requested Spotify scopes are `user-read-private`, `user-read-playback-state`, `user-modify-playback-state`, `playlist-read-private` and `playlist-read-collaborative`.

## Use the Scheduler

### Home and playlists

Home shows **Current Status** and track information, **Playback Device**, **Next Scheduled Action**, **Default Playlist** and **Today's Playlist / Exception**. Playback controls act on the Spotify device associated with the authorised account. Refreshing playlists retrieves the account's playlist metadata, including names, artwork and track counts. The Scheduler stores playlist selections locally.

### Schedules and date exceptions

- Create, edit, pause or delete music and Quiet Hours schedules. Use start and end times on selected weekdays, or choose a specific date with no repeat or a daily, weekly, monthly or yearly repeat.
- When a default playlist is configured, music schedules normally use it. Schedules can have their own playlist selection, and a date exception can skip the music start or substitute another playlist. The exception applies to the occurrence's local start date, including an overnight occurrence.
- Music starts the selected playlist and pauses it at the end only if that playlist is still playing. Quiet Hours save the prior playback context and resume playback at the end only when there was previously active playback to restore. An active Quiet Hours period is re-applied on startup or wake.
- The default missed-start policy skips missed music starts. **Settings > General** can instead recover the latest eligible start up to five minutes late. Missed announcements are not replayed. The execution ledger prevents duplicate claims. Recovery depends on the recorded execution state and the type and timing of the event.

Times follow the Scheduler computer's Windows local clock and time-zone rules. Date fields use `DD/MM/YYYY` and the time controls use AM/PM. The Client presents Scheduler dates and times in its own local display where applicable.

### Audio Manager

- Import MP3 or WAV files into the separate announcement and advertisement libraries. Edit names and advertisement descriptions, enable or disable entries, set per-file volume and delete files. **Test Announcement** and **Test Advertisement** preview audio on the Scheduler computer.
- Announcements can play on a specific date or at the start and end of a weekly schedule. Advertisements can play at specific weekly times, at random intervals within operating hours or at fixed intervals. A schedule can rotate selected advertisements.
- Scheduled announcements and advertisements play on the Scheduler. The playback coordinator pauses active Spotify playback as needed and conditionally resumes it when audio finishes. Check Quiet Hours, enabled audio and schedules, the configured operating windows and any overlapping playback before diagnosing a skipped or delayed occurrence. When a schedule is assigned to Client computers, the Scheduler can also dispatch the occurrence to those Clients for local playback. Test previews do not dispatch a Client occurrence.
- Under **Settings > Audio**, **Test audio output** sends a tone to the Windows default output. Pause Spotify first and run the test outside Quiet Hours. Listen on the computer to confirm that the tone is audible.

### Settings, tray and diagnostics

- **General** covers Windows startup, starting minimised to the tray at sign-in, missed music starts, pharmacy branding, settings transfer and backups.
- When the Scheduler starts with Windows or is opened manually on Windows, it opens Spotify Desktop if needed. It waits for a controllable device before reporting playback ready. Existing schedules determine when music starts. If Spotify Desktop is missing, playback is unavailable, and other Scheduler features remain available.
- **Spotify**, **Scheduler**, **Audio**, **LAN Remote** and **Updates** cover account connection, scheduler enablement and local time, the audio test, Client access and app updates.
- **Google Business** can fetch business locations and hours, preview imports and turn recurring hours and special dates into schedules and date overrides. It also supports demo data and weekly hours and holiday exception CSV imports. Live access needs an approved Google Cloud project, the Business Profile Account Management and Business Information APIs, a Desktop OAuth client and the `business.manage` scope. When needed, **Advanced OAuth setup** can import the Desktop OAuth JSON and protect its secret with Windows secure storage. Live hours can be refreshed manually or checked at the selected automatic sync interval. Review the preview and any conflicts before applying an import. [Google Business Profile API prerequisites](https://developers.google.com/my-business/content/prereqs)
- Closing the Scheduler window hides it to the tray, or minimises it to the taskbar if the tray is unavailable. Scheduling continues while the app is running. Use **Quit TWC Scheduler** from the tray to stop it.
- **Logs** shows recent activity and integration errors. Search messages or dates, filter by severity, or clear the log after confirmation. App data is stored in the Electron user-data directory. **About** shows the installed version and branding.

## Back up and restore

Use **Settings > General > Automatic Backup & Restore**.

- Choose a backup folder and select **Create Backup Now** for an on-demand backup. Enable automatic backups for either a configurable daily local time or a weekly interval. Automatic backups run while the app is running, including in the tray. The weekly check is based on elapsed time since the last successful backup.
- Use **Keep recent backups** to set retention. **Backup History** lists completed and failed attempts and lets you delete completed backups. The Scheduler also attempts a backup before installing an update.
- Select a `.twcbak` file with **Select Backup to Restore** and review the preview. **Restore and Restart** first makes a safety backup, restores the validated data, then restarts the app.
- Current complete backups include schedules, run history, Quiet Hours state, branding, local audio, encrypted account data and Scheduler security state, including certificates, pairings, assignments, system-audio targets and revocation records. Complete restores validate the archive and reconcile durable revocation history. A legacy application-data restore validates and retains current Scheduler security state. Check the restore preview and verify the CA fingerprint, assignments and revocation history after restart.
- The archive key and private-key material use Windows secure storage. Restore under the Windows account and environment that can decrypt the archive and protected state. The Scheduler CA initialization marker stays local so missing initialized certificate state can stop in recovery-required mode. Scheduler backups do not back up the Client's own Windows profile.

- To move schedules and portable settings to another computer, use **Transfer Settings > Export Settings** and **Import Settings**. Reconnect accounts and set up local branding and audio separately on the target computer. Review the import prompt before applying it over existing settings.

## Install and pair the Client

1. In **Settings > LAN Remote**, select **Enable Remote Access**. Under **Client Certificate Enrollment**, check **Restricted bootstrap HTTPS** is Online on port 38945 and **Scheduler identity ready** is displayed. Record the **LAN IP** and leave the Scheduler running.
2. On the second Windows PC, run the official Client installer from its matching **client-v<version>** release. In **Connection Settings**, select a **Nearby Scheduler** or enter the Scheduler LAN IPv4 address in **Scheduler Server Address**. [GitHub Releases](https://github.com/jldems-dev/TWC-Spotify-Scheduler/releases)
3. Use **Export Scheduler Trust File** on the Scheduler and **Import Scheduler Trust File** on the Client. Obtain the Scheduler CA fingerprint directly from the Main Scheduler screen through a separate trusted channel. In **Verify Scheduler Identity**, compare it with the calculated fingerprint and select **Verify and Trust Scheduler** only after confirming the match.
4. Click **Request Secure Enrollment**. The Admin opens **Settings > LAN Remote > Secure Enrollment Requests**, checks the Client comparison code and device information, then selects **Approve**. The Client polls for the issued certificate and proves possession of its key during activation.
5. Confirm **Online — Secure mTLS · Port 38944** on the Client and Online and paired under **Paired Clients** on the Scheduler. Check **Sync Status** and use **Sync now** if needed. The Client retries its saved connection after an app restart or transient interruption when the original Scheduler is reachable.

## Manage Clients and synchronisation

| Managed by the Scheduler | Performed or displayed by the Client |
| --- | --- |
| Spotify authorisation, schedules, date exceptions, default playlist and audio libraries | A LAN dashboard with current status, playback device, next scheduled action, default playlist and today's playlist or exception |
| Sends commands to the authorised Spotify account and its active device | Play, pause, next track, supported device volume and **Change Playlist**. Changing playback does not change the saved default. Previous track is unavailable in the Client. |
| Sets announcement and advertisement assignments and dispatches scheduled occurrences | Plays assigned announcements and advertisements locally, using validated cached files when available or fetching audio for playback |
| Provides a filtered configuration snapshot and the audio needed for assigned schedules | **Sync Status** shows read-only playback settings, schedules, Quiet Hours, exceptions, playlist metadata, audio libraries and assignments. The Client checks for changes and can sync manually. |

The Client can display local Spotify process or media-session status on Windows. Its remote controls still go through the Scheduler, which owns the Spotify authorisation. The Client plays assigned announcement and advertisement files through its own audio output.

In **Settings > LAN Remote > Client Schedule Assignments**, select the **Connected Client**, choose the saved announcement and advertisement schedules and select **Save Assignments**. Under **System Audio**, enable **Stream system audio to Clients** and select **Stream recipients** to share the Scheduler's Windows output mix, including Spotify when it plays through that output. On the Client, check **System Audio > Stream diagnostics**, including starting buffer and frame and recovery statistics. The Scheduler has its own **Stream diagnostics** for capture and delivery.

If the Scheduler goes offline, the Client retains its saved identity and last synchronised configuration. Live controls and new scheduled Client occurrences require a reachable Scheduler. Cached audio speeds up authorised playback when the Scheduler dispatches an occurrence.

## Network and data security

| Port | Purpose |
| --- | --- |
| TCP 38945 | Restricted HTTPS bootstrap for signed enrollment, private polling and activation operations. |
| TCP 38944 | Normal secure Client operations over mTLS, including dashboard, playback controls, configuration and audio. |
| TCP 38942 | Unencrypted compatibility for eligible older Clients and browser remote access. Browser control uses its own access code. |
| UDP 38943 | LAN discovery. Use manual IPv4 entry where broadcast is blocked. |

Use a reachable private IPv4 subnet and scope Windows Firewall allowances to the Private profile and local subnet. Keep these ports off the public internet.

The Client pins the independently verified Scheduler CA and validates the Scheduler leaf chain and the expected LAN address SAN. The Scheduler requires a trusted Client certificate, TLS 1.2 or newer, and an active matching certificate record and pairing authorisation for normal secure operations. Invalid and expired certificates fail TLS validation. Revocation is enforced at the application request boundary, and supported revocation paths also disconnect affected sockets. Bootstrap excludes normal dashboard, playback, configuration and audio endpoints. Secure Client failures stay on the secure transport. Legacy migration uses the original Scheduler and retains the Device ID, assignments and stream targets.

Both apps protect private keys and local credentials with Electron safeStorage under the Windows user profile. The Scheduler reuses its persisted CA and certificate state and the Client preserves its protected Device ID. Electron uses renderer isolation, restricted navigation and sender-checked IPC. On startup, inconsistent identity records can block LAN access pending migration review. Preserve the existing profile and the verified pre-migration backup for review.

Use **Renew Client certificate** when offered within the renewal window. **Revoke Client** in Scheduler **Paired Clients** durably blocks the identity, retaining assignments for review. **Forget Scheduler** on a secure Client waits for the original Scheduler to confirm revocation before clearing local credentials. Check **Revocation history**. For eligible administrative revocations, **Unrevoke** authorises recovery using the original key and a new certificate. Complete it through **Recover Client credentials**. For missing credentials, review **Enrollment diagnostics** and use the supported recovery action when offered. **Recover with a New Device ID**, when available, requires revoking the old identity first, fresh Admin approval and review of assignments for the new ID. Preserve application data, certificate files and the original Scheduler CA during troubleshooting.

## Releases and updates

The versions below come from the source manifests. Published versions and asset availability depend on the GitHub releases.

| App | Source version and tag | Windows release assets |
| --- | --- | --- |
| Scheduler | `1.0.11` in [package.json](package.json), tag `v<version>` | `TWC-Stafford-Music-Scheduler-Setup-<version>.exe`, its `.blockmap`, and `latest.yml` |
| Client | `1.0.4` in [remote-client/package.json](remote-client/package.json), tag `client-v<version>` with a stable numeric version | `TWC-Spotify-Client-Setup.exe` and `client.yml` |

- The [Scheduler workflow](.github/workflows/release.yml) runs on `v*` tags and can also publish or repair assets for an existing tag through manual dispatch. It builds with `npm run release:win`, publishes the Scheduler assets and verifies the downloaded hashes.
- The [Client workflow](.github/workflows/client-release.yml) runs on `client-v*` tags, installs the locked Electron runtime explicitly, packages the x64 installer and verifies the assets and Client update metadata. It publishes Client releases separately and does not mark them as the repository's latest release.
- The two manifests have independent version sequences. Verify the exact Scheduler and Client installer pair, including upgrade and migration from the deployed versions. The source version alone is insufficient evidence of compatibility.
- CI uses its GitHub token for release writes. The Scheduler workflow can replace existing assets and compares local and re-downloaded SHA-256 hashes. The Client workflow leaves an existing release in place, compares SHA-256 when it creates a release and verifies the published `client.yml` version, installer filename, size and base64 SHA-512. The configured installed-app feeds use public GitHub endpoints over HTTPS without a deployment token on either PC. The Client finds stable `client-v*` releases through the public GitHub API and checks that updater metadata matches the selected release. Electron-updater uses the configured metadata and asset checksum for update verification. CI SHA-256 comparisons and updater SHA-512 integrity checks are separate from Authenticode. The repository workflows supply no signing credentials. Verify the installer signature before claiming a signed release.
- `npm run release` runs [release.js](release.js), which stages the whole working tree, commits, pushes to `origin/main` and pushes a release tag. Use the local commands below for release verification. For an approved release, review and stage only intended files, confirm manifest and lockfile versions, verify the target commit and tag are available, and push only the authorised matching tag. Watch the corresponding workflow and confirm the published assets and hashes. Scheduler manual workflow dispatch can publish or replace assets on an existing tag and also requires explicit approval.

**Scheduler updates.** Installed builds check on startup and support **Settings > Updates > Check for Updates**. New versions download in the background. Choose **Restart and Install Update** when ready. Installation does not run automatically on quit.

**Client updates.** Installed Windows builds check on startup and every four hours. Open **Connection Settings > Updates** to check manually. Select **Download and Install** to download the update, then **Install and Restart** once it is ready. The Client can wait for current audio to finish before installing. Older Clients without update support need a one-time manual installer run.

### What's New

Each workflow generates the body for its matching GitHub Release with the application name, version and tag. The generator lists GitHub Releases with the workflow token and finds the closest published same-application tag in the target tag's Git history. It calls GitHub's Generate Release Notes endpoint with that baseline and uses generated PR links for matching squash commits. It builds the entries from commit subjects in that Git range so each app receives only its classified changes. The first release uses history reachable from its tag. GitHub release bodies always include a readable message when there are no classified entries. [GitHub release notes API](https://docs.github.com/en/rest/releases/releases#generate-release-notes-content-for-a-release)

| Commit prefix | Release section |
| --- | --- |
| `feat:` | New Features |
| `perf:`, `refactor:` | Improvements |
| `fix:` | Bug Fixes |
| `security:` | Security Updates |
| `docs:` | Other Changes |

Write the commit subject or squash-merge PR title as a short description of the user-visible change. Unscoped conventional commits are inferred when their changed paths belong to one application. Use `fix(scheduler): …`, `feat(client): …`, or `security(shared): …` for mixed or shared paths. Use `shared` only when the same description applies to both apps. Use separate scoped commits when the descriptions differ. Communicate internal-only changes using `chore:`, `ci:`, `build:`, `test:`, or `style:`. Workflow-only, test-only, lockfile-only and release-housekeeping changes are excluded by path.

Ambiguous or nonconventional changes are skipped and their commit SHAs appear in the workflow log. Some older commits bundle both applications under generic release subjects, so their notes require manual review. Before cutting a tag, scope any new ambiguous commits or squash titles. For an already published release, review skipped commits and add verified user-facing descriptions to the appropriate GitHub Release body. Workflow reruns preserve existing release bodies, including empty ones. Scheduler asset replacement is available through manual dispatch.

Both apps require the matching uploaded installer and update metadata shown in the table. The apps render the categorized Markdown from the matching body and omit the Full Changelog link.

Run `node --test .github/scripts/release-notes.test.cjs release-notes.test.cjs` to check generation and What’s New compatibility locally.

The installed apps read the GitHub Releases API in the main process using a deployment-supplied read credential from `GH_TOKEN` or `GITHUB_TOKEN`, the environment names used by electron-updater's private GitHub provider. For a private repository the credential needs repository Contents read access. Supply it through the deployment environment and keep it out of source, packages and logs. The checked-in update feeds do not provision a runtime credential. What's New uses the local cache when a credential is missing or the request fails. The update feeds, downloads and verification use their existing paths. [GitHub Releases API permissions](https://docs.github.com/en/rest/releases/releases#list-releases)

Open **What's New** in Scheduler **Settings > Updates** or Client **Connection Settings > Updates**. Select the installed version or an available earlier release. The app keeps a bounded, per-app cache in its local profile. It checks for fresh notes on startup and when What's New is opened, normally six hours after the last successful refresh. A pending upgrade prompt can trigger a check sooner on startup. The app records its installed version on the first run with this feature. When a later launch runs a higher installed version and matching notes are available, it opens What's New once and records that version as shown. A failed install leaves the running version unchanged. If notes are missing during an upgrade, the prompt stays pending until the notes become available.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Spotify Desktop is missing or fails to start | Install or repair Spotify Desktop on the Main Scheduler PC and open it from the Start menu to verify it works. If the Scheduler displays the installation prompt, select **Download Spotify**. Check the Scheduler logs for the detected path, launch result, readiness retries, or crash recovery result. |
| Spotify Desktop opens but playback is unavailable | Sign in to Spotify Desktop with the same account authorised in Scheduler Settings. Reconnect Spotify in **Settings > Spotify** if prompted, then check **Playback Device**. If Spotify closes after recovery, reopen it manually after checking the Scheduler logs. |
| Spotify authorisation fails or times out | Check that the Client ID belongs to the app being authorised and that the registered redirect URI matches exactly. Finish in the same browser flow. If port 8888 is occupied, close the program using it and retry. |
| Spotify device is missing or controls are disabled | Start playback in Spotify on a compatible device signed into the authorised account. Check the Playback Device card and account eligibility. Active Quiet Hours, announcements or advertisements can also affect controls. |
| No Scheduler appears, or the Client cannot connect | Check **Settings > LAN Remote** for Online status and copy the current address. Confirm both devices are on the same private subnet. Guest Wi-Fi or client isolation can block communication. Check UDP 38943 for discovery and TCP 38945 for bootstrap and TCP 38944 for secure operations in Windows Firewall. Try the manual address if only discovery fails. |
| Fingerprint mismatch | Stop enrollment. Obtain the trust file and compare with the fingerprint directly from the original Scheduler screen using an independent trusted channel. |
| Enrollment or activation stalled | Confirm bootstrap Online and check **Secure Enrollment Requests** on the Scheduler and **Enrollment diagnostics** on the Client. Resume the saved request on the original Scheduler or request a new one if it expired. |
| Secure connection unavailable after restart | Check the original Scheduler LAN IP, both Windows clocks, TCP 38944 and the Client status. Check revocation history or the offered renewal or recovery action. |
| LAN access needs migration review | Keep the original records and backup intact. Check Scheduler logs and resolve the identity migration issue before retrying LAN Remote. |
| Sync fails or an expected file is missing | Check the saved Scheduler address, pairing and **Sync Status**, then use **Sync now**. Verify the intended schedule is assigned to this Client, the Scheduler still has the enabled audio file and the Client can reach it. A failed file fetch or integrity check can prevent the updated snapshot from being applied. |
| Announcement or advertisement is silent or fails | Preview the file on the Scheduler and check its volume, enabled state, schedule, Quiet Hours and relevant log entries. Check the Windows default output on each computer. For Clients, confirm assignment, sync and online status before the occurrence. |
| Update check, download or installation fails | Confirm this is an installed build, check GitHub connectivity and use the app-specific Updates screen to retry. Verify that the matching tag exposes all expected assets for that app. If the Client is waiting to install, check for active audio. A manual run of the correct Windows installer remains available. |

## Development and local builds

Use Windows and Node.js 22.12 or later in the Node.js 22 line, matching the workflow's Node.js major version and the locked Electron package's minimum. From the repository root in PowerShell, install dependencies and the Electron runtime separately.

```powershell
npm.cmd ci
npm.cmd --prefix remote-client ci
node node_modules/electron/install.js
Test-Path node_modules/electron/dist/electron.exe
```

The final command should return `True`. Run the Scheduler and Client in separate terminals as needed.

```powershell
npm.cmd run dev
npm.cmd run dev:client
```

The Client development command watches its local connection and sync screens. Restart the Client for main-process or preload changes. Restart the Scheduler development process after changes to its served dashboard.

```powershell
npm.cmd test
npm.cmd run build
npm.cmd run release:win
npm.cmd run package:remote:win
npm.cmd run test:certificate-packages
```

Tests compile the Electron modules and cover schedules, OAuth callback validation, backups, LAN pairing, synchronisation, audio playback coordination and Client updates. The production build type-checks and builds the Scheduler renderer and Electron code. The local packaging commands disable publishing. They write the Scheduler installer to `release/` and the Client installer to `release-remote/TWC Spotify Client Setup.exe`. The Windows icon and Poppins fonts are under `assets/`. The Client workflow stages the space-separated local executable under the hyphenated release filename and updates its metadata accordingly. The installer configurations use stable application IDs and do not request user-data deletion. Validate actual data retention on an upgrade before publishing.

## Implementation status

The source and tests cover Scheduler startup and shutdown paths, Spotify OAuth and playback, schedules and recovery, Quiet Hours, announcements and advertisements, logs, backups and the LAN services. Both applications' transport, enrollment, revocation, sync and audio handling share the root test suite. The Client uses CommonJS, has no separate type-check or compile script and is assembled by its packaging command. The certificate package check inspects both generated ASAR archives for required lifecycle code, runtime dependencies and private-key artifacts.

Older design notes under `docs/` describe earlier certificate rollout stages. Follow this README and the operator guide for the current secure workflow. Some certificate card text still describes the manual CSR workflow for an existing paired Client. New Clients use **Secure Enrollment Requests**.

### Release checklist

1. Review the exact source and target versions. Install dependencies from both lockfiles, run the root tests and production build, generate both NSIS installers with publishing disabled, inspect the fresh package contents and compare update metadata with generated assets. Record installer SHA-256 using `Get-FileHash -Algorithm SHA256 -LiteralPath <installer>` and check the metadata SHA-512 against the corresponding installer.
2. On separate Windows PCs, verify first install and upgrade from deployed versions. Check tray and shutdown, Spotify authorisation and playback, schedule and Quiet Hours behavior, assignment sync, local and streamed audio, independent fingerprint verification, enrollment, both restart directions and network recovery.
3. Verify secure rejection, revocation and eligible recovery, migration without lost IDs or assignments, complete and legacy restore, and installed update detection and restart from the appropriate GitHub channel. Check tool and Windows signature results for the actual installers and retain the evidence.
4. Resolve release blockers, including permission for the intended Spotify deployment. Publish only after the checklist is completed and the release is explicitly authorised.

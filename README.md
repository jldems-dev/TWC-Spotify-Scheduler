# TWC Stafford Music Scheduler

**TWC Spotify Scheduler** is the Windows desktop app for administering music schedules, Quiet Hours, announcements and advertisements. **TWC Spotify Client** is a separate Windows app for connecting to the Scheduler, controlling its Spotify playback and playing assigned audio on a Client computer. Both are built with Electron. The Scheduler uses React, TypeScript and Vite.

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
4. Open Spotify on the intended playback device, sign in with the authorised account and start playback so Spotify exposes an active device. Check **Playback Device** on the Scheduler Home page. Spotify requires a Premium account for Web API access, and device support for actions such as volume control varies. [Spotify Web API](https://developer.spotify.com/documentation/web-api)
5. Open **Playlists**, select **Refresh Playlists** if needed, then choose **Set Default** beside the playlist you want to use. Create your first schedule under **Schedule**.

Requested Spotify scopes are `user-read-private`, `user-read-playback-state`, `user-modify-playback-state`, `playlist-read-private` and `playlist-read-collaborative`.

## Use the Scheduler

### Home and playlists

Home shows **Current Status** and track information, **Playback Device**, **Next Scheduled Action**, **Default Playlist** and **Today's Playlist / Exception**. Playback controls act on the Spotify device associated with the authorised account. Refreshing playlists retrieves the account's playlist metadata, including names, artwork and track counts. The Scheduler stores playlist selections locally.

### Schedules and date exceptions

- Create, edit, pause or delete music and Quiet Hours schedules. Use start and end times on selected weekdays, or choose a specific date with no repeat or a daily, weekly, monthly or yearly repeat.
- When a default playlist is configured, music schedules normally use it. Schedules can have their own playlist selection, and a date exception can skip the music start or substitute another playlist. The exception applies to the occurrence's local start date, including an overnight occurrence.
- Music starts the selected playlist and pauses it at the end only if that playlist is still playing. Quiet Hours save the prior playback context and resume playback at the end only when there was previously active playback to restore. An active Quiet Hours period is re-applied on startup or wake.
- The default missed-start policy skips missed music starts. **Settings > General** can instead recover the latest eligible start up to five minutes late. Missed announcements are not replayed. The execution ledger prevents duplicate claims. A crash after a claim can leave that occurrence unplayed.

Times follow the Scheduler computer's Windows local clock and time-zone rules. Date fields use `DD/MM/YYYY` and the time controls use AM/PM. The Client presents Scheduler dates and times in its own local display where applicable.

### Audio Manager

- Import MP3 or WAV files into the separate announcement and advertisement libraries. Edit names and advertisement descriptions, enable or disable entries, set per-file volume and delete files. **Test Announcement** and **Test Advertisement** preview audio on the Scheduler computer.
- Announcements can play on a specific date or at the start and end of a weekly schedule. Advertisements can play at specific weekly times, at random intervals within operating hours or at fixed intervals. A schedule can rotate selected advertisements.
- Scheduled announcements and advertisements play on the Scheduler. When a schedule is assigned to Client computers, the Scheduler can also dispatch the occurrence to those Clients for local playback. Test previews do not dispatch a Client occurrence.
- Under **Settings > Audio**, **Test audio output** sends a tone to the Windows default output. Pause Spotify first and run the test outside Quiet Hours. Listen on the computer to confirm that the tone is audible.

### Settings, tray and diagnostics

- **General** covers Windows startup, starting minimised to the tray at sign-in, missed music starts, pharmacy branding, settings transfer and backups.
- **Spotify**, **Scheduler**, **Audio**, **LAN Remote** and **Updates** cover account connection, scheduler enablement and local time, the audio test, Client access and app updates.
- **Google Business** can fetch business locations and hours, preview imports and turn recurring hours and special dates into schedules and date overrides. It also supports demo data and weekly hours and holiday exception CSV imports. Live access needs an approved Google Cloud project, the Business Profile Account Management and Business Information APIs, a Desktop OAuth client and the `business.manage` scope. When needed, **Advanced OAuth setup** can import the Desktop OAuth JSON and protect its secret with Windows secure storage. Live hours can be refreshed manually or checked at the selected automatic sync interval. Review the preview and any conflicts before applying an import. [Google Business Profile API prerequisites](https://developers.google.com/my-business/content/prereqs)
- Closing the Scheduler window hides it to the tray, or minimises it to the taskbar if the tray is unavailable. Scheduling continues while the app is running. Use **Quit TWC Scheduler** from the tray to stop it.
- **Logs** shows recent activity and integration errors. Search messages or dates, filter by severity, or clear the log after confirmation. App data is stored in the Electron user-data directory. **About** shows the installed version and branding.

## Back up and restore

Use **Settings > General > Automatic Backup & Restore**.

- Choose a backup folder and select **Create Backup Now** for an on-demand backup. Enable automatic backups for either a configurable daily local time or a weekly interval. Automatic backups run while the app is running, including in the tray. The weekly check is based on elapsed time since the last successful backup.
- Use **Keep recent backups** to set retention. **Backup History** lists completed and failed attempts and lets you delete completed backups. The Scheduler also attempts a backup before installing an update.
- Select a `.twcbak` file with **Select Backup to Restore** and review the preview. **Restore and Restart** first makes a safety backup, restores the validated data, then restarts the app.
- Backups include settings, schedules, run history, Quiet Hours state, branding, local audio and encrypted account connection files. Diagnostic logs, temporary files, LAN pairing records and Client assignments are outside the backup file set. The archive key uses Windows secure storage, so restore requires the Windows account and environment that can decrypt it.
- To move schedules and portable settings to another computer, use **Transfer Settings > Export Settings** and **Import Settings**. Reconnect accounts and set up local branding and audio separately on the target computer. Review the import prompt before applying it over existing settings.

## Install and pair the Client

1. On the Scheduler, open **Settings > LAN Remote** and select **Enable Remote Access**. Leave the Scheduler running. Note its **Scheduler address** if you need to enter it manually.
2. On the other Windows computer, run `TWC-Spotify-Client-Setup.exe` from a `client-v<version>` release. The Scheduler's **LAN Remote** tab can also show the published Client installer and its SHA-256 when a compatible release is available. [GitHub Releases](https://github.com/jldems-dev/TWC-Spotify-Scheduler/releases)
3. Open the Client, select the Scheduler from **Nearby Schedulers**, and choose **Request Pairing**. If discovery is unavailable, enter the **Scheduler Server Address** copied from the Scheduler and request pairing there.
4. Match the six-digit code shown by the Client to **Pairing Requests** on the Scheduler and approve it within two minutes. Successful pairing saves a separate Client credential in Windows secure storage. Client credentials expire after 90 days. The displayed request code is separate from the browser controller access code.
5. Let the initial sync finish. Open **Connection Settings > Sync Status** to see the last sync and synchronised configuration, or use **Sync now** to retry. After a restart the Client reuses the saved address and credential, and retries if the Scheduler is temporarily offline.

## Manage Clients and synchronisation

| Managed by the Scheduler | Performed or displayed by the Client |
| --- | --- |
| Spotify authorisation, schedules, date exceptions, default playlist and audio libraries | A LAN dashboard with current status, playback device, next scheduled action, default playlist and today's playlist or exception |
| Sends commands to the authorised Spotify account and its active device | Play, pause, next track, supported device volume and **Change Playlist**. Changing playback does not change the saved default. Previous track is unavailable in the Client. |
| Sets announcement and advertisement assignments and dispatches scheduled occurrences | Plays assigned announcements and advertisements locally, using validated cached files when available or fetching audio for playback |
| Provides a filtered configuration snapshot and the audio needed for assigned schedules | **Sync Status** shows read-only playback settings, schedules, Quiet Hours, exceptions, playlist metadata, audio libraries and assignments. The Client checks for changes and can sync manually. |

The Client can display local Spotify process or media-session status on Windows. Its remote controls still go through the Scheduler, which owns the Spotify authorisation. The Client plays assigned announcement and advertisement files through its own audio output.

In **Settings > LAN Remote**, approve or reject pairing requests, check paired Clients and their IP and last connected time, and revoke individual or all pairings. Use **Client Schedule Assignments** to choose which registered Client receives each audio schedule. Browser controllers can use the Scheduler address and the separate browser access code, which the Admin can show or regenerate. On the Client, **Forget Scheduler** clears the local pairing and requests revocation when the Scheduler is reachable.

If the Scheduler goes offline, the Client retains its encrypted pairing and last synchronised configuration. The live dashboard and remote controls require a reachable Scheduler. A cached file can speed up an authorised playback session. Current production scheduling dispatches new Client audio occurrences from the Scheduler, so cached files alone do not provide autonomous offline playback.

## Network and data security

- Use the same trusted private IPv4 subnet. Discovery uses UDP broadcast on port `38943`. The Scheduler's LAN HTTP service uses TCP port `38942` by default and restricts access to private peers on the selected subnet. Manual address entry can help when broadcast is blocked but HTTP still works.
- LAN HTTP traffic is unencrypted. A peer able to monitor or modify traffic can read or replay credentials, inspect synchronised data or impersonate a device. Keep the service on a trusted private network and keep both ports off the public internet. Scope Windows Firewall allowances to the Private profile and local subnet.
- Electron uses context isolation, sandboxed preload scripts, disabled Node integration in application renderers, sender-checked IPC and restricted navigation. OAuth and Client pairing credentials use Windows secure storage. Scheduler data writes use serialisation and temporary-file rename. These controls protect specific operations and data at rest. LAN transport still uses HTTP.

## Releases and updates

The versions below come from the source manifests. Published versions and asset availability depend on the GitHub releases.

| App | Source version and tag | Windows release assets |
| --- | --- | --- |
| Scheduler | `1.0.11` in [package.json](package.json), tag `v<version>` | `TWC-Stafford-Music-Scheduler-Setup-<version>.exe`, its `.blockmap`, and `latest.yml` |
| Client | `1.0.4` in [remote-client/package.json](remote-client/package.json), tag `client-v<version>` with a stable numeric version | `TWC-Spotify-Client-Setup.exe` and `client.yml` |

- The [Scheduler workflow](.github/workflows/release.yml) runs on `v*` tags and can also publish or repair assets for an existing tag through manual dispatch. It builds with `npm run release:win`, publishes the Scheduler assets and verifies the downloaded hashes.
- The [Client workflow](.github/workflows/client-release.yml) runs on `client-v*` tags, installs the locked Electron runtime explicitly, packages the x64 installer and verifies the assets and Client update metadata. It publishes Client releases separately and does not mark them as the repository's latest release.
- `npm run release` runs [release.js](release.js). After selecting an app and confirming the matching manifest version, it stages the whole working tree, commits, pushes `origin/main`, and creates and pushes the tag. This command publishes through CI. Use the local build commands below for verification without publishing.

**Scheduler updates.** Installed builds check on startup and support **Settings > Updates > Check for Updates**. New versions download in the background. Choose **Restart and Install Update** when ready. Installation does not run automatically on quit.

**Client updates.** Installed Windows builds check on startup and every four hours. Open **Connection Settings > Updates** to check manually and see release notes. Select **Download and Install** to download the update, then **Install and Restart** once it is ready. The Client can wait for current audio to finish before installing. Older Clients without update support need a one-time manual installer run.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Spotify authorisation fails or times out | Check that the Client ID belongs to the app being authorised and that the registered redirect URI matches exactly. Finish in the same browser flow. If port 8888 is occupied, close the program using it and retry. |
| Spotify device is missing or controls are disabled | Start playback in Spotify on a compatible device signed into the authorised account. Check the Playback Device card and account eligibility. Active Quiet Hours, announcements or advertisements can also affect controls. |
| No Scheduler appears, or the Client cannot connect | Check **Settings > LAN Remote** for Online status and copy the current address. Confirm both devices are on the same private subnet. Guest Wi-Fi or client isolation can block communication. Check UDP 38943 for discovery and TCP 38942 for HTTP in Windows Firewall. Try the manual address if only discovery fails. |
| Pairing code expired, was rejected or is missing | Start another request and match the newest code on both computers. Check that the Scheduler supports approval-based pairing. If a saved credential was revoked or has expired, request a new pairing. |
| Sync fails or an expected file is missing | Check the saved Scheduler address, pairing and **Sync Status**, then use **Sync now**. Verify the intended schedule is assigned to this Client, the Scheduler still has the enabled audio file and the Client can reach it. A failed file fetch or integrity check can prevent the updated snapshot from being applied. |
| Announcement or advertisement is silent or fails | Preview the file on the Scheduler and check its volume, enabled state, schedule, Quiet Hours and relevant log entries. Check the Windows default output on each computer. For Clients, confirm assignment, sync and online status before the occurrence. |
| Update check, download or installation fails | Confirm this is an installed build, check GitHub connectivity and use the app-specific Updates screen to retry. Verify that the matching tag exposes all expected assets for that app. If the Client is waiting to install, check for active audio. A manual run of the correct Windows installer remains available. |

## Development and local builds

Use Windows and Node.js 22.12 or later in the Node.js 22 line, matching the workflow's Node.js major version and the locked Electron package's minimum. From the repository root in PowerShell, install dependencies and the Electron runtime separately.

```powershell
npm.cmd ci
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
```

Tests compile the Electron modules and cover schedules, OAuth callback validation, backups, LAN pairing, synchronisation, audio playback coordination and Client updates. The production build type-checks and builds the Scheduler renderer and Electron code. The local packaging commands disable publishing. They write the Scheduler installer to `release/` and the Client installer to `release-remote/TWC Spotify Client Setup.exe`. The Windows icon and Poppins fonts are under `assets/`.

## Implementation status

| Status | Features |
| --- | --- |
| Fully implemented in source | Scheduler dashboard and scheduling, audio libraries and previews, settings transfer, encrypted backups and restore, tray, searchable logs, Client discovery and approval-based pairing, read-only sync views and separate Windows release/update flows |
| Requires configuration or a live environment | Spotify authorisation and playback on an eligible account and device, live Google Business Profile access, Client associations and schedule assignments, same-subnet connectivity, audible output and installation of updates from published releases |
| Outside the current implementation | Autonomous production playback of new scheduled Client audio while the Scheduler is offline, encrypted LAN transport and remote Previous Track in the Client |

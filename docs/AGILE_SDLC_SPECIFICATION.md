# Agile SDLC Specification: Discord Music Bot

**Status:** Derived from the current implementation (December 22, 2026)
**Project:** `discord-music-bot`  
**Runtime:** Node.js 22+, TypeScript, Discord.js, Discord voice libraries

## 1. Purpose and Goals

The Discord Music Bot provides shared audio playback in Discord guild voice channels. Its goals are:

1. Let guild members add and manage media without direct command implementation for each supported service.
2. Keep queues and playback sessions independent for each Discord guild.
3. Provide both prefix-command and interactive queue-panel controls.
4. Produce useful playback, permission, and failure responses.
5. Preserve pending tracks if playback is stopped or a single track fails.
6. Support a reproducible Docker server deployment built from a Git checkout, with configuration and logs retained across container recreation.

This specification describes implemented behavior. Requirements marked **Inferred** are recommendations or interpretations that are not explicitly defined in code or tests.

## 2. Intended Users and Stakeholders

| Role | Needs |
|---|---|
| Guild member | Add media, control playback, view pending tracks, and remove or reorder tracks. |
| Guild administrator | Invite the bot and configure Discord permissions and external executables. |
| Bot operator | Start, monitor, and troubleshoot the process and log files. |
| Developer | Build, test, and extend guild-isolated queue and playback behavior. |

## 3. System Context

The bot listens for Discord message and interaction events. It resolves media through `yt-dlp`, converts streams through `ffmpeg`, and sends audio through `@discordjs/voice`.

### External dependencies

- Discord API and Gateway
- Latest stable `yt-dlp` executable (preferred; keep the Docker build argument at `latest`)
- `ffmpeg` executable
- Latest stable Deno runtime for `yt-dlp` JavaScript support (preferred; keep the Docker build argument at `latest`; Deno is the configured default)
- Optional cookies or browser-cookie configuration
- Discord text-channel and voice-channel permissions

## 4. Current Implemented Features

### 4.1 Command parsing

- Commands use the `'` prefix.
- Command names are case-insensitive.
- Argument text retains its original case.
- Messages without the prefix or command are ignored.

### 4.2 Media resolution

- Accepts direct media URLs or search phrases.
- Uses `yt-dlp --dump-single-json` for metadata resolution.
- `'play <search>` selects and queues the first playable result automatically.
- `'search <query>` returns up to five playable candidates for interactive selection by number or Discord select menu.
- Supports playlist entries when supplied as an array of entries.
- Skips unavailable or unconvertible entries.
- Uses webpage/original URLs, YouTube IDs, or direct HTTP(S) URLs to represent tracks.
- Passes media requests as literal executable arguments rather than shell commands.
- Provides safe user-facing errors for missing `yt-dlp`, timeouts, invalid output, and empty requests.

### 4.3 Guild queue management

- A queue is maintained independently for every guild ID.
- Each queued track has a stable UUID for panel remove and move operations.
- Tracks preserve insertion order.
- Supported operations are enqueue, dequeue, single- or multi-position removal, move, clear, shuffle, and size lookup.
- Command removal uses one-based pending positions, supports inclusive ascending ranges and comma/space-separated compounds, deduplicates overlaps, and rejects invalid or out-of-range requests atomically.
- Queue changes notify playback and panel listeners.

### 4.4 Voice and playback

- The bot joins the requesting user's voice channel.
- Existing ready sessions are reused when the voice channel is unchanged.
- Playback can start, pause, resume, skip, stop, and disconnect.
- `stop` retains queued tracks.
- Leaving the voice channel disconnects and clears the playback session state.
- When no human (non-bot) members remain in the bot's tracked voice channel, a 60-second grace period is scheduled. A human returning cancels it; when it expires, channel occupancy and the active session/channel are checked again before disconnecting. Other bots do not prevent the bot from leaving.
- Automatic leave uses the existing disconnect cleanup and preserves queued tracks. It does not change explicit `stop` or empty-queue behavior.
- Playback displays a compact “Now Playing” embed.
- The next pending track is prefetched with a bounded 384 KiB prefix buffer.
- If a track or pipeline fails, the bot attempts the next queued track.
- The bot supports libopus encoding through `ffmpeg` when available and falls back to raw PCM.

### 4.5 Interactive queue panel

- The panel is an embed with Discord message components.
- It shows the current track and up to ten pending tracks per page.
- Controls include pause/resume, skip, stop, clear, shuffle, arrow-emoji pagination and move controls, remove selected, Play next (move selected pending track to the front), and Play last (move it to the end).
- Track selection remains in the dropdown; no duplicate selected-track embed field is shown. Play next/Play last are disabled when the selected pending track is already at the corresponding endpoint.
- The panel refreshes automatically for queue and playback changes.
- Queue activity resets a 15-minute inactivity expiration timer by default.
- Expired panels are deleted and obsolete panel interactions are rejected.

### 4.6 Permissions and errors

- Playback commands require View Channel, Connect, and Speak voice permissions.
- Queue-panel creation requires text View Channel, Send Messages (or Send Messages in Threads), and Embed Links permissions.
- Command failures are acknowledged with concise Discord replies and detailed server logs.
- Unexpected exceptions and promise rejections are logged.

### 4.7 Logging

- Logs use INFO, WARN, and ERROR levels.
- Entries include timestamps and error causes.
- The default log file is `logs/music-bot.log`.
- Log files are created with private permissions.
- Active logs rotate above 5 MiB and retain three archive levels.

### 4.8 Docker server deployment and operations

- The documented server deployment uses a Git clone of the project and builds the image locally from the checkout. The build prioritizes latest stable `yt-dlp` and Deno by keeping `YT_DLP_VERSION` and `DENO_VERSION` at `latest` and using `docker compose build --pull --no-cache` before starting the service.
- Initial setup requires Docker Engine and the Docker Compose plugin, a server-side `.env` containing `DISCORD_TOKEN`, and the build/start commands documented below.
- To update an existing deployment, the operator runs `git pull --ff-only`, `docker compose build --pull --no-cache`, and `docker compose up -d --force-recreate` from the project checkout. This fetches the latest source and Dockerfile, refreshes the base image, installs latest stable `yt-dlp` and Deno without reusing build cache, and recreates the bot container.
- The `.env` file and named `bot-logs` volume are retained when the container is recreated. `docker compose ps` and `docker compose logs -f music-bot` are the documented status and log checks.
- `docker compose pull` only downloads prebuilt images; it does not fetch repository source or a Dockerfile. The documented workflow builds from the Git checkout and does not rely on a prebuilt image registry or CI publishing workflow.
- The service has an `unless-stopped` restart policy, publishes no inbound ports, and requires outbound connectivity to Discord and media providers, including UDP for Discord voice.

## 5. Functional Requirements

### FR-1: Command handling

- **FR-1.1:** The bot shall ignore messages from bots and messages outside guilds.
- **FR-1.2:** The bot shall parse only `'`-prefixed commands.
- **FR-1.3:** The bot shall support the commands and aliases listed in the README.

### FR-2: Media requests

- **FR-2.1:** `'play` shall require the requester to be in a voice channel.
- **FR-2.2:** `'play <URL or search>` shall resolve URL/playlist media through the media resolver, or automatically select the first playable text-search result.
- **FR-2.3:** `'search <query>` shall require a non-empty query, present up to five playable results, and queue only the result selected by the requester.
- **FR-2.4:** Empty or unusable search results shall return a user-facing message without changing the queue.
- **FR-2.5:** The bot shall add resolved media to the requesting guild's queue and start playback.
- **FR-2.6:** `'play` without a request shall start existing queue playback when the requester is in a permitted voice channel.

### FR-3: Playback

- **FR-3.1:** Playback state shall be isolated per guild.
- **FR-3.2:** Pause shall leave the queue unchanged and resume shall continue the current track.
- **FR-3.3:** Skip shall remove or bypass the current pipeline and continue to the next pending track when available.
- **FR-3.4:** Stop shall stop the current pipeline and retain all pending tracks.
- **FR-3.5:** Leave shall disconnect the voice session.
- **FR-3.6:** Queue removal shall not remove an unrelated guild's track.
- **FR-3.7:** Remove commands shall accept one-based pending positions, inclusive ascending ranges, and comma- or whitespace-separated compounds; duplicates shall be deduplicated, and any invalid or out-of-bounds position shall reject the entire request without mutation.
- **FR-3.8:** When Discord voice-state updates show that no human members remain in the bot's tracked voice channel, the bot shall schedule a 60-second grace period. A human returning during that period shall cancel the pending disconnect; on expiry, the bot shall re-check human occupancy and that the same guild session is still active in the tracked channel before disconnecting. Other bots shall not count as humans or prevent leaving. Automatic leave shall reuse disconnect cleanup and preserve queued tracks without changing `stop` or empty-queue behavior.

### FR-4: Queue panel

- **FR-4.1:** The panel shall display current and pending tracks.
- **FR-4.2:** Pending tracks shall be presented in pages of ten.
- **FR-4.3:** The panel shall retain the selected current or pending track in the dropdown selection state without a separate selected-track embed field.
- **FR-4.4:** Panel actions shall update queue and playback state and refresh the panel.
- **FR-4.5:** Interactions for obsolete, wrong-channel, or wrong-message panels shall be rejected.
- **FR-4.6:** Play next and Play last shall move the selected pending track to the front or end of the pending queue and be disabled at the matching endpoint.
- **FR-4.7:** Move and pagination controls shall use arrow emojis instead of text labels.

### FR-5: Observability

- **FR-5.1:** The bot shall emit logs for startup, media lookup, voice connection, playback, panel failures, and uncaught errors.
- **FR-5.2:** The bot shall rotate and bound log storage.

### FR-6: Docker deployment operations

- **FR-6.1:** The deployment procedure shall use a Git clone on the server so source and Dockerfile updates can be fetched with `git pull --ff-only`.
- **FR-6.2:** Initial deployment shall build the service with `docker compose build --pull --no-cache` and start it with `docker compose up -d`.
- **FR-6.3:** Updating an existing deployment shall run `git pull --ff-only`, `docker compose build --pull --no-cache`, and `docker compose up -d --force-recreate` from the project checkout.
- **FR-6.4:** Container recreation shall retain the server's `.env` file and the persistent `bot-logs` volume.
- **FR-6.5:** Operators shall be able to check service status and follow application logs using `docker compose ps` and `docker compose logs -f music-bot`.
- **FR-6.6:** Documentation shall distinguish fetching source from pulling a prebuilt image: `docker compose pull` does not fetch source code or a Dockerfile.
- **FR-6.7:** Docker builds shall prioritize latest stable `yt-dlp` and Deno by keeping `YT_DLP_VERSION` and `DENO_VERSION` set to `latest`; documented release builds shall disable cache to avoid retaining older installed versions.

## 6. Non-Functional Requirements

| Area | Requirement |
|---|---|
| Scalability | Guild state is held in memory and isolated by Discord guild ID. |
| Security | Secrets should remain in environment files excluded by Git. Discord, text, and voice permissions must be checked before operations. Search input is passed as a literal argument. |
| Reliability | Upstream media failures should not crash the bot; the next track should be attempted where possible. |
| Performance | Media lookup and voice connection occur concurrently for `'play`. Prefetch uses a bounded prefix to limit memory use. |
| Maintainability | Source is strict TypeScript and builds to Node.js ES modules. Unit tests exercise compiled output. |
| Availability | Unexpected process errors are logged and the Discord client is closed before controlled shutdown. |
| Privacy | Stream URLs are omitted or redacted from selected log details. |

## 7. User Stories and Acceptance Criteria

### US-1: Play media

**As a** guild member, **I want** to play a URL, automatically choose a search result, or select a result interactively, **so that** a track can be shared with the voice channel.

- The request comes from a guild member in a permitted voice channel.
- Processing is acknowledged before resolution completes.
- `'play <search>` queues the first playable result; `'search <query>` displays up to five choices and queues only the selected result.
- Direct URL and playlist requests retain their existing resolution behavior.
- An empty or invalid request receives a clear response.

### US-2: Control playback

**As a** listener, **I want** pause, resume, skip, and stop controls, **so that** I can manage a shared session.

- Each action reports whether it succeeded or could not apply.
- Stop does not clear pending tracks.
- Skip continues in queue order.

### US-3: Manage the queue

**As a** guild member, **I want** to remove or reorder pending tracks, **so that** I can correct the queue.

- Removal can be performed by one-based position, inclusive range, compound positions/ranges, or interactive selection; command removal is all-or-nothing.
- Moving is bounded to valid queue positions.
- Play next and Play last move the selected pending track to the front or end of the queue.
- Clearing and shuffling affect only the selected guild.

### US-4: Review queue state

**As a** listener, **I want** an interactive queue panel, **so that** I can see and control the current and pending tracks.

- The panel shows current state and ten-track pages.
- The dropdown marks the selected track; arrow emojis represent move and pagination controls.
- Queue and playback updates refresh it.
- It expires after inactivity and deletes its Discord message.

### US-5: Diagnose failures

**As a** bot operator, **I want** structured logs, **so that** I can identify media, permissions, voice, or process failures.

- Errors contain timestamps and relevant context.
- Logs rotate and preserve bounded archives.

### US-6: Update the Docker server deployment

**As a** bot operator, **I want** to update the server from its Git checkout and rebuild the container, **so that** the deployment uses the latest project source without losing configuration or persisted logs.

- Initial setup clones the repository, configures `.env`, builds with `docker compose build --pull --no-cache`, and starts with `docker compose up -d`.
- An update runs `git pull --ff-only`, `docker compose build --pull --no-cache`, and `docker compose up -d --force-recreate` from the checkout to install current stable `yt-dlp` and Deno releases.
- The update rebuilds from the fetched source and Dockerfile, while `.env` and the `bot-logs` volume remain available.
- The operator can verify the service with `docker compose ps` and inspect logs with `docker compose logs -f music-bot`.
- The procedure does not instruct operators to use `docker compose pull` to fetch source; no prebuilt image publishing or CI workflow is specified.

### US-7: Automatically leave an empty voice channel

**As a** bot operator, **I want** the bot to leave after a voice channel has been without human listeners for a grace period, **so that** it does not remain connected unnecessarily.

- A Discord voice-state update that leaves the bot's tracked channel with no human members starts a 60-second grace period; other bots do not prevent the timer.
- A human returning before the timer expires cancels the pending leave.
- On expiry, current human occupancy and the active session/channel are checked again; a stale timer does not disconnect a replaced or moved session.
- Automatic disconnect uses existing cleanup and retains queued tracks. Explicit `stop` and empty-queue behavior remain unchanged.

## 8. Configuration Requirements

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `DISCORD_TOKEN` | Yes | None | Discord bot authentication. |
| `YTDLP_PATH` | No | `yt-dlp` | `yt-dlp` executable path. |
| `FFMPEG_PATH` | No | `ffmpeg` | `ffmpeg` executable path. |
| `YTDLP_JS_RUNTIME` | No | `deno` | JavaScript runtime passed to `yt-dlp`. |
| `YTDLP_COOKIES` | No | None | Optional cookies file. |
| `YTDLP_COOKIES_FROM_BROWSER` | No | None | Optional browser from which to load cookies. |
| `LOG_FILE` | No | `logs/music-bot.log` | Log file location. |

## 9. Assumptions

- One bot process serves one or more Discord guilds.
- State is ephemeral and is lost when the process restarts.
- Track availability and playback compatibility depend on external media services and `yt-dlp` support.
- Guild members interact through text channels and may control playback regardless of shared voice membership. **Inferred.**
- Queue panel expiration inactivity is reset by queue activity and panel refresh activity.
- Docker server operators maintain a Git clone of the project and run deployment/update commands from that checkout. The current documented deployment builds locally; it does not assume a GHCR image or CI image-publishing workflow.
- The server's `.env` file is kept outside the image build/recreation lifecycle, and the named `bot-logs` volume is retained unless explicitly removed.

## 10. Constraints

- Node.js 22.12 or newer is declared in package metadata.
- External executables must be available locally.
- Discord permission configuration may block playback or panel actions.
- The implementation does not store persistent queues, users, or playback history.
- Source is TypeScript; tests execute the compiled `dist` modules.
- Panel and queue state are held in process memory.

## 11. Known Gaps and Risks

The repository evidence identifies the following items that should be addressed in future Agile work:

1. **No first-class test of Discord command dispatch:** command parsing is tested, but Discord message dispatch is not an isolated unit in the test suite.
2. **No persistent queue or session recovery:** restarting the process loses guild queues and sessions.
3. **No authorization model:** the implementation does not identify role-based owner or DJ permissions.
4. **No song duration or end-time metadata:** the current panel shows title and artist but not duration or position.
5. **External media dependency:** candidate availability and metadata depend on `yt-dlp` and upstream media providers; no live external media integration test is run.
6. **No automated external media integration test:** tests use fixture executables rather than live services.
7. **Discord permissions and external executable availability remain deployment concerns.**
8. **Panel expiry and process restart behavior are in-memory and are not persisted.**

## 12. Music Search Commands

**Status: Implemented.**

### 12.1 Purpose and behavior

`'play <search>` automatically queues the first playable candidate. `'search <query>` retrieves up to five candidates and lets the requester choose by number reply or Discord select menu. Direct URLs and playlists submitted to `'play` retain the existing resolver path.

1. `'play` and `'search` validate the requester’s voice channel and permissions before media lookup; `'search` without a query returns a usage response without lookup.
2. `'play` distinguishes direct URLs/playlists from text search; URLs and playlists retain the `resolveTracks` path.
3. Text search resolves with `yt-dlp` as `ytsearch5:<request>` and drops entries without a usable media URL.
4. `'play <search>` selects the first candidate; `'search` shows numbered candidates and a select menu, with `cancel`/`c` support.
5. Interactive selection enqueues exactly one candidate, connects if needed, and starts playback. Cancellation, timeout, and no usable results do not enqueue.

### 12.2 Media API and yt-dlp arguments

Add `resolveSearchCandidates(request: string, limit?: number): Promise<Track[]>`, bounded to 3-5 candidates and defaulting to 5. Use `--dump-single-json`, `--no-warnings`, `--ignore-errors`, `--flat-playlist`, runtime/authentication arguments, and `--` before the final `ytsearchN:<request>` argument. Reuse `toTrack` normalization and the existing `MediaRequestError` and subprocess protections. Never interpolate search text into a shell command.

### 12.3 Interaction state

Use a small in-memory session map scoped by guild, original channel, and requester:

```text
SearchSession {
  guildId, channelId, requesterId,
  candidates: readonly Track[], expiresAt,
  collector or timeout handle
}
```

A Discord `createMessageCollector` or `MessageCreate` filter should require an exact guild/channel/requester match. Normalize text such as whitespace and numeric replies; reject out-of-range or unrelated text without changing the queue. The session expires after 30 seconds of inactivity, is cleared after selection/cancellation, and is bounded to one active prompt per requester/channel. Discord select-menu interactions should verify guild, channel, message, and custom ID, matching the existing panel guard pattern.

### 12.4 Functional acceptance criteria

- A plain search returns at most five candidates; direct URLs and playlists submitted to `'play` do not trigger the search prompt.
- `'search` is query-only; direct media links are directed to `'play`.
- `'play <search>` enqueues the first playable candidate without a picker prompt.
- `'search <query>` shows at most five playable candidates; replying `3` or selecting candidate three queues only that candidate and starts playback.
- Calling `'search` without a query shows usage; no usable results produce a clear message without queue mutation.
- `cancel` or `c` enqueues nothing.
- Other users, channels, and guilds cannot select the prompt.
- Replies after timeout or cancellation are ignored.
- Missing `yt-dlp`, malformed output, lookup timeout, and no-result searches produce safe Discord replies and detailed logs.
- Candidate stream URLs are not displayed or logged.

### 12.5 Implementation sequence and tests

1. Add the pure candidate resolver and fixture tests for `ytsearchN:`, argument safety, normalization, limits, and empty/malformed results.
2. Add a pure number/text reply parser and tests for valid, cancel, out-of-range, and unrelated input.
3. Add a guild/channel/requester-scoped session manager with timeout and cleanup tests.
4. Integrate first-result selection into plain-text `'play` and interactive selection into `'search`, while retaining URL/playlist behavior.
5. Provide both number replies and a select menu for the same selection behavior.

## 13. Test Coverage Summary

| Area | Verified Behavior |
|---|---|
| Commands | Prefix parsing, case handling, ignored messages, `search` command parsing. |
| Media | Playlist normalization, playable candidate filtering, safe argument handling, stream URL validation, safe errors. |
| Queue | Guild isolation, order, search URL preservation, remove, clear, shuffle, move, stable IDs, change notifications. |
| Playback | Now-playing embed fallback and URL validation; automatic leave after 60 seconds without humans, cancellation when a human returns, expiry occupancy/session rechecks, bot exclusion, and stale-session protection. |
| Prefetch | Bounded buffer, cancellation, streaming, and upstream failures. |
| Panel | Automatic refresh, inactivity expiry, pagination, selection, and obsolete interactions. |
| Logging | Timestamp formatting, private permissions, cause logging, and rotation archives. |

## 14. Proposed Agile Delivery Backlog

Future work should be sequenced by priority:

1. Add role-based playback authorization and configurable DJ roles.
2. Add persistent queue options or a documented restart policy.
3. Expand integration tests for Discord events and live voice pipelines.
4. Add track duration, elapsed position, and richer queue metadata.
5. Improve media-source validation and configurable search defaults.
6. Add health checks and deployable configuration validation.
7. Add metrics for voice startup, prefetch hit rate, and media failures.

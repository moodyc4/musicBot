# Discord Music Bot

A Discord guild music bot that accepts URL or search requests, maintains a separate queue per server, and streams audio through a Discord voice channel. The bot uses TypeScript and Discord.js, with `yt-dlp` for media resolution and `ffmpeg` for audio conversion.

## Features

- Queue direct URLs and automatically play the first result for text searches with the `'play` command.
- Choose from up to five results with the interactive `'search` command.
- Playlist resolution, where supported by `yt-dlp`.
- Per-guild queue isolation, ordered playback, pause, resume, skip, stop, and leave controls.
- Automatically leave a voice channel after 60 seconds without human members; returning humans cancel the departure.
- Interactive queue panel with pagination and controls for shuffle, clear, remove, move, and playback.
- Buffered prefetching for the next track.
- Permission checks for text and voice channels.
- Timestamped file logging with rotation and bounded archives.

## Commands

| Command | Aliases | Purpose |
|---|---|---|
| `'help` |  | Show available commands. |
| `'play <URL or search>` | `'p`, `'a`, `'add` | Play a URL/playlist or automatically queue the first text-search result. |
| `'search <query>` |  | Show up to five search results; choose by number or select menu to queue and play. |
| `'join` | `'j` | Join the user's current voice channel. |
| `'leave` |  | Disconnect from voice. |
| `'skip` | `'s`, `'sk` | Skip the current track. |
| `'pause` |  | Pause playback. |
| `'resume` |  | Resume playback. |
| `'stop` |  | Stop playback while retaining pending tracks. |
| `'queue` | `'q` | Open or refresh the interactive queue panel. |
| `'remove <positions/ranges>` | `'r`, `'rm` | Remove pending tracks by one-based position or inclusive range, e.g. `'rm 1-3, 5`. Commas and spaces may be combined. |

Queue removal targets pending tracks only (not the currently playing track). Repeated or overlapping positions are removed once; if any position is invalid or outside the queue, the entire request is rejected without removing tracks.

## Requirements

- Linux environment
- Node.js 22.12 or newer
- Discord bot token
- Latest stable `yt-dlp` and Deno releases are preferred; Deno is the default JavaScript runtime for `yt-dlp`.
- `ffmpeg`

## Setup

1. Install the latest stable `yt-dlp` and Deno releases using their official installation methods, then install Node dependencies:

   ```sh
   npm install
   ```

2. Create a Discord application and bot, invite it to the guild, and grant the required channel permissions.

3. Configure environment variables in `.env`:

   ```dotenv
   DISCORD_TOKEN=<bot-token>
   YTDLP_PATH=yt-dlp
   FFMPEG_PATH=ffmpeg
   YTDLP_JS_RUNTIME=deno
   YTDLP_COOKIES=/optional/path/to/cookies.txt
   YTDLP_COOKIES_FROM_BROWSER=<optional-browser-name>
   LOG_FILE=logs/music-bot.log
   ```

   `YTDLP_COOKIES` and `YTDLP_COOKIES_FROM_BROWSER` are optional. `FFMPEG_PATH` and `YTDLP_PATH` default to executable names on `PATH`.

4. Build and run:

   ```sh
   npm run build
   npm start
   ```

For development, run `npm run dev`.

## Docker deployment (Debian)

The production image uses Node.js 22 on Debian Bookworm and prioritizes the latest stable `yt-dlp` and Deno releases, along with FFmpeg. It runs the bot as an unprivileged user and stores rotated logs in a named Docker volume. The image build runs `npm test`; the runtime image contains only production Node dependencies and compiled output. Docker Compose passes `latest` for both `YT_DLP_VERSION` and `DENO_VERSION`; avoid pinning these build arguments unless a known compatibility issue requires it.

1. Install Docker Engine and the Docker Compose plugin on the Debian server.
2. Clone this project onto the server, then create `.env` from the example file. A Git clone is required for the update procedure below; a plain file copy cannot be updated with `git pull`.

   ```sh
   cp .env.example .env
   ```

   Edit `.env` and set `DISCORD_TOKEN` to your bot token.

   Do not commit or share this file.

3. Build and start the bot:

   ```sh
   docker compose build --pull --no-cache
   docker compose up -d
   ```

4. Check startup output and follow logs:

   ```sh
   docker compose ps
   docker compose logs -f music-bot
   ```

To update an existing server deployment, run these commands from the project checkout on the server:

```sh
git pull --ff-only
docker compose build --pull --no-cache
docker compose up -d --force-recreate
```

The first command fetches the latest source and Dockerfile from GitHub. The second refreshes the base image and rebuilds without cache so the latest stable `yt-dlp` and Deno releases are installed. The third recreates the bot container. Your server's `.env` and the persistent `bot-logs` volume are kept. Check the update with `docker compose ps` and `docker compose logs -f music-bot`.

`docker compose pull` does not fetch source code or a Dockerfile; it only downloads a prebuilt container image. This deployment builds locally from the Git checkout, so use the update commands above. Stop it with `docker compose down`. The `unless-stopped` restart policy brings the bot back after a container or server restart. Log files persist in the `bot-logs` volume; remove that volume only if you also want to delete the logs.

No inbound port is published. The server/container needs outbound access to Discord and media providers, including UDP traffic for Discord voice. Queues and active playback are in memory and will not survive a restart. Optional `YTDLP_COOKIES` files must be mounted into the container separately and the variable must point to their in-container path.

## Quality and Tests

Run the complete build and test suite with:

```sh
npm test
```

Tests cover command parsing, media resolution, interactive search sessions, guild-isolated queue behavior, bounded prefetching, playback and automatic voice-channel leave, now-playing payloads, queue panel behavior, and log rotation. Discord command dispatch itself is not covered by a first-class integration test yet.

## Documentation

See [docs/AGILE_SDLC_SPECIFICATION.md](docs/AGILE_SDLC_SPECIFICATION.md) for the Agile SDLC specification, acceptance criteria, assumptions, dependencies, constraints, and known gaps.

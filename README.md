# Discord Music Bot

A Discord guild music bot that accepts URL or search requests, maintains a separate queue per server, and streams audio through a Discord voice channel. The bot uses TypeScript and Discord.js, with `yt-dlp` for media resolution and `ffmpeg` for audio conversion.

## Features

- Queue URL or `yt-dlp` search requests with the `'` command prefix.
- Search and playlist resolution, where supported by `yt-dlp`.
- Per-guild queue isolation, ordered playback, pause, resume, skip, stop, and leave controls.
- Interactive queue panel with pagination and controls for shuffle, clear, remove, move, and playback.
- Buffered prefetching for the next track.
- Permission checks for text and voice channels.
- Timestamped file logging with rotation and bounded archives.

## Commands

| Command | Aliases | Purpose |
|---|---|---|
| `'help` |  | Show available commands. |
| `'play <URL or search>` | `'p`, `'a`, `'add` | Resolve and queue media; starts playback when connected. |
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
- `yt-dlp`, `ffmpeg`, and the runtime required by the configured `yt-dlp` JavaScript runtime (Deno by default)

## Setup

1. Install Node dependencies:

   ```sh
   npm install
   ```

2. Create a Discord application and bot, invite it to the guild, and grant the required channel permissions.

3. Configure environment variables in `.env` or `secret.env`:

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

## Quality and Tests

Run the complete build and test suite with:

```sh
npm test
```

Tests cover command parsing, media resolution, queue behavior, bounded prefetching, now-playing payloads, queue panel behavior, and log rotation.

## Documentation

See [docs/AGILE_SDLC_SPECIFICATION.md](docs/AGILE_SDLC_SPECIFICATION.md) for the Agile SDLC specification, acceptance criteria, assumptions, dependencies, constraints, and known gaps.

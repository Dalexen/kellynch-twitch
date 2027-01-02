# Kellynch Twitch

**Twitch Downloader** (codename Kellynch): saves Twitch streams on your home
server, ready for [Jellyfin](https://jellyfin.org/). Paste a creator's link and
choose what you want: live streams while they happen, past streams, and new
ones from now on.

- **Live streams** are recorded within a minute of starting, without Twitch's
  advert breaks. If the connection breaks or the server restarts, the parts are
  joined. When the stream is over, the complete past stream can take the
  recording's place (unless Twitch muted parts of it).
- **Past streams**: the latest few, everything since a date, or everything
  still on Twitch. Also highlights, uploaded videos and the most watched clips.
- **Archives**: older streams that others kept on YouTube or archive.org, by
  video, playlist or channel. The app finds out when each one was streamed and
  files it with the creator's other streams, in the order they happened. They
  come one at a time, with rests, and wait when YouTube asks for a pause.
- **Single videos and clips** by their link, whole or from one moment to another.
- **For each channel**: quality (best to 160p, or sound only), chat saved as
  subtitles, a chapter for each game, only or never some titles and games,
  shortest and longest length, and how much to keep (everything, the newest
  few, or some days).
- **Jellyfin** shows each channel as a show with a season for each year, with
  titles, dates, games, pictures and posters. Connect it with a six-digit code
  and new videos appear by themselves.
- **Settings**: downloads at once, speed limit, hours for past streams, and
  how much of the disk always stays free.
- **Progress elsewhere**: with `SHARE_PROGRESS` set to `true`, `/progress` tells
  another page on your network how far the archives are (JSON, no sign-in).
- **Sign in with your home account** ([Accounts](https://github.com/Dalexen/gracechurch-accounts)
  or [WebMail](https://github.com/Dalexen/pemberley-webmail)), or the app's own
  admin password.
- Updates itself from GitHub releases (Updates page, for administrators), and
  its download tools every day.
- Plain Node.js with no npm packages; every part is commented.

No Twitch account is needed. What only subscribers can watch isn't downloaded,
and Twitch lists at most the newest 100 videos of each kind. Save streams for
your own viewing and respect the creators' rights. This project isn't connected
with Twitch.

## Install on ZimaOS / CasaOS

App Store › Custom install › Import, paste [`zimaos/compose.yaml`](zimaos/compose.yaml),
Install. Then open `http://<server>:8102`.

- Set `TZ` to your time zone before the first download: dates and episode
  numbers use it.
- Videos go to `/DATA/Media/Twitch`. In Jellyfin, add that folder as a library
  of the kind **Shows**, and untick all metadata and image downloaders for it:
  every video comes with its own details, and an online lookup would mix up a
  channel with a TV show of the same name.
- To connect Jellyfin, open **Settings** in the app, enter Jellyfin's address,
  and type the code you get into Jellyfin's **Quick Connect**.

## How it's laid out

```
Twitch/
  Grian/
    tvshow.nfo  poster.jpg  backdrop.jpg
    Season 2026/
      Grian - S2026E12301403 - Playing a Scawy Game.mp4      month, day, time
      Grian - S2026E12301403 - Playing a Scawy Game.nfo
      Grian - S2026E12301403 - Playing a Scawy Game-thumb.jpg
      Grian - S2026E12301403 - Playing a Scawy Game.Chat.en.srt
    Season 00/                                               clips
```

| File | What it does |
|---|---|
| `app/server.js` | the pages and forms |
| `app/lib/engine.js` | watches channels, records, downloads, tidies up |
| `app/lib/twitch.js` | asks Twitch what there is |
| `app/lib/rules.js` | a channel's options and what they choose |
| `app/lib/tools.js` | installs and updates streamlink and yt-dlp |
| `app/lib/archives.js` | lists of archived streams, and downloading them calmly |
| `app/lib/sources.js` | reads links, titles and dates on YouTube and archive.org |
| `app/lib/chat.js` | chat, live and past, to subtitles |
| `app/lib/jellyfin.js` | names, descriptions, pictures; telling Jellyfin |
| `app/lib/signin.js` | signing in with Accounts, WebMail or a password |

The work of downloading is done by [streamlink](https://streamlink.github.io/),
[yt-dlp](https://github.com/yt-dlp/yt-dlp) and [ffmpeg](https://ffmpeg.org/).

## Tests

```sh
node --test test/unit.js     # links, choices, names, chat
node test/end-to-end.js      # the whole app with a pretend Twitch (needs ffmpeg)
JELLYFIN_IMAGE=jellyfin/jellyfin node test/end-to-end.js     # with a real Jellyfin in Docker
```

MIT license.

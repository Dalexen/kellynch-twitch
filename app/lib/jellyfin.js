'use strict';
// ============================================================================
// jellyfin.js — saves videos the way Jellyfin likes them, as TV shows:
//
//   Grian/                         a show for each channel
//     tvshow.nfo  poster.jpg  backdrop.jpg
//     Season 2026/                 a season for each year (Season 00: clips)
//       Grian - S2026E12302103 - Playing a Scawy Game.mp4       (month, day, time)
//       Grian - S2026E12302103 - Playing a Scawy Game.nfo       title, date, games
//       Grian - S2026E12302103 - Playing a Scawy Game-thumb.jpg
//       Grian - S2026E12302103 - Playing a Scawy Game.Chat.en.srt
//
// and tells Jellyfin to look for new videos (if it's connected on the Settings
// page). Without that, Jellyfin finds them at its next library scan.
// ============================================================================
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const store = require('./store');
const { run } = require('./tools');

const pad = (n, l = 2) => String(n).padStart(l, '0');
// Text that is safe inside XML: escaped, and without control characters XML doesn't allow.
const xml = (t) => String(t ?? '').replace(/[^\x09\x0A\x0D\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// A name for a file or folder: without characters Windows or Samba refuse, at most `max` bytes.
function fileName(text, max = 150) {
  let s = String(text || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/[<>"|?*]/g, '').replace(/\s*[:/\\]\s*/g, ' - ').replace(/\s+/g, ' ').trim();
  while (Buffer.byteLength(s) > max) s = [...s].slice(0, -1).join('');
  return s.replace(/^[.\s-]+|[.\s]+$/g, '');
}
// The show's folder: the channel's name; with its address too when the name has other letters (日本語 (login)).
function showName(channel, login) {
  const name = fileName(channel, 80);
  return !name || name.toLowerCase() === login ? name || login : `${name} (${login})`;
}
// Give a new file or folder to Jellyfin's user, if one was set.
function own(p) {
  if (config.UID === undefined || !process.getuid || process.getuid() !== 0) return;
  try { fs.chownSync(p, config.UID, config.GID === undefined ? config.UID : config.GID); } catch { /* the disk doesn't do owners */ }
}
function makeFolder(p) {
  const first = fs.mkdirSync(p, { recursive: true });
  if (!first) return;
  for (let d = p; d.length >= first.length; d = path.dirname(d)) own(d);
}
function write(file, text) { fs.writeFileSync(file, text); own(file); }

const full = (rel) => path.join(config.MEDIA_DIR, rel);

// Where a video goes: its season, episode number and file name (without extension).
// taken(season, episode): is that number another video's already?
function place(v, taken) {
  const show = v.show || showName(v.channel, v.login);
  const d = new Date(v.startedAt);
  let season;
  let episode;
  if (v.kind === 'clip') {
    season = 0;
    for (episode = 1; taken(season, episode); episode++);
  } else {
    season = d.getFullYear();
    const t = new Date(d);
    const number = () => Number(`${t.getMonth() + 1}${pad(t.getDate())}${pad(t.getHours())}${pad(t.getMinutes())}`);
    while (taken(season, number()) && t.getFullYear() === season) t.setMinutes(t.getMinutes() + 1);
    episode = number();
  }
  const folder = season ? `Season ${season}` : 'Season 00';
  const code = season ? `S${season}E${pad(episode, 8)}` : `S00E${pad(episode, 3)}`;
  return { show, season, episode, base: path.join(show, folder, `${show} - ${code} - ${fileName(v.title, 130) || 'Untitled'}`) };
}

// Every file that belongs to a saved video (rel: its file inside the media folder).
function filesOf(rel) {
  const base = rel.replace(/\.(mp4|m4a|mkv)$/i, '');
  return [rel, `${base}.nfo`, `${base}-thumb.jpg`, `${base}.Chat.en.srt`].map(full);
}
function removeFiles(rel) {
  const files = filesOf(rel);
  for (const f of files) fs.rmSync(f, { force: true });
  // A season (or show) that has only this app's own small files left goes too.
  const ours = /^(tvshow|season)\.nfo$|^(poster|backdrop)\.\w+$/;
  const season = path.dirname(files[0]);
  for (const dir of [season, path.dirname(season)]) {
    if (dir === config.MEDIA_DIR || !dir.startsWith(config.MEDIA_DIR + path.sep)) break;
    let left;
    try { left = fs.readdirSync(dir); } catch { break; }
    if (!left.every((f) => ours.test(f))) break;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function picture(url, dest) {
  if (!url) return false;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
    if (!r.ok || !/^image\//.test(r.headers.get('content-type') || '') || /404_processing|\/_404\//.test(r.url)) return false;
    write(dest, Buffer.from(await r.arrayBuffer()));
    return true;
  } catch { return false; }
}

// The show itself: what it's about, a poster and a backdrop. Files that are there
// already are left alone, so you can put in your own. No <lockdata> here: Jellyfin passes a
// show's lock on to every later video, and then never reads that video's own description.
// One at a time: two videos of a channel can be finished at the same moment.
let last = Promise.resolve();
const prepareShow = (show, channel) => { last = last.catch(() => {}).then(() => makeShow(show, channel)); return last; };
async function makeShow(show, channel) {
  const dir = full(show);
  makeFolder(dir);
  const nfo = path.join(dir, 'tvshow.nfo');
  if (!fs.existsSync(nfo)) {
    write(nfo, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<tvshow>
  <title>${xml(channel.name)}</title>
  <plot>${xml(channel.about || `${channel.name}'s streams on Twitch.`)}</plot>
  <studio>Twitch</studio>
  <uniqueid type="twitch" default="true">${xml(channel.id || channel.login)}</uniqueid>
</tvshow>
`);
  }
  const files = fs.readdirSync(dir);
  const missing = (name) => !files.some((f) => f.startsWith(`${name}.`));
  if (missing('poster') && channel.picture) {
    const icon = path.join(dir, '.icon');
    if (await picture(channel.picture, icon)) {
      await poster(icon, path.join(dir, 'poster.jpg'), channel).catch(() => fs.copyFileSync(icon, path.join(dir, 'poster.jpg')));
      own(path.join(dir, 'poster.jpg'));
    }
    fs.rmSync(icon, { force: true });
  }
  if (missing('backdrop') && channel.banner) await picture(channel.banner, path.join(dir, 'backdrop.jpg'));
}
// A cover in a film poster's shape: the channel's picture on its own colour, over its name.
async function poster(icon, dest, channel) {
  const words = path.join(path.dirname(dest), '.name');
  fs.writeFileSync(words, channel.name);
  const font = ['/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'].find((f) => fs.existsSync(f));
  const size = Math.max(44, Math.min(110, Math.floor(1450 / Math.max(6, [...channel.name].length))));
  const text = font ? `,drawtext=fontfile=${font}:textfile=${words.replace(/([:\\'\s,\[\]])/g, '\\$1')}:fontsize=${size}:fontcolor=white:borderw=3:bordercolor=black@0.4:x=(w-text_w)/2:y=1130:expansion=none` : '';
  try {
    await run('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=0x${channel.color || '6441A5'}:s=1000x1500`, '-i', icon,
      '-filter_complex', `[0]vignette=PI/3.2[bg];[1]scale=720:720:force_original_aspect_ratio=increase,crop=720:720[pic];[bg]drawbox=x=128:y=278:w=744:h=744:color=white@0.9:t=fill[b2];[b2][pic]overlay=140:290${text}`,
      '-frames:v', '1', '-q:v', '2', dest]);
  } finally { fs.rmSync(words, { force: true }); }
}

// Everything next to a video. v: the video; rel: its place inside the media folder; source: where the file is now.
async function describe(v, rel, source) {
  const base = full(rel.replace(/\.(mp4|m4a|mkv)$/i, ''));
  const d = new Date(v.startedAt);
  const games = (v.games || []).filter(Boolean);
  const about = [
    v.about,
    games.length ? `${v.kind === 'clip' ? 'Game' : 'In this stream'}: ${games.join(', ')}` : '',
    `${{ clip: 'Clip', highlight: 'Highlight', upload: 'Upload' }[v.kind] || 'Streamed'} \u00b7 ${d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })}${v.link ? `\n${v.link}` : ''}`,
  ].filter(Boolean).join('\n\n');
  write(`${base}.nfo`, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<episodedetails>
  <title>${xml(v.title)}</title>
  <showtitle>${xml(v.channel)}</showtitle>
  <season>${v.season}</season>
  <episode>${v.episode}</episode>
  <aired>${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}</aired>
  <plot>${xml(about)}</plot>
  <runtime>${Math.max(1, Math.round((v.seconds || 0) / 60))}</runtime>
${games.map((g) => `  <genre>${xml(g)}</genre>\n`).join('')}  <studio>Twitch</studio>
  <uniqueid type="twitch" default="true">${xml(v.key)}</uniqueid>
  <lockdata>true</lockdata>
</episodedetails>
`);
  if (v.kind === 'clip') {
    const season = path.join(path.dirname(base), 'season.nfo');
    if (!fs.existsSync(season)) write(season, '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<season>\n  <title>Clips</title>\n  <seasonnumber>0</seasonnumber>\n</season>\n');
  }
  // Twitch's picture of it; else a moment from the video itself.
  if (!(await picture(v.thumb, `${base}-thumb.jpg`)) && !fs.existsSync(`${base}-thumb.jpg`) && !rel.endsWith('.m4a')) {
    await run('ffmpeg', ['-y', '-loglevel', 'error', '-ss', String(Math.floor((v.seconds || 0) * 0.2)), '-i', source, '-frames:v', '1', '-vf', 'scale=1280:-2', '-q:v', '3', `${base}-thumb.jpg`])
      .then(() => own(`${base}-thumb.jpg`), () => {});
  }
}

// ---- telling Jellyfin ----
const clean = (u) => String(u || '').trim().replace(/\/+$/, '').replace(/\/web(\/.*)?$/, '');
const client = (token) => `MediaBrowser Client="${config.APP_NAME}", Device="Home server", DeviceId="${deviceId()}", Version="1"${token ? `, Token="${token}"` : ''}`;
function deviceId() {
  const s = store.load().settings;
  if (!s.jellyfin.device) store.update((st) => { st.settings.jellyfin.device = crypto.randomBytes(8).toString('hex'); });
  return s.jellyfin.device;
}
async function call(method, p, { url, key, body } = {}) {
  let r;
  try {
    r = await fetch(url + p, {
      method, headers: { Authorization: client(key), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000),
    });
  } catch { throw new Error('Jellyfin can\u2019t be reached at that address.'); }
  if (r.status === 401 || r.status === 403) throw new Error('Jellyfin doesn\u2019t accept that.');
  if (!r.ok) throw new Error(`Jellyfin answered ${r.status}.`);
  const text = await r.text();
  try { return text ? JSON.parse(text) : {}; } catch { throw new Error('That address doesn\u2019t answer like Jellyfin.'); }
}
const connected = () => { const j = store.load().settings.jellyfin; return Boolean(j.url && j.key); };

// Check an address and key, and keep them: { name, version }.
async function connect(url, key) {
  url = clean(url);
  if (!/^https?:\/\/[^/\s]+/.test(url)) throw new Error('Enter Jellyfin\u2019s address, for example http://192.168.1.20:8096.');
  const info = await call('GET', '/System/Info', { url, key });          // only administrators' keys may read this
  store.update((s) => { Object.assign(s.settings.jellyfin, { url, key, name: `${info.ServerName || 'Jellyfin'}${info.Version ? ` (${info.Version})` : ''}` }); });
  return store.load().settings.jellyfin.name;
}
// Quick Connect: Jellyfin gives a six-digit code, someone types it into Jellyfin, and this app is let in.
const quick = { url: '', code: '', secret: '', at: 0, error: '' };
async function quickStart(url) {
  url = clean(url);
  if (!/^https?:\/\/[^/\s]+/.test(url)) throw new Error('Enter Jellyfin\u2019s address, for example http://192.168.1.20:8096.');
  const j = await call('POST', '/QuickConnect/Initiate', { url }).catch((e) => { throw new Error(/accept that/.test(e.message) ? 'Quick Connect is turned off in Jellyfin. Turn it on in its dashboard (General), or use an API key.' : e.message); });
  Object.assign(quick, { url, code: String(j.Code || ''), secret: String(j.Secret || ''), at: Date.now(), error: '' });
  const mine = quick.secret;
  const timer = setInterval(async () => {
    if (quick.secret !== mine) { clearInterval(timer); return; }
    if (Date.now() - quick.at > 10 * 60e3) { clearInterval(timer); Object.assign(quick, { code: '', secret: '' }); return; }
    try {
      if (!(await call('GET', `/QuickConnect/Connect?secret=${encodeURIComponent(mine)}`, { url })).Authenticated) return;
      clearInterval(timer);
      const a = await call('POST', '/Users/AuthenticateWithQuickConnect', { url, body: { Secret: mine } });
      Object.assign(quick, { code: '', secret: '' });
      const name = await connect(url, a.AccessToken).catch(() => { throw new Error('That worked, but the person who typed the code isn\u2019t an administrator in Jellyfin.'); });
      store.event(`Connected to Jellyfin: ${name}`);
      refresh(0);
    } catch (e) { if (quick.secret !== mine && quick.secret) return; clearInterval(timer); Object.assign(quick, { code: '', secret: '', error: e.message }); }
  }, 2500);
  timer.unref();
}
function disconnect() { store.update((s) => { s.settings.jellyfin = { url: s.settings.jellyfin.url, key: '', device: s.settings.jellyfin.device }; }); }

// Ask Jellyfin to look for new videos. Asking while it is already looking would make it stop and
// start over, and a video it was just adding would stay without its title: so wait for it to finish.
async function refreshNow() {
  const at = store.load().settings.jellyfin;
  const scan = [].concat(await call('GET', '/ScheduledTasks', at)).find((t) => t.Key === 'RefreshLibrary');
  if (scan && scan.State !== 'Idle') { refresh(Math.min(WAIT, 20e3)); return; }
  await call('POST', '/Library/Refresh', at);
}
// A minute after the last change: ten videos in a row ask Jellyfin to look once, not ten times.
const WAIT = Number(process.env.JELLYFIN_WAIT_MS || 60e3);
let timer = null;
function refresh(wait = WAIT) {
  if (!connected()) return;
  clearTimeout(timer);
  timer = setTimeout(() => refreshNow().catch((e) => console.error(`Jellyfin wasn't told about the new videos: ${e.message}`)), wait);
  timer.unref();
}

module.exports = { full, own, makeFolder, write, fileName, showName, place, filesOf, removeFiles, prepareShow, describe, connected, connect, quick, quickStart, disconnect, refresh };

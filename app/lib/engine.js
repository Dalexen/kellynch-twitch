'use strict';
// ============================================================================
// engine.js — does the work, in the background:
//   watch()   every minute: which followed channels are live? Starts recordings.
//   scan()    every half hour per channel, and after each stream: which past
//             streams, highlights, uploads and clips do its options want?
//   pump()    starts waiting downloads, a few at a time.
//   tidy()    every hour: deletes what a channel's options no longer keep.
// Streams from other people's archives have their own queue: lib/archives.js.
//
// Every video is one entry in store.videos, with a status:
//   queued     waiting to be downloaded          running   being recorded or downloaded
//   done       saved                             failed    gave up (Try again is possible)
//   skipped    the options (or Twitch) say no    removed   deleted; never fetched again
// A recording whose complete past stream should replace it has `better`:
//   wait (not on Twitch yet), queued, running, done, or no (and why).
//
// Unfinished files are in <media>/.working/<key>, on the same disk as the
// videos, so finishing is a rename. Recordings survive a restart: the next part
// is recorded, and the parts are joined at the end.
// ============================================================================
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const config = require('./config');
const store = require('./store');
const twitch = require('./twitch');
const rules = require('./rules');
const chat = require('./chat');
const jf = require('./jellyfin');
const tools = require('./tools');

const WORK = path.join(config.MEDIA_DIR, '.working');
const { SCAN_MS } = config;                       // how often a channel's videos are looked through…
const SOON_MS = Math.min(4 * 60e3, SCAN_MS / 2);  // …and how long after a stream, or after Twitch had trouble
const TRIES = config.TICK_MS ? [500, 500, 500] : [10 * 60e3, 3600e3, 6 * 3600e3];   // waits before trying a failed download again
const GB = 1e9;

const live = new Map();       // login → the stream that's on now (from the last look)
const jobs = new Map();       // key → what is running now: { kind, percent, text, speed, bytes, startedAt, child, stop }
const status = { checkedAt: 0, error: '', free: null, space: '', archiveSpace: '' };
let stopping = false;

const all = () => Object.values(store.load().videos);
const get = (key) => store.load().videos[key];
const change = (key, values) => store.update((s) => (s.videos[key] ? Object.assign(s.videos[key], values) : null));
const channelOf = (login) => store.load().channels[login];
const optionsOf = (c) => rules.clean(c.options);
const workDir = (key) => path.join(WORK, key.replace(/[^\w-]/g, '_'));
const label = (v) => `${v.channel} \u2013 ${v.title}`;
const byStream = (id) => (id ? all().find((v) => v.streamId === id && v.kind === 'live') : undefined);

function freeSpace() {
  try { const s = fs.statfsSync(config.MEDIA_DIR); status.free = s.bavail * s.bsize; } catch { status.free = null; }
  return status.free === null ? Infinity : status.free;
}

// ---- channels ----
function addChannel(info, options, by) {
  store.update((s) => {
    const old = s.channels[info.login];
    s.channels[info.login] = {
      login: info.login, id: info.id, name: info.name, about: info.about, picture: info.picture, banner: info.banner, color: info.color,
      addedBy: by, addedAt: new Date().toISOString(), since: new Date().toISOString(), on: true, missing: false, scannedAt: 0, pastDone: false, ...(old || {}), options,
      // The stream that's on right now counts as a new one.
      startedWith: info.stream ? info.stream.id : '',
    };
  });
  if (info.stream) live.set(info.login, info.stream); else live.delete(info.login);
  store.event(`${by} added ${info.name}`);
  soon();
}
function setOptions(login, options) {
  store.update((s) => {
    const c = s.channels[login];
    const before = rules.clean(c.options);
    // Other wishes for past streams: choose from them again.
    if (['past', 'pastCount', 'pastSince'].some((k) => before[k] !== options[k])) c.pastDone = false;
    // Skipped videos get another chance under the new options.
    for (const [k, v] of Object.entries(s.videos)) if (v.login === login && v.status === 'skipped' && v.by === 'options') delete s.videos[k];
    c.options = options;
    c.scannedAt = 0;
  });
  soon();
}
function setOn(login, on) {
  store.update((s) => { const c = s.channels[login]; if (on && !c.on) { c.since = new Date().toISOString(); c.scannedAt = 0; } c.on = on; });
  if (on) soon();
}
function removeChannel(login) {
  for (const v of all()) if (v.login === login && ['queued', 'failed', 'skipped'].includes(v.status) && !v.byHand && v.kind !== 'archive') store.update((s) => { delete s.videos[v.key]; });
  store.update((s) => { delete s.channels[login]; });
  live.delete(login);
}

// ---- who is live? ----
async function watch() {
  const channels = store.load().channels;
  const recording = all().filter((v) => v.kind === 'live' && v.status === 'running');
  const logins = [...new Set([...Object.values(channels).filter((c) => c.on).map((c) => c.login), ...recording.map((v) => v.login)])];
  if (!logins.length) { status.checkedAt = Date.now(); return; }
  let found;
  try { found = await twitch.channels(logins); status.error = ''; } catch (e) { status.error = e.message; return; }
  status.checkedAt = Date.now();

  for (const login of logins) {
    const t = found.get(login);
    const c = channelOf(login);
    if (c && Boolean(c.missing) === Boolean(t)) {
      store.update((s) => { s.channels[login].missing = !t; });
      if (!t) store.event(`${c.name} isn\u2019t on Twitch any more (renamed, closed or banned)`);
    }
    if (c && t && ['name', 'about', 'picture', 'banner', 'color', 'id'].some((k) => c[k] !== t[k])) {
      store.update((s) => { for (const k of ['name', 'about', 'picture', 'banner', 'color', 'id']) s.channels[login][k] = t[k]; });
    }
    const now = t && t.stream;
    const before = live.get(login);
    if (now) live.set(login, now); else live.delete(login);
    // A stream has just ended: its past stream is ready a few minutes later.
    if (before && (!now || now.id !== before.id) && c) store.update((s) => { s.channels[login].scannedAt = Date.now() - SCAN_MS + SOON_MS; });
    if (now && c && c.on) consider(c, now);
  }

  // Recordings that aren't running: their stream is over, or the connection broke.
  for (const v of recording) {
    if (jobs.has(v.key) || stopping) continue;
    const now = live.get(v.login);
    if (v.ended) { finishRecording(v.key); continue; }
    if (now && now.id === v.streamId) { change(v.key, { gone: 0 }); record(v.key); continue; }
    // Twice in a row not live: really over (Twitch sometimes blinks).
    if ((v.gone || 0) >= 1 || (now && now.id !== v.streamId)) finishRecording(v.key);
    else change(v.key, { gone: (v.gone || 0) + 1 });
  }
  // Remember when the game changes, for the chapters.
  for (const v of recording) {
    const now = live.get(v.login);
    const last = v.changes && v.changes[v.changes.length - 1];
    if (now && now.id === v.streamId && now.game && (!last || last.game !== now.game)) change(v.key, { changes: [...(v.changes || []), { at: Date.now(), game: now.game }] });
  }
}

// A followed channel is live: record it?
function consider(c, now) {
  const o = optionsOf(c);
  if (o.live !== 'both' && o.live !== 'record') return;
  if (byStream(now.id)) return;                                      // being recorded, saved, stopped or removed
  // Not refused for good: the title or game can still change during the stream.
  if (rules.refused({ ...o, minMinutes: 0, maxMinutes: 0 }, { title: now.title, games: [now.game] })) return;
  if (!roomFor(0)) return;
  startRecording(c.login, c.name, now, { quality: o.quality, chat: o.chat, chapters: o.chapters, better: o.live === 'both' ? 'wait' : '' });
}
// Start recording a stream that's on now. settings: { quality, chat, chapters, better }
function startRecording(login, name, now, settings, by = '') {
  const key = `s${now.id}`;
  if (get(key) && get(key).status === 'running') return key;
  store.update((s) => {
    s.videos[key] = {
      key, kind: 'live', login, channel: name, title: now.title || 'Untitled', startedAt: now.startedAt, streamId: now.id, thumb: '', quality: settings.quality, chat: settings.chat,
      chapters: settings.chapters !== false, better: settings.better || '', status: 'running', parts: [], changes: now.game ? [{ at: Date.now(), game: now.game }] : [], byHand: Boolean(by), addedBy: by, addedAt: new Date().toISOString(),
    };
  });
  live.set(login, now);
  store.event(`Recording ${name}: ${now.title}`);
  record(key);
  return key;
}

// ---- recording ----
// Record (the next part of) a stream until it ends, breaks off or is stopped.
async function record(key) {
  if (jobs.has(key) || !tools.state.bin) return;
  const v = get(key);
  const job = { kind: 'record', text: 'Connecting to the stream', percent: null, bytes: 0, startedAt: Date.now(), stop: () => { job.stopped = true; if (job.child) job.child.kill('SIGINT'); } };
  jobs.set(key, job);
  const dir = workDir(key);
  let talk = null;
  let came = false;                              // did anything come in?
  try {
    makeWork(dir);
    const url = `https://www.twitch.tv/${v.login}`;
    const answer = await tools.run(tools.tool('streamlink'), ['--no-config', '--json', url], { timeout: 45e3 }).catch((e) => { throw new Error((/"error":\s*"([^"]+)"/.exec(e.output || '') || [])[1] || e.message); });
    const j = JSON.parse(answer);
    if (j.error) throw new Error(j.error);
    const quality = rules.pickStream(Object.keys(j.streams || {}), v.quality);
    if (!quality) throw new Error('There is no stream to record yet');
    if (job.stopped) return;
    const file = path.join(dir, `part-${String((v.parts || []).length + 1).padStart(3, '0')}.ts`);
    if (v.chat === 'subtitles') talk = new chat.Live(v.login, path.join(dir, 'chat.jsonl'));
    change(key, { parts: [...(v.parts || []), { file: path.basename(file), at: Date.now() }], recorded: quality });
    Object.assign(job, { text: `Recording (${quality === 'audio_only' ? 'sound only' : quality})`, startedAt: Date.now() });
    const child = spawn(tools.tool('streamlink'), ['--no-config', '--loglevel', 'info', '--force', '--retry-open', '3', '--stream-timeout', '90', '--hls-live-edge', '6', '--stream-segment-attempts', '6', '--output', file, url, quality], { stdio: ['ignore', 'pipe', 'pipe'] });
    job.child = child;
    let tail = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { tail = (tail + d).slice(-2000); });
    const before = (v.parts || []).reduce((n, p) => n + size(path.join(dir, p.file)), 0);
    const meter = setInterval(() => {
      job.bytes = before + size(file);
      // Joining the parts at the end needs as much room again.
      if (freeSpace() < job.bytes + 2 * GB) { change(key, { ended: true, note: 'Stopped early: the disk was nearly full' }); job.stop(); }
    }, 3000);
    await new Promise((r) => { child.on('error', (e) => { tail += e.message; r(); }); child.on('close', r); });
    clearInterval(meter);
    came = size(file) >= 1000;
    if (!came) console.log(`${v.login}: nothing came in. ${tail.trim().split('\n').slice(-2).join(' ')}`);
  } catch (e) {
    console.log(`${v.login}: ${e.message}`);
  } finally {
    if (talk) await talk.close();
    jobs.delete(key);
  }
  // Ended by someone: save it. Ended by itself: look again right away, in case it was only the connection
  // (or at the next regular look, if nothing came in).
  const after = get(key);
  if (!after || after.status !== 'running') cleanWork(key);           // cancelled
  else if (after.ended) finishRecording(key);
  else if (!stopping && came) setTimeout(() => tick(), Math.min(5000, tickMs()));
}
// A video's working folder. Jellyfin leaves folders with a file named .ignore alone.
function makeWork(dir) { jf.makeFolder(dir); fs.writeFileSync(path.join(WORK, '.ignore'), ''); }
const cleanWork = (key) => fs.rmSync(workDir(key), { recursive: true, force: true });
const size = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };

// Stop a recording and save what there is.
function stopRecording(key) {
  if (!get(key) || get(key).status !== 'running') return;
  change(key, { ended: true, better: '' });
  const job = jobs.get(key);
  if (job && job.stop) job.stop(); else finishRecording(key);
}

async function duration(file) {
  const out = await tools.run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]).catch(() => '');
  return Number(out.trim()) || 0;
}

// The stream is over: join the parts and put the video in place.
async function finishRecording(key) {
  const v = get(key);
  if (jobs.has(key) || !v || v.status !== 'running') return;
  const job = { kind: 'save', text: 'Saving the recording', percent: null, startedAt: Date.now(), stop: () => {} };
  jobs.set(key, job);
  const dir = workDir(key);
  try {
    const parts = [];
    for (const p of v.parts || []) {
      const file = path.join(dir, p.file);
      const seconds = size(file) > 1000 ? await duration(file) : 0;
      if (seconds > 0) parts.push({ file, at: p.at, seconds });
    }
    if (!parts.length) throw new Error('Nothing was recorded');
    let sum = 0;
    for (const p of parts) { p.from = sum; sum += p.seconds; }
    // A moment on the clock → a moment in the joined video (null: between two parts).
    const second = (at) => { const p = [...parts].reverse().find((x) => at >= x.at); return !p ? 0 : (at - p.at) / 1000 <= p.seconds + 5 ? p.from + Math.min(p.seconds, (at - p.at) / 1000) : null; };
    const c = channelOf(v.login);
    const o = c && !v.byHand ? optionsOf(c) : null;
    if (o && o.minMinutes && sum < o.minMinutes * 60) {
      change(key, { status: 'skipped', by: 'length', error: `Shorter than ${o.minMinutes} minutes`, better: '' });
      cleanWork(key);
      return;
    }
    const chapters = v.chapters ? (v.changes || []).map((g) => ({ from: second(g.at), game: g.game })).filter((g) => g.from !== null) : [];
    chapters.forEach((g, i) => { g.to = i + 1 < chapters.length ? chapters[i + 1].from : sum; });
    const out = path.join(dir, v.quality === 'audio' ? 'joined.m4a' : 'joined.mp4');
    await join(dir, parts, out, v, chapters);
    const messages = v.chat === 'subtitles' ? chat.readFile(path.join(dir, 'chat.jsonl')).map((m) => ({ ...m, at: second(m.at) })).filter((m) => m.at !== null) : [];
    const games = [...new Set((v.changes || []).map((g) => g.game))];
    if (get(key).status !== 'running') { cleanWork(key); return; }              // deleted meanwhile
    await place(key, out, { seconds: sum, games, messages, source: 'live' });
    cleanWork(key);
  } catch (e) {
    // The parts stay in the working folder: Try again joins them once more.
    change(key, { status: 'failed', error: e.message === 'Nothing was recorded' ? e.message : `The recording couldn\u2019t be saved: ${e.message}` });
    store.event(`${label(v)}: ${get(key).error}`);
  } finally { jobs.delete(key); }
}

const meta = (t) => String(t || '').replace(/[=;#\\\n]/g, (x) => `\\${x}`);
async function join(dir, parts, out, v, chapters) {
  const list = path.join(dir, 'parts.txt');
  fs.writeFileSync(list, `ffconcat version 1.0\n${parts.map((p) => `file '${path.basename(p.file)}'\n`).join('')}`);
  const info = path.join(dir, 'info.txt');
  fs.writeFileSync(info, `;FFMETADATA1\ntitle=${meta(v.title)}\nartist=${meta(v.channel)}\n${chapters.length > 1 ? chapters.map((g) => `[CHAPTER]\nTIMEBASE=1/1000\nSTART=${Math.round(g.from * 1000)}\nEND=${Math.round(g.to * 1000)}\ntitle=${meta(g.game)}\n`).join('') : ''}`);
  const input = parts.length === 1 ? ['-i', parts[0].file] : ['-f', 'concat', '-safe', '0', '-i', list];
  const sound = v.quality === 'audio';
  await tools.run('ffmpeg', ['-y', '-loglevel', 'error', '-fflags', '+genpts+discardcorrupt', ...input, '-i', info, '-map_metadata', '1', '-map_chapters', '1',
    ...(sound ? ['-map', '0:a:0', '-vn'] : ['-map', '0:v:0', '-map', '0:a:0?']), '-c', 'copy', '-movflags', '+faststart', out], { timeout: 3 * 3600e3 });
}

// Move a finished file into the show's folder, with its description, picture and chat.
async function place(key, file, { seconds, games, messages, source }) {
  let v = get(key);
  const old = v.file;
  if (!v.season && v.season !== 0) {
    const where = jf.place(v, (s, e) => all().some((x) => x.key !== key && x.login === v.login && x.season === s && x.episode === e));
    change(key, where);
  }
  v = get(key);
  const c = channelOf(v.login) || (await twitch.channels([v.login]).catch(() => new Map())).get(v.login) || { login: v.login, name: v.channel };
  await jf.prepareShow(v.show, { ...c, login: v.login });
  const rel = v.base + path.extname(file);
  jf.makeFolder(path.dirname(jf.full(rel)));
  const link = v.kind === 'archive' ? v.url : v.videoId ? `https://www.twitch.tv/videos/${v.videoId}` : v.kind === 'clip' ? `https://clips.twitch.tv/${v.slug}` : '';
  // The description first: Jellyfin may look the moment the video appears.
  await jf.describe({ ...v, seconds, games, link }, rel, file);
  if (messages && messages.length) jf.write(jf.full(`${v.base}.Chat.en.srt`), chat.subtitles(messages));
  if (old && old !== rel) fs.rmSync(jf.full(old), { force: true });             // the sound only instead of the video, or the other way round
  fs.renameSync(file, jf.full(rel));
  jf.own(jf.full(rel));
  change(key, { status: 'done', file: rel, bytes: size(jf.full(rel)), seconds: Math.round(seconds), games, source, savedAt: v.savedAt || new Date().toISOString(), error: '', tries: 0, parts: undefined, changes: undefined, ended: undefined, gone: undefined });
  store.event(source === 'past' && old ? `Swapped in the complete stream: ${label(v)}` : `Saved ${label(v)}`);
  jf.refresh();
  tidy();
}

// ---- what is on the channel's page? ----
const entry = (v, more) => ({
  key: v.kind === 'clip' ? `c${v.id}` : `v${v.id}`, kind: v.kind, login: v.login, channel: v.channel, title: v.title, about: v.about, startedAt: v.at, seconds: v.seconds,
  thumb: v.thumb, videoId: v.kind === 'clip' ? undefined : v.id, slug: v.kind === 'clip' ? v.id : undefined, streamId: v.streamId || undefined, game: v.game, addedAt: new Date().toISOString(), status: 'queued', ...more,
});

async function scan(login) {
  const c = channelOf(login);
  if (!c || !c.on || c.missing) return;
  const o = optionsOf(c);
  const settings = { quality: o.quality, chat: o.chat, chapters: o.chapters };
  store.update((s) => { s.channels[login].scannedAt = Date.now(); });
  const [archives, highlights, uploads, clips] = await Promise.all([
    o.live !== 'off' || (o.past !== 'none' && !c.pastDone) ? twitch.videos(login, 'ARCHIVE') : [],
    o.highlights !== 'none' ? twitch.videos(login, 'HIGHLIGHT') : [],
    o.uploads !== 'none' ? twitch.videos(login, 'UPLOAD') : [],
    o.clips !== 'none' ? twitch.clips(login, o.clips, o.clipCount) : [],
  ]);
  const wanted = [];
  // Saved or waiting already, also when it comes from someone's archive.
  const known = (v) => get(v.kind === 'clip' ? `c${v.id}` : `v${v.id}`) || all().some((x) => x.kind === 'archive' && x.twin === v.id && ['queued', 'running', 'done'].includes(x.status));

  const past = [];
  for (const v of archives) {
    if (v.running) continue;                                         // still live: comes at a later look
    const rec = byStream(v.streamId);
    if (rec) { improve(rec, v); if (rec.status !== 'failed') continue; }
    const isNew = v.at >= c.since || (v.streamId && v.streamId === c.startedWith);
    if (!isNew) { past.push(v); continue; }
    // A new stream: wait-and-download, or one that recording missed.
    if (o.live !== 'off' && !known(v)) wanted.push(v);
    if (rec && o.live !== 'off') { store.update((s) => { delete s.videos[rec.key]; }); cleanWork(rec.key); }     // the past stream takes the failed recording's place
  }
  // (With "only the newest 20", older ones would be deleted again right away.)
  // "The latest 5" means five that can be had and that the options want.
  const fits = o.past === 'latest' ? past.filter((v) => !v.subscribers && !rules.refused({ ...o, onlyGame: '' }, { title: v.title, games: [v.game], seconds: v.seconds })) : past;
  if (!c.pastDone) { wanted.push(...rules.choosePast(o, fits).slice(0, o.keep === 'newest' ? o.keepCount : undefined)); store.update((s) => { s.channels[login].pastDone = true; }); }
  for (const [list, choice] of [[highlights, o.highlights], [uploads, o.uploads]]) wanted.push(...list.filter((v) => !v.running && (choice === 'all' || v.at >= c.since)));
  wanted.push(...clips);

  let added = 0;
  for (const v of wanted) {
    if (known(v)) continue;
    const why = v.subscribers ? 'Only for the channel\u2019s subscribers' : v.kind === 'clip' ? '' : rules.refused(o, { title: v.title, games: [v.game], seconds: v.seconds });
    // With several games in one stream, only looking at each video tells; done just before its download.
    const later = !v.subscribers && v.kind === 'past' && /game/i.test(why) && why.startsWith('Not one');
    store.update((s) => { const e = entry(v, settings); s.videos[e.key] = why && !later ? { ...e, status: 'skipped', by: v.subscribers ? 'twitch' : 'options', error: why } : { ...e, check: true }; });
    if (!why || later) added += 1;
  }
  if (added) store.event(`${c.name}: ${added} video${added === 1 ? '' : 's'} to download`);
  pump();
}
// A recording's past stream is on Twitch: swap it in?
function improve(rec, v) {
  if (rec.status !== 'done' || rec.better !== 'wait') return;
  if (v.subscribers) change(rec.key, { better: 'no', betterWhy: 'the past stream is only for subscribers' });
  // Twitch removes the sound where it hears protected music; the recording has it.
  else if (v.muted) change(rec.key, { better: 'no', betterWhy: 'Twitch muted parts of the past stream' });
  else change(rec.key, { better: 'queued', videoId: v.id, thumb: v.thumb, tries: 0, nextTry: 0 });
}

// ---- downloading ----
// Is there room for a video this long (0: just starting), leaving the free space that was asked for?
// Finishing needs the video's size a second time for a moment.
// (YouTube's own copies are smaller than Twitch's.)
const guess = (v) => { if (v.kind === 'archive') return v.size || ((v.seconds || 0) * archiveRate(v.quality) * 1e6) / 8; const q = rules.QUALITIES[v.quality] || {}; const mbit = v.quality === 'audio' ? 0.2 : !q.height || q.height >= 1080 ? 7 : q.height >= 720 ? 4 : 1.8; const s = v.to || v.from ? Math.max(0, (v.to || v.seconds) - (v.from || 0)) : v.seconds || 0; return (s * mbit * 1e6) / 8; };
function archiveRate(quality) {
  const q = rules.QUALITIES[quality] || {};
  if (quality === 'audio') return 0.13;
  return !q.height || q.height >= 1080 ? (q.fps === 30 ? 2.7 : 3.9) : q.height >= 720 ? (q.fps === 30 ? 1.6 : 2.3) : q.height >= 480 ? 0.8 : q.height >= 360 ? 0.55 : 0.25;
}
function roomFor(bytes, where = 'space') {
  const { keepFree } = store.load().settings;
  const ok = freeSpace() - bytes * 2 > keepFree * GB;
  status[where] = ok ? '' : `Waiting for room on the disk: ${keepFree} GB always stay free (Settings).`;
  return ok;
}
function inHours(now = new Date()) {
  const { hoursFrom, hoursTo } = store.load().settings;
  if (hoursFrom === '' || hoursTo === '' || hoursFrom === hoursTo) return true;
  const [h, a, b] = [now.getHours(), Number(hoursFrom), Number(hoursTo)];
  return a < b ? h >= a && h < b : h >= a || h < b;
}
// In turn: what someone picked, then streams from old to new (the oldest leave Twitch first), then clips.
const waiting = () => all().filter((v) => (v.status === 'queued' && v.kind !== 'archive') || (v.status === 'done' && v.better === 'queued'))
  .sort((a, b) => Number(Boolean(b.byHand)) - Number(Boolean(a.byHand)) || (a.kind === 'clip') - (b.kind === 'clip') || Date.parse(a.startedAt) - Date.parse(b.startedAt));

function pump() {
  if (stopping || !tools.state.bin) return;
  archives.work();
  const { parallel } = store.load().settings;
  if (!waiting().length) status.space = '';
  const running = () => [...jobs.values()].filter((j) => j.kind === 'download' && !j.archive).length;
  for (const v of waiting()) {
    if (running() >= parallel) return;
    if (jobs.has(v.key) || (v.nextTry || 0) > Date.now() || (!v.byHand && !inHours())) continue;
    if (!roomFor(guess(v))) return;
    download(v.key);
  }
}

// What went wrong, in plain words; final: trying again won't help.
function explain(text) {
  if (/subscriber|sub[- ]only/i.test(text)) return { text: 'Only for the channel\u2019s subscribers', final: true };
  if (/404|does not exist|not found|no longer available|has been (deleted|removed)/i.test(text)) return { text: 'Not on Twitch any more', final: true };
  if (/No space left/i.test(text)) return { text: 'The disk is full' };
  const line = text.trim().split('\n').reverse().find((l) => /error/i.test(l)) || text.trim().split('\n').pop() || 'it stopped';
  return { text: line.replace(/^ERROR:\s*/i, '').replace(/\[[\w:]+\]\s*\S+:\s*/, '').slice(0, 220) };
}

// Run yt-dlp and follow its progress → { code, tail (its last words), file }. length: seconds, for the percentage.
async function fetchVideo(job, dir, args, length) {
  job.text = 'Downloading';
  const progress = ['--newline', '--progress-template', 'download:KT %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.speed)s %(progress.eta)s'];
  const child = spawn(tools.tool('yt-dlp'), [...progress, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PYTHONUNBUFFERED: '1' } });
  job.child = child;
  let tail = '';
  let files = 0;
  const read = (d) => {
    const text = String(d);
    for (const line of text.split(/[\r\n]+/)) {
      const m = /^KT (\S+) (\S+) (\S+) (\S+) (\S+)/.exec(line);
      const t = /\btime=(\d+):(\d+):([\d.]+)/.exec(line);
      if (m) {
        const [done, total, estimate, speed, eta] = m.slice(1).map((x) => Number(x) || 0);
        Object.assign(job, { bytes: done, speed, eta });
        if (total || estimate) job.percent = Math.min(100, (done / (total || estimate)) * 100);
      } else if (t && length) job.percent = Math.min(100, ((Number(t[1]) * 3600 + Number(t[2]) * 60 + Number(t[3])) / length) * 100);   // a part of a video: ffmpeg does it
      else if (/^\[download\] Destination:/.test(line)) { files += 1; if (files > 1) job.text = 'Downloading the sound'; }       // picture and sound come apart
      else if (/^\[(VideoRemuxer|ExtractAudio|Metadata|Merger|Fixup)/.test(line)) Object.assign(job, { text: 'Finishing the file', speed: 0, eta: 0 });
    }
    tail = (tail + text.split(/[\r\n]+/).filter((l) => l && !l.startsWith('KT ')).join('\n') + '\n').slice(-3000);
  };
  child.stdout.on('data', read);
  child.stderr.on('data', read);
  const code = await new Promise((r) => { child.on('error', (e) => { tail += `ERROR: ${e.message}`; r(-1); }); child.on('close', r); });
  const file = ['video.mp4', 'video.m4a', 'video.mkv'].map((f) => path.join(dir, f)).find((f) => size(f) > 0);
  if (code === 0 && !file) return { code: -1, tail: 'ERROR: The downloaded file is missing', file };
  return { code, tail, file };
}

async function download(key) {
  let v = get(key);
  const swapping = v.status === 'done';
  const job = { kind: 'download', swapping, text: 'Getting ready', percent: 0, bytes: 0, startedAt: Date.now(), stop: () => { job.stopped = true; if (job.child) job.child.kill('SIGINT'); } };
  jobs.set(key, job);
  change(key, swapping ? { better: 'running' } : { status: 'running' });
  const dir = workDir(key);
  try {
    const now = v.kind === 'clip' ? await twitch.clip(v.slug) : await twitch.video(v.videoId);
    if (!now) throw Object.assign(new Error('Not on Twitch any more'), { final: true });
    if (now.running && !swapping) throw new Error('The stream is still going on');
    const c = channelOf(v.login);
    if (v.check && !v.byHand && c && v.kind !== 'clip') {
      const why = rules.refused(optionsOf(c), { title: now.title, games: now.games, seconds: now.seconds });
      if (why) { change(key, { status: 'skipped', by: 'options', error: why }); return; }
    }
    change(key, { thumb: now.thumb || v.thumb, ...(swapping ? {} : { title: now.title, about: now.about, seconds: now.seconds }) });
    v = get(key);
    const part = Boolean(v.from || v.to);
    const length = part ? (v.to || now.seconds) - (v.from || 0) : now.seconds;
    makeWork(dir);
    const s = store.load().settings;
    const q = rules.QUALITIES[v.quality] || rules.QUALITIES.best;
    const url = v.kind === 'clip' ? `https://clips.twitch.tv/${v.slug}` : `https://www.twitch.tv/videos/${v.videoId}`;
    const args = ['--ignore-config', '--no-playlist', '--no-colors', '--retries', '10', '--fragment-retries', '20', '-N', String(s.pieces),
      ...(v.quality === 'audio' ? ['-f', 'ba/Audio_Only/b', '-x', '--audio-format', 'm4a'] : ['-f', 'b/bv*+ba', '-S', ['vcodec:h264', ...(q.height ? [`res:${q.height}`, `fps:${q.fps}`] : [])].join(','), '--remux-video', 'mp4']),
      ...(v.chapters === false ? [] : ['--embed-chapters']), '--embed-metadata',
      ...(s.speedLimit ? ['--limit-rate', `${s.speedLimit}M`] : []),
      ...(part ? ['--download-sections', `*${v.from || 0}-${v.to || now.seconds}`] : []),
      '-o', path.join(dir, 'video.%(ext)s'), url];
    const { code, tail, file } = await fetchVideo(job, dir, args, length);
    if (job.stopped || stopping) return;                                       // goes on after a restart
    if (code !== 0) { const e = explain(tail); throw Object.assign(new Error(e.text), { final: e.final }); }
    let messages = [];
    if (v.chat === 'subtitles' && v.kind !== 'clip') {
      Object.assign(job, { text: 'Fetching the chat', percent: 0, speed: 0, eta: 0 });
      const from = v.from || 0;
      messages = await chat.past(v.videoId, from, from + length, { progress: (x) => { job.percent = Math.min(100, ((x - from) / length) * 100); }, stopped: () => job.stopped })
        .catch((e) => { store.event(`${label(v)}: saved without the chat (${e.message})`); return []; });
      if (job.stopped) return;
    }
    Object.assign(job, { text: 'Saving', percent: 100 });
    const seconds = (await duration(file)) || length;
    if (!get(key) || get(key).status === 'removed') return;                    // deleted meanwhile
    // The recording stays if it has clearly more of the stream.
    if (swapping && v.seconds > seconds + 300) { change(key, { better: 'no', betterWhy: 'the recording is longer' }); return; }
    await place(key, file, { seconds, games: now.games, messages, source: 'past' });
    if (swapping) change(key, { better: 'done' });
  } catch (e) {
    const tries = (get(key) && get(key).tries) || 0;
    const again = !e.final && tries < TRIES.length;
    const next = { tries: tries + 1, nextTry: again ? Date.now() + TRIES[tries] : 0 };
    if (swapping) change(key, again ? { better: 'queued', ...next } : { better: 'no', betterWhy: e.message });
    else change(key, again ? { status: 'queued', error: e.message, ...next } : { status: e.final ? 'skipped' : 'failed', by: e.final ? 'twitch' : '', error: e.message });
    console.log(`${label(v)}: ${e.message}${again ? ` (trying again in ${Math.round(TRIES[tries] / 60e3)} minutes)` : ''}`);
    if (!again && !swapping) store.event(`${label(v)}: ${e.message}`);
  } finally {
    const after = get(key);
    // Stopped by a restart: it starts again; what was downloaded is used.
    if (after && after.status === 'running') change(key, { status: 'queued' });
    if (after && after.better === 'running') change(key, { better: 'queued' });
    if (!stopping && (!after || after.status !== 'queued') && !(after && after.better === 'queued')) cleanWork(key);
    jobs.delete(key);
    if (!stopping) setTimeout(pump, 200);
  }
}

// ---- by hand ----
// Download one video or clip now. v: from twitch.video() or twitch.clip(); settings: { quality, chat, chapters, from, to }
function addVideo(v, settings, by) {
  const e = entry(v, { ...settings, byHand: true, addedBy: by });
  const old = get(e.key);
  if (old && ['queued', 'running'].includes(old.status)) { change(e.key, { byHand: true }); pump(); return { key: e.key, already: true }; }
  // Asked for again: the new choice replaces the saved one when it's finished.
  store.update((s) => { s.videos[e.key] = { ...e, ...(old && old.base ? { show: old.show, season: old.season, episode: old.episode, base: old.base, file: old.file, bytes: old.bytes, savedAt: old.savedAt } : {}) }; });
  store.event(`${by} added ${label(e)}`);
  pump();
  return { key: e.key };
}
// Leave a recording as it is, instead of swapping in the past stream.
function keepRecording(key) {
  const v = get(key);
  if (!v || !['wait', 'queued', 'running'].includes(v.better)) return;
  change(key, { better: 'no', betterWhy: 'you kept the recording' });
  const job = jobs.get(key);
  if (job && job.swapping) job.stop();
}
function retry(key) {
  const v = get(key);
  if (!v || jobs.has(key)) return;
  if (v.kind === 'archive') { archives.retry(key); return; }
  if (v.kind === 'live' && !v.videoId) { if ((v.parts || []).length) { change(key, { status: 'running', ended: true, error: '' }); finishRecording(key); } return; }
  change(key, { status: 'queued', error: '', tries: 0, nextTry: 0, check: false, byHand: true });
  pump();
}
// Take a video off the list and delete its files. It isn't fetched again by itself.
function remove(key) {
  const v = get(key);
  if (!v) return;
  const job = jobs.get(key);
  const { file } = v;
  change(key, { status: 'removed', better: '', parts: undefined, file: undefined, bytes: 0 });
  if (job && job.stop) job.stop(); else cleanWork(key);              // a running job cleans up when it has stopped
  if (file) jf.removeFiles(file);
  jf.refresh();
}

// Delete what the channels' options no longer keep.
function tidy() {
  // Some channels don't keep past streams: a day later there won't be one.
  for (const v of all()) if (v.better === 'wait' && v.status === 'done' && Date.now() - Date.parse(v.savedAt) > 24 * 3600e3) change(v.key, { better: 'no', betterWhy: 'the past stream didn\u2019t come to Twitch' });
  for (const c of Object.values(store.load().channels)) {
    const o = optionsOf(c);
    if (o.keep === 'all') continue;
    const saved = all().filter((v) => v.login === c.login && v.status === 'done' && !v.byHand && v.kind !== 'clip' && v.kind !== 'archive');
    for (const v of rules.chooseExpired(o, saved)) {
      if (jobs.has(v.key)) continue;                    // busy: next time
      remove(v.key);
      store.event(`Deleted ${label(v)} (${o.keep === 'newest' ? `only the newest ${o.keepCount} are kept` : `kept for ${o.keepDays} days`})`);
    }
  }
}

// ---- the clock ----
const tickMs = () => config.TICK_MS || Math.max(30, store.load().settings.checkEvery) * 1000;
let busy = false;
let again = false;
async function tick() {
  if (stopping) return;
  if (busy) { again = true; return; }
  busy = true;
  try {
    await watch();
    for (const c of Object.values(store.load().channels)) {
      if (!c.on || c.missing || Date.now() - (c.scannedAt || 0) < SCAN_MS) continue;
      try { await scan(c.login); } catch (e) { status.error = e.message; store.update((s) => { if (s.channels[c.login]) s.channels[c.login].scannedAt = Date.now() - SCAN_MS + SOON_MS; }); }
    }
    pump();
  } catch (e) { console.error(e); }
  busy = false;
  if (again) { again = false; setImmediate(tick); }
}
const soon = () => setTimeout(tick, 50);

function start() {
  fs.mkdirSync(config.MEDIA_DIR, { recursive: true });
  freeSpace();
  // Downloads that a restart cut off start again; recordings are picked up by watch().
  store.update((s) => {
    for (const v of Object.values(s.videos)) {
      if (v.status === 'running' && v.kind !== 'live') v.status = 'queued';
      if (v.better === 'running') v.better = 'queued';
    }
  });
  // Unfinished files that belong to nothing any more.
  const mine = new Set(all().filter((v) => ['running', 'queued', 'failed'].includes(v.status) || v.better === 'queued').map((v) => path.basename(workDir(v.key))));
  try { for (const d of fs.readdirSync(WORK)) if (/^[svcyi][\w-]+$/.test(d) && !mine.has(d)) fs.rmSync(path.join(WORK, d), { recursive: true, force: true }); } catch { /* nothing yet */ }
  const loop = () => { tick().finally(() => { if (!stopping) setTimeout(loop, tickMs()); }); };
  loop();
  setInterval(tidy, 3600e3).unref();
  setInterval(freeSpace, 60e3).unref();
  // The first time, the tools are still being installed.
  let ready = Boolean(tools.state.bin);
  setInterval(() => { if (!ready && tools.state.bin) { ready = true; tick(); } }, 2000).unref();
}
// Stop neatly: recordings close their file, and go on after the restart.
async function stop() {
  stopping = true;
  for (const j of jobs.values()) if (j.child) j.child.kill('SIGINT');
  for (let i = 0; i < 60 && [...jobs.values()].some((j) => j.child && j.child.exitCode === null && j.child.signalCode === null); i++) await new Promise((r) => setTimeout(r, 200));
}
const archives = require('./archives').create({ jobs, status, get, change, all, label, workDir, makeWork, cleanWork, fetchVideo, duration, place, remove, roomFor, guess, inHours, TRIES, stopping: () => stopping });

const busyNow = () => jobs.size > 0;
const recordingNow = () => [...jobs.values()].some((j) => j.kind === 'record' || j.kind === 'save');

module.exports = { archives, live, jobs, status, start, stop, soon, busyNow, recordingNow, freeSpace, addChannel, setOptions, setOn, removeChannel, startRecording, stopRecording, addVideo, retry, remove, keepRecording, waiting, guess, inHours, explain, all, get, change };

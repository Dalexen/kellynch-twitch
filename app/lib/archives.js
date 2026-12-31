'use strict';
// ============================================================================
// archives.js — brings in streams that others kept on YouTube or archive.org.
//
// Someone pastes links and says whose streams they are. That makes a list
// (store.archives), and read() fills it in the background:
//   1. asks each link for its videos
//   2. reads the date in every title; where there is none, asks YouTube when
//      that video was streamed
//   3. takes the exact time from Twitch, for streams it still has
//   4. leaves out doubles, and puts streams of the same day in order
// Every stream is then a video like the others (store.videos, kind "archive",
// key y<YouTube id> or i<archive.org file>), in the creator's own show.
//
// pump() downloads them one at a time, oldest first, with a rest in between:
// YouTube soon asks for a pause when a server fetches much at once. When it
// does, the app waits an hour, then two, and so on up to six.
// ============================================================================
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const store = require('./store');
const twitch = require('./twitch');
const rules = require('./rules');
const sources = require('./sources');
const jf = require('./jellyfin');
const tools = require('./tools');

const REST = config.ARCHIVE_REST_MS;             // the shortest rest between two downloads; a minute
const FIRST_PAUSE = REST * 60;
const LONGEST_PAUSE = REST * 360;
const FINAL = new Set(['A private video', 'Only for the channel\u2019s members', 'Not there any more']);
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms).unref(); });
const localDay = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const atTime = (day, time) => { const [y, m, d] = day.split('-').map(Number); const [h, min, s] = `${time}:0:0`.split(':').map(Number); return new Date(y, m - 1, d, h, min, s || 0).toISOString(); };
// Do two titles say the same? (Archives leave things out, or add some.)
const alike = (a, b) => { const [x, y] = [a, b].map((t) => String(t).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')); return Number(Boolean(x && y) && (x.includes(y) || y.includes(x))); };
const gone = (v) => ['removed', 'skipped', 'failed'].includes(v.status);

function create(engine) {
  const { jobs, get, change, all } = engine;
  const lists = () => Object.values(store.load().archives);
  const list = (id) => store.load().archives[id];
  const videosOf = (id) => all().filter((v) => v.kind === 'archive' && v.batch === id);
  const changeList = (id, values) => store.update((s) => { if (s.archives[id]) Object.assign(s.archives[id], values); });
  const changeLink = (id, url, values) => store.update((s) => { const l = s.archives[id] && s.archives[id].links.find((x) => x.url === url); if (l) Object.assign(l, values); });

  // ---- YouTube's patience ----
  let restUntil = 0;
  const youtube = () => store.load().youtube;
  const paused = () => youtube().until > Date.now();
  function pause() {
    const wait = Math.min(LONGEST_PAUSE, youtube().wait || FIRST_PAUSE);
    store.update((s) => { s.youtube = { until: Date.now() + wait, wait: wait * 2 }; });
    const minutes = Math.max(1, Math.round(wait / 60e3));
    store.event(`YouTube asked for a pause. Going on in ${minutes} minute${minutes === 1 ? '' : 's'}`);
    setTimeout(work, wait + 100).unref();
  }
  const fine = () => { if (youtube().wait) store.update((s) => { s.youtube = { until: 0, wait: 0 }; }); };

  // ---- the lists ----
  function add({ links, login, name, quality, hold }, by) {
    const id = crypto.randomBytes(5).toString('hex');
    store.update((s) => {
      s.archives[id] = { id, login, name, quality, hold: Boolean(hold), state: 'reading', by, at: new Date().toISOString(), links: links.map((l) => ({ ...l, done: false, count: 0, hidden: 0, problem: '', name: '' })) };
    });
    store.event(`${by} added ${links.length === 1 ? 'an archive' : `${links.length} archives`} of ${name}\u2019s streams`);
    work();
    return id;
  }
  function setHold(id, hold) { changeList(id, { hold }); if (!hold) work(); }
  // Another quality, for everything that isn't downloaded yet.
  function setQuality(id, quality) {
    store.update((s) => { s.archives[id].quality = quality; for (const v of Object.values(s.videos)) if (v.batch === id && ['queued', 'failed'].includes(v.status)) v.quality = quality; });
  }
  // Ask the links again: only what is new is added.
  function again(id) { store.update((s) => { const l = s.archives[id]; l.state = 'reading'; for (const x of l.links) Object.assign(x, { done: false, problem: '' }); }); work(); }
  // The list goes, and everything on it that isn't downloaded; saved streams stay.
  function remove(id) {
    for (const v of videosOf(id)) if (jobs.has(v.key)) engine.remove(v.key);
    store.update((s) => { for (const v of Object.values(s.videos)) if (v.batch === id && v.kind === 'archive' && v.status !== 'done' && !jobs.has(v.key)) delete s.videos[v.key]; delete s.archives[id]; });
  }
  // Correct a title or date by hand, before it's downloaded. day: 2026-08-19, time: 14:30 or ''.
  function edit(key, { title, day, time }) {
    const v = get(key);
    if (!v || v.kind !== 'archive' || jobs.has(key) || v.status === 'done') return false;
    const known = /^20\d\d-\d\d-\d\d$/.test(day || '') && !Number.isNaN(Date.parse(day));
    const clock = /^([01]\d|2[0-3]):[0-5]\d$/.test(time || '') ? time : '';
    change(key, { title: String(title || '').replace(/\s+/g, ' ').trim().slice(0, 300) || v.title, ...(known ? { day, startedAt: atTime(day, clock || '12:00'), dateOnly: !clock, guessed: false } : {}) });
    return true;
  }

  // Try again, or take one that was left out (a double, say) after all. Without a date it can't be filed.
  function retry(key) {
    const v = get(key);
    if (!v || jobs.has(key) || !list(v.batch) || !v.day) return false;
    change(key, { status: 'queued', error: '', by: '', tries: 0, nextTry: 0, wanted: true });
    if (!v.startedAt) order([get(key)], v.login);
    work();
    return true;
  }

  // ---- filling a list ----
  let reading = false;
  async function read() {
    if (reading || engine.stopping() || !tools.state.bin) return;
    reading = true;
    try {
      for (const l of lists()) if (l.state === 'reading') await fill(l.id);
    } catch (e) { if (e.pause) pause(); else console.error(e); }
    reading = false;
  }
  async function fill(id) {
    // Work that asks YouTube stops when it wants a pause; the list goes on from there.
    for (const link of list(id).links.filter((l) => !l.done)) {
      if (link.site === 'youtube' && paused()) return;
      try {
        const found = await sources.list(link);
        if (!list(id) || engine.stopping()) return;
        const fresh = take(id, link, found);
        changeLink(id, link.url, { done: true, name: found.name, count: found.videos.length, hidden: found.hidden, fresh: (link.fresh || 0) + fresh });
      } catch (e) {
        if (e.pause) throw e;
        changeLink(id, link.url, { done: true, problem: e.message });
      }
    }
    const open = () => videosOf(id).filter((v) => v.status === 'queued' && !v.startedAt);
    // Two of the same day: which came first? The archive put it up first.
    const alone = (v) => !all().some((x) => x.key !== v.key && x.kind === 'archive' && x.login === v.login && x.day === v.day && !gone(x));
    const unsure = open().filter((v) => v.site === 'youtube' && !v.published && (!v.day || (!v.part && !alone(v))));
    for (const [n, v] of unsure.entries()) {
      if (paused() || !list(id) || engine.stopping()) return;
      changeList(id, { looking: [n + 1, unsure.length] });
      try {
        const f = await sources.lookUp(v.url);
        const l = list(id);
        if (!l || !get(v.key)) continue;
        const t = sources.readTitle(f.original || v.original, [l.name, l.login], { first: l.dayFirst });
        const own = { original: f.original || v.original, seconds: f.seconds || v.seconds, keeper: v.keeper || f.keeper, published: f.published || 1, title: t.title, part: t.part };
        if (v.day || t.day) change(v.key, { ...own, day: v.day || t.day });
        else if (f.live) change(v.key, { ...own, day: localDay(f.live), startedAt: new Date(f.live).toISOString() });
        else if (f.published) change(v.key, { ...own, day: localDay(f.published), guessed: true });
        else change(v.key, { status: 'skipped', by: 'archive', error: 'No date to be found: write it in yourself' });
      } catch (e) {
        if (e.pause) throw e;
        change(v.key, { status: 'skipped', by: 'archive', error: e.message });
      }
      fine();
      await sleep(REST / 15 + Math.random() * (REST / 15));
    }
    const l = list(id);
    if (!l) return;
    // Something on archive.org without a date: when it was put up.
    for (const v of open().filter((x) => !x.day && x.site === 'archive')) change(v.key, v.published ? { day: localDay(v.published), guessed: true } : { status: 'skipped', by: 'archive', error: 'No date to be found: write it in yourself' });

    // Twitch still has the newest streams: those have an exact time (and game).
    const past = open().some((v) => v.day) ? await twitch.videos(l.login, 'ARCHIVE').catch(() => []) : [];
    for (const v of open().filter((x) => x.day)) {
      const near = past.filter((t) => localDay(t.at) === v.day && !t.running && Math.abs(t.seconds - v.seconds) < 120 + v.seconds * 0.1).sort((a, b) => alike(b.title, v.title) - alike(a.title, v.title) || Math.abs(a.seconds - v.seconds) - Math.abs(b.seconds - v.seconds))[0];
      if (!near) continue;
      past.splice(past.indexOf(near), 1);
      const mine = all().find((x) => x.kind !== 'archive' && !gone(x) && (x.videoId === near.id || (near.streamId && x.streamId === near.streamId)));
      if (mine && !v.wanted) change(v.key, { status: 'skipped', by: 'double', error: 'You have this stream from Twitch' });
      else change(v.key, { startedAt: near.at, twin: near.id, games: near.game ? [near.game] : [] });
    }
    // The same stream in two archives.
    for (const v of videosOf(id).filter((x) => x.status === 'queued' && x.day && x.seconds && !x.wanted)) {
      const other = all().find((x) => x.kind === 'archive' && x.key !== v.key && x.login === v.login && x.day === v.day && x.from !== v.from && !gone(x) && Math.abs(x.seconds - v.seconds) <= 30 + v.seconds * 0.01);
      if (other) change(v.key, { status: 'skipped', by: 'double', error: `The same stream as \u201c${other.title}\u201d${other.keeper ? ` from ${other.keeper}` : ''}` });
    }
    const rest = open().filter((v) => v.day);
    order(rest, l.login);
    changeList(id, { state: 'ready', looking: undefined });
    const n = videosOf(id).filter((v) => v.status === 'queued').length;
    store.event(`${l.name}\u2019s archives: ${n} stream${n === 1 ? '' : 's'} to download${l.hold ? ', waiting for someone to press Start' : ''}`);
  }
  // Give streams of which only the day is known their place in that day.
  function order(videos, login) {
    const filed = (d) => all().filter((v) => v.kind === 'archive' && v.login === login && v.day === d && v.startedAt && v.dateOnly && !gone(v)).length;
    for (const { key, startedAt, title } of sources.arrange(videos, filed)) change(key, { startedAt, title, dateOnly: true });
  }
  // The videos of one link, as entries that wait.
  function take(id, link, found) {
    const l = list(id);
    const first = sources.dayFirst(found.videos.map((v) => v.original));
    if (first) changeList(id, { dayFirst: true });
    let fresh = 0;
    store.update((s) => {
      for (const v of found.videos) {
        const old = s.videos[v.key];
        // Known already: left alone, except when it was deleted or left out before and is asked for in another list.
        if (old && (!gone(old) || old.batch === id)) continue;
        fresh += 1;
        const { known, file, ...facts } = v;
        const t = known || sources.readTitle(v.original, [l.name, l.login], { first });
        s.videos[v.key] = {
          kind: 'archive', batch: id, login: l.login, channel: l.name, ...facts, download: file || v.url, keeper: v.keeper || (link.kind === 'channel' ? found.name : ''), title: t.title, day: t.day, part: t.part, startedAt: t.day && t.time ? atTime(t.day, t.time) : '',
          quality: l.quality, chat: 'none', chapters: true, addedBy: l.by, addedAt: new Date().toISOString(), status: 'queued',
        };
      }
    });
    return fresh;
  }

  // ---- downloading ----
  const waiting = () => all().filter((v) => { if (v.kind !== 'archive' || v.status !== 'queued' || !v.startedAt) return false; const l = list(v.batch); return Boolean(l && !l.hold && l.state === 'ready'); })
    .sort((a, b) => (b.first || 0) - (a.first || 0) || Date.parse(a.startedAt) - Date.parse(b.startedAt));
  const busy = () => [...jobs.values()].some((j) => j.archive);
  function pump() {
    if (busy() || engine.stopping() || !tools.state.bin) return;
    engine.status.archiveSpace = '';
    const now = Date.now();
    const next = waiting().find((v) => (v.nextTry || 0) <= now && (v.site !== 'youtube' || (!paused() && restUntil <= now)) && (v.first || engine.inHours()));
    if (next && engine.roomFor(engine.guess(next), 'archiveSpace')) download(next.key);
  }
  // What the next download is waiting for (0: nothing).
  const nextAt = () => (waiting().length && !busy() ? Math.max(youtube().until || 0, restUntil) : 0);

  async function download(key) {
    const v = get(key);
    const job = { kind: 'download', archive: true, text: 'Getting ready', percent: 0, bytes: 0, startedAt: Date.now(), stop: () => { job.stopped = true; if (job.child) job.child.kill('SIGINT'); } };
    jobs.set(key, job);
    change(key, { status: 'running', error: '' });
    const dir = engine.workDir(key);
    try {
      engine.makeWork(dir);
      const s = store.load().settings;
      const q = rules.QUALITIES[v.quality] || rules.QUALITIES.best;
      const args = [...sources.YTDLP, '--no-playlist', '--retries', '10', '--fragment-retries', '20', '-N', String(s.pieces),
        ...(v.quality === 'audio' ? ['-f', 'ba/b', '-x', '--audio-format', 'm4a'] : ['-f', 'bv*+ba/b', '-S', ['vcodec:h264', ...(q.height ? [`res:${q.height}`, `fps:${q.fps}`] : []), 'acodec:aac'].join(','), '--merge-output-format', 'mp4', '--remux-video', 'mp4']),
        '--embed-metadata', '--embed-chapters', '--write-info-json',
        ...(v.site === 'youtube' ? ['--sleep-requests', '1'] : []), ...(s.speedLimit ? ['--limit-rate', `${s.speedLimit}M`] : []),
        '-o', path.join(dir, 'video.%(ext)s'), v.download];
      const { code, tail, file } = await engine.fetchVideo(job, dir, args, v.seconds);
      if (job.stopped || engine.stopping()) return;                              // goes on after the restart
      if (code !== 0) { const text = sources.reason(tail); throw Object.assign(new Error(text), { pause: sources.wantsPause(tail), final: FINAL.has(text) }); }
      if (v.site === 'youtube') fine();
      let info = {};
      try { info = JSON.parse(fs.readFileSync(path.join(dir, 'video.info.json'), 'utf8')); } catch { /* only for the description */ }
      Object.assign(job, { text: 'Saving', percent: 100, speed: 0, eta: 0 });
      const seconds = (await engine.duration(file)) || v.seconds;
      if (v.seconds && seconds < v.seconds * 0.95 - 60) throw new Error('Only a part of it came in');
      if (!get(key) || get(key).status === 'removed') return;                    // deleted meanwhile
      const keeper = v.keeper || (v.site === 'youtube' ? info.channel || info.uploader : '') || '';
      change(key, { keeper, about: [v.site === 'youtube' ? sources.plainAbout(info.description) : '', keeper ? `Kept by ${keeper} on ${v.site === 'youtube' ? 'YouTube' : 'archive.org'}.` : ''].filter(Boolean).join('\n\n'), ...(v.site === 'youtube' && /^https:/.test(info.thumbnail || '') ? { thumb: info.thumbnail } : {}) });
      await engine.place(key, file, { seconds, games: v.games || [], messages: [], source: 'archive' });
    } catch (e) {
      const tries = (get(key) && get(key).tries) || 0;
      if (e.pause) { pause(); change(key, { status: 'queued', error: '' }); return; }
      const more = !e.final && tries < engine.TRIES.length;
      change(key, more ? { status: 'queued', error: e.message, tries: tries + 1, nextTry: Date.now() + engine.TRIES[tries] } : { status: e.final ? 'skipped' : 'failed', by: 'archive', error: e.message });
      console.log(`${engine.label(v)}: ${e.message}${more ? ` (trying again in ${Math.round(engine.TRIES[tries] / 60e3)} minutes)` : ''}`);
      if (!more) store.event(`${engine.label(v)}: ${e.message}`);
    } finally {
      const after = get(key);
      if (after && after.status === 'running') change(key, { status: 'queued' });              // stopped by a restart
      if (!engine.stopping() && (!after || after.status !== 'queued')) engine.cleanWork(key);
      jobs.delete(key);
      const rest = v.site === 'youtube' && !job.stopped ? REST + Math.random() * 2 * REST : 0;
      if (rest) restUntil = Date.now() + rest;
      setTimeout(work, rest + 200).unref();
    }
  }

  function work() { read().then(pump, console.error); pump(); }

  return { lists, list, videosOf, add, setHold, setQuality, again, remove, edit, retry, waiting, nextAt, paused, pausedUntil: () => youtube().until, work };
}

module.exports = { create };

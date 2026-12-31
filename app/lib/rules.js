'use strict';
// ============================================================================
// rules.js — a channel's options, and which streams and videos they choose.
// Nothing here talks to Twitch or the disk, so it's easy to test.
// ============================================================================

// Quality choices: the best up to a height and frame rate.
const QUALITIES = {
  best: { label: 'Best there is', height: 0, fps: 0 },
  '1080p60': { label: 'Up to 1080p, 60 frames', height: 1080, fps: 60 },
  '1080p30': { label: 'Up to 1080p, 30 frames', height: 1080, fps: 30 },
  '720p60': { label: 'Up to 720p, 60 frames', height: 720, fps: 60 },
  '720p30': { label: 'Up to 720p, 30 frames', height: 720, fps: 30 },
  '480p30': { label: 'Up to 480p', height: 480, fps: 30 },
  '360p30': { label: 'Up to 360p', height: 360, fps: 30 },
  '160p30': { label: 'Up to 160p (smallest)', height: 160, fps: 30 },
  audio: { label: 'Sound only (.m4a, not shown in Jellyfin)', height: 0, fps: 0 },
};
const LIVE = {
  both: 'Record it live, then swap in the complete past stream',
  record: 'Record it live',
  after: 'Wait until it\u2019s over, then download the past stream',
  off: 'Don\u2019t save new streams',
};
const PAST = { none: 'None', latest: 'The latest\u2026', since: 'Everything since\u2026', all: 'Everything still on Twitch' };
const OTHER = { none: 'No', new: 'New ones only', all: 'All of them' };
const CLIPS = { none: 'No', week: 'The most watched of each week', month: 'The most watched of each month', all: 'The most watched of all time' };
const KEEP = { all: 'Keep everything', newest: 'Only the newest\u2026', days: 'Delete after\u2026' };

const DEFAULTS = {
  live: 'both',                                   // LIVE: streams from now on
  past: 'none', pastCount: 5, pastSince: '',      // PAST: streams from before
  highlights: 'none', uploads: 'none',            // OTHER
  clips: 'none', clipCount: 10,                   // CLIPS, and how many
  quality: 'best',                                // QUALITIES
  onlyTitle: '', skipTitle: '', onlyGame: '', skipGame: '',   // words, separated by commas
  minMinutes: 0, maxMinutes: 0,                   // 0 = any length
  chat: 'none',                                   // none | subtitles
  chapters: true,                                 // a chapter for each game
  keep: 'all', keepCount: 20, keepDays: 30,       // KEEP
};

const oneOf = (v, choices, fallback) => (Object.prototype.hasOwnProperty.call(choices, v) ? v : fallback);
const whole = (v, min, max, fallback) => { const n = Math.round(Number(v)); return String(v ?? '').trim() !== '' && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback; };
const words = (v) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, 400);

// Options as saved or as sent by the form → complete and safe options.
function clean(input = {}, base = DEFAULTS) {
  const o = { ...DEFAULTS, ...base, ...input };
  return {
    live: oneOf(o.live, LIVE, 'both'),
    past: oneOf(o.past, PAST, 'none'),
    pastCount: whole(o.pastCount, 1, 100, 5),
    pastSince: /^\d{4}-\d{2}-\d{2}$/.test(o.pastSince || '') ? o.pastSince : '',
    highlights: oneOf(o.highlights, OTHER, 'none'),
    uploads: oneOf(o.uploads, OTHER, 'none'),
    clips: oneOf(o.clips, CLIPS, 'none'),
    clipCount: whole(o.clipCount, 1, 100, 10),
    quality: oneOf(o.quality, QUALITIES, 'best'),
    onlyTitle: words(o.onlyTitle), skipTitle: words(o.skipTitle), onlyGame: words(o.onlyGame), skipGame: words(o.skipGame),
    minMinutes: whole(o.minMinutes, 0, 6000, 0),
    maxMinutes: whole(o.maxMinutes, 0, 6000, 0),
    chat: o.chat === 'subtitles' ? 'subtitles' : 'none',
    chapters: o.chapters === true || o.chapters === '1',
    keep: oneOf(o.keep, KEEP, 'all'),
    keepCount: whole(o.keepCount, 1, 1000, 20),
    keepDays: whole(o.keepDays, 1, 3650, 30),
  };
}

const list = (text) => String(text || '').toLowerCase().split(',').map((w) => w.trim()).filter(Boolean);
const has = (text, wanted) => { const t = String(text || '').toLowerCase(); return wanted.some((w) => t.includes(w)); };

// Do the options want this one? '' = yes, else why not (shown on the pages).
// games: every game played, when known (a past stream can have several).
function refused(o, { title = '', games = [], seconds = null } = {}) {
  const g = games.filter(Boolean).join('\n');
  if (o.onlyTitle && !has(title, list(o.onlyTitle))) return `The title has none of these words: ${o.onlyTitle}`;
  if (o.skipTitle && has(title, list(o.skipTitle))) return `The title has a word to skip (${o.skipTitle})`;
  if (o.onlyGame && !has(g, list(o.onlyGame))) return `Not one of these games: ${o.onlyGame}`;
  if (o.skipGame && has(g, list(o.skipGame))) return `A game to skip (${o.skipGame})`;
  if (seconds !== null && o.minMinutes && seconds < o.minMinutes * 60) return `Shorter than ${o.minMinutes} minutes`;
  if (seconds !== null && o.maxMinutes && seconds > o.maxMinutes * 60) return `Longer than ${o.maxMinutes} minutes`;
  return '';
}

// The past streams (from before the channel was added) that the options choose.
// videos: newest first, each { at (ISO time) }.
function choosePast(o, videos) {
  if (o.past === 'all') return videos;
  if (o.past === 'latest') return videos.slice(0, o.pastCount);
  if (o.past === 'since' && o.pastSince) return videos.filter((v) => v.at.slice(0, 10) >= o.pastSince);
  return [];
}

// The saved videos a channel's options no longer keep. Videos marked "keep"
// don't count and are never chosen. videos: { startedAt, keep } of saved ones.
function chooseExpired(o, videos, now = Date.now()) {
  const loose = videos.filter((v) => !v.keep).sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  if (o.keep === 'newest') return loose.slice(o.keepCount);
  if (o.keep === 'days') return loose.filter((v) => now - Date.parse(v.savedAt || v.startedAt) > o.keepDays * 864e5);
  return [];
}

// From the qualities a live stream has ("1080p60", "720p", "audio_only"…), the one to record.
function pickStream(names, quality) {
  if (quality === 'audio') return ['audio_only', 'audio'].find((n) => names.includes(n)) || (names.length ? 'worst' : '');
  const all = names.map((name) => { const m = /^(\d+)p(\d+)?/.exec(name); return m ? { name, height: Number(m[1]), fps: Number(m[2] || 30) } : null; })
    .filter(Boolean).sort((a, b) => b.height - a.height || b.fps - a.fps);
  if (!all.length) return names.includes('best') ? 'best' : names[0] || '';
  const q = QUALITIES[quality] || QUALITIES.best;
  if (!q.height) return all[0].name;
  const fits = all.filter((s) => s.height <= q.height && s.fps <= Math.max(q.fps, 30));
  return (fits[0] || all[all.length - 1]).name;
}

// One line that says what a channel's options do.
function summary(o) {
  const out = [];
  out.push({ both: 'records live, then the complete stream', record: 'records live', after: 'new streams once they\u2019re over', off: 'no new streams' }[o.live]);
  if (o.past !== 'none') out.push(`past streams: ${o.past === 'latest' ? `latest ${o.pastCount}` : o.past === 'since' ? `since ${o.pastSince || '?'}` : 'all'}`);
  if (o.highlights !== 'none') out.push(`highlights${o.highlights === 'new' ? ' (new)' : ''}`);
  if (o.uploads !== 'none') out.push(`uploads${o.uploads === 'new' ? ' (new)' : ''}`);
  if (o.clips !== 'none') out.push(`top ${o.clipCount} clips`);
  out.push(o.quality === 'best' ? 'best quality' : o.quality === 'audio' ? 'sound only' : `up to ${o.quality}`);
  if (o.chat !== 'none') out.push('chat');
  if (o.onlyTitle || o.skipTitle || o.onlyGame || o.skipGame || o.minMinutes || o.maxMinutes) out.push('filtered');
  if (o.keep !== 'all') out.push(o.keep === 'newest' ? `keeps ${o.keepCount}` : `keeps ${o.keepDays} days`);
  return out.join(' \u00b7 ');
}

module.exports = { QUALITIES, LIVE, PAST, OTHER, CLIPS, KEEP, DEFAULTS, clean, refused, choosePast, chooseExpired, pickStream, summary };

'use strict';
// ============================================================================
// sources.js — streams that others kept: archives on YouTube and archive.org.
//   parse()      reads the links someone pasted
//   list()       which videos are behind a link?
//   lookUp()     one YouTube video's own date (for titles without one)
//   readTitle()  the date and the plain title in "[8-19-26] Solo speedruns" or
//                "Hermycwaft - Grian VOD 9/16/26 (2/2)"
//   arrange()    puts streams of the same day in order
// The downloading itself is in lib/archives.js.
// ============================================================================
const crypto = require('crypto');
const config = require('./config');
const tools = require('./tools');

const ID = /^[\w-]{11}$/;
const HANDLE = /^@[\w.\-\u00c0-\uffff%]{2,100}$/;

// ---- links ----
// One link → { site, kind, id, url }, or null if it's from somewhere else.
function parseOne(text) {
  let url;
  try { url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`); } catch { return null; }
  if (!/^https?:$/.test(url.protocol)) return null;
  const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
  const parts = url.pathname.split('/').filter(Boolean);
  const video = (id) => (ID.test(id || '') ? { site: 'youtube', kind: 'video', id, url: `https://www.youtube.com/watch?v=${id}` } : null);
  if (host === 'youtu.be') return video(parts[0]);
  if (host === 'youtube.com') {
    const list = url.searchParams.get('list');
    if (parts[0] === 'playlist') return /^[\w-]{10,80}$/.test(list || '') ? { site: 'youtube', kind: 'playlist', id: list, url: `https://www.youtube.com/playlist?list=${list}` } : null;
    if (parts[0] === 'watch') return video(url.searchParams.get('v'));
    if (['live', 'shorts', 'embed', 'v'].includes(parts[0])) return video(parts[1]);
    const name = HANDLE.test(decodeURI(parts[0] || '')) ? parts[0] : /^(channel|c|user)$/.test(parts[0] || '') && /^[\w.%-]{2,100}$/.test(parts[1] || '') ? `${parts[0]}/${parts[1]}` : '';
    if (!name) return null;
    const tab = parts[name.split('/').length];
    return { site: 'youtube', kind: 'channel', id: decodeURI(name), url: `https://www.youtube.com/${name}`, tabs: /^(videos|streams)$/.test(tab || '') ? [tab] : ['videos', 'streams'] };
  }
  if (host === 'archive.org' && /^(details|download|embed)$/.test(parts[0] || '') && /^[\w.-]{1,120}$/.test(parts[1] || '')) return { site: 'archive', kind: 'item', id: parts[1], url: `https://archive.org/details/${parts[1]}` };
  return null;
}
// Everything that was pasted → { found: [link], unknown: ['…'] }, without doubles.
function parse(text) {
  const found = new Map();
  const unknown = [];
  for (const word of String(text || '').split(/[\s,;<>"]+/).filter((w) => /[a-z0-9]/i.test(w) && w.toLowerCase() !== 'and').slice(0, 300)) {
    let one = null;
    try { one = parseOne(word); } catch { /* a broken % code */ }
    if (one) found.set(`${one.site} ${one.id}`, one); else unknown.push(word.slice(0, 80));
  }
  return { found: [...found.values()], unknown };
}

// ---- dates and titles ----
const pad = (n) => String(n).padStart(2, '0');
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH = '(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?';
const NUMBERS = /(?<![\d.\/-])(\d{1,2})([-.\/])(\d{1,2})\2(\d{4}|\d{2})(?![\d\/-])/;
function day(y, m, d) {
  y = Number(y) < 100 ? 2000 + Number(y) : Number(y);
  const t = new Date(y, m - 1, d);
  return y >= 2007 && y < 2100 && t.getMonth() === m - 1 && t.getDate() === Number(d) ? `${y}-${pad(m)}-${pad(d)}` : '';
}
// 9/16/26 is month first, unless a list of titles shows it's the other way round (16/9/26).
function dayFirst(titles) {
  const all = titles.map((t) => NUMBERS.exec(t)).filter(Boolean);
  return all.some((m) => Number(m[1]) > 12) && !all.some((m) => Number(m[3]) > 12);
}
function findDate(text, { first = false } = {}) {
  let m = /(?<!\d)(20\d\d)[-._\/]?(\d{2})[-._\/]?(\d{2})(?:[ T_-]+(?:at )?(\d{2})[-:._h]?(\d{2})(?:[-:._m]?(\d{2})s?)?(?!\d|p))?(?!\d)/i.exec(text);
  if (m && day(m[1], Number(m[2]), Number(m[3]))) return { text: m[0], day: day(m[1], Number(m[2]), Number(m[3])), time: m[4] && Number(m[4]) < 24 && Number(m[5]) < 60 ? `${m[4]}:${m[5]}:${m[6] || '00'}` : '' };
  m = NUMBERS.exec(text);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[3])];
    const found = (first || a > 12 ? day(m[4], b, a) : '') || day(m[4], a, b) || day(m[4], b, a);
    if (found) return { text: m[0], day: found, time: '' };
  }
  const name = (x) => MONTHS.indexOf(x.slice(0, 3).toLowerCase()) + 1;
  m = new RegExp(`\\b${MONTH} (\\d{1,2})(?:st|nd|rd|th)?,? (20\\d\\d)\\b`, 'i').exec(text);
  if (m && day(m[3], name(m[1]), Number(m[2]))) return { text: m[0], day: day(m[3], name(m[1]), Number(m[2])), time: '' };
  m = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)? (?:of )?${MONTH},? (20\\d\\d)\\b`, 'i').exec(text);
  if (m && day(m[3], name(m[2]), Number(m[1]))) return { text: m[0], day: day(m[3], name(m[2]), Number(m[1])), time: '' };
  return null;
}
const escape = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A title as the archive wrote it → { title, day, time, part }. names: the creator's names.
function readTitle(text, names = [], options = {}) {
  let title = String(text || '').replace(/\s+/g, ' ').trim();
  const found = findDate(title, options);
  if (found) title = title.replace(new RegExp(`[\\[(]\\s*${escape(found.text)}\\s*[\\])]|${escape(found.text)}`), ' ');
  const who = names.filter(Boolean).map(escape).join('|');
  if (who) title = title.replace(new RegExp(`(^|[-\\u2013\\u2014|:]\\s*|\\s)(?:${who})(?:'s)?\\s+(?:twitch\\s+)?(?:full\\s+)?(?:vods?|streams?)\\b(?!\\s+(?:day|snipe))`, 'i'), ' ');
  title = title.replace(/^[\s\-\u2013\u2014|:,]+|[\s\-\u2013\u2014|:,]+$/g, '').replace(/\s+[-\u2013\u2014|]\s+(?=[\[(])/g, ' ').replace(/\s+/g, ' ').trim();
  const part = /[\[(](?:part |pt\.? ?)?(\d{1,2}) ?(?:\/|of) ?\d{1,2}[\])]/i.exec(title);
  return { title: title || String(text || '').trim() || 'Untitled', day: found ? found.day : '', time: found ? found.time : '', part: part ? Number(part[1]) : 0 };
}
// A recorder's file name: twitch_grianmc_2025-08-17 19-51-46_720p_Backseat Drivers_Driving Gem Mad!.mp4
function readFileName(name) {
  const base = name.split('/').pop().replace(/\.\w{2,4}$/, '');
  const found = findDate(base);
  if (!found) return null;
  const words = base.replace(/^twitch[_ -]+\w+?(?=[_ -]+20\d\d)/i, '').replace(found.text, '_').split(/_+/).map((w) => w.trim()).filter((w) => w && !/^\d{3,4}p\d*$|^(source|twitch|vod|v?\d{8,})$/i.test(w));
  return { title: words.join(' - ').replace(/^[\s-]+|[\s-]+$/g, ''), day: found.day, time: found.time, part: 0 };
}
// What an archive wrote below a video, without its own notices, links and time stamps.
function plainAbout(text) {
  const skip = /^(originally )?(streamed|recorded|aired) (live )?on\b|affiliated|fan-?made|not run by|chat (archive|replay|log)|read the (channel )?description|archivist|^archiv|^\(?\d{1,2}:\d{2}(:\d{2})?\)?\s*[-\u2013]?|https?:\/\/|\bwww\.|twitch\.tv\/|^(follow|subscribe|support|socials?|links?|twitter|discord|patreon|merch|music|credits?|timestamps|chapters)\b.*:?$|^[#\s-]+$|^#\w+/i;
  return String(text || '').split('\n').map((l) => l.trim()).filter((l) => l && !skip.test(l)).join('\n').slice(0, 900);
}

// Streams of which only the day is known: the same day's in order (by the part in the title, else by
// when the archive put them up), an hour apart from noon. before: how many of a day are filed already.
function arrange(videos, before = () => 0) {
  const days = new Map();
  videos.forEach((v, i) => days.set(v.day, [...(days.get(v.day) || []), { v, i }]));
  const out = [];
  for (const [d, list] of days) {
    const parts = list.every((x) => x.v.part);
    list.sort((a, b) => (parts ? a.v.part - b.v.part : 0) || (a.v.published || 0) - (b.v.published || 0) || a.i - b.i);
    const start = before(d);
    list.forEach(({ v }, n) => {
      const [y, m, dd] = d.split('-').map(Number);
      const same = list.filter((x) => x.v.title === v.title);
      out.push({ key: v.key, startedAt: new Date(y, m - 1, dd, Math.min(23, 12 + start + n)).toISOString(), title: same.length > 1 ? `${v.title} (part ${same.findIndex((x) => x.v === v) + 1})` : v.title });
    });
  }
  return out;
}

// ---- asking YouTube and archive.org ----
// YouTube wants fewer requests for a while. There's nothing to do but wait.
const wantsPause = (text) => /confirm you.{1,3}re not a bot|HTTP Error 429|Too Many Requests|rate.?limited|try again later/i.test(text || '');
const YTDLP = ['--ignore-config', '--no-colors', '--js-runtimes', 'node'];
async function ytdlp(args) {
  try { return JSON.parse(await tools.run(tools.tool('yt-dlp'), [...YTDLP, ...args], { timeout: 10 * 60e3 })); } catch (e) {
    const text = `${e.message}\n${e.output || ''}`;
    throw Object.assign(new Error(reason(text)), { pause: wantsPause(text) });
  }
}
// What yt-dlp said, in plain words.
function reason(text) {
  if (wantsPause(text)) return 'YouTube asked for a pause';
  if (/private video|video is private/i.test(text)) return 'A private video';
  if (/members.only|join this channel/i.test(text)) return 'Only for the channel\u2019s members';
  if (/unavailable|has been removed|no longer available|terminated|not exist|404/i.test(text)) return 'Not there any more';
  const line = text.split('\n').find((l) => /^ERROR/.test(l)) || text.split('\n')[0];
  return line.replace(/^ERROR:\s*/i, '').replace(/\[[\w:+]+\]\s*\S+:\s*/, '').slice(0, 200) || 'It stopped';
}

const youtube = (e, from) => ({ key: `y${e.id}`, site: 'youtube', url: `https://www.youtube.com/watch?v=${e.id}`, original: e.title || '', seconds: Math.round(e.duration || 0), thumb: `https://i.ytimg.com/vi/${e.id}/maxresdefault.jpg`, from });
// The videos behind a link → { name, videos, hidden }. hidden: private or deleted ones in a playlist.
async function list(link) {
  if (link.site === 'archive') return item(link);
  if (link.kind === 'video') return { name: '', videos: [youtube({ id: link.id }, link.url)], hidden: 0 };
  const out = { name: '', videos: [], hidden: 0 };
  let problem = null;
  for (const url of link.kind === 'channel' ? link.tabs.map((t) => `${link.url}/${t}`) : [link.url]) {
    let j;
    try { j = await ytdlp(['--flat-playlist', '-J', url]); } catch (e) { if (e.pause) throw e; problem = e; continue; }      // a channel without this tab
    out.name = out.name || (link.kind === 'channel' ? j.channel || j.uploader : j.title) || '';
    for (const e of j.entries || []) {
      if (!ID.test(e.id || '')) continue;
      if (/^\[(private|deleted) video\]$/i.test(e.title || '')) out.hidden += 1;
      else if (!/^is_(live|upcoming)$/.test(e.live_status || '')) out.videos.push(youtube(e, link.url));
    }
  }
  if (!out.videos.length && !out.hidden && problem) throw problem;
  // A channel lists its newest first; its order tells which part of a stream came first.
  if (link.kind === 'channel') out.videos.reverse();
  return out;
}
// One video's own facts.
async function lookUp(url) {
  const j = await ytdlp(['--no-playlist', '--skip-download', '--print', '%(.{id,title,timestamp,release_timestamp,upload_date,duration,live_status,channel})j', url]);
  // (Never "--ignore-no-formats-error": yt-dlp would then answer without any facts when YouTube refuses.)
  if (!j.duration && !j.timestamp && !j.upload_date) throw new Error('YouTube didn\u2019t say anything about it');
  const date = /^(\d{4})(\d\d)(\d\d)$/.exec(j.upload_date || '');
  return { original: j.title || '', seconds: Math.round(j.duration || 0), keeper: j.channel || '', live: /^(was_live|post_live)$/.test(j.live_status || '') && j.release_timestamp ? j.release_timestamp * 1000 : 0, published: j.timestamp ? j.timestamp * 1000 : date ? new Date(date[1], date[2] - 1, date[3], 12).getTime() : 0 };
}
const first = (x) => (Array.isArray(x) ? x[0] : x);
// Something on archive.org: every video file that was uploaded to it.
async function item(link) {
  let j;
  try {
    const r = await fetch(`${config.ARCHIVE_ORG}/metadata/${encodeURIComponent(link.id)}`, { signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error();
    j = await r.json();
  } catch { throw new Error('archive.org didn\u2019t answer'); }
  if (!j.metadata) throw new Error('archive.org doesn\u2019t have that (any more)');
  const m = j.metadata;
  const files = (j.files || []).filter((f) => f.source === 'original' && /\.(mp4|m4v|mkv|webm|mov|ts|flv|avi)$/i.test(f.name));
  const name = String(first(m.title) || link.id);
  const videos = files.map((f) => {
    const file = readFileName(f.name);
    const title = file && file.title ? file : { ...readTitle(files.length > 1 ? f.name.split('/').pop().replace(/\.\w+$/, '') : name), part: 0 };
    const known = title.day ? title : { ...title, day: (findDate(String(first(m.date) || '')) || {}).day || '' };
    return {
      key: `i${crypto.createHash('sha1').update(`${link.id}/${f.name}`).digest('hex').slice(0, 14)}`, site: 'archive', url: `https://archive.org/details/${link.id}`, file: `${config.ARCHIVE_ORG}/download/${encodeURIComponent(link.id)}/${f.name.split('/').map(encodeURIComponent).join('/')}`,
      original: f.name, seconds: Math.round(Number(f.length) || 0), size: Number(f.size) || 0, height: Number(f.height) || 0, thumb: '', keeper: String(first(m.uploader) || '').includes('@') ? '' : String(first(m.uploader) || ''), published: Date.parse(`${String(first(m.publicdate) || '').replace(' ', 'T')}Z`) || 0, known, from: link.url,
    };
  });
  if (!videos.length) throw new Error('There are no videos in it');
  return { name, videos, hidden: 0 };
}

module.exports = { parse, parseOne, readTitle, readFileName, findDate, dayFirst, plainAbout, arrange, wantsPause, reason, list, lookUp, YTDLP };

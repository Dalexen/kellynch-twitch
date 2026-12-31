'use strict';
// ============================================================================
// links.js — reads what someone pasted: Twitch links or plain channel names,
// one per line (or separated by spaces or commas).
//   channel   https://www.twitch.tv/grian, m.twitch.tv/grian/videos, @grian, grian
//   video     https://www.twitch.tv/videos/123456?t=1h2m3s
//   clip      https://clips.twitch.tv/Name, https://www.twitch.tv/grian/clip/Name
// ============================================================================

// Pages of Twitch itself, which look like channel names.
const NOT_CHANNELS = new Set(['directory', 'downloads', 'settings', 'jobs', 'p', 'search', 'turbo', 'subscriptions', 'inventory', 'wallet', 'drops',
  'store', 'prime', 'login', 'signup', 'friends', 'messages', 'popout', 'moderator', 'u', 'user', 'team', 'collections', 'videos', 'clip', 'clips', 'bits', 'following', 'products', 'legal', 'privacy', 'terms']);
const NAME = /^[a-z0-9_]{2,25}$/i;

// "1h2m3s", "90m", "3600" or "1:02:03" → seconds (null if it isn't a time).
function seconds(text) {
  const t = String(text || '').trim().toLowerCase();
  if (!t) return null;
  if (/^\d+$/.test(t)) return Number(t);
  let m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})$/.exec(t);
  if (m) return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  m = /^(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s?)?$/.exec(t);
  return m && (m[1] || m[2] || m[3]) ? Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0) : null;
}
// 3723 → "1:02:03"
function clock(s) {
  s = Math.max(0, Math.round(s || 0));
  const p = (n) => String(n).padStart(2, '0');
  return `${Math.floor(s / 3600)}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}`;
}

const channel = (name) => (NAME.test(name) && !NOT_CHANNELS.has(name.toLowerCase()) ? { kind: 'channel', login: name.toLowerCase() } : null);
const video = (id, t) => ({ kind: 'video', id: String(id), from: seconds(t) || 0 });
const clip = (slug) => (/^[\w-]{4,200}$/.test(slug || '') ? { kind: 'clip', slug } : null);

// One link or name → { kind, … }, or null if it isn't something from Twitch.
function parseOne(text) {
  const raw = String(text || '').trim().replace(/^<|>$/g, '');
  if (!raw) return null;
  if (/^@?[a-z0-9_]{2,25}$/i.test(raw)) return /^\d{8,}$/.test(raw) ? video(raw) : channel(raw.replace(/^@/, ''));
  let url;
  try { url = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`); } catch { return null; }
  const host = url.hostname.toLowerCase();
  if (!/^https?:$/.test(url.protocol) || !/(^|\.)twitch\.tv$/.test(host)) return null;
  const parts = url.pathname.split('/').filter(Boolean);
  const t = url.searchParams.get('t');
  if (host === 'clips.twitch.tv') return clip(parts[0] === 'embed' ? url.searchParams.get('clip') : parts[0]);
  if (host === 'player.twitch.tv') {
    const v = /^v?(\d+)$/.exec(url.searchParams.get('video') || '');
    return v ? video(v[1], t) : channel(url.searchParams.get('channel') || '');
  }
  if (parts[0] === 'videos' && /^\d+$/.test(parts[1] || '')) return video(parts[1], t);
  if (parts[0] === 'popout' || parts[0] === 'moderator') return channel(parts[1] || '');
  if (/^(v|video)$/.test(parts[1] || '') && /^\d+$/.test(parts[2] || '')) return video(parts[2], t);
  if (parts[1] === 'clip') return clip(parts[2]);
  return channel(parts[0] || '');
}

// Everything that was pasted → { found: [{ kind, … }], unknown: ['…'] }, without doubles.
function parse(text) {
  const found = new Map();
  const unknown = [];
  for (const word of String(text || '').split(/[\s,;]+/).filter(Boolean).slice(0, 200)) {
    const one = parseOne(word);
    if (one) found.set(`${one.kind} ${one.login || one.id || one.slug}`, one);
    else unknown.push(word.slice(0, 80));
  }
  return { found: [...found.values()], unknown };
}

module.exports = { parse, parseOne, seconds, clock };

'use strict';
// ============================================================================
// twitch.js — asks Twitch what's on: who is live, which past streams,
// highlights, uploads and clips a channel has. It uses the same public
// address (GraphQL) and public client id as Twitch's website when nobody is
// signed in, so there is no account or key to set up.
//
// Kept light: every followed channel is asked about in one request. Twitch
// lists the newest 100 of each kind this way; it wants a visitor check for
// more, which this app leaves alone. Past streams disappear from Twitch after
// 7 to 60 days anyway, so 100 is nearly always all of them.
// ============================================================================
const config = require('./config');

const CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';   // the website's own, public
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Ask one question. Tries again twice when Twitch is having trouble.
async function ask(query, variables) {
  let problem;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await wait(1500 * attempt);
    let r;
    try {
      r = await fetch(config.TWITCH_API, {
        method: 'POST',
        headers: { 'Client-ID': CLIENT_ID, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(20000),
      });
    } catch (e) { problem = new Error(e.name === 'TimeoutError' ? 'Twitch didn\u2019t answer' : 'Twitch can\u2019t be reached'); continue; }
    if (r.status >= 500 || r.status === 429) { problem = new Error(`Twitch is busy (${r.status})`); continue; }
    const j = await r.json().catch(() => null);
    if (!r.ok || !j) throw new Error(`Twitch answered ${r.status}`);
    if (j.errors && j.errors.length) {
      const text = String(j.errors[0].message || '');
      if (/integrity/i.test(text)) throw new Error('Twitch wants to check visitors right now; trying again later');
      if (/service (error|timeout|unavailable)/i.test(text)) { problem = new Error(`Twitch: ${text}`); continue; }
      if (!j.data) throw new Error(`Twitch: ${text}`);
    }
    return j.data || {};
  }
  throw problem;
}

const game = (g) => (g ? g.displayName || g.name || '' : '');
// The stream a past stream was recorded from: its number is in the picture addresses (…_<channel>_<stream>_<time>/…).
const streamOf = (v) => { for (const u of [v.previewThumbnailURL, v.animatedPreviewURL, v.seekPreviewsURL]) { const m = /_(\d{6,})_(\d{10})\//.exec(u || ''); if (m) return m[1]; } return ''; };
const picture = (u) => (u && !/\/_404\/|404_processing/.test(u) ? u : '');

const CHANNEL = `id login displayName description profileImageURL(width:600) bannerImageURL offlineImageURL primaryColorHex
  stream{ id title type createdAt viewersCount game{ displayName name } previewImageURL(width:640,height:360) }`;
function readChannel(u) {
  const s = u.stream;
  return {
    id: u.id, login: u.login, name: u.displayName || u.login, about: u.description || '',
    picture: u.profileImageURL || '', banner: u.offlineImageURL || u.bannerImageURL || '', color: /^[0-9a-f]{6}$/i.test(u.primaryColorHex || '') ? u.primaryColorHex : '',
    // "rerun" and "watch party" broadcasts aren't live streams.
    stream: s && s.type === 'live' ? { id: String(s.id), title: s.title || '', game: game(s.game), startedAt: s.createdAt, viewers: s.viewersCount || 0, preview: s.previewImageURL || '' } : null,
  };
}
// Several channels at once → Map login → channel (only those Twitch knows).
async function channels(logins) {
  const out = new Map();
  for (let i = 0; i < logins.length; i += 40) {
    const d = await ask(`query($l:[String!]!){ users(logins:$l){ ${CHANNEL} } }`, { l: logins.slice(i, i + 40) });
    for (const u of d.users || []) if (u) out.set(u.login, readChannel(u));
  }
  return out;
}

const KINDS = { ARCHIVE: 'past', HIGHLIGHT: 'highlight', UPLOAD: 'upload', PREMIERE_UPLOAD: 'upload', PAST_PREMIERE: 'upload' };
const VIDEO = `id title description publishedAt lengthSeconds status broadcastType game{ displayName name } owner{ login displayName }
  previewThumbnailURL(width:1920,height:1080) animatedPreviewURL seekPreviewsURL resourceRestriction{ type }
  muteInfo{ mutedSegmentConnection{ nodes{ duration } } }`;
function readVideo(v) {
  const muted = ((v.muteInfo && v.muteInfo.mutedSegmentConnection && v.muteInfo.mutedSegmentConnection.nodes) || []).reduce((n, x) => n + (x.duration || 0), 0);
  return {
    kind: KINDS[v.broadcastType] || 'highlight', id: String(v.id), title: v.title || 'Untitled', about: v.description || '', at: v.publishedAt,
    seconds: v.lengthSeconds || 0, running: v.status === 'RECORDING', game: game(v.game),
    login: v.owner ? v.owner.login : '', channel: v.owner ? v.owner.displayName || v.owner.login : '',
    thumb: picture(v.previewThumbnailURL), streamId: v.broadcastType === 'ARCHIVE' ? streamOf(v) : '',
    subscribers: Boolean(v.resourceRestriction && /SUB/i.test(v.resourceRestriction.type || '')), muted,
  };
}
// A channel's newest videos of one type (ARCHIVE, HIGHLIGHT or UPLOAD), newest first, and how many there are.
async function videos(login, type, count = 100) {
  const d = await ask(`query($l:String!,$n:Int!,$t:BroadcastType!){ user(login:$l){ videos(first:$n,type:$t,sort:TIME){ totalCount edges{ node{ ${VIDEO} } } } } }`,
    { l: login, n: Math.min(100, count), t: type });
  const v = d.user && d.user.videos;
  const list = ((v && v.edges) || []).map((e) => readVideo(e.node));
  return Object.assign(list, { total: v ? v.totalCount || list.length : 0 });
}
// One video, with the games played in it: [{ from, to, game }]. null if it's gone.
async function video(id) {
  const d = await ask(`query($id:ID!){ video(id:$id){ ${VIDEO} moments(first:100,momentRequestType:VIDEO_CHAPTER_MARKERS,types:[GAME_CHANGE]){ edges{ node{ positionMilliseconds durationMilliseconds description } } } } }`, { id: String(id) });
  if (!d.video) return null;
  const moments = ((d.video.moments && d.video.moments.edges) || []).map(({ node: n }) => ({ from: n.positionMilliseconds / 1000, to: (n.positionMilliseconds + n.durationMilliseconds) / 1000, game: n.description || '' }));
  const v = readVideo(d.video);
  return { ...v, chapters: moments, games: [...new Set([...moments.map((m) => m.game), v.game].filter(Boolean))] };
}

const CLIP = 'id slug title viewCount durationSeconds createdAt thumbnailURL(width:480,height:272) curator{ displayName } game{ displayName name } broadcaster{ login displayName }';
const readClip = (c) => ({
  kind: 'clip', id: c.slug, title: c.title || 'Untitled', about: c.curator ? `Clipped by ${c.curator.displayName}.` : '', at: c.createdAt, seconds: c.durationSeconds || 0, running: false,
  game: game(c.game), login: c.broadcaster ? c.broadcaster.login : '', channel: c.broadcaster ? c.broadcaster.displayName || c.broadcaster.login : '',
  thumb: picture(c.thumbnailURL), streamId: '', subscribers: false, muted: 0, views: c.viewCount || 0, games: [game(c.game)].filter(Boolean), chapters: [],
});
// The most watched clips of a period: week, month or all.
async function clips(login, period, count = 10) {
  const d = await ask(`query($l:String!,$n:Int!,$p:ClipsPeriod!){ user(login:$l){ clips(first:$n,criteria:{period:$p,sort:VIEWS_DESC}){ edges{ node{ ${CLIP} } } } } }`,
    { l: login, n: Math.min(100, count), p: { week: 'LAST_WEEK', month: 'LAST_MONTH', all: 'ALL_TIME' }[period] || 'ALL_TIME' });
  return ((d.user && d.user.clips && d.user.clips.edges) || []).map((e) => readClip(e.node));
}
async function clip(slug) {
  const d = await ask(`query($s:ID!){ clip(slug:$s){ ${CLIP} } }`, { s: slug });
  return d.clip ? readClip(d.clip) : null;
}

// The chat of a past stream around one moment: { items: [{ id, at (seconds), name, text }], more }.
async function comments(videoId, second) {
  const d = await ask('query($id:ID!,$at:Int!){ video(id:$id){ comments(contentOffsetSeconds:$at,first:100){ pageInfo{ hasNextPage } edges{ node{ id contentOffsetSeconds commenter{ displayName login } message{ fragments{ text } } } } } } }',
    { id: String(videoId), at: Math.floor(second) });
  const c = d.video && d.video.comments;
  return {
    more: Boolean(c && c.pageInfo && c.pageInfo.hasNextPage),
    items: ((c && c.edges) || []).map(({ node: n }) => ({ id: n.id, at: n.contentOffsetSeconds, name: n.commenter ? n.commenter.displayName || n.commenter.login : '?', text: ((n.message && n.message.fragments) || []).map((f) => f.text).join('') })),
  };
}

module.exports = { channels, videos, video, clips, clip, comments, streamOf };

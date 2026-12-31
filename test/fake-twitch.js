'use strict';
// ============================================================================
// fake-twitch.js — a pretend Twitch for the tests: the public API (GraphQL),
// pictures, and chat (a WebSocket). The test decides who is live.
// ============================================================================
const http = require('http');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const DAY = 864e5;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString().replace(/\.\d+Z$/, 'Z');

function start(port) {
  const url = `http://127.0.0.1:${port}`;
  const jpeg = execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=640x640', '-frames:v', '1', '-f', 'mjpeg', '-']);
  const users = {
    builder: { id: '1001', login: 'builder', displayName: 'Builder', description: 'Builds <things> & more', color: '5C16C5' },
    nihongo: { id: '1002', login: 'nihongo', displayName: '\u65e5\u672c\u8a9e', description: '', color: null },
    quiet: { id: '1003', login: 'quiet', displayName: 'Quiet', description: '', color: null },
  };
  const videos = [];
  const video = (id, login, title, days, more = {}) => { const v = { id, login, title, at: ago(days), seconds: 6, type: 'ARCHIVE', status: 'RECORDED', game: 'Minecraft', games: ['Minecraft'], stream: `9${id}`, muted: 0, restriction: null, ...more }; videos.unshift(v); return v; };
  video('10000011', 'builder', 'The oldest stream', 30);
  video('10000012', 'builder', 'Building <b>"big"</b> & more: part 1/2', 10, { games: ['Minecraft', 'Just Chatting'] });
  video('10000013', 'builder', 'A normal day', 2);
  video('10000014', 'builder', 'Only for subscribers', 1.5, { restriction: { type: 'SUB_ONLY_LIVE' } });
  video('10000015', 'builder', 'Rerun of last week', 1);
  video('10000021', 'builder', 'Best moments', 5, { type: 'HIGHLIGHT', stream: '' });
  video('10000031', 'builder', 'The trailer', 6, { type: 'UPLOAD', stream: '' });
  video('10000041', 'quiet', 'Long ago', 20);
  const clips = [['NiceClip-abc_1', 'What a jump', 12], ['OtherClip-xyz2', 'Oh no', 3]].map(([slug, title, days]) => ({ slug, title, at: ago(days), login: 'builder' }));
  const live = new Map();
  const breaks = {};
  const fails = new Map();                    // video id → [error texts], used up one by one
  const slow = new Set();
  const requests = [];
  const downloads = [];
  const sockets = new Map();                  // login → [socket]
  let next = 500000001;
  let down = false;

  const pic = (name) => `${url}/pic/${name}.jpg`;
  const node = (v) => ({
    id: v.id, title: v.title, description: v.type === 'UPLOAD' ? 'About the trailer' : null, publishedAt: v.at, lengthSeconds: v.seconds, status: v.status, broadcastType: v.type,
    game: { displayName: v.game }, owner: { login: v.login, displayName: users[v.login].displayName }, previewThumbnailURL: v.status === 'RECORDING' ? `${url}/_404/404_processing_1920x1080.png` : pic(`x_${v.login}_${v.stream}_1700000000//thumb0-1920x1080`),
    animatedPreviewURL: `${url}/abc_${v.login}_${v.stream}_1700000000/storyboards/1.jpg`, seekPreviewsURL: null, resourceRestriction: v.restriction,
    muteInfo: { mutedSegmentConnection: v.muted ? { nodes: [{ duration: v.muted, offset: 0 }] } : null },
    moments: { edges: v.games.map((g, i) => ({ node: { positionMilliseconds: i * 3000, durationMilliseconds: 3000, description: g } })) },
  });
  const clipNode = (c) => ({ id: '1', slug: c.slug, title: c.title, viewCount: 5, durationSeconds: 4, createdAt: c.at, thumbnailURL: pic(`clip-${c.slug}`), curator: { displayName: 'A Fan' }, game: { displayName: 'Minecraft' }, broadcaster: { login: c.login, displayName: users[c.login].displayName } });
  const userNode = (u) => { const s = live.get(u.login); return { id: u.id, login: u.login, displayName: u.displayName, description: u.description, primaryColorHex: u.color, profileImageURL: pic(`${u.login}-profile_image-600x600`), bannerImageURL: null, offlineImageURL: u.login === 'builder' ? pic('builder-offline') : null, stream: s ? { id: s.id, title: s.title, type: s.type || 'live', createdAt: s.at, viewersCount: 1234, game: { displayName: s.game }, previewImageURL: '' } : null }; };
  const comments = (id) => Array.from({ length: 5 }, (_, i) => ({ id: `${id}-${i}`, contentOffsetSeconds: i, commenter: i === 3 ? null : { displayName: `Viewer${i}`, login: `viewer${i}` }, message: { fragments: [{ text: `message ${i} ` }, { text: 'for <all>' }] } }));

  function answer({ query, variables: v }) {
    if (query.includes('users(logins:')) return { users: v.l.map((l) => (users[l] ? userNode(users[l]) : null)) };
    if (query.includes('comments(')) { const all = comments(v.id); const from = Math.max(0, v.at - 1); const page = all.slice(from, from + 2); return { video: { comments: { pageInfo: { hasNextPage: from + 2 < all.length }, edges: page.map((n) => ({ node: n })) } } }; }
    if (query.includes('videos(first:')) { const list = videos.filter((x) => x.login === v.l && x.type === v.t).sort((a, b) => (a.at < b.at ? 1 : -1)); return { user: users[v.l] ? { videos: { totalCount: list.length, edges: list.slice(0, v.n).map((x) => ({ node: node(x) })) } } : null }; }
    if (query.includes('clips(first:')) return { user: { clips: { edges: clips.filter((c) => c.login === v.l).slice(0, v.n).map((c) => ({ node: clipNode(c) })) } } };
    if (query.includes('clip(slug:')) { const c = clips.find((x) => x.slug === v.s); return { clip: c ? clipNode(c) : null }; }
    if (query.includes('video(id:')) { const x = videos.find((y) => y.id === v.id); return { video: x ? node(x) : null }; }
    throw new Error(`unknown question: ${query}`);
  }

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, url);
    const json = (o, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u.pathname === '/gql') {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => { requests.push(JSON.parse(body)); if (down) return json({}, 503); try { json({ data: answer(JSON.parse(body)) }); } catch (e) { console.error(e); json({ errors: [{ message: e.message }] }); } });
      return;
    }
    if (u.pathname.startsWith('/state/')) { const l = u.pathname.slice(7); return json({ live: live.has(l), breaks: breaks[l] || 0 }); }
    if (u.pathname.startsWith('/download/')) {
      const id = u.pathname.slice(10);
      downloads.push({ id, args: JSON.parse(u.searchParams.get('args')) });
      const f = fails.get(id);
      if (f && f.length) return json({ error: f.shift() });
      const v = videos.find((x) => x.id === id);
      return json({ seconds: v ? v.seconds : 4, slow: slow.has(id) });
    }
    if (u.pathname.startsWith('/pic/')) { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); return res.end(jpeg); }
    json({ error: 'not found' }, 404);
  });

  // Chat: just enough of the WebSocket protocol for short text messages.
  const frame = (text) => { const b = Buffer.from(text); return Buffer.concat([b.length < 126 ? Buffer.from([0x81, b.length]) : Buffer.from([0x81, 126, b.length >> 8, b.length & 255]), b]); };
  server.on('upgrade', (req, socket) => {
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')}\r\n\r\n`);
    socket.on('error', () => {});
    let buffer = Buffer.alloc(0);
    socket.on('data', (d) => {
      buffer = Buffer.concat([buffer, d]);
      while (buffer.length >= 6) {
        const length = buffer[1] & 127;
        if (buffer.length < 6 + length) return;
        const mask = buffer.subarray(2, 6);
        const text = Buffer.from(buffer.subarray(6, 6 + length).map((b, i) => b ^ mask[i % 4])).toString();
        const code = buffer[0] & 15;
        buffer = buffer.subarray(6 + length);
        if (code === 8) { socket.end(); return; }
        const m = /^JOIN #(\w+)/.exec(text);
        if (m) { sockets.set(m[1], [...(sockets.get(m[1]) || []), socket]); socket.write(frame('PING :tmi.twitch.tv\r\n')); }
      }
    });
  });

  const fake = {
    url, users, videos, live, fails, slow, requests, downloads,
    setDown: (v) => { down = v; },
    goLive(login, title, game = 'Minecraft', more = {}) {
      const id = String(next++);
      live.set(login, { id, title, game, at: ago(0), ...more });
      video(`2${id}`, login, title, 0, { stream: id, status: 'RECORDING', game, games: [game], seconds: 60 });
      return id;
    },
    // The stream ends; its past stream is there at once (or not at all).
    end(login, more = {}) {
      const s = live.get(login);
      live.delete(login);
      const i = videos.findIndex((v) => v.stream === s.id);
      if (more.gone) videos.splice(i, 1); else Object.assign(videos[i], { status: 'RECORDED', seconds: 8, title: `${s.title} (complete)`, ...more });
      return videos[i];
    },
    breakConnection: (login) => { breaks[login] = (breaks[login] || 0) + 1; },
    say: (login, name, text) => { for (const s of sockets.get(login) || []) if (!s.destroyed) s.write(frame(`@badges=;display-name=${name};emotes= :${name.toLowerCase()}!${name.toLowerCase()}@x.tmi.twitch.tv PRIVMSG #${login} :${text}\r\n`)); },
    listeners: (login) => (sockets.get(login) || []).filter((s) => !s.destroyed).length,
    close: () => server.close(),
  };
  return new Promise((r) => server.listen(port, '127.0.0.1', () => r(fake)));
}
module.exports = { start };
if (require.main === module) start(Number(process.argv[2] || 9102)).then((f) => console.log(`pretend Twitch on ${f.url}`));

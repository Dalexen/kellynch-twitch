'use strict';
// ============================================================================
// chat.js — a stream's chat, saved as subtitles you can turn on in Jellyfin.
//   Live(login, file)       reads the public chat while a stream is recorded
//                           (as an anonymous visitor) into a file, a line of
//                           JSON per message: { at (ms), name, text }
//   past(videoId, …)        fetches the chat of a past stream from Twitch
//   subtitles(messages, …)  messages → an .srt file: the newest few lines,
//                           each shown for some seconds
// ============================================================================
const fs = require('fs');
const config = require('./config');
const twitch = require('./twitch');

class Live {
  constructor(login, file) {
    this.login = login;
    this.out = fs.createWriteStream(file, { flags: 'a' });
    this.count = 0;
    this.closed = false;
    this.delay = 2000;
    this.connect();
  }

  connect() {
    if (this.closed) return;
    const ws = new WebSocket(config.TWITCH_CHAT);
    this.ws = ws;
    ws.onopen = () => {
      ws.send('CAP REQ :twitch.tv/tags');
      ws.send(`NICK justinfan${10000 + Math.floor(Math.random() * 80000)}`);   // Twitch's name for visitors without an account
      ws.send(`JOIN #${this.login}`);
      this.delay = 2000;
    };
    ws.onmessage = (e) => {
      for (const line of String(e.data).split('\r\n')) {
        if (line.startsWith('PING')) { ws.send(line.replace('PING', 'PONG')); continue; }
        const m = parseLine(line);
        if (m) { this.count += 1; this.out.write(JSON.stringify({ at: Date.now(), ...m }) + '\n'); }
      }
    };
    ws.onerror = () => {};                                   // onclose follows
    ws.onclose = () => {
      if (this.closed) return;
      this.timer = setTimeout(() => this.connect(), this.delay);
      this.delay = Math.min(this.delay * 2, 60e3);
    };
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    try { this.ws.close(); } catch { /* already closed */ }
    return new Promise((r) => this.out.end(r));
  }
}

// One line of Twitch chat → { name, text }, or null if it isn't a message.
function parseLine(line) {
  const m = /^(?:@(\S+) )?:(\w+)!\S+ PRIVMSG #\w+ :(.*)$/.exec(line);
  if (!m) return null;
  const shown = /(?:^|;)display-name=([^;]*)/.exec(m[1] || '');
  const text = m[3].replace(/^\u0001ACTION (.*)\u0001$/, '$1').trim();
  return text ? { name: (shown && shown[1].replace(/\\s/g, ' ')) || m[2], text } : null;
}
function readFile(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  return text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

// The chat of a past stream between two moments (seconds). progress(second) is called as it goes.
// Twitch gives a page of messages around the second asked for, so this walks through the
// stream from page to page.
async function past(videoId, from = 0, to = Infinity, { progress = () => {}, stopped = () => false, pause = 150 } = {}) {
  const out = [];
  const seen = new Set();
  let second = Math.floor(from);
  while (!stopped()) {
    const page = await twitch.comments(videoId, second);
    const fresh = page.items.filter((c) => !seen.has(c.id));
    for (const c of fresh) { seen.add(c.id); if (c.at >= from && c.at <= to) out.push({ at: c.at - from, name: c.name, text: c.text }); }
    const last = page.items.length ? page.items[page.items.length - 1].at : null;
    if (last === null || !page.more || last > to) break;
    second = Math.max(second + 1, fresh.length ? last : last + 1);
    progress(second);
    await new Promise((r) => setTimeout(r, pause));
  }
  return out.sort((a, b) => a.at - b.at);
}

const pad = (n, l = 2) => String(n).padStart(l, '0');
const stamp = (s) => { const ms = Math.round(s * 1000); return `${pad(Math.floor(ms / 3600e3))}:${pad(Math.floor(ms / 60e3) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`; };
const plain = (t, max) => { const s = String(t).replace(/[\u0000-\u001f]+/g, ' ').replace(/</g, '\u2039').replace(/>/g, '\u203a').replace(/-->/g, '\u2192').trim(); return s.length > max ? `${s.slice(0, max - 1)}\u2026` : s; };

// Messages ({ at: seconds, name, text }, in order) → .srt text.
function subtitles(messages, { lines = 5, show = 10 } = {}) {
  // What's on screen can only change once a second: a busy chat stays readable.
  const seconds = new Map();
  for (const m of messages) { const s = Math.max(0, Math.floor(m.at)); if (!seconds.has(s)) seconds.set(s, []); seconds.get(s).push(m); }
  const changes = new Set();
  for (const s of seconds.keys()) { changes.add(s); changes.add(s + show); }
  const times = [...changes].sort((a, b) => a - b);
  let screen = [];
  let n = 0;
  const out = [];
  for (let i = 0; i < times.length - 1; i++) {
    const t = times[i];
    screen = [...screen.filter((m) => m.until > t), ...(seconds.get(t) || []).slice(-lines).map((m) => ({ until: t + show, line: `${plain(m.name, 25)}: ${plain(m.text, 110)}` }))].slice(-lines);
    if (screen.length) out.push(`${++n}\n${stamp(t)} --> ${stamp(times[i + 1])}\n${screen.map((m) => m.line).join('\n')}\n`);
  }
  return out.join('\n');
}

module.exports = { Live, parseLine, readFile, past, subtitles };

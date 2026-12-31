'use strict';
// ============================================================================
// tools.js — the two programs that do the downloading:
//   streamlink   records live streams (and leaves out Twitch's advert breaks)
//   yt-dlp       downloads past streams, highlights, uploads and clips
// Twitch changes often and these follow quickly, so the app installs them
// itself (with Python's pip, in /data/tools) and brings them up to date once
// a day. Each update goes into a new folder that is tried first; when it
// doesn't work, the older one stays. Downloads that are running keep the
// folder they started with.
// ffmpeg and ffprobe come with the system.
// ============================================================================
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const config = require('./config');

const DAY = 24 * 3600e3;
const ROOT = path.join(config.DATA_DIR, 'tools');
const state = { bin: '', versions: {}, busy: false, error: '', checkedAt: 0 };

// Run a program and give back what it wrote. Rejects with its last line.
function run(cmd, args, { timeout = 60e3, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { timeout, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(new Error(String(stderr || stdout || err.message).trim().split('\n').pop().slice(0, 300) || 'it failed'), { output: `${stdout}\n${stderr}` }));
      else resolve(String(stdout));
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

// Does a folder have both programs, and do they start? → their versions, or null.
async function versionsIn(bin) {
  try {
    const [s, y] = await Promise.all([run(path.join(bin, 'streamlink'), ['--version']), run(path.join(bin, 'yt-dlp'), ['--version'])]);
    return { streamlink: s.trim().split(/\s+/).pop(), ytdlp: y.trim() };
  } catch { return null; }
}
const folders = () => { try { return fs.readdirSync(ROOT).filter((d) => /^\d+$/.test(d)).sort((a, b) => b - a); } catch { return []; } };

async function install() {
  const name = String(Date.now());
  const dir = path.join(ROOT, name);
  fs.mkdirSync(ROOT, { recursive: true });
  try {
    await run('python3', ['-m', 'venv', dir], { timeout: 5 * 60e3 });
    await run(path.join(dir, 'bin', 'python3'), ['-m', 'pip', 'install', '--quiet', '--disable-pip-version-check', '--no-cache-dir', 'streamlink', 'yt-dlp[default]'], { timeout: 15 * 60e3 });
    const versions = await versionsIn(path.join(dir, 'bin'));
    if (!versions) throw new Error('the new version doesn\u2019t start');
    state.bin = path.join(dir, 'bin');
    state.versions = versions;
    state.error = '';
    return name;
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

// Find the tools, or install them; then keep them current. inUse: is a download running?
async function start(inUse = () => false) {
  if (config.TOOLS_DIR) {
    state.versions = await versionsIn(config.TOOLS_DIR) || {};
    state.bin = config.TOOLS_DIR;
    return;
  }
  for (const f of folders()) {
    const versions = state.bin ? null : await versionsIn(path.join(ROOT, f, 'bin'));
    if (versions) { state.bin = path.join(ROOT, f, 'bin'); state.versions = versions; state.checkedAt = Number(f); }
    else fs.rmSync(path.join(ROOT, f), { recursive: true, force: true });       // older, or made for another Python
  }
  const look = async () => {
    if (state.busy || (state.bin && Date.now() - state.checkedAt < DAY)) return;
    state.busy = true;
    try {
      const before = { ...state.versions };
      const name = await install();
      console.log(`Download tools: streamlink ${state.versions.streamlink}, yt-dlp ${state.versions.ytdlp}${before.ytdlp ? ` (before: ${before.streamlink}, ${before.ytdlp})` : ''}`);
      if (!inUse()) for (const f of folders()) if (f !== name) fs.rmSync(path.join(ROOT, f), { recursive: true, force: true });
    } catch (e) {
      state.error = `The download tools couldn\u2019t be ${state.bin ? 'updated' : 'installed'}: ${e.message}`;
      console.error(state.error);
    }
    state.checkedAt = state.bin ? Date.now() : 0;
    state.busy = false;
  };
  look();
  setInterval(look, state.bin ? 3600e3 : 5 * 60e3).unref();
}

const tool = (name) => path.join(state.bin, name);

module.exports = { state, start, run, tool };

'use strict';
// ============================================================================
// store.js — the app's data file, /data/twitch.json:
//   settings: { … }                       // DEFAULTS below
//   options:  { … }                       // what a new channel starts with (lib/rules.js)
//   channels: { "<login>": { … } }        // the channels to follow, each with its own options
//   videos:   { "<key>": { … } }          // every video the app knows: waiting, saved, failed, removed
//                                         //   key: s<stream> recorded live, v<video>, c<clip>
//                                         //   y<YouTube video>, i<archive.org file>: from someone's archive
//   archives: { "<id>": { … } }           // the lists on the Archives page (lib/archives.js)
//   youtube:  { until, wait }             // YouTube asked for a pause until then
//   log:      [{ at, text }]              // the newest 500 events
// Written safely: to a temporary file first, then renamed over the old one.
// Progress (percent, speed) is only kept in memory (lib/engine.js).
// ============================================================================
const fs = require('fs');
const path = require('path');
const config = require('./config');

const FILE = path.join(config.DATA_DIR, 'twitch.json');
const DEFAULTS = {
  checkEvery: 60,            // seconds between looks at who is live
  parallel: 2,               // past videos downloaded at the same time (recordings don't count)
  pieces: 6,                 // connections per download
  speedLimit: 0,             // MB per second for each download, 0 = no limit
  keepFree: 50,              // GB of the disk that always stay free
  hoursFrom: '', hoursTo: '', // "01" and "07": only download past streams at night; empty = any time
  jellyfin: { url: '', key: '' },
};
let state = null;

function load() {
  if (state) return state;
  try { state = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) {
    // A damaged file is set aside instead of being written over.
    if (e.code !== 'ENOENT') { try { fs.renameSync(FILE, `${FILE}.damaged-${Date.now()}`); } catch { /* not there */ } }
    state = {};
  }
  state.settings = { ...DEFAULTS, ...(state.settings || {}) };
  state.settings.jellyfin = { ...DEFAULTS.jellyfin, ...(state.settings.jellyfin || {}) };
  state.options = state.options || {};
  state.channels = state.channels || {};
  state.videos = state.videos || {};
  state.archives = state.archives || {};
  state.youtube = state.youtube || { until: 0, wait: 0 };
  state.log = Array.isArray(state.log) ? state.log : [];
  return state;
}
function save() {
  fs.mkdirSync(config.DATA_DIR, { recursive: true });
  fs.writeFileSync(FILE + '.tmp', JSON.stringify(state, null, 1), { mode: 0o600 });
  fs.renameSync(FILE + '.tmp', FILE);
}
function update(fn) { load(); const r = fn(state); save(); return r; }
function event(text) {
  update((s) => { s.log.unshift({ at: new Date().toISOString(), text }); s.log.length = Math.min(s.log.length, 500); });
  console.log(text);
}

module.exports = { load, save, update, event, DEFAULTS };

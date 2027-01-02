'use strict';
// ============================================================================
// server.js — Twitch Downloader (codename Kellynch): saves Twitch streams on
// your home server, ready for Jellyfin.
//
//  • lib/engine.js watches the channels, records, downloads and tidies up.
//  • lib/twitch.js asks Twitch what there is; lib/tools.js keeps streamlink
//    and yt-dlp, which do the downloading, up to date.
//  • lib/archives.js brings in streams others kept on YouTube or archive.org.
//  • lib/jellyfin.js names and describes the files.
//  • The pages (port 8102) are here and in lib/views.js.
//  • Signing in: home accounts (Accounts or WebMail) or the app's own admin
//    password (lib/signin.js). Everyone who may use the app can add channels
//    and videos; deleting is for whoever added them and administrators, and
//    the settings are for administrators.
// No frameworks: just Node's built-in http module.
// ============================================================================
const http = require('http');
const fs = require('fs');
const path = require('path');
const config = require('./lib/config');
const U = require('./lib/util');
const store = require('./lib/store');
const links = require('./lib/links');
const rules = require('./lib/rules');
const twitch = require('./lib/twitch');
const tools = require('./lib/tools');
const engine = require('./lib/engine');
const jellyfin = require('./lib/jellyfin');
const sources = require('./lib/sources');
const V = require('./lib/views');
const signin = require('./lib/signin');

const PUBLIC = path.join(__dirname, 'public');
const STATIC = {
  '/classic.css': ['classic.css', 'text/css; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/dialog.js': ['dialog.js', 'text/javascript; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
};
const version = () => { try { return fs.readFileSync(path.join(__dirname, 'VERSION'), 'utf8').trim(); } catch { return 'dev'; } };

const auth = signin.create({
  updates: { repo: 'Dalexen/kellynch-twitch' },
  appName: config.APP_NAME,
  appId: 'twitch',
  cookie: 'kt_session',
  dataDir: config.DATA_DIR,
  webmailUrl: config.WEBMAIL_URL,
  accountsUrl: config.ACCOUNTS_URL,
  admins: config.ADMINS,
  page: V.signinPage,
  // An update restarts the app, which would leave a gap in a recording.
  canRestart: () => (engine.recordingNow() ? 'A stream is being recorded. Install the update when it\u2019s over.' : ''),
  welcome: {
    about: 'Saves Twitch streams on your home server: live ones while they happen, past ones, and new ones from now on. They\u2019re named and described so Jellyfin shows them like TV shows.',
    next: [{ href: '/', label: 'Downloads', text: 'paste a creator\u2019s link' }, { href: '/settings', label: 'Settings', text: 'connect Jellyfin' }],
  },
});

const flashes = new WeakMap();
const takeFlash = (s) => { const f = flashes.get(s) || {}; flashes.delete(s); return { flashMsg: f.msg, flashKind: f.kind }; };
const setFlash = (s, msg, kind = 'ok') => flashes.set(s, { msg, kind });
const who = (s) => s.displayName || s.username;
const defaults = () => rules.clean(store.load().options);
// Back to the page a button was on (only pages of this app).
const back = (req, fallback = '/') => { try { const u = new URL(req.headers.referer); return u.host === req.headers.host ? u.pathname + u.search : fallback; } catch { return fallback; } };

// Everything the lists on the pages need.
const facts = (s, csrf) => {
  const st = store.load();
  return { csrf, admin: s.admin, videos: Object.values(st.videos), channels: st.channels, live: engine.live, jobs: engine.jobs, queue: engine.waiting(), archives: engine.archives, status: engine.status, tools: tools.state, inHours: engine.inHours() };
};

// Send a file from the media folder (with ranges, so a player can jump around).
function sendFile(req, res, rel, { type, save }) {
  const root = fs.realpathSync(config.MEDIA_DIR);
  let real;
  try { real = fs.realpathSync(jellyfin.full(rel)); } catch { return U.send(res, 404, 'That file isn\u2019t there any more.\n', { 'Content-Type': 'text/plain; charset=utf-8' }); }
  if (!real.startsWith(root + path.sep)) return U.send(res, 403, 'Not allowed.\n', { 'Content-Type': 'text/plain' });
  const { size, mtime } = fs.statSync(real);
  const name = path.basename(real);
  const headers = {
    'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-cache', 'Last-Modified': mtime.toUTCString(),
    ...(save ? { 'Content-Disposition': `attachment; filename="${name.replace(/[^\x20-\x7e]|"/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}` } : {}),
  };
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  const pipe = (stream) => { stream.on('error', () => res.destroy()); res.on('close', () => stream.destroy()); stream.pipe(res); };
  if (m && (m[1] || m[2])) {
    const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    const end = m[1] && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
    if (start > end || start >= size) return U.send(res, 416, '', { 'Content-Range': `bytes */${size}` });
    res.writeHead(206, { ...U.SECURITY_HEADERS, ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
    return pipe(fs.createReadStream(real, { start, end }));
  }
  res.writeHead(200, { ...U.SECURITY_HEADERS, ...headers, 'Content-Length': size });
  return pipe(fs.createReadStream(real));
}

async function pages(req, res, url, s, csrf) {
  const p = url.pathname;
  const { admin } = s;
  const post = req.method === 'POST';
  const ctx = { csrf, admin };
  const fail = (title, message, code = 404) => U.html(res, V.errorPage({ ...ctx, title, message }), code);
  let form = {};
  if (post) {
    form = await U.readForm(req);
    if (!U.csrfOk(req, form.csrf)) return fail('Try again', 'That form was out of date. Go back, reload the page and try again.', 403);
  }

  if (p === '/' && !post) return U.html(res, V.homePage({ ...facts(s, csrf), ...takeFlash(s) }));
  if (p === '/now' && !post) return U.send(res, 200, V.nowHtml(facts(s, csrf)), { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });

  // ---- adding ----
  if (p === '/add' && post) {
    const { found, unknown } = links.parse(form.links);
    // Links to YouTube or archive.org: someone's archive of streams.
    if (!found.length && unknown.length && sources.parse(form.links).found.length) return U.redirect(res, `/archives?links=${encodeURIComponent(sources.parse(form.links).found.map((l) => l.url).join('\n').slice(0, 3000))}#add`);
    const sorry = unknown.length ? ` Not from Twitch: ${unknown.slice(0, 5).join(', ')}.` : '';
    if (!found.length) { setFlash(s, unknown.length ? `That isn\u2019t a Twitch link or channel name.${sorry}` : 'Paste a link to a creator, stream or clip first.', 'error'); return U.redirect(res, '/'); }
    if (found.length === 1 && !unknown.length) {
      const [f] = found;
      if (f.kind === 'channel') return U.redirect(res, store.load().channels[f.login] ? `/c/${f.login}` : `/new?channels=${f.login}`);
      return U.redirect(res, f.kind === 'clip' ? `/clip/${encodeURIComponent(f.slug)}` : `/v/${f.id}${f.from ? `?t=${f.from}` : ''}`);
    }
    // Several at once: single videos and clips start with the usual choices; channels are asked about together.
    const o = defaults();
    let added = 0;
    const gone = [];
    for (const f of found.filter((x) => x.kind !== 'channel')) {
      const v = f.kind === 'clip' ? await twitch.clip(f.slug).catch(() => null) : await twitch.video(f.id).catch(() => null);
      if (!v || v.subscribers || v.running) { gone.push(f.id || f.slug); continue; }
      engine.addVideo(v, { quality: o.quality, chat: o.chat, chapters: o.chapters }, who(s));
      added += 1;
    }
    const channels = found.filter((x) => x.kind === 'channel').map((x) => x.login).filter((l) => !store.load().channels[l]);
    const text = `${added ? `${added} video${added === 1 ? '' : 's'} added.` : ''}${gone.length ? ` Can\u2019t be downloaded: ${gone.join(', ')}.` : ''}${sorry}`.trim();
    if (text) setFlash(s, text, gone.length || sorry ? 'error' : 'ok');
    return U.redirect(res, channels.length ? `/new?channels=${channels.slice(0, 40).join(',')}` : '/');
  }
  if (p === '/new') {
    const logins = [...new Set(String((post ? form.channels : url.searchParams.get('channels')) || '').toLowerCase().split(',').filter((l) => /^[a-z0-9_]{2,25}$/.test(l)))].slice(0, 40);
    if (!logins.length) return U.redirect(res, '/');
    let infos;
    try {
      const got = await twitch.channels(logins);
      infos = logins.map((l) => got.get(l)).filter(Boolean);
      if (!post) await Promise.all(infos.map(async (c) => { c.past = (await twitch.videos(c.login, 'ARCHIVE').catch(() => [])).filter((v) => !v.running); }));
    } catch (e) { setFlash(s, `${e.message}. Try again in a minute.`, 'error'); return U.redirect(res, '/'); }
    const missing = logins.filter((l) => !infos.some((c) => c.login === l));
    if (!infos.length) { setFlash(s, `Twitch doesn\u2019t know ${missing.join(', ')}.`, 'error'); return U.redirect(res, '/'); }
    if (!post) return U.html(res, V.newPage({ ...ctx, infos, missing, options: defaults(), ...takeFlash(s) }));
    const options = rules.clean({ ...form, chapters: form.chapters === '1' });
    if (form.asDefault === '1') store.update((st) => { st.options = { ...options, pastSince: '' }; });
    for (const c of infos) engine.addChannel(c, options, who(s));
    setFlash(s, infos.length === 1 ? `Saving ${infos[0].name} from now on.` : `Saving ${infos.length} channels from now on.`);
    return U.redirect(res, '/');
  }
  let m = /^\/(v\/(\d+)|clip\/([\w-]+))$/.exec(p);
  if (m) {
    const v = m[2] ? await twitch.video(m[2]) : await twitch.clip(m[3]);
    if (!v) return fail('Not found', 'Twitch doesn\u2019t have that video (any more).');
    if (!post) {
      return U.html(res, V.videoPage({ ...ctx, v, options: defaults(), from: Math.min(v.seconds, links.seconds(url.searchParams.get('t')) || 0), known: engine.get(m[2] ? `v${v.id}` : `c${v.id}`), channel: store.load().channels[v.login], ...takeFlash(s) }));
    }
    const o = rules.clean({ ...form, chapters: form.chapters === '1' });
    const from = links.seconds(form.from) || 0;
    const to = links.seconds(form.to) || 0;
    const wrong = v.subscribers || v.running ? 'That one can\u2019t be downloaded.'
      : (String(form.from || '').trim() && links.seconds(form.from) === null) || (String(form.to || '').trim() && links.seconds(form.to) === null) ? 'Write times like 1:02:03 or 1h2m3s.'
        : from >= v.seconds || (to && to <= from) ? 'The part has to end after it starts, inside the video.' : '';
    if (wrong) { setFlash(s, wrong, 'error'); return U.redirect(res, p); }
    const r = engine.addVideo(v, { quality: o.quality, chat: o.chat, chapters: o.chapters, from: from || undefined, to: to && to < v.seconds ? to : undefined }, who(s));
    setFlash(s, r.already ? `${v.title} is on its way already.` : `Added ${v.title}.`);
    return U.redirect(res, '/');
  }

  // ---- channels ----
  if (p === '/channels' && !post) return U.html(res, V.channelsPage({ ...facts(s, csrf), ...takeFlash(s) }));
  m = /^\/c\/([a-z0-9_]{2,25})(?:\/(options|on|off|remove|record))?$/.exec(p);
  if (m) {
    const login = m[1];
    const c = store.load().channels[login];
    if (m[2] === 'record' && post) {
      const info = (await twitch.channels([login])).get(login);
      if (!info || !info.stream) { setFlash(s, `${info ? info.name : login} isn\u2019t live now.`, 'error'); return U.redirect(res, c ? `/c/${login}` : '/'); }
      const o = c ? rules.clean(c.options) : defaults();
      engine.startRecording(login, info.name, info.stream, { quality: rules.QUALITIES[form.quality] ? form.quality : o.quality, chat: c ? o.chat : form.chat === 'subtitles' ? 'subtitles' : 'none', chapters: o.chapters, better: c && o.live === 'both' ? 'wait' : '' }, who(s));
      setFlash(s, `Recording ${info.name}.`);
      return U.redirect(res, '/');
    }
    if (!c) return post ? U.redirect(res, '/channels') : U.redirect(res, `/new?channels=${login}`);
    if (!m[2] && !post) {
      let list = [];
      let problem = '';
      try { list = (await Promise.all(['ARCHIVE', 'HIGHLIGHT', 'UPLOAD'].map((t) => twitch.videos(login, t)))).flat().sort((a, b) => (a.at < b.at ? 1 : -1)); } catch (e) { problem = `${e.message}.`; }
      return U.html(res, V.channelPage({ ...facts(s, csrf), c, stream: engine.live.get(login), options: rules.clean(c.options), list, problem, ...takeFlash(s) }));
    }
    if (post && m[2] === 'options') {
      engine.setOptions(login, rules.clean({ ...form, chapters: form.chapters === '1' }));
      store.event(`${who(s)} changed what is saved from ${c.name}`);
      setFlash(s, 'Saved.');
      return U.redirect(res, `/c/${login}`);
    }
    if (post && (m[2] === 'on' || m[2] === 'off')) { engine.setOn(login, m[2] === 'on'); store.event(`${who(s)} ${m[2] === 'on' ? 'went on with' : 'paused'} ${c.name}`); return U.redirect(res, back(req, `/c/${login}`)); }
    if (post && m[2] === 'remove') {
      engine.removeChannel(login);
      store.event(`${who(s)} stopped following ${c.name}`);
      setFlash(s, `${c.name} isn\u2019t followed any more. The saved videos are still there.`);
      return U.redirect(res, '/channels');
    }
  }

  // ---- streams from other people's archives ----
  if (p === '/archives' && !post) return U.html(res, V.archivesPage({ ...facts(s, csrf), options: defaults(), links: String(url.searchParams.get('links') || '').slice(0, 3000), ...takeFlash(s) }));
  if (p === '/archives' && post) {
    const { found, unknown } = sources.parse(form.links);
    const [who1] = links.parse(form.channel).found.filter((x) => x.kind === 'channel');
    const wrong = (m) => { setFlash(s, m, 'error'); return U.redirect(res, `/archives?links=${encodeURIComponent(String(form.links || '').slice(0, 3000))}#add`); };
    if (!found.length) return wrong('Paste links to YouTube videos, playlists or channels, or to archive.org.');
    if (unknown.length) return wrong(`Not from YouTube or archive.org: ${unknown.slice(0, 5).join(', ')}`);
    if (!who1) return wrong('Whose streams are they? Enter the creator\u2019s name on Twitch.');
    const known = store.load().channels[who1.login] || (await twitch.channels([who1.login])).get(who1.login);
    if (!known) return wrong(`Twitch doesn\u2019t know ${who1.login}.`);
    const id = engine.archives.add({ links: found.slice(0, 50), login: known.login, name: known.name, quality: rules.QUALITIES[form.quality] ? form.quality : 'best', hold: form.start === 'hold' }, who(s));
    return U.redirect(res, `/archives/${id}`);
  }
  m = /^\/archives\/([0-9a-f]{10})(?:\/(now|start|hold|quality|again|remove))?$/.exec(p);
  if (m) {
    const l = engine.archives.list(m[1]);
    if (!l) return post || m[2] === 'now' ? U.redirect(res, '/archives') : fail('Not found', 'That list isn\u2019t there (any more).');
    const d = () => ({ ...facts(s, csrf), l, list: engine.archives.videosOf(l.id), guess: engine.guess });
    if (m[2] === 'now' && !post) return U.send(res, 200, V.archiveNowHtml(d()), { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    if (!m[2] && !post) return U.html(res, V.archivePage({ ...d(), ...takeFlash(s) }));
    if (!post || !m[2]) return U.redirect(res, `/archives/${l.id}`);
    if (!admin && l.by !== who(s)) return fail('Not allowed', 'Only the person who added this list, or an administrator, can change it.', 403);
    if (m[2] === 'start' || m[2] === 'hold') { engine.archives.setHold(l.id, m[2] === 'hold'); store.event(`${who(s)} ${m[2] === 'hold' ? 'put on hold' : 'started'} ${l.name}\u2019s archives`); }
    if (m[2] === 'quality' && rules.QUALITIES[form.quality]) { engine.archives.setQuality(l.id, form.quality); setFlash(s, 'Saved. It counts for everything that isn\u2019t downloaded yet.'); }
    if (m[2] === 'again') engine.archives.again(l.id);
    if (m[2] === 'remove') { engine.archives.remove(l.id); store.event(`${who(s)} removed a list of ${l.name}\u2019s archives`); setFlash(s, 'Removed. Streams that were saved already are still there.'); return U.redirect(res, '/archives'); }
    return U.redirect(res, `/archives/${l.id}`);
  }

  // ---- saved videos, and the buttons beside every video ----
  if (p === '/saved' && !post) return U.html(res, V.savedPage({ ...facts(s, csrf), login: url.searchParams.get('c') || '', pageNo: Number(url.searchParams.get('p')) || 1, ...takeFlash(s) }));
  m = /^\/video\/([\w%-]+)(?:\/(file|picture|chat|stop|remove|retry|first|keep|unkeep|recording|edit))?$/.exec(p);
  if (m) {
    const key = decodeURIComponent(m[1]);
    const v = engine.get(key);
    if (!v) return fail('Not found', 'That video isn\u2019t in the list (any more).');
    const base = v.file ? v.file.replace(/\.\w+$/, '') : '';
    if (!post) {
      if (!v.file) return U.redirect(res, '/');
      if (m[2] === 'file') return sendFile(req, res, v.file, { type: v.file.endsWith('.m4a') ? 'audio/mp4' : 'video/mp4', save: url.searchParams.get('save') === '1' });
      if (m[2] === 'picture') return sendFile(req, res, `${base}-thumb.jpg`, { type: 'image/jpeg' });
      if (m[2] === 'chat') {
        let srt = '';
        try { srt = fs.readFileSync(jellyfin.full(`${base}.Chat.en.srt`), 'utf8'); } catch { /* no chat */ }
        return U.send(res, 200, `WEBVTT\n\n${srt.replace(/(\d\d:\d\d:\d\d),(\d{3})/g, '$1.$2')}`, { 'Content-Type': 'text/vtt; charset=utf-8' });
      }
      return U.html(res, V.watchPage({ ...ctx, v, channels: store.load().channels, chat: fs.existsSync(jellyfin.full(`${base}.Chat.en.srt`)), ...takeFlash(s) }));
    }
    // Whoever added a video (or its channel) manages it, and so do administrators.
    const c = store.load().channels[v.login];
    const mine = admin || v.addedBy === who(s) || (c && c.addedBy === who(s));
    const saved = v.status === 'done';
    if (m[2] === 'remove') {
      if (!mine && saved) return fail('Not allowed', 'Only the person who added it, or an administrator, can delete it.', 403);
      engine.remove(key);
      store.event(`${who(s)} ${saved ? 'deleted' : 'removed'} ${v.channel} \u2013 ${v.title}`);
      if (saved) setFlash(s, `Deleted ${v.title}.`);
      const to = back(req);
      return U.redirect(res, to.startsWith('/video/') ? '/saved' : to);
    }
    if (m[2] === 'stop') engine.stopRecording(key);
    if (m[2] === 'retry') engine.retry(key);
    if (m[2] === 'first') { engine.change(key, v.kind === 'archive' ? { first: Date.now(), nextTry: 0 } : { byHand: true, nextTry: 0 }); engine.soon(); }
    if (m[2] === 'edit') {
      const ok = engine.archives.edit(key, form);
      if (ok && v.status === 'skipped' && engine.get(key).startedAt) engine.retry(key);
      setFlash(s, ok ? 'Saved.' : 'That one can\u2019t be changed any more.', ok ? 'ok' : 'error');
    }
    if (m[2] === 'recording') engine.keepRecording(key);
    if (m[2] === 'keep' || m[2] === 'unkeep') engine.change(key, { keep: m[2] === 'keep' });
    return U.redirect(res, back(req));
  }

  if (!admin) return fail('Not found', 'There is no page here.');

  // ---- settings ----
  if (p === '/settings' && !post) {
    engine.freeSpace();
    return U.html(res, V.settingsPage({ csrf, settings: store.load().settings, options: defaults(), jellyfin: jellyfin.connected(), quick: jellyfin.quick, tools: tools.state, status: engine.status, ...takeFlash(s) }));
  }
  if (p === '/settings' && post) {
    const n = (v, min, max, now) => { const x = Number(v); return String(v ?? '').trim() !== '' && Number.isFinite(x) ? Math.min(max, Math.max(min, x)) : now; };
    const hour = (v) => (/^([01]\d|2[0-3])$/.test(v || '') ? v : '');
    store.update((st) => {
      const x = st.settings;
      Object.assign(x, {
        checkEvery: Math.round(n(form.checkEvery, 30, 3600, x.checkEvery)), parallel: Math.round(n(form.parallel, 1, 6, x.parallel)), pieces: Math.round(n(form.pieces, 1, 16, x.pieces)),
        speedLimit: Math.round(n(form.speedLimit, 0, 1000, x.speedLimit) * 10) / 10, keepFree: Math.round(n(form.keepFree, 1, 100000, x.keepFree)), hoursFrom: hour(form.hoursFrom), hoursTo: hour(form.hoursTo),
      });
    });
    store.event(`${who(s)} changed the settings`);
    engine.soon();
    setFlash(s, 'Saved.');
    return U.redirect(res, '/settings');
  }
  if (p === '/settings/options' && post) {
    store.update((st) => { st.options = rules.clean({ ...form, chapters: form.chapters === '1' }); });
    setFlash(s, 'Saved. New channels start with these choices.');
    return U.redirect(res, '/settings');
  }
  if (p === '/settings/jellyfin' && post) {
    try {
      if (form.how === 'key') { const name = await jellyfin.connect(form.url, String(form.key || '').trim()); store.event(`${who(s)} connected Jellyfin: ${name}`); setFlash(s, `Connected to ${name}.`); }
      else await jellyfin.quickStart(form.url);
    } catch (e) { setFlash(s, e.message, 'error'); }
    return U.redirect(res, '/settings#jellyfin');
  }
  if (p === '/settings/jellyfin/off' && post) { jellyfin.disconnect(); setFlash(s, 'Disconnected from Jellyfin.'); return U.redirect(res, '/settings#jellyfin'); }
  if (p === '/activity' && !post) return U.html(res, V.activityPage({ csrf, log: store.load().log.slice(0, 300) }));

  return fail('Not found', 'There is no page here.');
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    if (!config.ALLOW_PUBLIC && !U.isPrivate(U.clientIp(req))) return U.send(res, 403, `${config.APP_NAME} only answers on your own network.`, { 'Content-Type': 'text/plain' });
    if (p === '/health') return U.json(res, { ok: true, app: 'twitch', version: version(), tools: Boolean(tools.state.bin), twitch: !engine.status.error });
    // For another page at home that shows how far the archives are; off unless SHARE_PROGRESS is set.
    if (p === '/progress' && config.SHARE_PROGRESS) return U.json(res, { archives: V.archiveProgress(facts({}, '')) });
    if (STATIC[p]) {
      const [file, type] = STATIC[p];
      return U.send(res, 200, fs.readFileSync(path.join(PUBLIC, file)), { 'Content-Type': type, 'Cache-Control': 'public, max-age=300' });
    }
    if (await auth.handle(req, res, url)) return;
    const s = auth.guard(req, res, url);
    if (!s) return;
    const csrf = U.csrfToken(req, res);
    res.signinHeader = auth.headerHtml(s, auth.csrf(req, res));
    return await pages(req, res, url, s, csrf);
  } catch (e) {
    console.error(e);
    if (res.headersSent) return;
    if (/^Twitch/.test(e.message)) U.html(res, V.errorPage({ csrf: '', admin: false, title: 'Twitch', message: `${e.message}. Try again in a minute.` }), 502);
    else U.json(res, { error: e.status === 413 ? 'Too much data.' : 'Something went wrong.' }, e.status || 500);
  }
});

store.load();
tools.start(engine.busyNow).then(() => engine.start()).catch((e) => { console.error(e); process.exit(1); });
server.listen(config.WEB_PORT, () => console.log(`${config.APP_NAME} ${version()} on port ${config.WEB_PORT}`));
let ending = false;
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => {
    if (ending) return;
    ending = true;
    server.close();
    await engine.stop();
    process.exit(0);
  });
}

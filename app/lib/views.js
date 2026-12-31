'use strict';
// ============================================================================
// views.js — the HTML for every page, built as template strings. Anything
// that came from a person or from Twitch goes through esc() so it can't
// inject HTML. Styling: public/classic.css (the shared "Classic Live" theme)
// and public/style.css.
// ============================================================================
const { esc, fmtSize, fmtTime, ago } = require('./util');
const icons = require('./icons');
const config = require('./config');
const rules = require('./rules');
const { clock } = require('./links');

const BRAND = config.APP_NAME;            // "Twitch Downloader" (Kellynch is only the codename)
const brandHtml = () => `${icons.logo('twitch')}<span>${esc(BRAND)}</span>`;

function page(title, body) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} - ${esc(BRAND)}</title>
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/classic.css">
<link rel="stylesheet" href="/style.css">
</head>
<body>
${body}
<script src="/dialog.js"></script>
<script src="/app.js"></script>
</body>
</html>`;
}
function flash(msg, kind = 'info') {
  if (!msg) return '';
  return `<div class="cl-note ${kind === 'info' ? '' : esc(kind)}" role="status">${esc(msg)}</div>`;
}
const hidden = (csrf) => `<input type="hidden" name="csrf" value="${esc(csrf)}">`;
const postButton = (action, csrf, label, { cls = 'cl-btn cl-btn-small', confirm = '' } = {}) => `<form method="post" action="${esc(action)}" class="kt-inline"${confirm ? ` data-confirm="${esc(confirm)}"` : ''}>${hidden(csrf)}<button class="${cls}" type="submit">${esc(label)}</button></form>`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const hours = (s) => (s < 5400 ? plural(Math.round(s / 60), 'minute') : plural(Math.round(s / 3600), 'hour'));
const videoUrl = (v) => `/video/${encodeURIComponent(v.key)}`;
const KIND = { live: 'Stream', past: 'Stream', highlight: 'Highlight', upload: 'Upload', clip: 'Clip' };
const icon = (c) => (c && c.picture ? `<img class="kt-face" src="${esc(c.picture.replace(/-(\d+)x\1\./, '-70x70.'))}" alt="" loading="lazy">` : '<span class="kt-face"></span>');
const channelLink = (v, channels) => (channels[v.login] ? `<a href="/c/${esc(v.login)}">${esc(v.channel)}</a>` : esc(v.channel));

function shell(title, active, inner, { csrf, admin }) {
  const item = (href, id, label, i) => `<a class="cl-item${active === id ? ' active' : ''}" href="${href}">${icons.svg(i)}<span class="cl-name">${label}</span></a>`;
  return page(title, `
<div class="cl-app" data-csrf="${esc(csrf)}">
  <header class="cl-header">
    <a class="cl-brand" href="/">${brandHtml()}</a>
    <div class="cl-header-links"><!--signin--></div>
  </header>
  <div class="cl-body">
    <nav class="cl-nav">
      <div class="cl-nav-head">Twitch</div>
      <div class="cl-navlist">
        ${item('/', 'home', 'Downloads', 'download')}
        ${item('/channels', 'channels', 'Channels', 'user')}
        ${item('/saved', 'saved', 'Saved videos', 'play')}
        ${admin ? item('/settings', 'settings', 'Settings', 'settings') : ''}
        ${admin ? item('/activity', 'activity', 'Activity', 'archive') : ''}
      </div>
    </nav>
    <main class="cl-main">${inner}</main>
  </div>
  <footer class="cl-footer"><span>${esc(BRAND)}</span> &middot; <span>Streams saved on your home server, for your own viewing. Not connected with Twitch.</span></footer>
</div>`);
}

// ---- Downloads (the first page) ----
const speed = (b) => (b > 0 ? `${fmtSize(b)}/s` : '');
const eta = (s) => (s > 0 ? (s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} h`) : '');
const bar = (pct, kind = '') => `<div class="kt-bar ${kind}"${pct === null ? '' : ` role="progressbar" aria-valuenow="${Math.round(pct)}" aria-valuemin="0" aria-valuemax="100"`}><i style="width:${pct === null ? 100 : Math.max(0, Math.min(100, pct)).toFixed(1)}%"></i></div>`;

function recordingRow(v, job, { csrf, channels, live }) {
  const now = live.get(v.login);
  const elapsed = job && job.kind === 'record' && job.bytes ? clock((Date.now() - job.startedAt) / 1000) : '';
  const text = !job ? 'Reconnecting to the stream\u2026' : job.text;
  return `<tr>
    <td class="kt-name"><span class="kt-live">LIVE</span> <b>${esc(v.title)}</b>
      <div class="cl-small cl-muted">${channelLink(v, channels)}${now && now.game ? ` &middot; ${esc(now.game)}` : ''}${now ? ` &middot; ${esc(now.viewers.toLocaleString('en-US'))} watching` : ''} &middot; live since ${esc(fmtTime(v.startedAt))}</div>
      ${bar(null, 'live')}
      <div class="cl-small">${esc(text)}${elapsed ? ` &middot; ${elapsed}` : ''}${job && job.bytes ? ` &middot; ${esc(fmtSize(job.bytes))}` : ''}${v.better === 'wait' ? ' &middot; <span class="cl-muted">the complete stream is swapped in later</span>' : ''}</div></td>
    <td class="nowrap">${job && job.kind === 'save' ? '' : `${postButton(`${videoUrl(v)}/stop`, csrf, 'Stop and save', { confirm: 'Stop recording now? What was recorded so far is saved.' })}
      ${postButton(`${videoUrl(v)}/remove`, csrf, 'Cancel', { confirm: 'Stop recording and throw it away?' })}`}</td></tr>`;
}
function downloadRow(v, job, { csrf, channels }) {
  return `<tr>
    <td class="kt-name"><b>${esc(v.title)}</b>
      <div class="cl-small cl-muted">${channelLink(v, channels)} &middot; ${esc(KIND[v.kind])} from ${esc(fmtTime(v.startedAt))} &middot; ${clock(v.seconds)}${job.swapping ? ' &middot; replaces the recording' : ''}</div>
      ${bar(job.percent)}
      <div class="cl-small">${esc(job.text)}${job.percent ? ` &middot; ${Math.floor(job.percent)}%` : ''}${job.bytes ? ` &middot; ${esc(fmtSize(job.bytes))}` : ''}${job.speed ? ` &middot; ${esc(speed(job.speed))}` : ''}${job.eta ? ` &middot; ${esc(eta(job.eta))} left` : ''}</div></td>
    <td class="nowrap">${job.swapping ? postButton(`${videoUrl(v)}/recording`, csrf, 'Keep the recording') : postButton(`${videoUrl(v)}/remove`, csrf, 'Cancel', { confirm: 'Stop this download? It won\u2019t be fetched again by itself.' })}</td></tr>`;
}
// The changing part of the first page (also fetched by app.js every few seconds).
function nowHtml(d) {
  const { videos, jobs, channels, csrf, queue, status, tools } = d;
  const notes = [
    !tools.bin ? flash(tools.error || 'Getting the download tools ready. This takes a minute or two the first time; you can add channels already.', tools.error ? 'error' : 'info') : tools.error ? flash(tools.error, 'error') : '',
    status.error ? flash(`${status.error}.`, 'error') : '', status.space && queue.length ? flash(status.space, 'error') : '',
  ].join('');
  const recording = videos.filter((v) => v.kind === 'live' && v.status === 'running');
  const running = videos.filter((v) => jobs.has(v.key) && jobs.get(v.key).kind === 'download');
  const next = queue.filter((v) => !jobs.has(v.key));
  const failed = videos.filter((v) => v.status === 'failed');
  const recent = videos.filter((v) => v.status === 'done').sort((a, b) => Date.parse(b.savedAt) - Date.parse(a.savedAt)).slice(0, 8);
  const table = (rows) => `<table class="cl-table kt-table"><tbody>${rows}</tbody></table>`;
  return `${notes}
${recording.length ? `<div class="cl-box"><div class="cl-box-title">Recording now</div>${table(recording.map((v) => recordingRow(v, jobs.get(v.key), d)).join(''))}</div>` : ''}
<div class="cl-box"><div class="cl-box-title">Downloading ${status.free === null ? '' : `<span class="cl-small cl-muted">&middot; ${esc(fmtSize(status.free))} free on the disk</span>`}</div>
${running.length ? table(running.map((v) => downloadRow(v, jobs.get(v.key), d)).join('')) : `<div class="cl-box-body cl-muted">${next.length ? (d.inHours ? 'Starting soon\u2026' : 'Waiting for the hours chosen on the Settings page.') : 'Nothing is being downloaded.'}</div>`}</div>
${next.length ? `<div class="cl-box"><div class="cl-box-title">Waiting <span class="cl-small cl-muted">&middot; ${plural(next.length, 'video')}, ${hours(next.reduce((n, v) => n + (v.seconds || 0), 0))}</span></div>
${table(next.slice(0, 12).map((v) => `<tr><td class="kt-name">${esc(v.title)}<div class="cl-small cl-muted">${channelLink(v, channels)} &middot; ${esc(KIND[v.kind])} from ${esc(fmtTime(v.startedAt))} &middot; ${clock(v.seconds)}${v.error ? ` &middot; <span class="kt-bad">${esc(v.error)}</span>, trying again ${v.nextTry > Date.now() ? esc(fmtTime(v.nextTry)) : 'soon'}` : ''}</div></td>
  <td class="nowrap">${v.status === 'done' ? postButton(`${videoUrl(v)}/recording`, csrf, 'Keep the recording') : `${postButton(`${videoUrl(v)}/first`, csrf, 'Next')} ${postButton(`${videoUrl(v)}/remove`, csrf, 'Remove')}`}</td></tr>`).join(''))}
${next.length > 12 ? `<div class="cl-box-body cl-small cl-muted">and ${next.length - 12} more</div>` : ''}</div>` : ''}
${failed.length ? `<div class="cl-box"><div class="cl-box-title">Didn\u2019t work</div>${table(failed.slice(0, 20).map((v) => `<tr><td class="kt-name">${esc(v.title)}<div class="cl-small cl-muted">${channelLink(v, channels)} &middot; ${esc(fmtTime(v.startedAt))} &middot; <span class="kt-bad">${esc(v.error)}</span></div></td>
  <td class="nowrap">${v.kind === 'live' && !(v.parts || []).length ? '' : postButton(`${videoUrl(v)}/retry`, csrf, 'Try again')} ${postButton(`${videoUrl(v)}/remove`, csrf, 'Remove')}</td></tr>`).join(''))}</div>` : ''}
${recent.length ? `<div class="cl-box"><div class="cl-box-title">Saved lately <a class="cl-small" href="/saved">all saved videos</a></div>${table(recent.map((v) => savedRow(v, d, false)).join(''))}</div>` : ''}`;
}
function homePage(d) {
  const none = !Object.keys(d.channels).length;
  return shell('Downloads', 'home', `${flash(d.flashMsg, d.flashKind)}
<form method="post" action="/add" class="cl-box">
  ${hidden(d.csrf)}
  <div class="cl-box-title">Add from Twitch</div>
  <div class="cl-box-body">
    <label class="cl-field"><span>Links to creators, streams or clips (or just their names), one per line:</span>
      <textarea class="cl-input kt-links" name="links" rows="${none ? 3 : 2}" placeholder="https://www.twitch.tv/&hellip;" spellcheck="false" autocapitalize="off"></textarea></label>
    <p><button class="cl-btn cl-btn-primary" type="submit">Continue</button>
      <span class="cl-small cl-muted">For a creator you choose what to save next: live streams, past streams and new ones from now on.</span></p>
  </div>
</form>
<div id="now" data-refresh="/now">${nowHtml(d)}</div>`, d);
}

// ---- options ----
const select = (name, choices, value, attrs = '') => `<select class="cl-input" name="${name}" ${attrs}>${Object.entries(choices).map(([k, l]) => `<option value="${esc(k)}"${k === value ? ' selected' : ''}>${esc(typeof l === 'string' ? l : l.label)}</option>`).join('')}</select>`;
const num = (name, value, max, min = 1) => `<input class="cl-input kt-num" type="number" name="${name}" value="${esc(value)}" min="${min}" max="${max}" aria-label="${name}">`;
const when = (cond, inner) => ` <span class="kt-when" data-when="${esc(cond)}">${inner}</span>`;
const row = (label, inner, help = '') => `<div class="kt-row"><label class="kt-label">${esc(label)}</label><div class="kt-value">${inner}${help ? `<div class="cl-small cl-muted">${help}</div>` : ''}</div></div>`;

function optionsFields(o) {
  return `
  <div class="cl-box"><div class="cl-box-title">Streams from now on</div><div class="cl-box-body">
    ${row('New streams:', select('live', rules.LIVE, o.live), 'A recording starts within a minute and may miss the very beginning. The complete past stream comes to Twitch when the stream is over, if the channel keeps them; Twitch can mute music in it, and then the recording stays.')}
  </div></div>
  <div class="cl-box"><div class="cl-box-title">Streams from before</div><div class="cl-box-body">
    ${row('Past streams:', `${select('past', rules.PAST, o.past)}${when('past=latest', `${num('pastCount', o.pastCount, 100)} streams`)}${when('past=since', `<input class="cl-input kt-date" type="date" name="pastSince" value="${esc(o.pastSince)}" aria-label="Since">`)}`, 'Twitch keeps past streams for 7 to 60 days, depending on the channel.')}
    ${row('Highlights:', select('highlights', rules.OTHER, o.highlights))}
    ${row('Uploaded videos:', select('uploads', rules.OTHER, o.uploads))}
    ${row('Clips:', `${select('clips', rules.CLIPS, o.clips)}${when('clips!=none', `${num('clipCount', o.clipCount, 100)} clips`)}`, 'Clips are short moments that viewers cut out. Jellyfin shows them under the channel\u2019s specials.')}
  </div></div>
  <div class="cl-box"><div class="cl-box-title">The files</div><div class="cl-box-body">
    ${row('Quality:', select('quality', rules.QUALITIES, o.quality), 'The best quality takes about 3 GB for each hour, 720p about half of that.')}
    ${row('Chat:', select('chat', { none: 'Don\u2019t save it', subtitles: 'Save it as subtitles (named \u201cChat\u201d in Jellyfin)' }, o.chat))}
    ${row('Chapters:', `<label class="kt-check"><input type="checkbox" name="chapters" value="1"${o.chapters ? ' checked' : ''}> A chapter for each game that was played</label>`)}
    ${row('Keep:', `${select('keep', rules.KEEP, o.keep)}${when('keep=newest', `${num('keepCount', o.keepCount, 1000)} videos`)}${when('keep=days', `${num('keepDays', o.keepDays, 3650)} days`)}`, 'Older ones are deleted by themselves. Videos you mark \u201cKeep\u201d and ones you added by hand always stay.')}
  </div></div>
  <details class="cl-box"${o.onlyTitle || o.skipTitle || o.onlyGame || o.skipGame || o.minMinutes || o.maxMinutes ? ' open' : ''}><summary class="cl-box-title">Only some streams</summary><div class="cl-box-body">
    ${row('Only with in the title:', `<input class="cl-input" name="onlyTitle" value="${esc(o.onlyTitle)}" placeholder="words, separated by commas" maxlength="400">`)}
    ${row('Skip with in the title:', `<input class="cl-input" name="skipTitle" value="${esc(o.skipTitle)}" placeholder="rerun, test" maxlength="400">`)}
    ${row('Only these games:', `<input class="cl-input" name="onlyGame" value="${esc(o.onlyGame)}" placeholder="Minecraft, Just Chatting" maxlength="400">`)}
    ${row('Skip these games:', `<input class="cl-input" name="skipGame" value="${esc(o.skipGame)}" maxlength="400">`)}
    ${row('Skip shorter than:', `${num('minMinutes', o.minMinutes, 6000, 0)} minutes <span class="cl-small cl-muted">(0 = any length)</span>`)}
    ${row('Skip longer than:', `${num('maxMinutes', o.maxMinutes, 6000, 0)} minutes <span class="cl-small cl-muted">(0 = any length; live recordings aren\u2019t cut)</span>`)}
  </div></details>`;
}

const liveLine = (s) => (s ? `<span class="kt-live">LIVE</span> ${esc(s.title)}${s.game ? ` <span class="cl-muted">&middot; ${esc(s.game)}</span>` : ''} <span class="cl-muted">&middot; since ${esc(fmtTime(s.startedAt))}</span>` : '<span class="cl-muted">Not live now</span>');

// Choosing what to save, for one or more new channels.
function newPage({ csrf, admin, infos, missing, options, flashMsg, flashKind }) {
  const facts = (c) => {
    const n = c.past.length;
    if (!n) return 'No past streams on Twitch now';
    const s = c.past.reduce((x, v) => x + v.seconds, 0);
    return `${plural(n, 'past stream')} on Twitch now: ${hours(s)}, about ${fmtSize((s * 7e6) / 8)} in the best quality`;
  };
  return shell('New channel', 'home', `${flash(flashMsg, flashKind)}
${missing.length ? flash(`Twitch doesn\u2019t know ${missing.join(', ')}.`, 'error') : ''}
<form method="post" action="/new">
  ${hidden(csrf)}<input type="hidden" name="channels" value="${esc(infos.map((c) => c.login).join(','))}">
  <h1>${infos.length === 1 ? `What to save from ${esc(infos[0].name)}` : `What to save from these ${infos.length} channels`}</h1>
  <div class="cl-box"><table class="cl-table kt-table"><tbody>${infos.map((c) => `<tr><td class="kt-facecell">${icon(c)}</td><td><b>${esc(c.name)}</b><div class="cl-small">${liveLine(c.stream)}</div><div class="cl-small cl-muted">${esc(facts(c))}</div></td></tr>`).join('')}</tbody></table></div>
  ${optionsFields(options)}
  <p><label class="kt-check"><input type="checkbox" name="asDefault" value="1"> Start with these choices for the next channel too</label></p>
  <p><button class="cl-btn cl-btn-primary" type="submit">Start saving</button> <a class="cl-btn" href="/">Cancel</a></p>
</form>
${infos.length === 1 && infos[0].stream ? `<div class="cl-box"><div class="cl-box-title">Or only the stream that\u2019s on now</div><form method="post" action="/c/${esc(infos[0].login)}/record" class="cl-box-body">${hidden(csrf)}
  <p class="cl-muted">Records this one stream until it\u2019s over, without following the channel.</p>
  ${row('Quality:', select('quality', rules.QUALITIES, options.quality))}
  <p><label class="kt-check"><input type="checkbox" name="chat" value="subtitles"${options.chat === 'subtitles' ? ' checked' : ''}> Save the chat as subtitles</label></p>
  <p><button class="cl-btn" type="submit">Record this stream only</button></p></form></div>` : ''}`, { csrf, admin });
}

// ---- Channels ----
function channelsPage({ csrf, admin, channels, live, videos, flashMsg, flashKind }) {
  const rows = Object.values(channels).sort((a, b) => Number(live.has(b.login)) - Number(live.has(a.login)) || a.name.localeCompare(b.name)).map((c) => {
    const saved = videos.filter((v) => v.login === c.login && v.status === 'done');
    return `<tr><td class="kt-facecell">${icon(c)}</td>
      <td><a href="/c/${esc(c.login)}"><b>${esc(c.name)}</b></a> ${live.has(c.login) ? '<span class="kt-live">LIVE</span>' : ''}${c.on ? '' : ' <span class="cl-pill wait">paused</span>'}${c.missing ? ' <span class="cl-pill bad">not on Twitch</span>' : ''}
        <div class="cl-small cl-muted">${esc(rules.summary(rules.clean(c.options)))}</div></td>
      <td class="num nowrap"><a href="/saved?c=${esc(c.login)}">${plural(saved.length, 'video')}</a><div class="cl-small cl-muted">${esc(fmtSize(saved.reduce((n, v) => n + (v.bytes || 0), 0)))}</div></td>
      <td class="nowrap"><a class="cl-btn cl-btn-small" href="/c/${esc(c.login)}">Options</a> ${postButton(`/c/${c.login}/${c.on ? 'off' : 'on'}`, csrf, c.on ? 'Pause' : 'Go on')}</td></tr>`;
  }).join('');
  return shell('Channels', 'channels', `${flash(flashMsg, flashKind)}
<div class="cl-box"><div class="cl-box-title">Channels you save</div>
${rows ? `<table class="cl-table kt-table"><tbody>${rows}</tbody></table>` : '<div class="cl-box-body cl-muted">No channels yet. Paste a creator\u2019s link on the <a href="/">Downloads</a> page.</div>'}</div>`, { csrf, admin });
}

function channelPage({ csrf, admin, c, stream, options, list, videos, jobs, problem, flashMsg, flashKind }) {
  const b = `/c/${esc(c.login)}`;
  const state = (v) => {
    const x = videos.find((y) => y.key === `v${v.id}`) || videos.find((y) => v.streamId && y.streamId === v.streamId && y.kind === 'live');
    if (v.running) return '<span class="cl-muted">live now</span>';
    if (!x || x.status === 'removed' || x.status === 'skipped') return `${v.subscribers ? '<span class="cl-muted">subscribers only</span>' : `<a class="cl-btn cl-btn-small" href="/v/${esc(v.id)}">Download</a>`}${x ? `<div class="cl-small cl-muted">${x.status === 'removed' ? 'deleted here' : esc(x.error || 'skipped')}</div>` : ''}`;
    if (x.status === 'done') return '<span class="kt-ok">saved</span>';
    return `<span class="cl-muted">${jobs.has(x.key) ? 'downloading' : x.status === 'queued' ? 'waiting' : esc(x.status)}</span>`;
  };
  return shell(c.name, 'channels', `${flash(flashMsg, flashKind)}
<div class="kt-head">${icon(c)}<div><h1>${esc(c.name)}</h1><div>${liveLine(stream)}</div>
  <div class="cl-small cl-muted"><a href="https://www.twitch.tv/${esc(c.login)}" target="_blank" rel="noopener">twitch.tv/${esc(c.login)}</a> &middot; added ${esc(ago(c.addedAt))}${c.addedBy ? ` by ${esc(c.addedBy)}` : ''}${c.on ? '' : ' &middot; <b>paused</b>'}</div></div>
  <div class="kt-actions"><a class="cl-btn" href="/saved?c=${esc(c.login)}">Saved videos</a>
    ${stream && !videos.some((v) => v.kind === 'live' && v.streamId === stream.id && v.status === 'running') ? postButton(`${b}/record`, csrf, 'Record now', { cls: 'cl-btn' }) : ''}
    ${postButton(`${b}/${c.on ? 'off' : 'on'}`, csrf, c.on ? 'Pause' : 'Go on', { cls: 'cl-btn' })}
    ${postButton(`${b}/remove`, csrf, 'Stop following', { cls: 'cl-btn cl-btn-danger', confirm: `Stop saving ${c.name}? The videos you already have stay.` })}</div></div>
<form method="post" action="${b}/options">${hidden(csrf)}
  ${optionsFields(options)}
  <p><button class="cl-btn cl-btn-primary" type="submit">Save</button></p>
</form>
<div class="cl-box"><div class="cl-box-title">On Twitch now <span class="cl-small cl-muted">&middot; pick single videos</span></div>
${problem ? `<div class="cl-box-body kt-bad">${esc(problem)}</div>` : list.length ? `<table class="cl-table kt-table"><tbody>${list.map((v) => `<tr><td class="kt-thumbcell">${v.thumb ? `<img class="kt-thumb" src="${esc(v.thumb.replace(/-1920x1080\./, '-320x180.'))}" alt="" loading="lazy">` : '<span class="kt-thumb"></span>'}</td>
  <td><b>${esc(v.title)}</b><div class="cl-small cl-muted">${esc(KIND[v.kind])} &middot; ${esc(fmtTime(v.at))} &middot; ${clock(v.seconds)}${v.game ? ` &middot; ${esc(v.game)}` : ''}${v.muted ? ` &middot; ${hours(v.muted)} muted by Twitch` : ''}</div></td><td class="nowrap">${state(v)}</td></tr>`).join('')}</tbody></table>` : '<div class="cl-box-body cl-muted">No past streams, highlights or uploads.</div>'}</div>`, { csrf, admin });
}

// ---- one video or clip ----
function videoPage({ csrf, admin, v, options, from, known, channel, flashMsg, flashKind }) {
  const action = v.kind === 'clip' ? `/clip/${esc(v.id)}` : `/v/${esc(v.id)}`;
  return shell(v.title, 'home', `${flash(flashMsg, flashKind)}
<div class="cl-box"><div class="cl-box-title">${esc(KIND[v.kind])} from ${esc(v.channel)}</div><div class="cl-box-body kt-one">
  ${v.thumb ? `<img class="kt-big" src="${esc(v.thumb.replace(/-1920x1080\./, '-640x360.'))}" alt="">` : ''}
  <div><h2>${esc(v.title)}</h2><p>${esc(fmtTime(v.at))} &middot; ${clock(v.seconds)}${v.games && v.games.length ? ` &middot; ${esc(v.games.join(', '))}` : ''}</p>
  ${v.muted ? `<p class="kt-bad">Twitch muted ${esc(hours(v.muted))} of it.</p>` : ''}
  ${v.running ? '<p class="kt-bad">This stream is still going on. Add the channel to record it, or come back when it\u2019s over.</p>' : ''}
  ${v.subscribers ? '<p class="kt-bad">Only the channel\u2019s subscribers can watch this one, so it can\u2019t be downloaded.</p>' : ''}
  ${known && known.status === 'done' ? '<p class="kt-ok">You have it already. Downloading it again replaces it.</p>' : ''}</div></div></div>
${v.running || v.subscribers ? '' : `<form method="post" action="${action}" class="cl-box">${hidden(csrf)}<div class="cl-box-title">Download</div><div class="cl-box-body">
  ${row('Quality:', select('quality', rules.QUALITIES, options.quality))}
  ${v.kind === 'clip' ? '' : `${row('Part:', `<input class="cl-input kt-time" name="from" value="${from ? clock(from) : ''}" placeholder="0:00:00" aria-label="From"> to <input class="cl-input kt-time" name="to" placeholder="${clock(v.seconds)}" aria-label="To">`, 'Leave empty for the whole video. Hours, minutes and seconds: 1:02:03 or 1h2m3s.')}
  ${row('Chat:', select('chat', { none: 'Don\u2019t save it', subtitles: 'Save it as subtitles' }, options.chat))}
  ${row('Chapters:', `<label class="kt-check"><input type="checkbox" name="chapters" value="1"${options.chapters ? ' checked' : ''}> A chapter for each game</label>`)}`}
  <p><button class="cl-btn cl-btn-primary" type="submit">Download</button> ${channel ? '' : `<a class="cl-btn" href="/new?channels=${esc(v.login)}">Save everything from ${esc(v.channel)}&hellip;</a>`}</p></div></form>`}`, { csrf, admin });
}

// ---- Saved videos ----
function savedRow(v, { csrf, channels }, full = true) {
  const better = { wait: 'the complete stream is swapped in when it\u2019s on Twitch', queued: 'the complete stream is waiting to be downloaded', running: 'the complete stream is being downloaded', no: v.betterWhy ? `recorded live (${v.betterWhy})` : '' }[v.better] || '';
  return `<tr><td class="kt-thumbcell"><a href="${videoUrl(v)}"><img class="kt-thumb" src="${videoUrl(v)}/picture?${esc(v.bytes)}" alt="" loading="lazy"></a></td>
    <td class="kt-name"><a href="${videoUrl(v)}"><b>${esc(v.title)}</b></a>${v.keep ? ' <span class="cl-pill ok">keep</span>' : ''}
      <div class="cl-small cl-muted">${channelLink(v, channels)} &middot; ${esc(KIND[v.kind])} from ${esc(fmtTime(v.startedAt))} &middot; ${clock(v.seconds)} &middot; ${esc(fmtSize(v.bytes))}${v.games && v.games.length ? ` &middot; ${esc(v.games.slice(0, 3).join(', '))}` : ''}</div>
      ${full && better ? `<div class="cl-small cl-muted">${esc(better)}</div>` : ''}${full && v.note ? `<div class="cl-small kt-bad">${esc(v.note)}</div>` : ''}</td>
    ${full ? `<td class="nowrap">${postButton(`${videoUrl(v)}/${v.keep ? 'unkeep' : 'keep'}`, csrf, v.keep ? 'Don\u2019t keep' : 'Keep')} ${postButton(`${videoUrl(v)}/remove`, csrf, 'Delete', { cls: 'cl-btn cl-btn-small cl-btn-danger', confirm: `Delete \u201c${v.title}\u201d from the server? This can\u2019t be undone.` })}</td>` : ''}</tr>`;
}
function savedPage(d) {
  const { videos, channels, login, pageNo, csrf, admin, flashMsg, flashKind } = d;
  const mine = videos.filter((v) => v.status === 'done' && (!login || v.login === login)).sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  const skipped = videos.filter((v) => v.status === 'skipped' && (!login || v.login === login));
  const names = new Map(videos.filter((v) => v.status === 'done').map((v) => [v.login, v.channel]));
  const PER = 50;
  const pages = Math.max(1, Math.ceil(mine.length / PER));
  const at = Math.min(pages, Math.max(1, pageNo));
  const q = (n) => `/saved?${login ? `c=${esc(login)}&amp;` : ''}p=${n}`;
  return shell('Saved videos', 'saved', `${flash(flashMsg, flashKind)}
<div class="cl-box"><div class="cl-box-title">Saved videos <span class="cl-small cl-muted">&middot; ${plural(mine.length, 'video')}, ${esc(fmtSize(mine.reduce((n, v) => n + (v.bytes || 0), 0)))}, in ${esc(config.MEDIA_LABEL)}</span></div>
<div class="cl-box-body kt-tabs"><a href="/saved"${login ? '' : ' class="on"'}>All</a>${[...names].sort((a, b) => a[1].localeCompare(b[1])).map(([l, n]) => ` <a href="/saved?c=${esc(l)}"${l === login ? ' class="on"' : ''}>${esc(n)}</a>`).join('')}</div>
${mine.length ? `<table class="cl-table kt-table"><tbody>${mine.slice((at - 1) * PER, at * PER).map((v) => savedRow(v, d)).join('')}</tbody></table>` : '<div class="cl-box-body cl-muted">Nothing yet.</div>'}
${pages > 1 ? `<div class="cl-box-body">${at > 1 ? `<a href="${q(at - 1)}">&lsaquo; Newer</a> ` : ''}Page ${at} of ${pages}${at < pages ? ` <a href="${q(at + 1)}">Older &rsaquo;</a>` : ''}</div>` : ''}</div>
${skipped.length ? `<details class="cl-box"><summary class="cl-box-title">Skipped <span class="cl-small cl-muted">&middot; ${skipped.length}</span></summary><table class="cl-table kt-table"><tbody>${skipped.slice(0, 100).map((v) => `<tr><td class="kt-name">${esc(v.title)}<div class="cl-small cl-muted">${channelLink(v, channels)} &middot; ${esc(fmtTime(v.startedAt))} &middot; ${esc(v.error || '')}</div></td><td class="nowrap">${v.by === 'twitch' || !v.videoId ? '' : `<a class="cl-btn cl-btn-small" href="/v/${esc(v.videoId)}">Download anyway&hellip;</a>`}</td></tr>`).join('')}</tbody></table></details>` : ''}`, { csrf, admin });
}
function watchPage({ csrf, admin, v, channels, chat, flashMsg, flashKind }) {
  const u = videoUrl(v);
  return shell(v.title, 'saved', `${flash(flashMsg, flashKind)}
<h1>${esc(v.title)}</h1>
<p class="cl-muted">${channelLink(v, channels)} &middot; ${esc(KIND[v.kind])} from ${esc(fmtTime(v.startedAt))} &middot; ${clock(v.seconds)} &middot; ${esc(fmtSize(v.bytes))}${v.games && v.games.length ? ` &middot; ${esc(v.games.join(', '))}` : ''}</p>
${v.file.endsWith('.m4a') ? `<audio class="kt-player" controls preload="metadata" src="${u}/file"></audio>` : `<video class="kt-player" controls preload="metadata" poster="${u}/picture?${esc(v.bytes)}" src="${u}/file">${chat ? `<track kind="subtitles" label="Chat" srclang="en" src="${u}/chat">` : ''}</video>`}
<div class="kt-actions"><a class="cl-btn" href="${u}/file?save=1" download>Download to this device</a>
  ${postButton(`${u}/${v.keep ? 'unkeep' : 'keep'}`, csrf, v.keep ? 'Don\u2019t keep' : 'Keep', { cls: 'cl-btn' })}
  ${['wait', 'queued', 'running'].includes(v.better) ? postButton(`${u}/recording`, csrf, 'Keep the recording as it is', { cls: 'cl-btn' }) : ''}
  ${postButton(`${u}/remove`, csrf, 'Delete', { cls: 'cl-btn cl-btn-danger', confirm: `Delete \u201c${v.title}\u201d from the server? This can\u2019t be undone.` })}</div>
<p class="cl-small cl-muted">In ${esc(config.MEDIA_LABEL)}/${esc(v.file)}</p>`, { csrf, admin });
}

// ---- Settings ----
const hourChoices = Object.fromEntries([['', 'any time'], ...Array.from({ length: 24 }, (_, h) => [String(h).padStart(2, '0'), `${h % 12 || 12} ${h < 12 ? 'a.m.' : 'p.m.'}`])]);
const hourSelect = (name, value) => `<select class="cl-input kt-hour" name="${name}" aria-label="${name}">${Object.entries(hourChoices).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, l]) => `<option value="${k}"${k === value ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
function settingsPage({ csrf, settings, options, jellyfin, quick, tools, status, flashMsg, flashKind }) {
  const j = settings.jellyfin;
  return shell('Settings', 'settings', `${flash(flashMsg, flashKind)}
<form method="post" action="/settings" class="cl-box">${hidden(csrf)}
  <div class="cl-box-title">Downloading</div><div class="cl-box-body">
  ${row('Look who is live every:', select('checkEvery', { 30: '30 seconds', 60: 'minute', 120: '2 minutes', 300: '5 minutes' }, String(settings.checkEvery)), 'Sooner means less of a stream\u2019s beginning is missed.')}
  ${row('Downloads at once:', num('parallel', settings.parallel, 6), 'Live recordings always start right away and don\u2019t count.')}
  ${row('Connections for each:', num('pieces', settings.pieces, 16))}
  ${row('Speed limit for each:', `${num('speedLimit', settings.speedLimit, 1000, 0)} MB/s <span class="cl-small cl-muted">(0 = no limit)</span>`)}
  ${row('Download past streams:', `from ${hourSelect('hoursFrom', settings.hoursFrom)} to ${hourSelect('hoursTo', settings.hoursTo)}`, 'Recordings, and videos you pick by hand, don\u2019t wait for these hours.')}
  ${row('Always keep free:', `${num('keepFree', settings.keepFree, 100000, 1)} GB on the disk${status.free === null ? '' : ` <span class="cl-small cl-muted">(${esc(fmtSize(status.free))} free now)</span>`}`)}
  <p><button class="cl-btn cl-btn-primary" type="submit">Save</button></p></div>
</form>
<div class="cl-box" id="jellyfin"><div class="cl-box-title">Jellyfin</div><div class="cl-box-body">
  <p>The videos are in <b>${esc(config.MEDIA_LABEL)}</b>. Add that folder to Jellyfin as a library of the kind <b>Shows</b>. Connected here, Jellyfin is told about new videos right away; otherwise it finds them at its next library scan.</p>
  ${jellyfin ? `<p class="kt-ok">Connected to ${esc(j.name || j.url)}.</p>${postButton('/settings/jellyfin/off', csrf, 'Disconnect', { cls: 'cl-btn' })}`
    : quick.code ? `<div class="kt-code" data-wait="1"><p>In Jellyfin, signed in as an administrator, open your user menu &rsaquo; <b>Quick Connect</b> and enter:</p><p class="kt-digits">${esc(quick.code)}</p><p class="cl-small cl-muted">Waiting for you to enter it\u2026 The code works for 10 minutes.</p></div>`
      : `${quick.error ? flash(quick.error, 'error') : ''}<form method="post" action="/settings/jellyfin">${hidden(csrf)}
  ${row('Jellyfin\u2019s address:', `<input class="cl-input" name="url" value="${esc(j.url)}" placeholder="http://192.168.1.20:8096">`)}
  <p><button class="cl-btn cl-btn-primary" type="submit" name="how" value="quick">Connect with a code</button></p>
  <details${j.url && quick.error ? ' open' : ''}><summary class="cl-small">Or with an API key</summary>
  ${row('API key:', '<input class="cl-input" name="key" type="password" autocomplete="off">', 'Made in Jellyfin: Dashboard &rsaquo; API Keys.')}
  <p><button class="cl-btn" type="submit" name="how" value="key">Connect with the key</button></p></details></form>`}
</div></div>
<div class="cl-box"><div class="cl-box-title">New channels start with</div><form method="post" action="/settings/options" class="cl-box-body">${hidden(csrf)}
  <details><summary>${esc(rules.summary(options))}</summary>${optionsFields(options)}<p><button class="cl-btn cl-btn-primary" type="submit">Save</button></p></details></form></div>
<div class="cl-box"><div class="cl-box-title">The download tools</div><div class="cl-box-body">
  ${tools.bin ? `<p>streamlink ${esc(tools.versions.streamlink || '?')} and yt-dlp ${esc(tools.versions.ytdlp || '?')}. The app updates them by itself every day.</p>` : '<p>Still being installed.</p>'}
  ${tools.error ? `<p class="kt-bad">${esc(tools.error)}</p>` : ''}</div></div>`, { csrf, admin: true });
}

function activityPage({ csrf, log }) {
  const rows = log.map((l) => `<tr><td class="nowrap">${esc(fmtTime(l.at))}</td><td>${esc(l.text)}</td></tr>`).join('');
  return shell('Activity', 'activity', `<div class="cl-box"><div class="cl-box-title">Activity</div>
  ${rows ? `<table class="cl-table"><tbody>${rows}</tbody></table>` : '<div class="cl-box-body cl-muted">Nothing yet.</div>'}</div>`, { csrf, admin: true });
}
function errorPage({ csrf, admin, title, message }) {
  return shell(title, '', `${flash(message, 'error')}<p><a href="/">Back</a></p>`, { csrf, admin });
}

// The sign-in page design, used by lib/signin.js for its forms.
function signinPage(title, inner) {
  return page(title, `
<div class="cl-signin-page">
  <div class="cl-signin-brand">${brandHtml()}</div>
  <div class="cl-signin-card">
    <h1>${esc(title)}</h1>
    <div class="cl-box-body">${inner}</div>
  </div>
  <div class="cl-signin-foot">Streams saved on your home server &middot; ${esc(BRAND)}</div>
</div>`);
}

module.exports = { signinPage, homePage, nowHtml, newPage, channelsPage, channelPage, videoPage, savedPage, watchPage, settingsPage, activityPage, errorPage };

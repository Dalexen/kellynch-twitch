'use strict';
// ============================================================================
// end-to-end.js — runs the app against a pretend Twitch and pretend download
// tools, and uses its pages the way a browser would. PART=1, 2 or 3 runs a part
// of it (they don't need each other; 3 is the archives). With JELLYFIN_IMAGE set
// it instead saves a few videos, starts a real Jellyfin in Docker on that
// folder, and checks what Jellyfin shows.
// ============================================================================
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const { Tester, wait, text } = require('./browser');
const { start } = require('./fake-twitch');

const password = 'a-password-for-the-test';
const PORT = 9102;
const t = new Tester('test-output/end-to-end', 8102, {
  TWITCH_API: `http://127.0.0.1:${PORT}/gql`, TWITCH_CHAT: `ws://127.0.0.1:${PORT}/`, FAKE_URL: `http://127.0.0.1:${PORT}`, TOOLS_DIR: path.resolve('test/fake-tools'),
  ARCHIVE_ORG: `http://127.0.0.1:${PORT}`, ARCHIVE_REST_MS: '30', TICK_MS: '500', SCAN_MS: '2000', JELLYFIN_WAIT_MS: '500', TZ: 'America/Denver',
});
// Nothing is left over in the working folder: the app tidies up right after it says a video is saved.
const tidy = () => t.until('the working folder to be empty', () => fs.readdirSync(path.join(t.media, '.working')).join() === '.ignore', 10);
const done = (key, seconds = 30) => t.until(`${key} to be saved`, () => t.video(key) && t.video(key).status === 'done', seconds);

async function main() {
  const fake = await start(PORT);
  await t.startApp();

  await t.step('without a sign-in there is nothing to see', async () => {
    for (const p of ['/', '/now', '/channels', '/new?channels=builder', '/v/10000011', '/saved', '/settings', '/activity', '/updates', '/video/v1/file', '/progress']) {
      const r = await t.request(p);
      assert.match(r.path, /^\/(welcome|login)/, p);
    }
    t.cookies.clear();
    assert.equal((await fetch(`${t.base}/add`, { method: 'POST', redirect: 'manual' })).status, 303);
    assert.deepEqual(await (await fetch(`${t.base}/health`)).json(), { ok: true, app: 'twitch', version: 'dev', tools: true, twitch: true });
  });
  await t.step('first use: an admin password', async () => {
    await t.signUp(password);
    await t.says('/', 'Add from Twitch');
    const forged = await t.request('/add', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'csrf=wrong&links=builder' });
    assert.equal(forged.status, 403);
  });
  // Room on the test computer's disk differs.
  await t.submit('/settings', '/settings', { keepFree: '1', parallel: '3' });

  if (process.env.JELLYFIN_IMAGE) { await inJellyfin(fake, process.env.JELLYFIN_IMAGE); return t.finish(); }

  const part = process.env.PART || '';
  if (!part || part === '1') {
  await t.step('things that aren\u2019t from Twitch', async () => {
    await t.says(await t.submit('/', '/add', { links: 'https://www.example.com/@Grian' }), 'isn\u2019t a Twitch link');
    await t.says(await t.submit('/', '/add', { links: '  ' }), 'Paste a link');
    await t.says(await t.submit('/', '/add', { links: 'https://twitch.tv/nobody_here' }), 'Twitch doesn\u2019t know nobody_here');
    assert.equal((await t.request('/v/99999999')).status, 404);
    assert.equal((await t.request('/clip/NoSuchClip')).status, 404);
  });

  await t.step('add a creator: past streams, highlights, uploads and clips', async () => {
    const r = await t.submit('/', '/add', { links: 'https://www.twitch.tv/builder' });
    await t.says(r, 'What to save from Builder');
    await t.says(r, '5 past streams on Twitch now');
    await t.submit('/new?channels=builder', '/new', { live: 'both', past: 'latest', pastCount: '2', highlights: 'all', uploads: 'all', clips: 'all', clipCount: '1', chat: 'subtitles', skipTitle: 'rerun' });
    // The latest two that can be had: not the rerun, not the one for subscribers.
    for (const key of ['v10000013', 'v10000012', 'v10000021', 'v10000031', 'cNiceClip-abc_1']) await done(key);
    await wait(1500);
    const s = t.store().videos;
    assert.deepEqual(Object.keys(s).sort(), ['cNiceClip-abc_1', 'v10000012', 'v10000013', 'v10000021', 'v10000031']);
    const big = s.v10000012;
    assert.match(big.file, /^Builder\/Season \d{4}\/Builder - S\d{4}E\d{8} - Building bbig - b & more - part 1 - 2\.mp4$/);
    const base = big.file.replace(/\.mp4$/, '');
    const nfo = t.read(`${base}.nfo`);
    assert.match(nfo, /<title>Building &lt;b&gt;&quot;big&quot;&lt;\/b&gt; &amp; more: part 1\/2<\/title>/);
    assert.match(nfo, /<genre>Minecraft<\/genre>\s+<genre>Just Chatting<\/genre>/);
    assert.match(nfo, /<lockdata>true/);
    assert.match(t.read(`${base}.Chat.en.srt`), /Viewer1: message 1 for \u2039all\u203a/);
    assert.match(t.read(`${base}.Chat.en.srt`), /\?: message 3/, 'someone whose account is gone');
    assert.ok(t.files().includes(`${base}-thumb.jpg`));
    for (const f of ['tvshow.nfo', 'poster.jpg', 'backdrop.jpg']) assert.ok(t.files().includes(`Builder/${f}`), f);
    const poster = t.probe('Builder/poster.jpg').streams[0];
    assert.deepEqual([poster.width, poster.height], [1000, 1500]);
    assert.match(t.read('Builder/tvshow.nfo'), /Builds &lt;things&gt; &amp; more/);
    assert.ok(!t.files().some((f) => /(tvshow|season)\.nfo$/.test(f) && t.read(f).includes('lockdata')), 'a locked show would leave later videos bare');
    assert.match(s['cNiceClip-abc_1'].file, /^Builder\/Season 00\/Builder - S00E001 - What a jump\.mp4$/);
    assert.ok(!t.files().some((f) => /\.(name|icon)$/.test(f)));
    const args = fake.downloads.find((d) => d.id === '10000012').args;
    assert.ok(args.includes('--embed-chapters') && args.includes('vcodec:h264'));
    await t.says('/channels', 'latest 2');
  });

  await t.step('a live stream is recorded, then the complete past stream is swapped in', async () => {
    const id = fake.goLive('builder', 'Live now!');
    await t.until('the recording', async () => /Recording \(1080p60\) \u00b7 [\d:]+ \u00b7 [\d.]+ (KB|MB)/.test(text((await t.request('/now')).html)), 20);
    await t.says('/', /Recording now LIVE Live now! Builder · Minecraft · 1,234 watching/);
    await t.says('/c/builder', 'LIVE');
    await t.until('the chat', () => fake.listeners('builder') === 1);
    fake.say('builder', 'Fan', 'first!');
    fake.end('builder');
    await t.until('the swap', () => { const v = t.video(`s${id}`); return v && v.better === 'done'; }, 40);
    const v = t.video(`s${id}`);
    assert.equal(v.source, 'past');
    assert.equal(v.title, 'Live now!');
    assert.ok(Math.abs(Number(t.probe(v.file).format.duration) - 8) < 0.6, 'the past stream is 8 seconds long');
    assert.equal(t.files().filter((f) => f.endsWith('.mp4') && f.includes('Live now')).length, 1);
    assert.equal(t.video(`v2${id}`), undefined, 'not a second time as a past stream');
    assert.match(t.read(v.file.replace('.mp4', '.nfo')), new RegExp(`twitch.tv/videos/2${id}`));
  });

  await t.step('the recording stays when Twitch muted the past stream', async () => {
    const id = fake.goLive('builder', 'With music');
    await t.until('the recording', () => { const v = t.video(`s${id}`); return v && v.parts && v.parts.length; });
    await wait(2500);
    fake.end('builder', { muted: 180 });
    await t.until('the decision', () => { const v = t.video(`s${id}`); return v && v.better === 'no'; }, 30);
    assert.equal(t.video(`s${id}`).source, 'live');
    await t.says('/saved', 'Twitch muted parts');
  });

  await t.step('only recording: a broken connection, a change of game, chat, and another alphabet', async () => {
    await t.submit('/', '/add', { links: '@nihongo' });
    await t.submit('/new?channels=nihongo', '/new', { live: 'record', chat: 'subtitles', quality: '720p60' });
    const id = fake.goLive('nihongo', '\u30de\u30a4\u30f3\u30af\u30e9\u30d5\u30c8 #1', 'Minecraft');
    await t.until('the first part', () => { const v = t.video(`s${id}`); return v && v.parts && v.parts.length === 1; });
    await t.until('the chat', () => fake.listeners('nihongo') === 1);
    await wait(2500);
    fake.say('nihongo', 'Fan', '\u3053\u3093\u306b\u3061\u306f');
    await wait(500);
    fake.breakConnection('nihongo');
    await t.until('the second part', () => t.video(`s${id}`).parts.length === 2, 20);
    fake.live.get('nihongo').game = 'Chess';
    await wait(3500);
    fake.end('nihongo', { gone: true });
    await done(`s${id}`);
    const v = t.video(`s${id}`);
    assert.equal(v.recorded, '720p60');
    assert.match(v.file, /^\u65e5\u672c\u8a9e \(nihongo\)\/Season \d{4}\/\u65e5\u672c\u8a9e \(nihongo\) - S\d{4}E\d{8} - \u30de\u30a4\u30f3\u30af\u30e9\u30d5\u30c8 #1\.mp4$/);
    const p = t.probe(v.file);
    assert.ok(Number(p.format.duration) > 5, `both parts are in it (${p.format.duration} s)`);
    assert.deepEqual(p.chapters.map((c) => c.tags.title), ['Minecraft', 'Chess']);
    assert.match(t.read(v.file.replace('.mp4', '.Chat.en.srt')), /Fan: \u3053\u3093\u306b\u3061\u306f/);
    assert.ok(t.files().includes(v.file.replace('.mp4', '-thumb.jpg')), 'a picture from the video itself');
    await tidy();
  });

  await t.step('a restart during a recording loses nothing', async () => {
    const id = fake.goLive('nihongo', 'Through a restart');
    await t.until('the first part', () => { const v = t.video(`s${id}`); return v && v.parts && v.parts.length === 1; });
    await wait(2000);
    assert.equal(await t.stopApp(), 0);
    await t.startApp();
    await t.until('the second part', () => t.video(`s${id}`).parts.length === 2);
    await wait(2000);
    await t.submit('/now', `/video/s${id}/stop`);
    await done(`s${id}`);
    assert.ok(Number(t.probe(t.video(`s${id}`).file).format.duration) > 3);
    await wait(1500);
    assert.equal(t.video(`s${id}`).status, 'done', 'stopped by hand: not recorded again');
    fake.end('nihongo', { gone: true });
  });

  await t.step('cancel a recording', async () => {
    const id = fake.goLive('nihongo', 'Not this one');
    await t.until('the recording', () => { const v = t.video(`s${id}`); return v && v.parts && v.parts.length === 1; });
    await t.submit('/now', `/video/s${id}/remove`);
    await wait(1500);
    assert.equal(t.video(`s${id}`).status, 'removed');
    assert.ok(!t.files().some((f) => f.includes('Not this one')));
    assert.ok(!fs.existsSync(path.join(t.media, '.working', `s${id}`)));
    fake.end('nihongo');
    await wait(3000);
    assert.equal(t.video(`v2${id}`), undefined, 'its past stream isn\u2019t fetched either');
  });

  }
  if (!part || part === '2') {
  if (part === '2') await t.step('add a creator', async () => {
    await t.submit('/new?channels=builder', '/new', { live: 'both', past: 'latest', pastCount: '2', highlights: 'all', uploads: 'all', clips: 'all', clipCount: '1', chat: 'subtitles', skipTitle: 'rerun' });
    for (const key of ['v10000013', 'v10000012', 'v10000021', 'v10000031', 'cNiceClip-abc_1']) await done(key);
    const id = fake.goLive('builder', 'Before the newest');
    await t.until('a part', () => { const v = t.video(`s${id}`); return v && v.parts && v.parts.length; });
    await wait(2000);
    fake.end('builder', { gone: true });
    await done(`s${id}`);
  });

  await t.step('one video by its link: a part of it, in a lower quality', async () => {
    const r = await t.submit('/', '/add', { links: 'https://www.twitch.tv/videos/10000011?t=2s' });
    await t.says(r, 'The oldest stream');
    assert.match(r.html, /name="from" value="0:00:02"/);
    await t.says(await t.submit('/v/10000011', '/v/10000011', { from: 'soon' }), 'Write times like');
    await t.says(await t.submit('/v/10000011', '/v/10000011', { from: '4', to: '2' }), 'has to end after it starts');
    await t.submit('/v/10000011', '/v/10000011', { quality: '360p30', from: '0:00:02', to: '5s' });
    await done('v10000011');
    const p = t.probe(t.video('v10000011').file);
    assert.equal(p.streams.find((s) => s.codec_type === 'video').height, 360);
    assert.ok(Math.abs(Number(p.format.duration) - 3) < 0.5);
    const { args } = fake.downloads.find((d) => d.id === '10000011');
    assert.equal(args[args.indexOf('--download-sections') + 1], '*2-5');
    // Again, but only the sound: takes the place of the video.
    await t.submit('/v/10000011', '/v/10000011', { quality: 'audio' });
    await t.until('the sound', () => t.video('v10000011').status === 'done' && t.video('v10000011').file.endsWith('.m4a'));
    assert.equal(t.files().filter((f) => f.includes('The oldest stream') && /\.(mp4|m4a)$/.test(f)).length, 1);
    await t.says('/v/10000014', 'Only the channel\u2019s subscribers');
  });

  await t.step('several links at once', async () => {
    const r = await t.submit('/', '/add', { links: 'https://clips.twitch.tv/OtherClip-xyz2 https://www.twitch.tv/videos/10000014\nhttps://www.twitch.tv/quiet https://example.com/' });
    await t.says(r, 'What to save from Quiet');
    await t.says(r, '1 video added. Can\u2019t be downloaded: 10000014. Not from Twitch: https://example.com/.');
    await done('cOtherClip-xyz2');
    assert.match(t.video('cOtherClip-xyz2').file, /S00E002 - Oh no/);
  });

  await t.step('downloads that go wrong are tried again; hopeless ones aren\u2019t', async () => {
    fake.fails.set('10000041', ['Unable to download video data: timed out', 'Unable to download video data: timed out']);
    await t.submit('/new?channels=quiet', '/new', { live: 'after', past: 'all' });
    await done('v10000041');
    assert.equal(fake.downloads.filter((d) => d.id === '10000041').length, 3);
    fake.fails.set('10000015', Array(9).fill('Something odd'));
    await t.submit('/v/10000015', '/v/10000015');
    await t.until('it to give up', () => t.video('v10000015').status === 'failed', 20);
    await t.says('/', /Didn\u2019t work .*Rerun of last week Builder \u00b7 .*Something odd/);
    fake.fails.delete('10000015');
    await t.submit('/now', '/video/v10000015/retry');
    await done('v10000015');
  });

  await t.step('wait until it\u2019s over, then download', async () => {
    const id = fake.goLive('quiet', 'A quiet evening');
    await wait(3500);
    assert.equal(t.video(`s${id}`), undefined);
    assert.equal(t.video(`v2${id}`), undefined);
    fake.end('quiet');
    await done(`v2${id}`);
    assert.equal(t.video(`v2${id}`).title, 'A quiet evening (complete)');
  });

  await t.step('only some games and titles', async () => {
    await t.submit('/c/quiet', '/c/quiet/options', { live: 'record', onlyGame: 'Chess', minMinutes: '0' });
    const id = fake.goLive('quiet', 'First Minecraft', 'Minecraft');
    await wait(1500);
    assert.equal(t.video(`s${id}`), undefined);
    fake.live.get('quiet').game = 'Chess';
    await t.until('the game to change', () => t.video(`s${id}`));
    await t.until('a part', () => (t.video(`s${id}`).parts || []).length);
    await t.submit('/c/quiet', '/c/quiet/options', { minMinutes: '30' });
    await wait(1500);
    fake.end('quiet', { gone: true });
    await t.until('it to be skipped', () => t.video(`s${id}`).status === 'skipped');
    await t.says('/saved', 'Shorter than 30 minutes');
  });

  await t.step('record one stream without following the channel', async () => {
    await t.submit('/c/quiet', '/c/quiet/remove');
    assert.equal(t.store().channels.quiet, undefined);
    assert.equal(t.video('v10000041').status, 'done', 'its videos stay');
    const id = fake.goLive('quiet', 'Just once');
    await t.submit('/new?channels=quiet', '/c/quiet/record', { quality: '160p30' });
    await t.until('a part', () => (t.video(`s${id}`).parts || []).length);
    await wait(2000);
    fake.end('quiet');
    await done(`s${id}`);
    assert.equal(t.video(`s${id}`).recorded, '160p');
    assert.equal(t.video(`s${id}`).better, '');
  });

  await t.step('watch, download, keep and delete', async () => {
    const v = t.video('v10000013');
    const page = await t.request('/video/v10000013');
    assert.match(page.html, /<video[^>]+src="\/video\/v10000013\/file"><track/);
    const cookie = { cookie: [...t.cookies].map(([n, x]) => `${n}=${x}`).join('; ') };
    const part = await fetch(`${t.base}/video/v10000013/file`, { headers: { ...cookie, range: 'bytes=10-19' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), `bytes 10-19/${v.bytes}`);
    assert.equal((await part.arrayBuffer()).byteLength, 10);
    const whole = await fetch(`${t.base}/video/v10000013/file?save=1`, { headers: cookie });
    assert.match(whole.headers.get('content-disposition'), /attachment/);
    assert.equal((await whole.arrayBuffer()).byteLength, v.bytes);
    assert.equal((await fetch(`${t.base}/video/v10000013/picture`, { headers: cookie })).headers.get('content-type'), 'image/jpeg');
    assert.match(await (await fetch(`${t.base}/video/v10000013/chat`, { headers: cookie })).text(), /^WEBVTT\n\n1\n00:00:00\.000 --> /);
    await t.submit('/saved', '/video/v10000012/keep');
    assert.equal(t.video('v10000012').keep, true);
    await t.submit('/saved', '/video/v10000013/remove');
    assert.ok(!t.files().some((f) => f.includes('A normal day')), 'the video, its description, picture and chat are gone');
    await wait(3000);
    assert.equal(t.video('v10000013').status, 'removed', 'and it isn\u2019t fetched again');
    await t.says('/c/builder', 'deleted here');
  });

  await t.step('keep only the newest', async () => {
    const before = Object.values(t.store().videos).filter((v) => v.login === 'builder' && v.status === 'done' && !v.byHand && v.kind !== 'clip').length;
    assert.ok(before >= 4);
    await t.submit('/c/builder', '/c/builder/options', { keep: 'newest', keepCount: '1' });
    const id = fake.goLive('builder', 'The newest');
    await t.until('a part', () => { const v = t.video(`s${id}`); return v && v.parts && v.parts.length; });
    await wait(2000);
    fake.end('builder', { gone: true });
    await done(`s${id}`);
    await wait(500);
    const left = Object.values(t.store().videos).filter((v) => v.login === 'builder' && v.status === 'done');
    assert.deepEqual(left.map((v) => v.key).sort(), ['cNiceClip-abc_1', 'cOtherClip-xyz2', `s${id}`, 'v10000011', 'v10000012', 'v10000015'].sort(), 'the newest, the one marked Keep, clips, and those added by hand');
    await t.says('/activity', 'only the newest 1 are kept');
  });

  // For looking at the pages without running the app: SHOW_PAGES=1 prints them, packed.
  if (process.env.SHOW_PAGES) {
    fake.goLive('builder', 'Building a castle, live');
    await wait(4000);
    for (const p of ['/', '/now', '/new?channels=builder,nihongo', '/channels', '/c/builder', '/saved', '/video/v10000012', '/v/10000011', '/clip/NiceClip-abc_1', '/settings', '/activity']) console.log(`PAGE ${p} ${zlib.gzipSync((await t.request(p)).html).toString('base64')}`);
    fake.end('builder', { gone: true });
    await wait(3000);
  }

  await t.step('settings: room on the disk, hours, and pausing', async () => {
    await t.submit('/settings', '/settings', { keepFree: '99999' });
    await t.submit('/v/10000031', '/v/10000031');
    await wait(1200);
    assert.equal(t.video('v10000031').status, 'queued');
    await t.says('/', '99999 GB always stay free');
    await t.submit('/settings', '/settings', { keepFree: '1', checkEvery: '120', hoursFrom: '01', hoursTo: '07', speedLimit: '2.5' });
    await done('v10000031');
    const { settings } = t.store();
    assert.deepEqual([settings.checkEvery, settings.hoursFrom, settings.hoursTo, settings.speedLimit], [120, '01', '07', 2.5]);
    const last = fake.downloads[fake.downloads.length - 1].args;
    assert.equal(last[last.indexOf('--limit-rate') + 1], '2.5M');
    await t.submit('/channels', '/c/builder/off');
    const id = fake.goLive('builder', 'While paused');
    await wait(1500);
    assert.equal(t.video(`s${id}`), undefined);
    fake.end('builder');
    await t.submit('/channels', '/c/builder/on');
    await wait(3000);
    assert.equal(t.video(`v2${id}`), undefined, 'streams during a pause aren\u2019t fetched');
  });

  await t.step('Twitch being down is said, and passes', async () => {
    fake.setDown(true);
    await t.until('the message', async () => /Twitch is busy \(503\)/.test(text((await t.request('/now')).html)), 20);
    fake.setDown(false);
    await t.until('it to pass', async () => !/Twitch is busy/.test(text((await t.request('/now')).html)), 20);
  });

  await t.step('stopping a download, and starting with the app', async () => {
    fake.slow.add('10000021');
    await t.submit('/v/10000021', '/v/10000021');
    await t.until('it to run', async () => /Best moments[^%]*\d+%/.test(text((await t.request('/now')).html)));
    await t.stopApp();
    await t.startApp();
    assert.ok(!t.video('v10000021').tries, 'a restart isn\u2019t a failure');
    await done('v10000021');
    await t.submit('/v/10000021', '/v/10000021');
    await t.until('it to run', () => t.video('v10000021').status === 'running');
    await t.submit('/now', '/video/v10000021/remove');
    await wait(500);
    assert.equal(t.video('v10000021').status, 'removed');
  });
  }
  if (!part || part === '3') await inArchives(fake);
  fake.close();
  t.finish();
}

// ---- streams that others kept on YouTube and archive.org ----
const LINKS = ['https://www.youtube.com/playlist?list=PLarchive0001', 'https://www.youtube.com/@BuilderVods', 'https://youtu.be/ccccccccc06', 'https://archive.org/details/twitch-builder-item'];
const archived = () => Object.values(t.store().videos).filter((v) => v.kind === 'archive');
const onList = () => archived().filter((v) => v.status !== 'skipped').sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1)).map((v) => `${v.startedAt.slice(0, 16)} ${v.title}`);
async function makeList(links, more = {}) {
  await t.submit('/archives', '/archives', { links: links.join('\n'), channel: 'builder', ...more });
  await t.until('the list', () => { const l = Object.values(t.store().archives).pop(); return l && l.state === 'ready'; });
  return Object.values(t.store().archives).pop().id;
}
async function inArchives(fake) {
  // A stream that Twitch still has: the archive's copy gets its exact time.
  const recent = fake.videos.find((v) => v.id === '10000013');
  const denver = (iso) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/Denver', year: '2-digit', month: 'numeric', day: 'numeric' }).format(new Date(iso));
  fake.tube.lists['https://www.youtube.com/@BuilderVods/videos'].entries.unshift({ id: 'bbbbbbbbb08', title: `A normal day - Builder VOD ${denver(recent.at)}`, duration: 6 });
  let id = '';
  // The progress for other pages: no cookies, and only when it's switched on.
  const progress = async () => (await (await fetch(`${t.base}/progress`, { redirect: 'manual' })).json()).archives;
  await t.stopApp();
  t.env.SHARE_PROGRESS = 'true';
  await t.startApp();

  await t.step('archives: what the form doesn\u2019t take', async () => {
    const r = await t.submit('/', '/add', { links: `${LINKS[0]} ${LINKS[2]}` });
    assert.match(r.html, /PLarchive0001\nhttps:\/\/www\.youtube\.com\/watch\?v=ccccccccc06<\/textarea>/);
    await t.says(await t.submit('/archives', '/archives', { links: 'https://vimeo.com/1', channel: 'builder' }), 'Paste links to YouTube');
    await t.says(await t.submit('/archives', '/archives', { links: `${LINKS[0]} https://vimeo.com/1`, channel: 'builder' }), 'Not from YouTube or archive.org: https://vimeo.com/1');
    await t.says(await t.submit('/archives', '/archives', { links: LINKS[0], channel: '' }), 'Whose streams are they?');
    await t.says(await t.submit('/archives', '/archives', { links: LINKS[0], channel: 'nobody_here' }), 'Twitch doesn\u2019t know nobody_here');
    assert.equal((await t.request('/archives/0123456789')).status, 404);
  });

  await t.step('archives: a list in the order the streams happened, even when YouTube wants a pause', async () => {
    fake.tube.busy = 2;
    id = await makeList([...LINKS, 'https://www.youtube.com/watch?v=ddddddddd07']);
    assert.equal(fake.tube.busy, 0);
    assert.deepEqual(onList(), [
      '2019-08-18T01:51 Backseat Drivers - Driving Mad!', '2020-07-18T18:56 BUILDER IN THE CUP! LIVE',
      '2020-08-19T18:00 Solo speedruns (part 1)', '2020-08-19T19:00 Solo speedruns (part 2)', '2020-08-20T18:00 Second day',
      '2020-09-16T18:00 One half (1/2)', '2020-09-16T19:00 The other half (2/2)', `${recent.at.slice(0, 16)} A normal day`]);
    assert.equal(t.video('yaaaaaaaaa03').title, 'Solo speedruns (part 1)', 'the one that was put up first');
    assert.equal(t.video('yddddddddd07').error, 'A private video');
    const page = await t.request(`/archives/${id}`);
    for (const want of ['0 of 8 streams saved', 'On hold', 'Season 2020 \u00b7 6 streams', 'Aug 19, 2020', 'Jul 18, 2020, 12:56 PM', '3 videos, and 1 private or deleted', '4 videos, 1 of them known already', 'A private video']) await t.says(page, want);
    await t.says('/activity', 'YouTube asked for a pause');
    // Only the ones without a date, or sharing their day, were asked about one by one.
    assert.deepEqual([...new Set(fake.tube.asked.filter((a) => a.args.includes('--print')).map((a) => a.args[a.args.length - 1].slice(-11)))].sort(), ['aaaaaaaaa01', 'aaaaaaaaa03', 'ccccccccc06', 'ddddddddd07']);
  });

  await t.step('archives: nothing comes before Start; changes by hand', async () => {
    await wait(1500);
    assert.equal(fake.downloads.length, 0);
    await t.says('/', /Builder \u00b7 0 of 8 streams On hold/);
    assert.deepEqual(await progress(), [{ name: 'Builder', saved: 0, streams: 8, state: 'On hold', now: null }]);
    await t.submit(`/archives/${id}`, '/video/yaaaaaaaaa02/edit', { title: 'The <second> day', day: '2020-08-21', time: '09:30' });
    assert.equal(t.video('yaaaaaaaaa02').startedAt, '2020-08-21T15:30:00.000Z');
    await t.says(`/archives/${id}`, 'The <second> day');
    await t.submit(`/archives/${id}`, `/archives/${id}/quality`, { quality: '480p30' });
    assert.ok(archived().filter((v) => v.status === 'queued').every((v) => v.quality === '480p30'));
  });

  await t.step('archives: downloads one at a time, oldest first, with rests, and files them in order', async () => {
    fake.fails.set('aaaaaaaaa03', ['[youtube] aaaaaaaaa03: Sign in to confirm you\u2019re not a bot. Use --cookies']);
    fake.fails.set('bbbbbbbbb04', ['Something odd']);
    let most = 0;
    const count = setInterval(() => { most = Math.max(most, archived().filter((v) => v.status === 'running').length); }, 50);
    await t.submit(`/archives/${id}`, `/archives/${id}/start`);
    await t.until('all of them', () => archived().filter((v) => v.status === 'done').length === 8, 90);
    clearInterval(count);
    assert.equal(most, 1);
    const tried = fake.downloads.map((d) => d.id);
    assert.deepEqual(tried.slice(0, 5), ['twitch_builder_2019-08-17 19-51-46_720p_Backseat Drivers_Driving Mad!.mp4', 'ccccccccc06', 'aaaaaaaaa03', 'aaaaaaaaa03', 'aaaaaaaaa01']);
    assert.equal(tried.filter((x) => x === 'bbbbbbbbb04').length, 2);
    const { args } = fake.downloads.find((d) => d.id === 'aaaaaaaaa01');
    assert.ok(!fake.tube.asked.some((a) => a.args.includes('--ignore-no-formats-error')));
    for (const want of ['--js-runtimes', '--sleep-requests', 'vcodec:h264,res:480,fps:30,acodec:aac']) assert.ok(args.includes(want), want);
    const files = t.files().filter((f) => f.endsWith('.mp4'));
    assert.deepEqual(files.slice(0, 7), [
      'Builder/Season 2019/Builder - S2019E08171951 - Backseat Drivers - Driving Mad!.mp4', 'Builder/Season 2020/Builder - S2020E07181256 - BUILDER IN THE CUP! LIVE.mp4',
      'Builder/Season 2020/Builder - S2020E08191200 - Solo speedruns (part 1).mp4', 'Builder/Season 2020/Builder - S2020E08191300 - Solo speedruns (part 2).mp4', 'Builder/Season 2020/Builder - S2020E08210930 - The second day.mp4',
      'Builder/Season 2020/Builder - S2020E09161200 - One half (1 - 2).mp4', 'Builder/Season 2020/Builder - S2020E09161300 - The other half (2 - 2).mp4']);
    const nfo = t.read(files[3].replace('.mp4', '.nfo'));
    assert.match(nfo, /<aired>2020-08-19<\/aired>/);
    assert.match(nfo, /In this stream, Builder runs\.\n\nKept by Some Fan on YouTube\.\n\nStreamed \u00b7 August 19, 2020\nhttps:\/\/www\.youtube\.com\/watch\?v=aaaaaaaaa01</);
    assert.doesNotMatch(nfo, /AFFILIATED/);
    assert.doesNotMatch(t.read(files[0].replace('.mp4', '.nfo')), /someone@example/, 'nobody\u2019s mail address');
    assert.ok(t.files().includes(files[3].replace('.mp4', '-thumb.jpg')));
    assert.ok(!t.files().some((f) => f.endsWith('.info.json')));
    await t.says(`/archives/${id}`, 'Finished');
    await t.says('/saved', /The <second> day Builder/);
  });

  await t.step('archives: looking again adds only what is new, and doubles are left out', async () => {
    fake.tube.lists['https://www.youtube.com/@BuilderVods/videos'].entries.unshift({ id: 'bbbbbbbbb10', title: 'Late - Builder VOD 9/16/20', duration: 9 }, { id: 'bbbbbbbbb11', title: 'Second day again - Builder VOD 8/21/20', duration: 6 });
    await t.submit(`/archives/${id}`, `/archives/${id}/again`);
    await t.until('the new one', () => (t.video('ybbbbbbbbb10') || {}).status === 'done');
    assert.equal(t.video('ybbbbbbbbb10').episode, 9161400, 'after the two of that day');
    assert.match(t.video('ybbbbbbbbb11').error, /The same stream as \u201cThe <second> day\u201d/);
    assert.equal(fake.downloads.length, 11);
    await t.submit(`/archives/${id}`, '/video/ybbbbbbbbb11/retry');
    await t.until('the double', () => t.video('ybbbbbbbbb11').status === 'done');
  });

  await t.step('archives: Twitch\u2019s own copy isn\u2019t fetched as well, and tidying leaves archives alone', async () => {
    await t.submit('/new?channels=builder', '/new', { live: 'record', past: 'all', keep: 'newest', keepCount: '1' });
    await t.until('a past stream', () => Object.values(t.store().videos).some((v) => v.kind === 'past' && v.status === 'done'));
    await wait(1500);
    assert.equal(t.video('v10000013'), undefined);
    assert.equal(archived().filter((v) => v.status === 'done').length, 10);
    assert.equal(t.files().filter((f) => f.startsWith('Builder/Season 2020/') && f.endsWith('.mp4')).length, 8);
  });

  if (process.env.SHOW_PAGES) for (const p of ['/', '/archives', `/archives/${id}`]) console.log(`PAGE ${p} ${zlib.gzipSync((await t.request(p)).html).toString('base64')}`);

  await t.step('archives: a restart in the middle, and removing a list', async () => {
    fake.tube.lists['https://www.youtube.com/playlist?list=PLarchive0002'] = { title: 'More', entries: [{ id: 'eeeeeeeee01', title: '2021-01-05 New Year', duration: 6 }, { id: 'eeeeeeeee02', title: '2021-01-06 Not this one', duration: 6 }] };
    fake.slow.add('eeeeeeeee01').add('eeeeeeeee02');
    const other = await makeList(['https://www.youtube.com/playlist?list=PLarchive0002', 'https://archive.org/details/an-old-film'], { start: 'now' });
    const film = () => archived().find((v) => v.title === 'An old film');
    assert.deepEqual([film().day, film().guessed], ['2018-03-04', true], 'without a date: when it was put up');
    await t.says(`/archives/${other}`, 'when it was put up');
    await t.until('it to run', () => t.video('yeeeeeeeee01').status === 'running');
    const [first, second] = await progress();
    assert.deepEqual([first.saved, first.state, first.now], [10, 'Finished', null]);
    assert.deepEqual([second.streams, second.state, second.now.title, second.now.streamed], [3, 'Downloading', 'New Year', 'Jan 5, 2021']);
    assert.ok(second.now.doing && second.now.percent >= 0 && second.now.percent <= 100);
    await t.stopApp();
    await t.startApp();
    await wait(300);
    assert.ok(!t.video('yeeeeeeeee01').tries, 'a restart isn\u2019t a failure');
    await done('yeeeeeeeee01');
    await t.until('the next', () => t.video('yeeeeeeeee02').status === 'running');
    await t.submit(`/archives/${other}`, `/archives/${other}/remove`);
    await wait(1500);
    assert.ok(!t.store().archives[other]);
    assert.equal(t.video('yeeeeeeeee01').status, 'done');
    assert.equal(t.video('yeeeeeeeee02').status, 'removed');
    await tidy();
  });
}

// ---- a real Jellyfin ----
async function inJellyfin(fake, image) {
  const jellyfin = 'http://127.0.0.1:8096';
  const docker = (...args) => execFileSync('docker', args).toString();
  await t.step('save a few videos', async () => {
    await t.submit('/new?channels=builder', '/new', { live: 'record', past: 'latest', pastCount: '2', highlights: 'all', clips: 'all', chat: 'subtitles' });
    await t.submit('/new?channels=nihongo', '/new', { live: 'record' });
    const id = fake.goLive('nihongo', 'Recorded & kept');
    for (const key of ['v10000015', 'v10000013', 'v10000021', 'cNiceClip-abc_1', 'cOtherClip-xyz2']) await done(key);
    await t.until('a part', () => { const v = t.video(`s${id}`); return v && v.parts && v.parts.length; });
    await wait(3000);
    fake.end('nihongo', { gone: true });
    await done(`s${id}`);
    await makeList(LINKS, { start: 'now' });
    await t.until('the archives', () => archived().filter((v) => v.status === 'done').length === 7, 60);
  });
  await t.step(`${image} shows them as shows`, async () => {
    docker('run', '-d', '--name', 'test-jellyfin', '-p', '8096:8096', '-e', 'TZ=America/Denver', '-v', `${t.media}:/media:ro`, image);
    try {
      let token = '';
      const call = async (method, p, body) => {
        const r = await fetch(jellyfin + p, { method, headers: { 'Content-Type': 'application/json', Authorization: `MediaBrowser Client="test", Device="test", DeviceId="test", Version="1"${token ? `, Token="${token}"` : ''}` }, body: body === undefined ? undefined : JSON.stringify(body) });
        const answer = await r.text();
        assert.ok(r.ok, `${method} ${p}: ${r.status} ${answer.slice(0, 200)}`);
        return answer ? JSON.parse(answer) : undefined;
      };
      await t.until('Jellyfin to start', () => call('GET', '/Startup/Configuration').then(() => true, () => false), 120);
      await call('POST', '/Startup/Configuration', { UICulture: 'en-US', MetadataCountryCode: 'US', PreferredMetadataLanguage: 'en' });
      await call('GET', '/Startup/User');
      await call('POST', '/Startup/User', { Name: 'test', Password: password });
      await call('POST', '/Startup/Complete');
      token = (await call('POST', '/Users/AuthenticateByName', { Username: 'test', Pw: password })).AccessToken;
      await call('POST', '/Library/VirtualFolders?name=Twitch&collectionType=tvshows&paths=%2Fmedia&refreshLibrary=true', { LibraryOptions: { TypeOptions: ['Series', 'Season', 'Episode'].map((Type) => ({ Type, MetadataFetchers: [], ImageFetchers: [] })) } });
      const items = async () => (await call('GET', '/Items?recursive=true&includeItemTypes=Series,Season,Episode&fields=Path,Overview,Genres,MediaStreams,Chapters')).Items;
      const episodes = async () => (await items()).filter((i) => i.Type === 'Episode' && i.Overview);
      await t.until('Jellyfin to look through the folder', async () => (await episodes()).length === 13, 90);
      const found = await items();
      console.log(found.map((i) => `    ${[i.Type, i.SeriesName, i.ParentIndexNumber, i.IndexNumber, i.Name].filter((x) => x !== undefined).join(' | ')}`).join('\n'));
      const shows = found.filter((i) => i.Type === 'Series');
      assert.deepEqual(shows.map((i) => i.Name).sort(), ['Builder', '\u65e5\u672c\u8a9e']);
      assert.ok(shows.every((i) => i.ImageTags.Primary), 'posters');
      // The archives are in the same show, in the order they happened.
      const old = (await call('GET', `/Shows/${shows.find((i) => i.Name === 'Builder').Id}/Episodes`)).Items.filter((i) => i.ParentIndexNumber && i.ParentIndexNumber < 2021).map((i) => `${i.ParentIndexNumber} ${i.Name}`);
      assert.deepEqual(old, ['2019 Backseat Drivers - Driving Mad!', '2020 BUILDER IN THE CUP! LIVE', '2020 Solo speedruns (part 1)', '2020 Solo speedruns (part 2)', '2020 Second day', '2020 One half (1/2)', '2020 The other half (2/2)']);
      const day = found.find((i) => i.Name === 'A normal day');
      assert.equal(day.SeriesName, 'Builder');
      assert.equal(day.ParentIndexNumber, Number(day.PremiereDate.slice(0, 4)));
      assert.ok(day.ImageTags.Primary, 'its picture');
      assert.deepEqual(day.Genres, ['Minecraft']);
      const subtitle = day.MediaStreams.find((s) => s.Type === 'Subtitle');
      assert.match(`${subtitle.Title} ${subtitle.DisplayTitle}`, /Chat/);
      assert.equal(found.find((i) => i.Name === 'What a jump').ParentIndexNumber, 0);
      assert.ok(found.some((i) => i.Name === 'Recorded & kept'));

      // Connecting with a code…
      await t.submit('/settings', '/settings/jellyfin', { url: `${jellyfin}/web/#/home`, key: undefined, how: 'quick' });
      const code = /class="kt-digits">(\d{6})</.exec((await t.request('/settings')).html)[1];
      await call('POST', `/QuickConnect/Authorize?code=${code}`);
      await t.until('the connection', async () => /Connected to \S+ \(\d+\.\d+/.test(text((await t.request('/settings')).html)), 20);
      // …a new video shows by itself…
      await t.submit('/v/10000012', '/v/10000012');
      await done('v10000012');
      await t.until('Jellyfin to show the new one', async () => (await episodes()).length === 14, 60).catch(async (e) => {
        console.log((await items()).map((i) => `    ${i.Type} ${i.Name} ${Boolean(i.Overview)}`).join('\n'), (await call('GET', '/ScheduledTasks')).filter((x) => x.State !== 'Idle' || /Scan Media/.test(x.Name)).map((x) => `    ${x.Name} ${x.State} ${JSON.stringify(x.LastExecutionResult)}`).join('\n'));
        throw e;
      });
      assert.ok((await episodes()).some((i) => i.Name === 'Building <b>"big"</b> & more: part 1/2'), (await episodes()).map((i) => i.Name).join(' | '));
      // …and with a key.
      await t.submit('/settings', '/settings/jellyfin/off');
      await t.says(await t.submit('/settings', '/settings/jellyfin', { url: jellyfin, key: 'wrong', how: 'key' }), 'doesn\u2019t accept that');
      await call('POST', '/Auth/Keys?app=Twitch');
      const [{ AccessToken }] = (await call('GET', '/Auth/Keys')).Items;
      await t.says(await t.submit('/settings', '/settings/jellyfin', { url: jellyfin, key: AccessToken, how: 'key' }), 'Connected to');
      assert.ok(!(await t.request('/settings')).html.includes(AccessToken), 'the key is never shown');
    } catch (e) { console.error(docker('logs', '--tail', '40', 'test-jellyfin')); throw e; } finally { docker('rm', '-f', 'test-jellyfin'); }
  });
  fake.close();
}

main().catch((e) => { console.error(e); t.failures += 1; t.finish(); });

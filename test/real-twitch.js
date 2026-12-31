'use strict';
// ============================================================================
// real-twitch.js — a short try with the real Twitch and the real tools, in the
// same kind of container servers use (node:22-alpine): the app installs
// streamlink and yt-dlp, downloads 20 seconds of a NASA stream with its chat and
// one clip, and records whoever is live for half a minute in the smallest quality;
// and asks YouTube and archive.org for a list.
// Nothing is kept. Run it by hand: it depends on Twitch being up.
// ============================================================================
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { Tester, wait, text } = require('./browser');

const t = new Tester('/tmp/real', 8102, { TICK_MS: '20000', TZ: 'UTC' });
const ask = async (query) => (await (await fetch('https://gql.twitch.tv/gql', { method: 'POST', headers: { 'Client-ID': 'kimne78kx3ncx6brgo4mv6wki5h1ko', 'Content-Type': 'application/json' }, body: JSON.stringify({ query }) })).json()).data;

async function main() {
  await t.startApp();
  await t.signUp('a-password-for-the-test');
  await t.submit('/settings', '/settings', { keepFree: '1' });
  const ready = await t.step('the app installs its tools', async () => {
    await t.until('streamlink and yt-dlp', async () => (await (await fetch(`${t.base}/health`)).json()).tools, 300);
    console.log(`    ${/streamlink \S+ and yt-dlp \S+/.exec(text((await t.request('/settings')).html))[0]}`);
  });
  if (!ready) return t.finish();
  await Promise.all([
    t.step('part of a past stream, with chat', async () => {
      const list = (await ask('query{ user(login:"nasa"){ videos(first:1,type:ARCHIVE,sort:TIME){ edges{ node{ id } } } } }')).user.videos.edges;
      const { id } = list[0].node;
      await t.submit(`/v/${id}`, `/v/${id}`, { quality: '360p30', from: '0:10:00', to: '0:10:20', chat: 'subtitles' });
      await t.until('it to be saved', () => ['done', 'failed', 'skipped'].includes((t.video(`v${id}`) || {}).status), 150);
      const v = t.video(`v${id}`);
      assert.equal(v.status, 'done', v.error);
      const p = t.probe(v.file);
      console.log(`    ${v.file}: ${p.format.duration} s, ${p.streams.map((s) => `${s.codec_name}${s.height ? ` ${s.height}p` : ''}`).join(', ')}`);
      assert.ok(Math.abs(Number(p.format.duration) - 20) < 13);
      assert.equal(p.streams.find((s) => s.codec_type === 'video').codec_name, 'h264');
      assert.match(t.read(v.file.replace('.mp4', '.Chat.en.srt')), /-->/);
    }),
    t.step('a clip', async () => {
      const slug = (await ask('query{ user(login:"nasa"){ clips(first:1,criteria:{period:ALL_TIME,sort:VIEWS_DESC}){ edges{ node{ slug } } } } }')).user.clips.edges[0].node.slug;
      await t.submit(`/clip/${slug}`, `/clip/${slug}`);
      await t.until('it to be saved', () => ['done', 'failed', 'skipped'].includes((t.video(`c${slug}`) || {}).status), 120);
      const v = t.video(`c${slug}`);
      assert.equal(v.status, 'done', v.error);
      console.log(`    ${v.file}: ${t.probe(v.file).format.duration} s`);
    }),
    t.step('a live stream', async () => {
      const { login } = (await ask('query{ streams(first:3){ edges{ node{ broadcaster{ login } } } } }')).streams.edges[0].node.broadcaster;
      await t.submit(`/new?channels=${login}`, `/c/${login}/record`, { quality: '160p30', chat: 'subtitles' });
      const mine = () => Object.values(t.store().videos).find((v) => v.kind === 'live');
      await t.until('the first part', () => mine().parts.length, 60);
      await wait(35000);
      await t.submit('/now', `/video/${mine().key}/stop`);
      await t.until('it to be saved', () => mine().status !== 'running', 60);
      assert.equal(mine().status, 'done', mine().error);
      const p = t.probe(mine().file);
      console.log(`    ${p.format.duration} s in ${mine().recorded}, ${p.streams.map((s) => `${s.codec_name}${s.height ? ` ${s.height}p` : ''}`).join(', ')}, chat: ${t.files().some((f) => f.endsWith('.Chat.en.srt') && f.startsWith(mine().file.replace('.mp4', '')))}`);
      assert.ok(Number(p.format.duration) > 8);
    }),
  ]);
  await Promise.all([t.step('a video from archive.org, filed with a creator', async () => {
    await t.submit('/archives', '/archives', { links: 'https://archive.org/details/Cops1922', channel: 'nasa', start: 'now', quality: '480p30' });
    const mine = () => Object.values(t.store().videos).find((v) => v.kind === 'archive');
    await t.until('it to be saved', () => mine() && ['done', 'failed', 'skipped'].includes(mine().status), 200);
    assert.equal(mine().status, 'done', mine().error);
    console.log(`    ${mine().file}: ${t.probe(mine().file).format.duration} s`);
    assert.ok(t.files().includes(mine().file.replace('.mp4', '.nfo')));
  }), t.step('YouTube and archive.org list what they have', async () => {
    const folder = path.join(t.data, 'tools');
    const bin = path.join(folder, fs.readdirSync(folder).sort().pop(), 'bin');
    const code = `const s = require('./app/lib/sources'); const tools = require('./app/lib/tools');
      tools.start().then(async () => {
        const [playlist, video, item] = s.parse('https://www.youtube.com/playlist?list=PLzH6n4zXuckpfMu_4Ff8E7Z1behQks5ba https://youtu.be/BaW_jenozKc https://archive.org/details/Cops1922').found;
        const asked = async (what) => { try { return await what(); } catch (e) { if (e.pause) return e.message; throw e; } };
        const [a, b] = [await asked(() => s.list(playlist)), await asked(() => s.lookUp(video.url))];
        console.log(JSON.stringify([a.videos ? [a.name, a.videos.length, a.videos[0].original, a.videos[0].seconds] : a, b, (await s.list(item)).videos]));
      }).catch((e) => { console.error(e); process.exit(1); });`;
    const [playlist, video, item] = JSON.parse(execFileSync(process.execPath, ['-e', code], { env: { ...process.env, TOOLS_DIR: bin, DATA_DIR: '/tmp/none' } }).toString());
    // YouTube often doesn't talk to test computers; that isn't the app's fault.
    console.log(`    YouTube: ${JSON.stringify(playlist)}\n    a video in YouTube: ${JSON.stringify(video)}\n    archive.org: ${item.map((v) => `${v.original} ${v.seconds} s in ${v.known.day}`).join(', ')}`);
    assert.ok(item.length && item.every((v) => /^https:\/\/archive\.org\/download\//.test(v.file)));
  })]);
  t.finish();
}
main().catch((e) => { console.error(e); t.failures += 1; t.finish(); });

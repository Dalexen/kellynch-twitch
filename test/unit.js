'use strict';
// Tests of the parts that need neither Twitch nor files: links, choices, names, chat.
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
process.env.DATA_DIR = `${os.tmpdir()}/kt-unit`;
process.env.TZ = 'America/Denver';
const links = require('../app/lib/links');
const rules = require('../app/lib/rules');
const chat = require('../app/lib/chat');
const jf = require('../app/lib/jellyfin');
const twitch = require('../app/lib/twitch');
const { explain } = require('../app/lib/engine');
const sources = require('../app/lib/sources');

test('links people paste', () => {
  const channel = (login) => ({ kind: 'channel', login });
  for (const [text, want] of [
    ['https://www.twitch.tv/grian', channel('grian')], ['twitch.tv/Grian/', channel('grian')], ['https://m.twitch.tv/grian/videos?filter=archives&sort=time', channel('grian')],
    ['@Grian', channel('grian')], ['some_name1', channel('some_name1')], ['https://www.twitch.tv/popout/grian/chat', channel('grian')], ['https://player.twitch.tv/?channel=grian&parent=x', channel('grian')],
    ['https://www.twitch.tv/videos/2973445278', { kind: 'video', id: '2973445278', from: 0 }], ['https://www.twitch.tv/videos/2973445278?t=1h2m3s', { kind: 'video', id: '2973445278', from: 3723 }],
    ['https://www.twitch.tv/grian/video/123456789', { kind: 'video', id: '123456789', from: 0 }], ['https://player.twitch.tv/?video=v123456789', { kind: 'video', id: '123456789', from: 0 }],
    ['https://clips.twitch.tv/KindSpinelessElk-8aTBXeeR', { kind: 'clip', slug: 'KindSpinelessElk-8aTBXeeR' }], ['https://www.twitch.tv/grian/clip/KindElk_1-x?filter=clips', { kind: 'clip', slug: 'KindElk_1-x' }],
    ['https://clips.twitch.tv/embed?clip=KindElk', { kind: 'clip', slug: 'KindElk' }],
    ['https://www.twitch.tv/directory/game/Minecraft', null], ['https://www.youtube.com/@Grian', null], ['https://twitch.tv.example.com/grian', null], ['https://nottwitch.tv/grian', null], ['javascript:alert(1)', null], ['https://www.twitch.tv/', null], ['a', null],
  ]) assert.deepEqual(links.parseOne(text), want, text);
  const p = links.parse('https://twitch.tv/grian, grian\nhttps://twitch.tv/mumbo  https://example.com/x');
  assert.deepEqual(p.found.map((f) => f.login), ['grian', 'mumbo']);
  assert.deepEqual(p.unknown, ['https://example.com/x']);
});

test('times', () => {
  for (const [t, s] of [['1:02:03', 3723], ['2:03', 123], ['90m', 5400], ['1h', 3600], ['1h2m3s', 3723], ['45', 45], ['', null], ['soon', null], ['1:2:3:4', null]]) assert.equal(links.seconds(t), s, t);
  assert.equal(links.clock(3723), '1:02:03');
  assert.equal(links.clock(0), '0:00:00');
});

test('options from a form are made safe', () => {
  const o = rules.clean({ live: 'nonsense', past: 'latest', pastCount: '500', pastSince: '2026-1-1', quality: '__proto__', keepDays: '', clips: 'week', clipCount: '-3', minMinutes: '10.4', chapters: undefined, onlyTitle: '  a   b ' });
  assert.equal(o.live, 'both'); assert.equal(o.pastCount, 100); assert.equal(o.pastSince, ''); assert.equal(o.quality, 'best');
  assert.equal(o.keepDays, 30); assert.equal(o.clipCount, 1); assert.equal(o.minMinutes, 10); assert.equal(o.chapters, false); assert.equal(o.onlyTitle, 'a b');
  assert.deepEqual(rules.clean(rules.clean({})), rules.clean({}));
  assert.equal(rules.clean({}).chapters, true);
});

test('which streams the options want', () => {
  const o = (x) => rules.clean(x);
  const s = { title: 'Hermitcraft RERUN!', games: ['Minecraft', 'Just Chatting'], seconds: 3600 };
  assert.equal(rules.refused(o({}), s), '');
  assert.equal(rules.refused(o({ onlyTitle: 'evo, hermit' }), s), '');
  assert.match(rules.refused(o({ onlyTitle: 'evo' }), s), /none of these words/);
  assert.match(rules.refused(o({ skipTitle: 'rerun' }), s), /to skip/);
  assert.equal(rules.refused(o({ onlyGame: 'minecraft' }), s), '');
  assert.match(rules.refused(o({ onlyGame: 'Chess' }), s), /Not one of these/);
  assert.match(rules.refused(o({ skipGame: 'just chatting' }), s), /game to skip/);
  assert.match(rules.refused(o({ minMinutes: 61 }), s), /Shorter/);
  assert.match(rules.refused(o({ maxMinutes: 59 }), s), /Longer/);
  assert.equal(rules.refused(o({ minMinutes: 61 }), { title: 'x' }), '', 'an unknown length is fine');
});

test('past streams and what is kept', () => {
  const v = [5, 4, 3, 2, 1].map((d) => ({ at: `2026-12-0${d}T10:00:00Z` }));
  assert.equal(rules.choosePast(rules.clean({}), v).length, 0);
  assert.deepEqual(rules.choosePast(rules.clean({ past: 'latest', pastCount: 2 }), v), v.slice(0, 2));
  assert.equal(rules.choosePast(rules.clean({ past: 'since', pastSince: '2026-12-03' }), v).length, 3);
  assert.equal(rules.choosePast(rules.clean({ past: 'since' }), v).length, 0);
  assert.equal(rules.choosePast(rules.clean({ past: 'all' }), v).length, 5);
  const now = Date.parse('2026-12-10T00:00:00Z');
  const saved = [1, 2, 3, 4].map((d) => ({ id: d, startedAt: `2026-12-0${d}T10:00:00Z`, savedAt: `2026-12-0${d}T12:00:00Z`, keep: d === 1 }));
  assert.deepEqual(rules.chooseExpired(rules.clean({}), saved, now), []);
  assert.deepEqual(rules.chooseExpired(rules.clean({ keep: 'newest', keepCount: 2 }), saved, now).map((x) => x.id), [2]);
  assert.deepEqual(rules.chooseExpired(rules.clean({ keep: 'days', keepDays: 7 }), saved, now).map((x) => x.id), [2]);
});

test('the quality to record', () => {
  const all = ['audio_only', '160p', '360p', '480p', '720p60', '1080p60', 'worst', 'best'];
  for (const [q, want] of [['best', '1080p60'], ['720p60', '720p60'], ['720p30', '480p'], ['480p30', '480p'], ['160p30', '160p'], ['audio', 'audio_only']]) assert.equal(rules.pickStream(all, q), want, q);
  assert.equal(rules.pickStream(['1080p60', 'worst', 'best'], '480p30'), '1080p60', 'a channel with one quality only');
  assert.equal(rules.pickStream(['best', 'worst'], '480p30'), 'best');
  assert.equal(rules.pickStream([], 'best'), '');
});

test('file names', () => {
  assert.equal(jf.fileName('Part 1/2: "The <End>"? \u0007 yes...'), 'Part 1 - 2 - The End yes');
  assert.ok(Buffer.byteLength(jf.fileName('\u{1F600}'.repeat(100), 130)) <= 130);
  assert.doesNotMatch(jf.fileName('\u{1F600}'.repeat(100), 130), /\ufffd/);
  assert.equal(jf.fileName('../../etc/passwd'), 'etc - passwd');
  assert.equal(jf.showName('Grian', 'grian'), 'Grian');
  assert.equal(jf.showName('\u65e5\u672c\u8a9e', 'nihongo'), '\u65e5\u672c\u8a9e (nihongo)');
  const v = { kind: 'past', channel: 'Grian', login: 'grian', title: 'Playing a Scawy Game', startedAt: '2026-12-30T21:03:32Z' };
  const p = jf.place(v, () => false);
  assert.equal(p.base, 'Grian/Season 2026/Grian - S2026E12301403 - Playing a Scawy Game');
  assert.equal(jf.place(v, (s, e) => e === 12301403).episode, 12301404, 'two streams in one minute');
  assert.ok(jf.place({ ...v, startedAt: '2026-01-02T10:00:00Z' }, () => false).base.includes('S2026E01020300'), 'the month always has two digits');
  assert.equal(jf.place({ ...v, kind: 'clip' }, (s, e) => e < 3).base, 'Grian/Season 00/Grian - S00E003 - Playing a Scawy Game');
  assert.equal(jf.place({ ...v, title: '???' }, () => false).base.endsWith(' - Untitled'), true);
});

test('chat lines and subtitles', () => {
  assert.deepEqual(chat.parseLine('@badge-info=;display-name=Some\\sOne;user-id=1 :someone!someone@someone.tmi.twitch.tv PRIVMSG #grian :hello : there'), { name: 'Some One', text: 'hello : there' });
  assert.deepEqual(chat.parseLine(':a!a@a.tmi.twitch.tv PRIVMSG #grian :\u0001ACTION waves\u0001'), { name: 'a', text: 'waves' });
  assert.equal(chat.parseLine(':tmi.twitch.tv 001 justinfan1 :Welcome'), null);
  const srt = chat.subtitles([{ at: 1.2, name: 'A', text: 'one' }, { at: 3, name: 'B', text: 'two <b>--> x' }, { at: 30, name: 'C', text: 'later' }], { show: 5 });
  assert.equal(srt, '1\n00:00:01,000 --> 00:00:03,000\nA: one\n\n2\n00:00:03,000 --> 00:00:06,000\nA: one\nB: two \u2039b\u203a--\u203a x\n\n3\n00:00:06,000 --> 00:00:08,000\nB: two \u2039b\u203a--\u203a x\n\n4\n00:00:30,000 --> 00:00:35,000\nC: later\n');
  const many = chat.subtitles(Array.from({ length: 50 }, (_, i) => ({ at: 0.5, name: 'n', text: String(i) })));
  assert.equal(many.split('\n').length, 2 + 5 + 1, 'a busy second shows the newest five');
  assert.equal(chat.subtitles([]), '');
});

test('reading Twitch\u2019s answers', () => {
  assert.equal(twitch.streamOf({ previewThumbnailURL: 'https://vod-secure.twitch.tv/_404/404_processing_1920x1080.png', animatedPreviewURL: 'https://x.cloudfront.net/9a3c80c3a5bb48808dc9_the_burnt1_321832520414_1798672172/storyboards/1-strip-0.jpg' }), '321832520414');
  assert.equal(twitch.streamOf({}), '');
  assert.deepEqual(explain('ERROR: [twitch:vod] 12: This video is only available to subscribers'), { text: 'Only for the channel\u2019s subscribers', final: true });
  assert.equal(explain('WARNING: x\nERROR: [twitch:vod] v12: Unable to download: timed out\n').text, 'Unable to download: timed out');
});

test('links to archives', () => {
  const yt = 'https://www.youtube.com';
  for (const [text, want] of [
    [`${yt}/playlist?list=PLIsLg1EM6LgyoeavEu3RO5WO-aNxFEup3`, 'playlist PLIsLg1EM6LgyoeavEu3RO5WO-aNxFEup3'], [`${yt}/@TheGrumboArchive/videos`, 'channel @TheGrumboArchive videos'], [`${yt}/@GrianFanmadeVodArchive`, 'channel @GrianFanmadeVodArchive videos,streams'],
    [`${yt}/channel/UC1234567890abcdefghijkl/streams`, 'channel channel/UC1234567890abcdefghijkl streams'], [`${yt}/watch?v=E1wyo1vJQfk&list=PLxxxxxxxxxxxx&index=2`, 'video E1wyo1vJQfk'], ['youtu.be/E1wyo1vJQfk?si=x', 'video E1wyo1vJQfk'], [`${yt}/live/E1wyo1vJQfk`, 'video E1wyo1vJQfk'],
    ['https://archive.org/details/twitch-grianmc-2025-08-17-21-16-01-720p-phasmophobia-ghost-time', 'item twitch-grianmc-2025-08-17-21-16-01-720p-phasmophobia-ghost-time'],
    [`${yt}/`, null], [`${yt}/feed/history`, null], [`${yt}/watch?v=short`, null], ['https://archive.org/search?query=x', null], ['https://youtube.com.example.com/@x', null], ['https://www.twitch.tv/grian', null], [`${yt}/@%zz`, null],
  ]) { const [one] = sources.parse(text).found; assert.equal(one ? [one.kind, one.id, ...(one.tabs ? [one.tabs.join()] : [])].join(' ') : null, want, text); }
  assert.deepEqual(sources.parse(`${yt}/@a_b, ${yt}/@a_b\nand https://example.com/x`), { found: [{ site: 'youtube', kind: 'channel', id: '@a_b', url: `${yt}/@a_b`, tabs: ['videos', 'streams'] }], unknown: ['https://example.com/x'] });
});

test('dates and titles the way archives write them', () => {
  const read = (t, o) => { const r = sources.readTitle(t, ['Grian', 'grian'], o); return [r.day, r.time, r.part, r.title].join('|'); };
  for (const [text, want] of [
    ['[8-19-26] Solo speedruns', '2026-08-19||0|Solo speedruns'], ['[10-31-25] - R.E.P.O Update /w GIGS!', '2025-10-31||0|R.E.P.O Update /w GIGS!'],
    ['Hermycwaft - Grian VOD 9/16/26 (2/2)', '2026-09-16||2|Hermycwaft (2/2)'], ['Final life combat matches - Grian VOD 12/22/26 [FINAL LIFE SPOILERS]', '2026-12-22||0|Final life combat matches [FINAL LIFE SPOILERS]'],
    ['Minecraft then DND! / GIGGS DND: Episode 11 - MR WIZARD / Heartfall! - Grian VOD 10/15/26', '2026-10-15||0|Minecraft then DND! / GIGGS DND: Episode 11 - MR WIZARD / Heartfall!'],
    ['2025-08-17 A day', '2025-08-17||0|A day'], ['Fun (2025.08.17 19:51)', '2025-08-17|19:51:00|0|Fun'], ['Stream of June 7, 2020', '2020-06-07||0|Stream of'], ['Farming, 7th June 2020', '2020-06-07||0|Farming'],
    ['MCC PRIDE 2021: LIVE! [Pink Parrots]', '||0|MCC PRIDE 2021: LIVE! [Pink Parrots]'], ['The 1.20 UPDATE!', '||0|The 1.20 UPDATE!'], ['MCC 26: HALLOWEEN', '||0|MCC 26: HALLOWEEN'], ['Speedrun 13:45.20 record', '||0|Speedrun 13:45.20 record'], ['25/12/26 Christmas', '2026-12-25||0|Christmas'],
  ]) assert.equal(read(text), want, text);
  assert.equal(sources.dayFirst(['1/9/26', '16/9/26']), true);
  assert.equal(sources.dayFirst(['1/9/26', '9/16/26']), false);
  assert.equal(read('Farm 1/9/26', { first: true }), '2026-09-01||0|Farm');
  assert.deepEqual(sources.readFileName('twitch_grianmc_2025-08-17 19-51-46_720p_Backseat Drivers_Driving Gem Mad!.mp4'), { title: 'Backseat Drivers - Driving Gem Mad!', day: '2025-08-17', time: '19:51:46', part: 0 });
  assert.equal(sources.plainAbout('Originally streamed on the 11th of November\nhttps://www.twitch.tv/grian\n\nI AM NOT AFFILIATED WITH GRIAN\n\n00:05:23 Stream starts\nIn this stream, Grian plays golf!\nChat archive: https://x.y'), 'In this stream, Grian plays golf!');
});

test('streams of one day in order', () => {
  const v = (key, day, title, published, part = 0) => ({ key, day, title, published, part });
  const got = (list, before) => sources.arrange(list, before).sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1)).map((x) => `${x.key} ${x.startedAt.slice(5, 16)} ${x.title}`);
  assert.deepEqual(got([v('a', '2026-08-19', 'Solo', 20), v('b', '2026-08-19', 'Solo', 10), v('c', '2026-01-02', 'Other', 5)]), ['c 01-02T19:00 Other', 'b 08-19T18:00 Solo (part 1)', 'a 08-19T19:00 Solo (part 2)']);
  assert.deepEqual(got([v('a', '2026-09-16', 'X (2/2)', 1, 2), v('b', '2026-09-16', 'Y (1/2)', 2, 1)], () => 1), ['b 09-16T19:00 Y (1/2)', 'a 09-16T20:00 X (2/2)']);
});

test('what YouTube says when something is wrong', () => {
  assert.ok(sources.wantsPause('ERROR: [youtube] x: Sign in to confirm you\u2019re not a bot. Use --cookies'));
  assert.ok(sources.wantsPause('HTTP Error 429: Too Many Requests'));
  assert.ok(!sources.wantsPause('ERROR: [youtube] x: Private video'));
  assert.equal(sources.reason('WARNING: x\nERROR: [youtube] abc: Private video. Sign in if you\'ve been granted access'), 'A private video');
  assert.equal(sources.reason('ERROR: [youtube] abc: Something new'), 'Something new');
});

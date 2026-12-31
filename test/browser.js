'use strict';
// A small browser for the tests: runs the app, keeps cookies, reads each form from the page and sends it back.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const unescape = (t) => t.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&middot;/g, '\u00b7').replace(/&hellip;/g, '\u2026').replace(/&amp;/g, '&');
const attribute = (tag, name) => { const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag); return m ? unescape(m[1]) : undefined; };
const text = (html) => unescape(html.replace(/<option[\s\S]*?<\/option>/g, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ');

class Tester {
  constructor(root, port, env) {
    this.root = path.resolve(root);
    fs.rmSync(this.root, { recursive: true, force: true });
    this.data = path.join(this.root, 'data');
    this.media = path.join(this.root, 'media');
    for (const d of [this.data, this.media]) fs.mkdirSync(d, { recursive: true });
    this.base = `http://127.0.0.1:${port}`;
    this.env = { ...process.env, WEB_PORT: String(port), DATA_DIR: this.data, MEDIA_DIR: this.media, ...env };
    this.cookies = new Map();
    this.log = '';
    this.failures = 0;
  }

  async until(what, check, seconds = 30) {
    for (const end = Date.now() + seconds * 1000; Date.now() < end; await wait(200)) if (await check()) return;
    throw new Error(`Waited ${seconds} seconds for: ${what}\n---- the app's log\n${this.log.slice(-2500)}`);
  }

  // One part of the test. If it fails, the rest still runs, to show everything that's wrong in one go.
  async step(name, run) {
    const at = Date.now();
    try { await run(); console.log(`ok   ${name} (${((Date.now() - at) / 1000).toFixed(1)} s)`); return true; } catch (e) { this.failures += 1; console.log(`FAIL ${name}\n${e.stack}`); return false; }
  }

  async startApp() {
    this.app = spawn(process.execPath, ['app/server.js'], { env: this.env, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const s of [this.app.stdout, this.app.stderr]) s.on('data', (d) => { this.log += d; });
    await this.until('the app to start', () => fetch(`${this.base}/health`).then((r) => r.ok, () => false));
  }

  async stopApp() {
    const ended = new Promise((r) => this.app.once('exit', r));
    this.app.kill('SIGTERM');
    return ended;
  }

  async request(p, init = {}) {
    const r = await fetch(this.base + p, { ...init, redirect: 'manual', headers: { ...init.headers, cookie: [...this.cookies].map(([n, v]) => `${n}=${v}`).join('; ') } });
    for (const c of r.headers.getSetCookie()) { const [, n, v] = /^([^=]+)=([^;]*)/.exec(c); this.cookies.set(n, v); }
    const to = r.headers.get('location');
    if (to !== null) return this.request(to.replace(this.base, '').replace(/#.*/, ''));
    return { status: r.status, path: p, html: await r.text() };
  }

  // Send a form from a page, as it stands there, with these changes (undefined: leave that field out).
  async submit(page, action, changes = {}) {
    const { html, path: at } = await this.request(page);
    const form = [...html.matchAll(/<form\b[^>]*>[\s\S]*?<\/form>/g)].map(([f]) => f).find((f) => attribute(/^<form[^>]*>/.exec(f)[0], 'action') === action);
    assert.ok(form, `${page} has a form for ${action}: ${text(html).slice(0, 800)}`);
    const fields = new URLSearchParams();
    for (const [tag] of form.matchAll(/<input\b[^>]*>/g)) {
      const name = attribute(tag, 'name');
      if (name === undefined || (/^(checkbox|radio)$/.test(attribute(tag, 'type') || '') && !/\schecked/.test(tag))) continue;
      fields.append(name, attribute(tag, 'value') ?? '');
    }
    for (const [, tag, options] of form.matchAll(/(<select\b[^>]*>)([\s\S]*?)<\/select>/g)) {
      const list = [...options.matchAll(/<option\b[^>]*>/g)].map(([o]) => o);
      fields.append(attribute(tag, 'name'), attribute(list.find((o) => /\sselected/.test(o)) || list[0], 'value'));
    }
    for (const [name, value] of Object.entries(changes)) { fields.delete(name); if (value !== undefined) fields.append(name, value); }
    return this.request(action, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', referer: this.base + at }, body: fields.toString() });
  }

  async says(page, want) {
    const shown = text(typeof page === 'string' ? (await this.request(page)).html : page.html);
    if (want instanceof RegExp) assert.match(shown, want); else assert.ok(shown.includes(want), `"${want}" isn't in: ${shown.slice(0, 1500)}`);
    return shown;
  }

  async signUp(password) { await this.submit('/welcome', '/welcome', { how: 'own', password, confirm: password }); await this.request('/welcome'); }
  store() { return JSON.parse(fs.readFileSync(path.join(this.data, 'twitch.json'), 'utf8')); }
  video(key) { return this.store().videos[key]; }
  files(dir = this.media) { return fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => !f.startsWith('.working') && fs.statSync(path.join(dir, f)).isFile()).sort(); }
  read(file) { return fs.readFileSync(path.join(this.media, file), 'utf8'); }
  probe(file) { return JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-show_chapters', '-of', 'json', path.join(this.media, file)]).toString()); }

  finish() {
    console.log(this.failures ? `${this.failures} failed.\n\n---- the app's log ----\n${this.log.slice(-6000)}` : 'Everything works.');
    if (this.app) this.app.kill('SIGKILL');
    process.exit(this.failures ? 1 : 0);
  }
}
module.exports = { Tester, wait, text };

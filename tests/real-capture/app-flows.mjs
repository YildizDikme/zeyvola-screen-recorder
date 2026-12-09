#!/usr/bin/env node
// The real app with the real Swift helper, driven like a user would: what is left after a
// recording ends badly. Usage test, 2026-12-10 (each scenario failed then):
//   cokme       the app is killed mid-recording; the next start adds the recording to its project
//               and says so
//   iptal       a cancelled recording leaves no files and no project made for it
//   erken-bitir Finish while the recording is still being prepared: a plain notice, no project
//   cok-kisa    Finish 0.2 s into the recording: a saved recording or a plain "too short" notice;
//               never a helper error, never an empty project
//
//   node tests/real-capture/app-flows.mjs [--only cokme,iptal,…] [--bundle <app>] [--keep]
//
// Needs a build (`pnpm --filter @zeyvola/desktop build`), the helper (`pnpm native:mac`) and the
// development bundle with the screen recording permission (`pnpm start` once; see README.md).
// The app runs with a temporary home (ZEYVOLA_TEST_HOME): your own projects and settings are never
// read. Only a still test window that this script opens is recorded; the recordings are deleted at
// the end (--keep leaves them and prints where). The app is driven over the DevTools remote debugging
// protocol on 127.0.0.1 with the same calls its interface makes.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const appDir = join(root, 'apps', 'desktop');
const argv = process.argv.slice(2);
const opt = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : fallback; };
const ALL = ['cokme', 'iptal', 'erken-bitir', 'cok-kisa'];
const only = opt('--only', null)?.split(',') ?? ALL;
const keep = argv.includes('--keep');
const bundle = opt('--bundle', join(appDir, '.dev-app', 'Zeyvola Geliştirme.app'));
const helper = join(root, 'native', 'recorder-macos', 'bin', 'zeyvola-recorder');

if (process.platform !== 'darwin') { console.error('Yalnızca macOS.'); process.exit(2); }
for (const s of only) if (!ALL.includes(s)) { console.error(`Bilinmeyen senaryo: ${s} (${ALL.join(', ')})`); process.exit(2); }
if (!existsSync(bundle)) { console.error('Geliştirme uygulaması yok: önce `pnpm start` ile bir kez oluşturun.'); process.exit(1); }
if (!existsSync(helper)) { console.error('Kayıt yardımcısı yok: önce `pnpm native:mac`.'); process.exit(1); }
if (!existsSync(join(appDir, 'dist', 'main', 'main.cjs'))) { console.error('Uygulama derlenmemiş: önce `pnpm --filter @zeyvola/desktop build`.'); process.exit(1); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nfc = (s) => s.normalize('NFC');
const checks = [];
const check = (scenario, what, ok, detail = '') => {
  checks.push({ scenario, what, ok: !!ok, detail });
  console.log(`${ok ? '  ✓' : '  ✗'} ${what}${detail ? ` — ${detail}` : ''}`);
};

function processes() {
  return execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).split('\n').map((l) => l.trim()).filter(Boolean)
    .map((l) => { const i = l.indexOf(' '); return { pid: Number(l.slice(0, i)), cmd: l.slice(i + 1) }; });
}
const appPids = (port) => processes().filter((p) => p.cmd.includes(`--remote-debugging-port=${port}`) && !p.cmd.includes('--type=')).map((p) => p.pid);
const helperPids = () => processes().filter((p) => p.cmd.startsWith(helper)).map((p) => p.pid);
const freePort = () => new Promise((res) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });

/** A still window with synthetic content to record; returns its capture source id. */
async function openTestWindow(work) {
  const dir = join(work, 'test-window');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'zeyvola-sinama-penceresi', private: true, main: 'main.cjs' }));
  writeFileSync(join(dir, 'main.cjs'), `const { app, BrowserWindow } = require('electron');
app.whenReady().then(() => {
  const w = new BrowserWindow({ width: 520, height: 360, x: 80, y: 120, title: 'Sınama penceresi', backgroundColor: '#226a4a' });
  w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<title>Sınama penceresi</title><body style="margin:0;background:#226a4a;color:#fff;font:40px sans-serif;display:grid;place-items:center;height:100vh">Sınama penceresi</body>'));
  w.webContents.once('did-finish-load', () => process.stdout.write(w.getMediaSourceId() + '\\n'));
});
`);
  const electron = createRequire(join(appDir, 'package.json'))('electron');
  const child = spawn(electron, [dir], { stdio: ['ignore', 'pipe', 'ignore'] });
  const id = await new Promise((res, rej) => {
    let out = '';
    child.stdout.on('data', (d) => { out += d; if (out.includes('\n')) res(out.trim()); });
    child.on('exit', () => rej(new Error('test window closed')));
    setTimeout(() => rej(new Error('test window did not open')), 20_000);
  });
  return { id, close: () => child.kill() };
}

async function launch(home, label) {
  const port = await freePort();
  execFileSync('open', ['-n', bundle, '--env', `ZEYVOLA_TEST_HOME=${home}`, '--stdout', join(home, `${label}.out`), '--stderr', join(home, `${label}.err`),
    '--args', appDir, `--remote-debugging-port=${port}`]);
  for (let i = 0; i < 150; i++) {
    await sleep(200);
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === 'page' && /index\.html/.test(t.url));
      if (page) return { port, ...(await devtools(page.webSocketDebuggerUrl)) };
    } catch { /* not up yet */ }
  }
  throw new Error('the app did not start');
}

async function devtools(url) {
  const ws = new WebSocket(url);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let n = 0;
  const pending = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); pending.get(m.id)?.(m); pending.delete(m.id); };
  const evaluate = async (expression) => {
    const id = ++n;
    const reply = new Promise((r) => pending.set(id, r));
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
    const m = await reply;
    if (m.result?.exceptionDetails) throw new Error(m.result.exceptionDetails.exception?.description ?? 'evaluate failed');
    return m.result?.result?.value;
  };
  // The renderer's bridge gives errors without the IPC prefix, as the interface shows them.
  const invoke = (channel, payload) => evaluate(`window.zeyvola.invoke(${JSON.stringify(channel)}, ${JSON.stringify(payload ?? null)})`);
  return { evaluate, invoke, close: () => ws.close() };
}

async function quit(app) {
  app.close();
  for (const pid of appPids(app.port)) try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ }
  for (let i = 0; i < 50 && appPids(app.port).length; i++) await sleep(100);
}

async function untilPhase(app, phases, ms = 20_000) {
  const t0 = Date.now();
  let s;
  while (Date.now() - t0 < ms) {
    s = await app.invoke('capture:state');
    if (phases.includes(s.phase)) return s;
    await sleep(50);
  }
  throw new Error(`capture phase ${s?.phase} (${s?.message ?? ''}), expected ${phases.join('/')}`);
}

/** Folders under the projects root that hold a project with this name, read from disk. */
function projectFolders(home, name) {
  const dir = join(home, 'projects');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => {
    try { return nfc(JSON.parse(readFileSync(join(dir, f, 'project.json'), 'utf8')).name) === nfc(name); } catch { return nfc(f).startsWith(nfc(name)); }
  });
}
const filesIn = (dir) => (existsSync(dir) ? readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? filesIn(join(dir, n)) : [n])) : []);

const work = mkdtempSync(join(tmpdir(), 'zeyvola-uygulama-akislari-'));
const testWindow = await openTestWindow(work);
const config = (projectName) => ({
  projectName, target: { kind: 'window', sourceId: testWindow.id, label: 'Sınama penceresi' },
  cameraDeviceId: null, cameraLabel: null, micDeviceId: null, micLabel: null, systemAudio: false, fps: 30, quality: 'standard', countdown: 0, backend: 'native',
});
/** A fresh temporary home in Turkish, so the notices can be compared word for word. */
function newHome(name) {
  const home = join(work, name);
  mkdirSync(join(home, 'userData'), { recursive: true });
  writeFileSync(join(home, 'userData', 'settings.json'), JSON.stringify({ language: 'tr' }));
  return home;
}

const scenarios = {
  async cokme() {
    const home = newHome('cokme');
    let app = await launch(home, 'ilk');
    // Other projects in the list, as a user has: the longer the list takes to read at start, the
    // likelier the start-up recovery looks the project up while the list is being refreshed.
    for (let i = 1; i <= 40; i++) await app.invoke('projects:create', { name: `Başka proje ${i}` });
    await app.invoke('capture:start', config('Çökme testi'));
    await untilPhase(app, ['recording']);
    await sleep(5000);
    for (const pid of appPids(app.port)) process.kill(pid, 'SIGKILL');
    app.close();
    // The helper notices its app is gone and closes its files on its own.
    const t0 = Date.now();
    while (helperPids().length && Date.now() - t0 < 15_000) await sleep(100);
    check('cokme', 'kayıt yardımcısı dosyalarını kapatıp çıktı', helperPids().length === 0, `${Date.now() - t0} ms`);
    app = await launch(home, 'ikinci');
    let notices = [];
    for (let i = 0; i < 100 && !notices.length; i++) { await sleep(200); notices = await app.invoke('capture:recoveries'); }
    const project = (await app.invoke('projects:list')).find((p) => p.name === 'Çökme testi');
    check('cokme', 'kayıt projesine eklendi', project?.recordings === 1, `${project?.recordings ?? 'proje yok'} kayıt`);
    check('cokme', 'kullanıcıya söylendi', notices.length === 1 && /kurtarıldı ve “Çökme testi” projesine eklendi/.test(notices[0]?.message ?? ''), notices.map((n) => n.message).join(' | ') || 'bildirim yok');
    check('cokme', 'kurtarılan süre makul', notices[0]?.recoveredMs >= 3000, `${notices[0]?.recoveredMs ?? 0} ms`);
    const err = readFileSync(join(home, 'ikinci.err'), 'utf8');
    const failure = err.split('\n').find((l) => /Kurtarma.*başarısız/.test(l));
    check('cokme', 'kurtarma hatasız', !failure, failure ?? '');
    await quit(app);
  },

  async iptal() {
    const home = newHome('iptal');
    const app = await launch(home, 'uygulama');
    await app.invoke('capture:start', config('İptal testi'));
    await untilPhase(app, ['recording']);
    await sleep(3000);
    const [folder] = projectFolders(home, 'İptal testi');
    const before = folder ? filesIn(join(home, 'projects', folder, 'media')) : [];
    await app.invoke('capture:cancel');
    const s = await app.invoke('capture:state');
    check('iptal', 'iptalden sonra hazır, mesajsız', s.phase === 'idle' && !s.message, `${s.phase} ${s.message ?? ''}`);
    check('iptal', 'iptal edilen kaydın dosyaları silindi', before.length > 0 && !existsSync(join(home, 'projects', folder ?? '-')), `önce: ${before.join(', ') || 'yok'}; sonra: ${filesIn(join(home, 'projects')).join(', ') || 'yok'}`);
    check('iptal', 'onun için açılan proje kalmadı', !(await app.invoke('projects:list')).some((p) => p.name === 'İptal testi'));
    await quit(app);
  },

  async 'erken-bitir'() {
    const home = newHome('erken-bitir');
    const app = await launch(home, 'uygulama');
    // Finish a moment after start, while the helper is still opening the capture (≈0.1–0.3 s).
    const r = await app.evaluate(`(async () => {
      const started = window.zeyvola.invoke('capture:start', ${JSON.stringify(config('Erken bitirme testi'))}).then(() => null, (e) => e.message);
      await new Promise((r) => setTimeout(r, 50));
      const phase = (await window.zeyvola.invoke('capture:state')).phase;
      const result = await window.zeyvola.invoke('capture:stop');
      return { phase, result, startError: await started };
    })()`);
    const s = await app.invoke('capture:state');
    check('erken-bitir', `Bitir ${r.phase} sırasında: kaydedilmedi`, r.result === null && r.phase === 'preparing', JSON.stringify(r));
    check('erken-bitir', 'sade Türkçe bildirim', s.phase === 'idle' && s.message === 'Kayıt başlamadan durduruldu; kaydedilmedi.', `${s.phase}: ${s.message ?? ''}`);
    await sleep(1000);
    check('erken-bitir', 'proje ve klasör kalmadı', !projectFolders(home, 'Erken bitirme testi').length && !(await app.invoke('projects:list')).length);
    await quit(app);
  },

  async 'cok-kisa'() {
    const home = newHome('cok-kisa');
    const app = await launch(home, 'uygulama');
    // Finish as soon as recording shows, and 0.2 s later (the usage test).
    for (const after of [0, 200]) {
      const name = `Çok kısa kayıt ${after} ms`;
      await app.invoke('capture:start', config(name));
      await untilPhase(app, ['recording']);
      await sleep(after);
      const r = await app.invoke('capture:stop').catch((e) => ({ error: e.message }));
      const s = await app.invoke('capture:state');
      check('cok-kisa', `${after} ms: hata yok`, !r?.error && s.phase === 'idle', r?.error ?? `${s.phase}: ${s.message ?? ''}`);
      const project = (await app.invoke('projects:list')).find((p) => p.name === name);
      if (r && !r.error) {
        const opened = await app.invoke('projects:open', { id: r.projectId });
        const screen = opened.json.recordings[r.recordingId]?.sources.screen;
        check('cok-kisa', `${after} ms: ekran görüntüsüyle kaydedildi`, project?.recordings === 1 && !!screen, screen?.file ?? 'ekran yok');
      } else {
        check('cok-kisa', `${after} ms: sade Türkçe bildirim`, s.message === 'Kayıt çok kısaydı; kaydedilmedi.', s.message ?? '');
        check('cok-kisa', `${after} ms: proje ve klasör kalmadı`, !project && !projectFolders(home, name).length);
      }
      if (s.phase === 'error' || s.message) await app.invoke('capture:dismissError');
    }
    await quit(app);
  },
};

try {
  for (const name of only) {
    console.log(`\n${name}`);
    try { await scenarios[name](); } catch (e) { check(name, 'senaryo tamamlandı', false, e.message); }
    for (const pid of helperPids()) try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ }
  }
} finally {
  testWindow.close();
  if (keep) console.log(`\nKayıtlar ve günlükler: ${work}`);
  else rmSync(work, { recursive: true, force: true });
}
const failed = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} denetim geçti${failed.length ? `; geçmeyenler: ${failed.map((c) => `${c.scenario}: ${c.what}`).join('; ')}` : ''}`);
process.exit(failed.length ? 1 : 0);

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CaptureConfig, CaptureResult, CaptureState, RecoveryNotice } from '@zeyvola/protocol';
import { msToTicks } from '@zeyvola/timing';
import { ProjectStore } from '../projects';
import { CaptureManager } from './manager';
import { NativeMacBackend } from './native-macos';
import { RecorderCrash } from './types';
import { WebCaptureBackend } from './web-backend';
import { deferred, FakeBackend, unavailableNative, writeCrashedSession } from './__fixtures__/fake-backend';

vi.mock('electron', () => {
  const display = { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 };
  return {
    screen: { getAllDisplays: () => [display], getPrimaryDisplay: () => display },
    desktopCapturer: { getSources: async () => [] },
    app: { isPackaged: false, getAppPath: () => '/zeyvola-test-nonexistent' },
  };
});

const config = (over: Partial<CaptureConfig> = {}): CaptureConfig => ({
  target: { kind: 'display', sourceId: 'screen:1:0', displayId: '1', label: 'Ekran 1' },
  cameraDeviceId: null, cameraLabel: null, micDeviceId: null, micLabel: null,
  systemAudio: false, fps: 30, quality: 'high', countdown: 0, backend: 'auto', ...over,
});

const roots: string[] = [];
const managers: CaptureManager[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const m of managers.splice(0)) await m.cancel();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); // the test's own temp folders
});

async function setup(opts: { diskFree?: () => Promise<number>; sleep?: (ms: number) => Promise<void> } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'zeyvola-manager-test-'));
  roots.push(root);
  const store = new ProjectStore(root);
  await store.init();
  const web = new FakeBackend();
  const native = unavailableNative();
  const hud = { shown: 0, hidden: 0 };
  const sessionStarts: string[] = [];
  const m = new CaptureManager({
    store,
    createCaptureWindow: () => { throw new Error('not used: the web backend is a stand-in'); },
    showHud: () => { hud.shown++; },
    hideHud: () => { hud.hidden++; },
    onSessionStart: (kind) => { sessionStarts.push(kind); },
    backends: { web: web as unknown as WebCaptureBackend, native: native as unknown as NativeMacBackend },
    // The countdown's second passes at once, but still as a separate turn of the event loop, like a timer.
    sleep: opts.sleep ?? (() => new Promise<void>((r) => setImmediate(r))),
    diskFree: opts.diskFree ?? (async () => 100 * 1024 ** 3),
  });
  managers.push(m);
  const phases: CaptureState['phase'][] = [];
  const countdowns: number[] = [];
  m.on('state', (s: CaptureState) => {
    if (phases.at(-1) !== s.phase) phases.push(s.phase);
    if (s.phase === 'countdown' && countdowns.at(-1) !== s.countdown) countdowns.push(s.countdown);
  });
  const finished: CaptureResult[] = [];
  m.on('finished', (r: CaptureResult) => finished.push(r));
  return { m, store, web, native, hud, phases, countdowns, finished, sessionStarts };
}

/** Resolves on the next state with this phase. */
function phase(m: CaptureManager, p: CaptureState['phase']): Promise<CaptureState> {
  return new Promise((resolve) => {
    if (m.state.phase === p) { resolve(m.state); return; }
    const on = (s: CaptureState) => { if (s.phase === p) { m.off('state', on); resolve(s); } };
    m.on('state', on);
  });
}

describe('CaptureManager: a recording from start to finish', () => {
  it('goes preparing → countdown → recording → finishing → idle and saves the recording into a new project', async () => {
    const t = await setup();
    await t.m.start(config({ countdown: 3, projectName: 'Deneme' }));
    expect(t.m.state.phase).toBe('recording');
    expect(t.countdowns).toEqual([3, 2, 1]);
    expect(t.web.calls).toEqual(['prepare', 'start']);
    expect(t.hud.shown).toBe(1);
    expect(t.sessionStarts).toEqual(['display']);

    const r = await t.m.stop();
    expect(r).not.toBeNull();
    expect(r!.notice).toBeUndefined();
    expect(t.phases).toEqual(['preparing', 'countdown', 'recording', 'finishing', 'idle']);
    expect(t.finished).toEqual([r]);
    const project = await t.store.read(r!.projectId);
    expect(project.name).toBe('Deneme');
    expect(project.recordings[r!.recordingId]).toMatchObject({ duration: msToTicks(2000), sources: { screen: { file: `media/${r!.recordingId}/screen.webm` } } });
    expect(project.recordings[r!.recordingId]!.capture.platform).toBe(`${process.platform}-${process.arch}`);
    expect(t.hud.hidden).toBeGreaterThan(0);
  });

  it('records into an existing project when one is named', async () => {
    const t = await setup();
    const { id } = await t.store.create('Var olan');
    await t.m.start(config({ projectId: id }));
    const r = await t.m.stop();
    expect(r?.projectId).toBe(id);
    expect(Object.keys((await t.store.read(id)).recordings)).toEqual([r!.recordingId]);
  });

  it('refuses a second start while one is running', async () => {
    const t = await setup();
    await t.m.start(config());
    await expect(t.m.start(config())).rejects.toThrow('Zaten bir kayıt sürüyor');
    expect(t.web.count('prepare')).toBe(1);
  });

  it('pauses and resumes; paused time is not counted', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    const t = await setup();
    await t.m.start(config());
    vi.setSystemTime(1_003_000);
    await t.m.pause();
    expect(t.m.state.phase).toBe('paused');
    t.m.mark(); // ignored while paused
    vi.setSystemTime(1_010_000);
    await t.m.resume();
    expect(t.m.state.phase).toBe('recording');
    vi.setSystemTime(1_012_000);
    await (t.m as unknown as { tick(): Promise<void> }).tick();
    expect(t.m.state.elapsedMs).toBe(5000);
    t.m.mark();
    expect(t.web.calls).toEqual(['prepare', 'start', 'pause', 'resume', 'mark']);
  });

  it('pause and resume do nothing outside their phase', async () => {
    const t = await setup();
    await t.m.pause();
    await t.m.resume();
    await t.m.start(config());
    await t.m.resume();
    expect(t.web.calls).toEqual(['prepare', 'start']);
  });

  it('stopping during the countdown keeps nothing and releases the devices', async () => {
    const gate = deferred();
    const t = await setup({ sleep: () => gate.promise });
    const started = t.m.start(config({ countdown: 3 }));
    await phase(t.m, 'countdown');
    expect(await t.m.stop()).toBeNull();
    gate.resolve();
    await started;
    expect(t.m.state.phase).toBe('idle');
    expect(t.web.calls).toEqual(['prepare', 'cancel']);
    expect(t.finished).toEqual([]);
  });

  it('a stop with nothing running returns null', async () => {
    const t = await setup();
    expect(await t.m.stop()).toBeNull();
  });

  it('a second stop while the first is saving returns null and saves once', async () => {
    const t = await setup();
    await t.m.start(config());
    const [a, b] = await Promise.all([t.m.stop(), t.m.stop()]);
    expect(a).not.toBeNull();
    expect(b).toBeNull();
    expect(t.web.count('stop')).toBe(1);
  });
});

describe('CaptureManager: failures', () => {
  it('a device that cannot be opened ends in an error with the reason, and the backend is released', async () => {
    const t = await setup();
    t.web.prepareImpl = async () => { throw new Error('Kamera bulunamadı'); };
    await expect(t.m.start(config())).rejects.toThrow('Kamera bulunamadı');
    expect(t.m.state).toMatchObject({ phase: 'error', message: 'Kamera bulunamadı' });
    expect(t.web.calls).toEqual(['prepare', 'cancel']);
    expect(t.hud.hidden).toBeGreaterThan(0);
    t.m.resetError();
    expect(t.m.state.phase).toBe('idle');
  });

  it('a device failure during the countdown stops the countdown', async () => {
    const t = await setup();
    t.web.prepareImpl = async () => { throw new Error('Mikrofon meşgul'); };
    await expect(t.m.start(config({ countdown: 5 }))).rejects.toThrow('Mikrofon meşgul');
    expect(t.countdowns).toEqual([5]);
  });

  it('a backend that cannot start recording ends in an error', async () => {
    const t = await setup();
    t.web.startImpl = async () => { throw new Error('Kayıt başlatılamadı (zaman aşımı).'); };
    await expect(t.m.start(config())).rejects.toThrow('zaman aşımı');
    expect(t.m.state.phase).toBe('error');
  });

  it('a recording without a screen file is an error, not an empty recording', async () => {
    const t = await setup();
    await t.m.start(config());
    t.web.stopImpl = async (args) => ({ ...(await import('./__fixtures__/fake-backend')).cleanResult(args), sources: {} });
    expect(await t.m.stop()).toBeNull();
    expect(t.m.state).toMatchObject({ phase: 'error', message: 'Ekran kaydı oluşmadı.' });
    expect(t.finished).toEqual([]);
  });

  it('the recorder dying while recording: the recording is rebuilt from its files and saved', async () => {
    const t = await setup();
    t.web.startImpl = async (args) => writeCrashedSession(args);
    t.web.probe = async () => [{ name: 'screen.webm', kind: 'video', durationMs: 4200, firstMs: 0, width: 1920, height: 1080 }];
    const recovered = new Promise<RecoveryNotice[]>((r) => t.m.once('recoveries', r));
    await t.m.start(config());
    const id = t.web.args!.recordingId;
    t.web.emit('crashed', new RecorderCrash('kapandı'));
    await phase(t.m, 'idle');
    const notices = await recovered;
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ recordingId: id, recoveredMs: 4200 });
    expect(notices[0]!.message).toContain('4,2 sn kurtarıldı');
    expect(t.finished.map((f) => f.recordingId)).toEqual([id]);
    const project = await t.store.read(t.finished[0]!.projectId);
    expect(project.recordings[id]?.duration).toBe(msToTicks(4200));
    t.m.dismissRecovery(id);
    expect(t.m.recoveryNotices()).toEqual([]);
  });

  it('the recorder dying with nothing playable left: an error that says so', async () => {
    const t = await setup();
    t.web.startImpl = async (args) => writeCrashedSession(args);
    t.web.probe = async () => [{ name: 'screen.webm', error: 'bozuk' }];
    await t.m.start(config());
    t.web.emit('crashed', new RecorderCrash('kapandı'));
    const s = await phase(t.m, 'error');
    expect(s.message).toContain('kurtarılabilecek görüntü kalmadı');
    expect(t.finished).toEqual([]);
  });

  it('the recorder dying while it closes its files is recovered the same way', async () => {
    const t = await setup();
    t.web.startImpl = async (args) => writeCrashedSession(args);
    t.web.probe = async () => [{ name: 'screen.webm', kind: 'video', durationMs: 1000, firstMs: 0 }];
    t.web.stopImpl = async () => { throw new RecorderCrash('dosyalar kapanırken kapandı'); };
    await t.m.start(config());
    const r = await t.m.stop();
    expect(r?.recordingId).toBe(t.web.args!.recordingId);
    expect(t.m.state.phase).toBe('idle');
  });

  it('a crash report after the recording ended is ignored', async () => {
    const t = await setup();
    await t.m.start(config());
    await t.m.stop();
    t.web.emit('crashed', new RecorderCrash('geç'));
    expect(t.m.state.phase).toBe('idle');
  });

  it('the system ending the capture keeps what was recorded and says why', async () => {
    const t = await setup();
    await t.m.start(config());
    t.web.emit('interrupted', new Error('Ekran kaydı durduruldu; o ana kadar kaydedilenler saklanıyor.'));
    const s = await phase(t.m, 'idle');
    expect(s.message).toBe('Ekran kaydı durduruldu; o ana kadar kaydedilenler saklanıyor.');
    expect(t.finished).toHaveLength(1);
    // The editor opens with the saved recording and says why it stopped.
    expect(t.finished[0]!.notice).toBe('Ekran kaydı durduruldu; o ana kadar kaydedilenler saklanıyor.');
  });

  it('low disk space stops the recording safely and keeps it', async () => {
    const t = await setup({ diskFree: async () => 1024 ** 3 });
    await t.m.start(config());
    await (t.m as unknown as { tick(): Promise<void> }).tick();
    const s = await phase(t.m, 'idle');
    // The reason is still there after the recording is saved, not only while it closes.
    expect(s.message).toBe('Disk alanı azaldı; kayıt güvenli şekilde durduruldu.');
    expect(t.finished).toHaveLength(1);
    expect(t.finished[0]!.notice).toBe('Disk alanı azaldı; kayıt güvenli şekilde durduruldu.');
  });
});

describe('CaptureManager: cancelling while a recording is still being set up', () => {
  it('a cancel while the devices are still opening stays a cancel (no error when they fail later)', async () => {
    const t = await setup();
    const opening = deferred();
    t.web.prepareImpl = () => opening.promise;
    const started = t.m.start(config());
    await phase(t.m, 'preparing');
    await vi.waitFor(() => expect(t.web.calls).toContain('prepare'));
    await t.m.cancel();
    expect(t.m.state.phase).toBe('idle');
    // The cancelled backend gives up on its devices a little later.
    opening.reject(new Error('Kamera veya mikrofon hazırlanamadı (zaman aşımı).'));
    await started.catch(() => undefined);
    expect(t.m.state.phase).toBe('idle');
    expect(t.m.state.message).toBeUndefined();
  });

  it('a late answer from a cancelled start does not touch the recording started after it', async () => {
    const t = await setup();
    const opening = deferred();
    t.web.prepareImpl = () => opening.promise;
    const first = t.m.start(config());
    await vi.waitFor(() => expect(t.web.calls).toContain('prepare'));
    await t.m.cancel();

    t.web.prepareImpl = async () => undefined;
    await t.m.start(config());
    expect(t.m.state.phase).toBe('recording');
    const second = t.web.args!.recordingId;

    opening.reject(new Error('Kamera veya mikrofon hazırlanamadı (zaman aşımı).'));
    await first.catch(() => undefined);
    expect(t.m.state.phase).toBe('recording');
    expect(t.web.count('cancel')).toBe(1);
    const r = await t.m.stop();
    expect(r?.recordingId).toBe(second);
  });

  it('a cancel right after start, while the project is being made, never starts recording', async () => {
    const t = await setup();
    const started = t.m.start(config());
    await t.m.cancel();
    await started;
    expect(t.web.calls).not.toContain('start');
    expect(t.m.state.phase).toBe('idle');
  });

  it('a stop right after start, while the project is being made, never starts recording', async () => {
    const t = await setup();
    const started = t.m.start(config());
    expect(await t.m.stop()).toBeNull();
    await started;
    expect(t.web.calls).not.toContain('start');
    expect(t.m.state.phase).toBe('idle');
  });

  it('a start that the backend confirms after a cancel does not come back as recording', async () => {
    const t = await setup();
    const starting = deferred();
    t.web.startImpl = () => starting.promise;
    const first = t.m.start(config());
    await vi.waitFor(() => expect(t.web.calls).toContain('start'));
    await t.m.cancel();
    starting.resolve(); // the cancelled backend answers late
    await first;
    expect(t.m.state.phase).toBe('idle');
    expect(t.hud.shown).toBe(1);
  });
});

describe('CaptureManager: a cancel while the recording is being saved', () => {
  it('does not throw the recording away', async () => {
    const t = await setup();
    const closing = deferred<void>();
    t.web.stopImpl = async (args) => { await closing.promise; return (await import('./__fixtures__/fake-backend')).cleanResult(args); };
    await t.m.start(config());
    const stopped = t.m.stop();
    await phase(t.m, 'finishing');
    await t.m.cancel(); // e.g. "Kaydı iptal et" in the tray menu, which stays enabled while saving
    closing.resolve();
    const r = await stopped;
    expect(r).not.toBeNull();
    expect(t.web.count('cancel')).toBe(0);
    expect(Object.keys((await t.store.read(r!.projectId)).recordings)).toEqual([r!.recordingId]);
  });
});

describe('CaptureManager: backends and recoveries', () => {
  it('lists both backends and picks the web one when the native one is missing', async () => {
    const t = await setup();
    expect(t.m.backends().map((b) => b.id)).toEqual(['native-macos', 'web']);
    await expect(t.m.start(config({ backend: 'native' }))).rejects.toThrow('test');
    expect(t.m.state.phase).toBe('idle');
    await t.m.start(config({ backend: 'auto' }));
    expect(t.m.state.backend).toBe('web');
  });

  it('carries the microphone level and dropped frames into the state', async () => {
    const t = await setup();
    await t.m.start(config());
    t.web.emit('level', 0.5);
    t.web.emit('status', { droppedFrames: 7 });
    await (t.m as unknown as { tick(): Promise<void> }).tick();
    expect(t.m.state).toMatchObject({ micLevel: 0.5, droppedFrames: 7, diskFreeBytes: 100 * 1024 ** 3 });
  });

  it('passes a request to free the camera on to the windows', async () => {
    const t = await setup();
    const released = vi.fn();
    t.m.on('releaseDevices', released);
    t.web.emit('releaseDevices');
    expect(released).toHaveBeenCalledOnce();
  });

  it('region recordings are placed inside their display', async () => {
    const t = await setup();
    await t.m.start(config({ target: { kind: 'region', sourceId: 'screen:1:0', displayId: '1', label: 'Bölge', region: { x: 100, y: 50, w: 800, h: 600 } } }));
    expect(t.web.args).toMatchObject({ targetBounds: { x: 100, y: 50, w: 800, h: 600 }, displayBounds: { x: 0, y: 0, w: 1920, h: 1080 } });
  });
});

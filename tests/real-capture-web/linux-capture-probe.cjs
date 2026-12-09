// Diagnostic for screen capture on a Linux display (CI: Xvfb), run with the development Electron:
//
//   electron [chromium switches] tests/real-capture-web/linux-capture-probe.cjs
//
// Prints, as one JSON line: the displays, the sources desktopCapturer lists (ids, display ids), the
// GPU feature status, whether a page gets WebGL2, and for each screen source what getDisplayMedia
// gives with no constraints and with the app's own constraints (shared/display-frame.ts): the track's
// settings, or the error. Test machines only; nothing here ships with the app.
const { writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { app, BrowserWindow, desktopCapturer, screen, session } = require('electron');

app.whenReady().then(async () => {
  const out = { session: process.env.XDG_SESSION_TYPE ?? null, display: process.env.DISPLAY ?? null, argv: process.argv.slice(1) };
  try {
    out.displays = screen.getAllDisplays().map((d) => ({ id: String(d.id), bounds: d.bounds, scaleFactor: d.scaleFactor }));
    const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } });
    out.sources = sources.map((s) => ({ id: s.id, name: s.name, display_id: s.display_id }));
    out.gpu = app.getGPUFeatureStatus();
    let pick = null;
    session.defaultSession.setDisplayMediaRequestHandler((_req, cb) => cb({ video: pick }));
    const win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, sandbox: true } });
    // A file page: a data: URL is not a secure context, so it has no navigator.mediaDevices.
    const page = join(tmpdir(), `zeyvola-capture-probe-${process.pid}.html`);
    writeFileSync(page, '<!doctype html><p>probe</p>');
    await win.loadFile(page);
    out.webgl2 = await win.webContents.executeJavaScript(`(() => { const gl = document.createElement('canvas').getContext('webgl2'); if (!gl) return null; const d = gl.getExtension('WEBGL_debug_renderer_info'); return d ? gl.getParameter(d.UNMASKED_RENDERER_WEBGL) : 'yes'; })()`);
    const d = out.displays[0];
    const px = d ? { width: Math.round(d.bounds.width * d.scaleFactor), height: Math.round(d.bounds.height * d.scaleFactor) } : { width: 1920, height: 1080 };
    const variants = {
      none: true,
      app: { width: { ideal: px.width }, height: { ideal: px.height }, aspectRatio: { ideal: px.width / px.height }, frameRate: { ideal: 30, max: 30 } },
    };
    out.attempts = [];
    for (const s of sources.filter((x) => x.id.startsWith('screen:'))) {
      for (const [name, video] of [...Object.entries(variants), ['none-again', true]]) {
        pick = s; // as the app does (capture/web-backend.ts): the source desktopCapturer listed
        const r = await win.webContents.executeJavaScript(`navigator.mediaDevices.getDisplayMedia({ video: ${JSON.stringify(video)}, audio: false })
          .then(async (st) => { const t = st.getVideoTracks()[0]; await new Promise((r) => setTimeout(r, 800)); const set = t.getSettings(); const state = t.readyState; st.getTracks().forEach((x) => x.stop()); return { ok: true, state, settings: { width: set.width, height: set.height, frameRate: set.frameRate, displaySurface: set.displaySurface } }; },
                (e) => ({ ok: false, error: e.name + ': ' + e.message }))`, true);
        out.attempts.push({ source: s.id, constraints: name, ...r });
      }
    }
  } catch (e) {
    out.error = String(e && e.stack || e);
  }
  console.log(`LINUX_CAPTURE_PROBE ${JSON.stringify(out)}`);
  app.quit();
});

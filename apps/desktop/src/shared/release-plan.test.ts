import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ffmpegSourceFindings } from '../../../../tools/codec-audit.mjs';
import { debFileName } from '../../../../tools/linux-deb.mjs';
import { LINUX_NOTE, releaseGate, releaseLabel, treeDifferences } from '../../../../tools/release-plan.mjs';

const root = resolve(__dirname, '..', '..', '..', '..');
const record = JSON.parse(readFileSync(resolve(root, 'docs', 'licenses', 'ffmpeg-source.json'), 'utf8')) as { electron: string; bundle: { file: string; sha256: string } };
// What the Linux package's FFMPEG-LGPL.md says about the source (package.mjs ffmpegNotice): the bundle by SHA-256.
const linuxNotice = `FFmpeg (libffmpeg.so) ... ${record.bundle.file} (SHA-256 ${record.bundle.sha256}) ... /usr/lib/zeyvola/libffmpeg.so`;

/** codec-audit's report for a package whose only findings are the FFmpeg source ones, as --release makes it. */
function releaseReport(source: { blockers: string[]; fails: string[] }, otherFails: string[] = []) {
  const fails = [...otherFails, ...source.fails, ...source.blockers.map((b) => `yayın engeli: ${b}`)];
  return { ok: fails.length === 0, fails, blockers: source.blockers };
}

describe('Linux release: the FFmpeg LGPL source must be offered with the .deb', () => {
  it('blocks the release when the source bundle is not there, as on Windows and macOS', () => {
    const source = ffmpegSourceFindings({ record, bundleSha256: null, lgplText: linuxNotice, electronVersion: record.electron });
    expect(source.blockers).toEqual([`FFmpeg kaynak paketi (${record.bundle.file}) yok ya da kayıttaki dosya değil`]);
    expect(source.check).toMatchObject({ bundlePresent: false, bundleMatches: false, namedInPackage: true });
    const report = releaseReport(source);
    expect(releaseGate(report, { exitCode: 1 })).toMatchObject({ proceed: false });
    // --draft writes files for review only; still marked as a draft with the blocker.
    expect(releaseGate(report, { exitCode: 1, draft: true })).toMatchObject({ proceed: true, draft: true });
  });

  it('blocks a bundle that is not the recorded one', () => {
    const source = ffmpegSourceFindings({ record, bundleSha256: '0'.repeat(64), lgplText: linuxNotice, electronVersion: record.electron });
    expect(releaseGate(releaseReport(source), { exitCode: 1 }).proceed).toBe(false);
  });

  it('lets the release through when the recorded bundle is there and the package names it', () => {
    const source = ffmpegSourceFindings({ record, bundleSha256: record.bundle.sha256, lgplText: linuxNotice, electronVersion: record.electron });
    expect(source).toMatchObject({ blockers: [], fails: [] });
    expect(releaseGate(releaseReport(source), { exitCode: 0 })).toEqual({ proceed: true, draft: false, message: 'Denetim geçti.' });
  });

  it('fails a package whose FFMPEG-LGPL.md does not name the bundle, and a draft does not help', () => {
    const source = ffmpegSourceFindings({ record, bundleSha256: record.bundle.sha256, lgplText: 'FFmpeg is LGPL.', electronVersion: record.electron });
    expect(source.fails).toEqual(['FFMPEG-LGPL.md kaynak paketini (SHA-256) anmıyor']);
    expect(releaseGate(releaseReport(source), { exitCode: 1, draft: true }).proceed).toBe(false);
  });

  it('blocks when the record is for another Electron, or missing', () => {
    expect(ffmpegSourceFindings({ record, bundleSha256: record.bundle.sha256, lgplText: linuxNotice, electronVersion: '45.0.0' }).blockers)
      .toEqual([`FFmpeg kaynak paketi Electron ${record.electron} için, paket 45.0.0`]);
    expect(ffmpegSourceFindings({ record: null, bundleSha256: null, lgplText: linuxNotice, electronVersion: record.electron }).blockers)
      .toEqual(['FFmpeg kaynak paketi kaydı yok (node tools/ffmpeg-source.mjs)']);
  });

  it('never lets a draft past a failure that is not a release blocker', () => {
    const source = ffmpegSourceFindings({ record, bundleSha256: null, lgplText: linuxNotice, electronVersion: record.electron });
    const report = releaseReport(source, ['paket AAC çözebiliyor (FFmpeg AAC çözücüsü yerinde)']);
    expect(releaseGate(report, { exitCode: 1, draft: true }).proceed).toBe(false);
    expect(releaseGate(null, { exitCode: 1, draft: true }).proceed).toBe(false);
  });
});

describe('Linux release files', () => {
  it('names the .deb as package-deb.mjs writes it and the label as the other platforms do', () => {
    expect(debFileName('0.1.0', 'x64')).toBe('zeyvola_0.1.0-1_amd64.deb');
    expect(debFileName('0.1.0', 'arm64')).toBe('zeyvola_0.1.0-1_arm64.deb');
    expect(releaseLabel('linux', 'x64')).toBe('linux-x64');
    expect(releaseLabel('win32', 'x64')).toBe('windows-x64');
    expect(releaseLabel('darwin', 'arm64')).toBe('macos-arm64');
  });

  it('says where Linux was tried and where it was not', () => {
    expect(LINUX_NOTE).toMatch(/X11/);
    expect(LINUX_NOTE).toMatch(/Ubuntu 24\.04 x64/);
    for (const untried of ['Wayland', 'Ubuntu 22.04', 'Debian', 'arm64']) expect(LINUX_NOTE).toContain(untried);
  });

  it('finds any file of the audited folder that the .deb does not ship as it is', () => {
    const audited = { zeyvola: 'a', 'libffmpeg.so': 'b', 'resources/licenses/FFMPEG-LGPL.md': 'c', 'codec-audit-release.json': 'x', 'lib.so': '->lib.so.1' };
    expect(treeDifferences(audited, { zeyvola: 'a', 'libffmpeg.so': 'b', 'resources/licenses/FFMPEG-LGPL.md': 'c', 'lib.so': '->lib.so.1' }, ['codec-audit-release.json'])).toEqual([]);
    expect(treeDifferences(audited, { zeyvola: 'a', 'libffmpeg.so': 'B', 'lib.so': '->lib.so.2', extra: 'e' }, ['codec-audit-release.json'])).toEqual([
      '.deb içinde farklı: lib.so',
      '.deb içinde farklı: libffmpeg.so',
      '.deb içinde yok: resources/licenses/FFMPEG-LGPL.md',
      'yalnızca .deb içinde: extra',
    ]);
  });
});

// Pure parts of apps/desktop/scripts/release-assets.mjs (no files read or written here), tested in
// apps/desktop/src/shared/release-plan.test.ts.

/** Where the Linux package was tried, for RELEASE-STATUS.json and RELEASE notes. */
export const LINUX_NOTE = 'Önizleme: X11 üzerinde, Ubuntu 24.04 x64\'te GitHub Actions makinesinde (Xvfb) otomatik testlerle denendi (kurulum, kayıt, dışa aktarma). Wayland (PipeWire), Ubuntu 22.04, Debian ve arm64 henüz denenmedi.';

/** The platform part of the release file names and of RELEASE-STATUS.json: macos-arm64, windows-x64, linux-x64. */
export function releaseLabel(platform, arch) {
  const os = { darwin: 'macos', win32: 'windows', linux: 'linux' }[platform];
  if (!os) throw new Error(`Desteklenmeyen platform: ${platform}`);
  return `${os}-${arch}`;
}

/**
 * Whether release files may be written after `codec-audit --release` (its JSON report and exit
 * code). Any failure stops; with --draft, only release blockers (e.g. the FFmpeg source bundle not
 * there yet) let a draft be written, for review and never for publishing.
 */
export function releaseGate(report, { exitCode, draft = false }) {
  const fails = report?.fails ?? ['denetim raporu yok'];
  if (exitCode === 0 && report?.ok && fails.length === 0) return { proceed: true, draft: false, message: 'Denetim geçti.' };
  const onlyBlockers = fails.length > 0 && fails.every((f) => f.startsWith('yayın engeli:'));
  if (draft && onlyBlockers) return { proceed: true, draft: true, message: `TASLAK: ${fails.length} yayın engeli var, yayımlanmaz.` };
  return {
    proceed: false,
    draft,
    message: draft ? 'Denetim yayın engeli dışında hata verdi; dosya üretilmedi.' : 'Denetim geçmedi; dosya üretilmedi (inceleme için: --draft).',
  };
}

/**
 * How the files in a .deb's /usr/lib/zeyvola differ from the audited package folder, both given as
 * { relative path: SHA-256 } ('->target' for a link). Empty: the .deb ships exactly what was audited.
 * `ignore`: files the release step itself writes into the folder after the .deb was made.
 */
export function treeDifferences(audited, shipped, ignore = []) {
  const out = [];
  const skip = new Set(ignore);
  for (const [path, sum] of Object.entries(audited)) {
    if (skip.has(path)) continue;
    if (!(path in shipped)) out.push(`.deb içinde yok: ${path}`);
    else if (shipped[path] !== sum) out.push(`.deb içinde farklı: ${path}`);
  }
  for (const path of Object.keys(shipped)) if (!skip.has(path) && !(path in audited)) out.push(`yalnızca .deb içinde: ${path}`);
  return out.sort();
}

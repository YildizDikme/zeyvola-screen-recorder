export const LINUX_NOTE: string;
export function releaseLabel(platform: string, arch: string): string;
export function releaseGate(
  report: { ok?: boolean; fails?: string[] } | null | undefined,
  o: { exitCode: number | null; draft?: boolean },
): { proceed: boolean; draft: boolean; message: string };
export function treeDifferences(audited: Record<string, string>, shipped: Record<string, string>, ignore?: string[]): string[];

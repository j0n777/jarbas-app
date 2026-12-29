import fs from 'node:fs';
import path from 'node:path';

/**
 * Marks `folder` as trusted for the Claude Code CLI (`projects[<folder>].hasTrustDialogAccepted` in `<home>/.claude.json`),
 * so a resumed session does not stop at the "Do you trust the files in this folder?" prompt. Only used when Jarbas
 * resumes a Claude session that already lives in that folder (the user worked there with Claude). Current CLIs key the
 * folder with forward slashes; older ones (and other Claude apps) wrote backslashes, which the CLI no longer reads.
 * Touches only that one flag; a missing or unreadable config is left alone. Returns whether the folder is trusted now.
 */
export function trustClaudeFolder(home: string, folder: string): boolean {
  const file = path.join(home, '.claude.json');
  let config: unknown;
  try {
    config = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return false;
  }
  if (typeof config !== 'object' || config === null || Array.isArray(config)) return false;
  const root = config as Record<string, unknown>;
  const projects = root.projects ?? {};
  if (typeof projects !== 'object' || projects === null || Array.isArray(projects)) return false;
  const key = path.resolve(folder).replace(/\\/g, '/');
  const entry = (projects as Record<string, unknown>)[key];
  if (entry !== undefined && (typeof entry !== 'object' || entry === null || Array.isArray(entry))) return false;
  if ((entry as Record<string, unknown> | undefined)?.hasTrustDialogAccepted === true) return true;
  root.projects = { ...projects, [key]: { ...(entry as Record<string, unknown> | undefined), hasTrustDialogAccepted: true } };
  const tmp = `${file}.jarbas-${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(root, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch {
    fs.rmSync(tmp, { force: true });
    return false;
  }
}

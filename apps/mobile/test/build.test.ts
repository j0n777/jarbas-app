import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-mobile-'));
let files: string[] = [];
const read = (f: string) => fs.readFileSync(path.join(out, f), 'utf8');

beforeAll(() => {
  const vite = path.join(root, 'node_modules/vite/bin/vite.js');
  execFileSync(process.execPath, [vite, 'build', '--outDir', out, '--emptyOutDir'], { cwd: root, env: { ...process.env, NODE_ENV: 'production' }, stdio: 'pipe' });
  files = fs.readdirSync(out, { recursive: true, encoding: 'utf8' }).map((f) => f.replace(/\\/g, '/')).filter((f) => fs.statSync(path.join(out, f)).isFile());
}, 120_000);
afterAll(() => fs.rmSync(out, { recursive: true, force: true }));

describe('the build fits the gateway CSP', () => {
  it('has no inline script, style or handler', () => {
    const html = read('index.html');
    for (const tag of html.match(/<script\b[^>]*>[\s\S]*?<\/script>/g) ?? []) expect(tag).toMatch(/^<script\b[^>]*\bsrc="\/[^"]+"[^>]*><\/script>$/);
    expect(html).not.toMatch(/<style\b|\sstyle=|\son[a-z]+=|javascript:/i);
  });

  it('has no external URL and no data: asset', () => {
    // Not requests: XML namespaces and addresses written inside the error messages of React and SimpleWebAuthn.
    const inert = /https?:\/\/(www\.w3\.org\/[\w/.]+|react\.dev\/errors\/|simplewebauthn\.dev\/docs\/packages\/browser[#\w-]*)/g;
    for (const f of files.filter((f) => /\.(html|js|css|webmanifest)$/.test(f))) {
      expect(read(f).replace(inert, ''), f).not.toMatch(/https?:\/\/|wss?:\/\/|url\(\s*["']?(data:|\/\/)/i);
    }
  });

  it('ships the manifest, the icons and a service worker that lists only files that exist, no mock', () => {
    const manifest = JSON.parse(read('manifest.webmanifest')) as { display: string; lang: string; icons: { src: string; purpose?: string }[] };
    expect(manifest).toMatchObject({ display: 'standalone', lang: 'pt-BR' });
    expect(manifest.icons.some((i) => i.purpose === 'maskable')).toBe(true);
    for (const i of manifest.icons) expect(files).toContain(i.src.slice(1));
    expect(files).toContain('icons/apple-touch-icon.png');
    const sw = read('sw.js');
    expect(sw).not.toMatch(/__SHELL__|__VERSION__/);
    const shell = JSON.parse(/const SHELL = (\[.*\]);/.exec(sw)![1]!) as string[];
    expect(shell.some((p) => p.startsWith('/assets/') && p.endsWith('.js'))).toBe(true);
    for (const p of shell.filter((p) => p !== '/')) expect(files).toContain(p.slice(1));
    for (const f of files.filter((f) => f.endsWith('.js'))) expect(read(f)).not.toContain('bW9jay1jaGFsbGVuZ2U');
  });
});

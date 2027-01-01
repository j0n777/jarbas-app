import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { mockGateway } from './mock/gateway';

const publicFiles = ['manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png', 'icons/apple-touch-icon.png'];

/** Writes sw.js with the list of this build's files; its version changes when any of them does. */
function serviceWorker(): Plugin {
  return {
    name: 'jarbas-sw',
    apply: 'build',
    generateBundle(_options, bundle) {
      const hash = createHash('sha256');
      const shell = ['/', ...publicFiles.map((f) => `/${f}`)];
      for (const f of publicFiles) hash.update(fs.readFileSync(path.join(import.meta.dirname, 'public', f)));
      for (const [name, out] of Object.entries(bundle).sort(([a], [b]) => a.localeCompare(b))) {
        hash.update(name).update(out.type === 'chunk' ? out.code : out.source);
        if (name !== 'index.html') shell.push(`/${name}`);
      }
      const source = fs
        .readFileSync(path.join(import.meta.dirname, 'src/sw.js'), 'utf8')
        .replace("'__VERSION__'", JSON.stringify(hash.digest('hex').slice(0, 12)))
        .replace('= __SHELL__;', `= ${JSON.stringify(shell)};`);
      this.emitFile({ type: 'asset', fileName: 'sw.js', source });
    },
  };
}

export default defineConfig({
  root: import.meta.dirname,
  // the gateway mock exists in `vite dev` only
  plugins: [react(), serviceWorker(), mockGateway()],
  // the gateway's CSP allows 'self' only: no data: URLs
  build: { outDir: 'dist', emptyOutDir: true, assetsInlineLimit: 0, sourcemap: false },
});

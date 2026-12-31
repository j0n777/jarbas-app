// The gateway serves the phone app from out/mobile: copy what `@jarbas/mobile` built.
import fs from 'node:fs';
import path from 'node:path';

const from = path.resolve(import.meta.dirname, '../../mobile/dist');
const to = path.resolve(import.meta.dirname, '../out/mobile');
if (!fs.existsSync(path.join(from, 'index.html'))) throw new Error('apps/mobile/dist is missing: build @jarbas/mobile first');
fs.rmSync(to, { recursive: true, force: true });
fs.cpSync(from, to, { recursive: true });

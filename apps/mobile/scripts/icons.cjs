'use strict';
// Renders the phone icons from the desktop's jarbas.svg with the Electron the desktop app already has:
//   pnpm --filter @jarbas/desktop exec electron ../mobile/scripts/icons.cjs
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');

const svg = fs.readFileSync(path.resolve(__dirname, '../../desktop/resources/icon/jarbas.svg'), 'utf8');
const out = path.resolve(__dirname, '../public/icons');
// `any` keeps the rounded corners; iOS and maskable need an opaque square (the platform cuts the shape itself).
const square = svg.replace('rx="96" fill="#1ABC9C"', 'fill="#1ABC9C"');
const ICONS = [
  { file: 'icon-192.png', size: 192, svg, scale: 1 },
  { file: 'icon-512.png', size: 512, svg, scale: 1 },
  { file: 'apple-touch-icon.png', size: 180, svg: square, scale: 1 },
  // maskable: the cat inside the safe zone (80%), on the same teal to the edges
  { file: 'maskable-512.png', size: 512, svg: square, scale: 0.8 },
];

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const w = new BrowserWindow({ show: false, webPreferences: { offscreen: true, sandbox: true } });
  await w.loadURL('data:text/html,<meta charset="utf-8">');
  for (const i of ICONS) {
    const url = `data:image/svg+xml;base64,${Buffer.from(i.svg).toString('base64')}`;
    const png = await w.webContents.executeJavaScript(`(async () => {
      const img = new Image(); img.src = ${JSON.stringify(url)}; await img.decode();
      const c = document.createElement('canvas'); c.width = c.height = ${i.size};
      const g = c.getContext('2d');
      if (${i.scale} < 1) { g.fillStyle = '#1ABC9C'; g.fillRect(0, 0, ${i.size}, ${i.size}); }
      const s = ${i.size} * ${i.scale}, o = (${i.size} - s) / 2;
      g.drawImage(img, o, o, s, s);
      return c.toDataURL('image/png').split(',')[1];
    })()`);
    fs.writeFileSync(path.join(out, i.file), Buffer.from(png, 'base64'));
  }
  app.exit(0);
}).catch((err) => {
  process.stderr.write(`${err.stack || err}\n`);
  app.exit(1);
});

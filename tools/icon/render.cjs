'use strict';
// Renders apps/desktop/resources/icon/jarbas.svg to jarbas.png (512x512) and jarbas.ico (256 + 48 + 32, PNG-in-ICO)
// with the Electron already in the desktop app's devDependencies (no new dependency):
//   pnpm --filter @jarbas/desktop exec electron ../../tools/icon/render.cjs
// An offscreen window shows the SVG at 512 px and capturePage() takes it; the small sizes are rasterized by Chromium
// straight from the vector (a canvas drawImage at the target size), never a downscale of the big bitmap.
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, nativeImage } = require('electron');
const { buildIco } = require('./make-ico.cjs');

const dir = path.resolve(__dirname, '../../apps/desktop/resources/icon');
const svg = fs.readFileSync(path.join(dir, 'jarbas.svg'));
const svgUrl = `data:image/svg+xml;base64,${svg.toString('base64')}`;
const html = `<!doctype html><html><body style="margin:0;background:transparent;overflow:hidden">
<img id="i" src="${svgUrl}" width="512" height="512" style="display:block"></body></html>`;

app.disableHardwareAcceleration();
app.commandLine.appendSwitch('force-device-scale-factor', '1');

app.whenReady().then(async () => {
  const w = new BrowserWindow({
    width: 512,
    height: 512,
    useContentSize: true,
    show: false,
    frame: false,
    transparent: true,
    webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, javascript: true },
  });
  await w.loadURL(`data:text/html;base64,${Buffer.from(html).toString('base64')}`);
  await w.webContents.executeJavaScript('document.getElementById("i").decode()');
  await new Promise((r) => setTimeout(r, 300));
  let big = await w.webContents.capturePage({ x: 0, y: 0, width: 512, height: 512 });
  if (big.getSize().width !== 512) big = big.resize({ width: 512, height: 512, quality: 'best' });
  fs.writeFileSync(path.join(dir, 'jarbas.png'), big.toPNG());

  const small = async (size) => {
    const dataUrl = await w.webContents.executeJavaScript(`(() => {
      const c = document.createElement('canvas'); c.width = ${size}; c.height = ${size};
      c.getContext('2d').drawImage(document.getElementById('i'), 0, 0, ${size}, ${size});
      return c.toDataURL('image/png');
    })()`);
    return nativeImage.createFromDataURL(dataUrl).toPNG();
  };
  const pngs = [await small(256), await small(48), await small(32)];
  fs.writeFileSync(path.join(dir, 'jarbas.ico'), buildIco(pngs));
  process.stdout.write(`wrote ${path.join(dir, 'jarbas.png')} and jarbas.ico (256, 48, 32)\n`);
  app.exit(0);
}).catch((err) => {
  process.stderr.write(`${err && err.stack ? err.stack : err}\n`);
  app.exit(1);
});

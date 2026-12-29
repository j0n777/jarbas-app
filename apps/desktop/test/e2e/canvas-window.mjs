// The canvas window by its page URL. With the HUD, audio, vision and dialogs windows around, Playwright's `firstWindow()`
// can be any of them (seen on a two-monitor PC), and a request sent from the wrong window is refused by main.
export async function canvasWindow(app, timeoutMs = 60_000) {
  await app.firstWindow();
  const until = Date.now() + timeoutMs;
  for (;;) {
    const page = app.windows().find((w) => /\/index\.html/.test(w.url()));
    if (page) return page;
    if (Date.now() > until) throw new Error('no canvas window (index.html) within the timeout');
    await new Promise((r) => setTimeout(r, 200));
  }
}

import { describe, expect, it } from 'vitest';
import { WEB_PARTITION, hardenWebview, popupTarget } from '../../src/main/browser/webview-guard';

describe('Navegador: will-attach-webview policy', () => {
  it('forces the partition, drops preloads and turns Node off', () => {
    const prefs = { preload: 'C:/evil.js', preloadURL: 'file:///evil.js', nodeIntegration: true, nodeIntegrationInSubFrames: true, contextIsolation: false, webviewTag: true, sandbox: false };
    const params: Record<string, string> = { src: 'https://instagram.com', partition: 'persist:other', allowpopups: 'true', preload: 'x.js', webpreferences: 'nodeIntegration=yes' };
    expect(hardenWebview(prefs, params)).toBe(true);
    expect(prefs).not.toHaveProperty('preload');
    expect(prefs).not.toHaveProperty('preloadURL');
    expect(prefs).toMatchObject({ nodeIntegration: false, nodeIntegrationInSubFrames: false, contextIsolation: true, webviewTag: false, sandbox: true });
    expect(params.partition).toBe(WEB_PARTITION);
    expect(params.partition).toBe('persist:jarbas-web');
    expect(params).not.toHaveProperty('allowpopups');
    expect(params).not.toHaveProperty('preload');
    expect(params).not.toHaveProperty('webpreferences');
  });
  it('refuses a src that is not http(s)', () => {
    for (const src of ['file:///C:/secret.html', 'javascript:alert(1)', 'data:text/html,<script>1</script>', 'chrome://gpu', 'jarbas://x', 'not a url']) expect(hardenWebview({}, { src })).toBe(false);
  });
  it('accepts an http src and a missing one', () => {
    expect(hardenWebview({}, { src: 'http://localhost:3000/' })).toBe(true);
    expect(hardenWebview({}, {})).toBe(true);
  });
  it('a popup goes to the same webview only when it is a web address', () => {
    expect(popupTarget('https://example.com/x')).toBe('https://example.com/x');
    expect(popupTarget('file:///C:/x')).toBeUndefined();
    expect(popupTarget('javascript:void(0)')).toBeUndefined();
  });
});

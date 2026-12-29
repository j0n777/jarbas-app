import { describe, expect, it } from 'vitest';
import {
  AbrirInput,
  ClicarInput,
  DigitarInput,
  MAX_SHOT_WIDTH,
  RolarInput,
  TeclaInput,
  bearerOk,
  boxToShot,
  isFinalAction,
  parseWebUrl,
  resolveKey,
  scrollDelta,
  shotScale,
  shotToCss,
} from '../../src/main/browser/logic';
import { addressToUrl } from '../../src/shared/web-address';

describe('Navegador: final-action classifier', () => {
  it.each([
    'Publicar',
    'Postar',
    'Comentar',
    'Enviar',
    'Send',
    'Post',
    'Share',
    'Compartilhar',
    'Comprar',
    'Buy now',
    'Pagar',
    'Pay',
    'Confirmar pagamento',
    'Excluir',
    'Apagar',
    'Delete',
    'Remove',
    'Remover',
    'Assinar',
    'Subscribe',
    'enviar mensagem',
    'PUBLICAR agora',
    'Submit order',
    'Responder',
    'Finalizar compra',
    'Transferir',
  ])('%s is final', (name) => expect(isFinalAction({ name })).toBe(true));

  it.each(['Curtir', 'Seguir', 'Pesquisar', 'Próximo', 'Comentários', 'Postagens recentes', 'Entrar', '', 'Compartilhamento'])('%s is not final', (name) =>
    expect(isFinalAction({ name })).toBe(false),
  );

  it('final:true wins over any name, and a missing name is not final', () => {
    expect(isFinalAction({ final: true, name: 'Curtir' })).toBe(true);
    expect(isFinalAction({ final: true })).toBe(true);
    expect(isFinalAction({ final: false, name: 'Curtir' })).toBe(false);
    expect(isFinalAction({})).toBe(false);
  });

  it('final:false does not excuse a matching name', () => expect(isFinalAction({ final: false, name: 'Publicar' })).toBe(true));
});

describe('Navegador: bearer check', () => {
  const token = 'a'.repeat(32);
  it('accepts only the exact token', () => {
    expect(bearerOk(`Bearer ${token}`, token)).toBe(true);
    expect(bearerOk(`Bearer ${'b'.repeat(32)}`, token)).toBe(false);
    expect(bearerOk(`Bearer ${token}x`, token)).toBe(false);
    expect(bearerOk(`bearer ${token}`, token)).toBe(false);
    expect(bearerOk(token, token)).toBe(false);
    expect(bearerOk('Bearer ', token)).toBe(false);
    expect(bearerOk(undefined, token)).toBe(false);
    expect(bearerOk([`Bearer ${token}`], token)).toBe(false);
  });
  it('an empty expected token never matches', () => expect(bearerOk('Bearer x', '')).toBe(false));
});

describe('Navegador: screenshot space', () => {
  it('a 1920 px capture of a 1920 css px page is shown at 1280: scale 2/3', () => {
    const s = shotScale(1920, 1920);
    expect(s.width).toBe(MAX_SHOT_WIDTH);
    expect(s.scale).toBeCloseTo(1280 / 1920);
  });
  it('a narrow page is not upscaled; a hidpi capture is measured in device pixels', () => {
    expect(shotScale(800, 800)).toEqual({ scale: 1, width: 800 });
    expect(shotScale(800, 1000).scale).toBeCloseTo(1.25);
    expect(shotScale(1000, 2000).scale).toBeCloseTo(1.28);
  });
  it('boxes go to screenshot space and clicks come back to css px', () => {
    const { scale } = shotScale(1920, 1920);
    expect(boxToShot({ x: 960, y: 300, w: 90, h: 30 }, scale)).toEqual({ x: 640, y: 200, w: 60, h: 20 });
    const p = shotToCss({ x: 640, y: 200 }, scale);
    expect(p.x).toBeCloseTo(960);
    expect(p.y).toBeCloseTo(300);
  });
  it('never divides by zero', () => expect(shotScale(0, 100).scale).toBe(100));
});

describe('Navegador: addresses, keys, scrolling', () => {
  it('parseWebUrl accepts http(s) and bare hosts, refuses every other scheme', () => {
    expect(parseWebUrl('https://example.com/a?b=1')).toBe('https://example.com/a?b=1');
    expect(parseWebUrl('instagram.com/ronaldinho')).toBe('https://instagram.com/ronaldinho');
    expect(parseWebUrl('localhost:3000')).toBe('https://localhost:3000/');
    expect(parseWebUrl('http://127.0.0.1:8080/x')).toBe('http://127.0.0.1:8080/x');
    for (const bad of ['javascript:alert(1)', 'file:///C:/x', 'data:text/html,hi', 'about:blank', 'chrome://settings', '', '   ', 'x'.repeat(3000)]) expect(parseWebUrl(bad)).toBeUndefined();
  });
  it('the address bar searches for text that is not an address and refuses other schemes', () => {
    expect(addressToUrl('instagram.com')).toBe('https://instagram.com/');
    expect(addressToUrl('ronaldinho gaúcho')).toBe('https://www.google.com/search?q=ronaldinho%20ga%C3%BAcho');
    expect(addressToUrl('javascript:alert(1)')).toBeUndefined();
    expect(addressToUrl('file:///C:/x')).toBeUndefined();
    expect(addressToUrl('  ')).toBeUndefined();
  });
  it('resolveKey knows the listed keys, case-insensitively, with aliases', () => {
    expect(resolveKey('Enter')).toMatchObject({ key: 'Enter', vk: 13, text: '\r' });
    expect(resolveKey('ESC')?.key).toBe('Escape');
    expect(resolveKey('pagedown')).toMatchObject({ key: 'PageDown', vk: 34 });
    expect(resolveKey('Tab')?.text).toBeUndefined();
    expect(resolveKey('F13')).toBeUndefined();
    expect(resolveKey('Ctrl+A')).toBeUndefined();
  });
  it('scrollDelta signs', () => {
    expect(scrollDelta('baixo', 2)).toEqual({ dx: 0, dy: 240 });
    expect(scrollDelta('cima', 1)).toEqual({ dx: 0, dy: -120 });
    expect(scrollDelta('esquerda', 1)).toEqual({ dx: -120, dy: 0 });
    expect(scrollDelta('direita', 3)).toEqual({ dx: 360, dy: 0 });
  });
});

describe('Navegador: tool input schemas', () => {
  it('abrir needs a url, nothing else', () => {
    expect(AbrirInput.safeParse({ url: 'instagram.com' }).success).toBe(true);
    expect(AbrirInput.safeParse({}).success).toBe(false);
    expect(AbrirInput.safeParse({ url: 'x', extra: 1 }).success).toBe(false);
  });
  it('clicar takes n, or x and y, never both, never half', () => {
    expect(ClicarInput.safeParse({ n: 3 }).success).toBe(true);
    expect(ClicarInput.safeParse({ n: 3, final: true }).success).toBe(true);
    expect(ClicarInput.safeParse({ x: 10, y: 20 }).success).toBe(true);
    expect(ClicarInput.safeParse({}).success).toBe(false);
    expect(ClicarInput.safeParse({ x: 10 }).success).toBe(false);
    expect(ClicarInput.safeParse({ n: 1, x: 10, y: 20 }).success).toBe(false);
    expect(ClicarInput.safeParse({ n: 0 }).success).toBe(false);
    expect(ClicarInput.safeParse({ n: 1.5 }).success).toBe(false);
    expect(ClicarInput.safeParse({ x: -1, y: 2 }).success).toBe(false);
    expect(ClicarInput.safeParse({ x: Number.NaN, y: 2 }).success).toBe(false);
  });
  it('digitar, tecla and rolar are bounded', () => {
    expect(DigitarInput.safeParse({ texto: 'oi' }).success).toBe(true);
    expect(DigitarInput.safeParse({ texto: '' }).success).toBe(false);
    expect(DigitarInput.safeParse({ texto: 'x'.repeat(5001) }).success).toBe(false);
    expect(TeclaInput.safeParse({ nome: 'Enter' }).success).toBe(true);
    expect(TeclaInput.safeParse({ nome: '' }).success).toBe(false);
    expect(RolarInput.safeParse({ direcao: 'baixo' }).success).toBe(true);
    expect(RolarInput.safeParse({ direcao: 'baixo', quantidade: 20 }).success).toBe(true);
    expect(RolarInput.safeParse({ direcao: 'baixo', quantidade: 21 }).success).toBe(false);
    expect(RolarInput.safeParse({ direcao: 'diagonal' }).success).toBe(false);
  });
});

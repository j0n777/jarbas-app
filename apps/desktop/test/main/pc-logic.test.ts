import { describe, expect, it } from 'vitest';
import {
  type Combo,
  PcClicarInput,
  PcDigitarInput,
  PcFocarInput,
  PcPreencherInput,
  PC_IDLE_MS,
  PC_OWN_GRACE_MS,
  idleFromTicks,
  userIsBusy,
  PcRolarInput,
  PcTeclaInput,
  PcVerInput,
  KEYBOARD_BLOCKED_PROCS,
  POINTER_BLOCKED_PROCS,
  pointerRefusal,
  blockedCombo,
  describeJanelas,
  describePcVer,
  helperRefusal,
  isPcFinalClick,
  isPcFinalKey,
  keyboardRefusal,
  parseCombo,
  pcWheel,
} from '../../src/main/pc/logic';

const combo = (s: string): Combo => {
  const c = parseCombo(s);
  if (typeof c === 'string') throw new Error(`expected a combo for "${s}": ${c}`);
  return c;
};

describe('parseCombo', () => {
  it('parses ctrl+l into modifier then key codes', () => {
    const c = combo('ctrl+l');
    expect(c.vks).toEqual([0x11, 0x4c]);
    expect(c.media).toBe(false);
    expect(c.key).toBe('l');
    expect(c.label).toBe('ctrl+l');
  });

  it('parses single keys, aliases and function keys, case-insensitive', () => {
    expect(combo('Enter').vks).toEqual([0x0d]);
    expect(combo('Return').key).toBe('enter');
    expect(combo('esc').key).toBe('escape');
    expect(combo('f5').vks).toEqual([0x74]);
    expect(combo('F12').vks).toEqual([0x7b]);
    expect(combo('5').vks).toEqual([0x35]);
    expect(combo('alt+tab').vks).toEqual([0x12, 0x09]);
  });

  it('a media key alone is media; with a modifier it is refused', () => {
    const c = combo('proxima');
    expect(c.media).toBe(true);
    expect(c.vks).toEqual([0xb0]);
    expect(typeof parseCombo('ctrl+proxima')).toBe('string');
  });

  it('refuses two main keys, unknown keys, f13, more than 4 keys, empty and repeated modifiers', () => {
    expect(parseCombo('a+b')).toMatch(/Só uma tecla/);
    expect(parseCombo('ctrl+bananas')).toMatch(/desconhecida/);
    expect(typeof parseCombo('f13')).toBe('string');
    expect(parseCombo('ctrl+shift+alt+win+a')).toMatch(/até 4/);
    expect(typeof parseCombo('')).toBe('string');
    expect(typeof parseCombo('   ')).toBe('string');
    expect(parseCombo('ctrl+ctrl+a')).toMatch(/repetida/);
  });

  it('labels in canonical order regardless of input order; accepts 4 keys and spaces', () => {
    expect(combo('shift+ctrl+t').label).toBe('ctrl+shift+t');
    expect(combo('t').label).toBe('t');
    expect(combo('win+alt+shift+ctrl').label).toBe('ctrl+shift+alt+win');
    expect(combo('control + SHIFT + t').vks).toEqual([0x11, 0x10, 0x54]);
  });

  it('modifier-only combos have no main key', () => {
    const c = combo('ctrl+shift');
    expect(c.key).toBeUndefined();
    expect(c.label).toBe('ctrl+shift');
  });
});

describe('blockedCombo', () => {
  it.each(['win+r', 'win+x', 'shift+delete'])('blocks %s', (s) => {
    expect(blockedCombo(combo(s))).toBeTruthy();
  });
  it.each(['ctrl+c', 'win+d', 'delete', 'shift+a'])('does not block %s', (s) => {
    expect(blockedCombo(combo(s))).toBeUndefined();
  });
});

describe('keyboardRefusal', () => {
  it('refuses typing in terminals, case-insensitively', () => {
    for (const p of ['cmd', 'CMD', 'PowerShell', 'pwsh', 'WindowsTerminal']) {
      expect(keyboardRefusal({ proc: p, typing: true }), p).toBeTruthy();
      expect(keyboardRefusal({ proc: p, combo: combo('enter'), typing: false }), p).toBeTruthy();
    }
  });
  it('refuses typing in Explorer but allows arrows/enter/f5', () => {
    expect(keyboardRefusal({ proc: 'explorer', typing: true })).toBeTruthy();
    expect(keyboardRefusal({ proc: 'Explorer', combo: combo('down'), typing: false })).toBeUndefined();
    expect(keyboardRefusal({ proc: 'explorer', combo: combo('enter'), typing: false })).toBeUndefined();
    expect(keyboardRefusal({ proc: 'explorer', combo: combo('f5'), typing: false })).toBeUndefined();
  });
  it('refuses modified or unlisted keys in Explorer', () => {
    expect(keyboardRefusal({ proc: 'explorer', combo: combo('ctrl+a'), typing: false })).toBeTruthy();
    expect(keyboardRefusal({ proc: 'explorer', combo: combo('a'), typing: false })).toBeTruthy();
    expect(keyboardRefusal({ proc: 'explorer', combo: combo('f4'), typing: false })).toBeTruthy();
  });
  it('media keys are allowed even in a terminal', () => {
    expect(keyboardRefusal({ proc: 'cmd', combo: combo('proxima'), typing: false })).toBeUndefined();
  });
  it('allows notepad', () => {
    expect(keyboardRefusal({ proc: 'notepad', typing: true })).toBeUndefined();
    expect(keyboardRefusal({ proc: 'notepad', combo: combo('ctrl+s'), typing: false })).toBeUndefined();
  });
});

describe('isPcFinalClick', () => {
  const base = { names: [] as string[], proc: 'notepad', double: false };
  it('final flag wins', () => expect(isPcFinalClick({ ...base, final: true })).toBe(true));
  it('names Enviar / Publicar are final', () => {
    expect(isPcFinalClick({ ...base, names: ['Enviar'] })).toBe(true);
    expect(isPcFinalClick({ ...base, names: ['x', 'Publicar agora'] })).toBe(true);
  });
  it('double-click on a runnable in explorer is final; single click is not', () => {
    expect(isPcFinalClick({ ...base, proc: 'explorer', double: true, names: ['setup.exe'] })).toBe(true);
    expect(isPcFinalClick({ ...base, proc: 'Explorer', double: true, names: ['Setup.EXE'] })).toBe(true);
    expect(isPcFinalClick({ ...base, proc: 'explorer', double: false, names: ['setup.exe'] })).toBe(false);
  });
  it('any double click in explorer is final (even a plain-looking name or none); outside explorer it is not', () => {
    expect(isPcFinalClick({ ...base, proc: 'explorer', double: true, names: ['foto'] })).toBe(true);
    expect(isPcFinalClick({ ...base, proc: 'explorer', double: true, names: [] })).toBe(true);
    expect(isPcFinalClick({ ...base, proc: 'notepad', double: true, names: ['setup.exe'] })).toBe(false);
  });
  it('explorer items named abrir/open/executar/run/admin are final on a single click; other items are not', () => {
    for (const n of ['Abrir', 'Open with', 'Executar como administrador', 'Run', 'Admin tools']) expect(isPcFinalClick({ ...base, proc: 'explorer', names: [n] }), n).toBe(true);
    expect(isPcFinalClick({ ...base, proc: 'explorer', names: ['foto.png'] })).toBe(false);
    expect(isPcFinalClick({ ...base, proc: 'notepad', names: ['Abrir'] })).toBe(false);
  });
  it.each(['Instalar', 'Executar', 'Permitir', 'Aceitar', 'Esvaziar Lixeira', 'Desligar', 'Reiniciar', 'Formatar', 'Concluir', 'Confirmar', 'Sim', 'Yes', 'OK', 'Doar', 'Shut down'])('desktop final name %s', (n) => {
    expect(isPcFinalClick({ ...base, names: [n] })).toBe(true);
  });
  it('Curtir is not final', () => expect(isPcFinalClick({ ...base, names: ['Curtir'] })).toBe(false));
});

describe('isPcFinalKey', () => {
  const k = (s: string, proc: string, focusName = '', final?: boolean) => isPcFinalKey({ final, combo: combo(s), proc, focusName });
  it.each(['WhatsApp', 'Telegram', 'brave', 'explorer'])('enter in %s is final', (p) => expect(k('enter', p)).toBe(true));
  it('ctrl+enter in a messenger is final', () => expect(k('ctrl+enter', 'slack')).toBe(true));
  it('shift+enter is not final', () => expect(k('shift+enter', 'whatsapp')).toBe(false));
  it('enter in notepad is not final unless the focused element says Enviar', () => {
    expect(k('enter', 'notepad')).toBe(false);
    expect(k('enter', 'notepad', 'Enviar')).toBe(true);
  });
  it('non-enter keys are not final in a messenger, unless flagged', () => {
    expect(k('tab', 'whatsapp')).toBe(false);
    expect(k('tab', 'whatsapp', '', true)).toBe(true);
  });
});

describe('isPcFinalKey (hardened)', () => {
  const k = (s: string, proc: string, focusName = '') => isPcFinalKey({ combo: combo(s), proc, focusName });
  it('enter or space on a control whose name is final', () => {
    expect(k('enter', 'notepad', 'Instalar')).toBe(true);
    expect(k('space', 'notepad', 'Permitir')).toBe(true);
    expect(k('space', 'notepad', 'Cancelar')).toBe(false);
    expect(k('tab', 'notepad', 'Instalar')).toBe(false);
  });
  it('enter with any modifier in browsers and explorer is final', () => {
    expect(k('ctrl+enter', 'chrome')).toBe(true);
    expect(k('shift+enter', 'chrome')).toBe(true);
    expect(k('alt+enter', 'explorer')).toBe(true);
  });
  it('in messaging apps enter is final except plain shift+enter; applicationframehost counts', () => {
    expect(k('enter', 'viber')).toBe(true);
    expect(k('ctrl+enter', 'hxoutlook')).toBe(true);
    expect(k('enter', 'ApplicationFrameHost')).toBe(true);
    expect(k('shift+enter', 'discord')).toBe(false);
    expect(k('shift+ctrl+enter', 'discord')).toBe(true);
  });
});

describe('pointer and keyboard hardening', () => {
  it('pointerRefusal blocks terminals, remote desktops, on-screen keyboard and consoles, case-insensitively', () => {
    for (const p of ['WindowsTerminal', 'cmd', 'mstsc', 'AnyDesk', 'vmconnect', 'osk', 'TabTip', 'TextInputHost', 'regedit', 'mmc', 'taskmgr']) expect(pointerRefusal(p), p).toBeTruthy();
    for (const p of ['notepad', 'chrome', 'explorer', 'code', '']) expect(pointerRefusal(p), p).toBeUndefined();
  });
  it('keyboard-blocked is a superset of pointer-blocked plus search/start and code editors', () => {
    for (const p of POINTER_BLOCKED_PROCS) expect(KEYBOARD_BLOCKED_PROCS).toContain(p);
    for (const p of ['searchhost', 'startmenuexperiencehost', 'code', 'cursor', 'devenv', 'idea64']) expect(KEYBOARD_BLOCKED_PROCS).toContain(p);
    expect(keyboardRefusal({ proc: 'Code', typing: true })).toBeTruthy();
    expect(keyboardRefusal({ proc: 'cursor', combo: combo('enter'), typing: false })).toBeTruthy();
  });
  it('an unknown (empty) foreground program is refused; media still passes', () => {
    expect(keyboardRefusal({ proc: '', typing: true })).toMatch(/pc_ver/);
    expect(keyboardRefusal({ proc: '', combo: combo('proxima'), typing: false })).toBeUndefined();
  });
  it('typed text naming a runnable file or the Startup folder is refused', () => {
    for (const t of ['x.bat', 'run.EXE', 'a.ps1', 'link.lnk', 'site.url', 'script.py', 'C:\\Users\\x\\Start Menu\\Programs\\Startup\\a']) expect(keyboardRefusal({ proc: 'notepad', typing: true, text: t }), t).toBeTruthy();
    expect(keyboardRefusal({ proc: 'notepad', typing: true, text: 'olá mundo, a lista.txt' })).toBeUndefined();
    expect(keyboardRefusal({ proc: 'notepad', typing: true, text: 'shell:startup' })).toBeTruthy();
    expect(keyboardRefusal({ proc: 'notepad', typing: true, text: 'C:/Users/x/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/' })).toBeTruthy();
    // the word alone is just text
    expect(keyboardRefusal({ proc: 'notepad', typing: true, text: 'minha startup de IA vai bem' })).toBeUndefined();
  });
  it('text with a newline is refused in browsers only', () => {
    expect(keyboardRefusal({ proc: 'brave', typing: true, text: 'a\nb' })).toBeTruthy();
    expect(keyboardRefusal({ proc: 'brave', typing: true, text: 'a b' })).toBeUndefined();
    expect(keyboardRefusal({ proc: 'notepad', typing: true, text: 'a\nb' })).toBeUndefined();
  });
  it('blockedCombo: win+o/h/u everywhere; f12 and ctrl+shift+i/j/c only in browsers', () => {
    for (const s of ['win+o', 'win+h', 'win+u']) expect(blockedCombo(combo(s)), s).toBeTruthy();
    for (const s of ['f12', 'ctrl+shift+i', 'ctrl+shift+j', 'ctrl+shift+c']) {
      expect(blockedCombo(combo(s), 'brave'), s).toBeTruthy();
      expect(blockedCombo(combo(s), 'Chrome'), s).toBeTruthy();
      expect(blockedCombo(combo(s), 'notepad'), s).toBeUndefined();
      expect(blockedCombo(combo(s)), s).toBeUndefined();
    }
    expect(blockedCombo(combo('ctrl+shift+t'), 'brave')).toBeUndefined();
  });
  it('helperRefusal explains focus_changed', () => {
    expect(helperRefusal('focus_changed')).toMatch(/Outra janela/);
  });
});

describe('pcWheel', () => {
  it('signs: cima +, baixo -, esquerda hwheel -, direita hwheel +', () => {
    expect(pcWheel('cima', 2)).toEqual({ wheel: 240, hwheel: 0 });
    expect(pcWheel('baixo', 3)).toEqual({ wheel: -360, hwheel: 0 });
    expect(pcWheel('esquerda', 1)).toEqual({ wheel: 0, hwheel: -120 });
    expect(pcWheel('direita', 1)).toEqual({ wheel: 0, hwheel: 120 });
  });
});

describe('input schemas', () => {
  it('PcClicarInput: n XOR x,y', () => {
    expect(PcClicarInput.safeParse({ n: 1 }).success).toBe(true);
    expect(PcClicarInput.safeParse({ x: 10, y: 20 }).success).toBe(true);
    expect(PcClicarInput.safeParse({ n: 1, x: 10, y: 20 }).success).toBe(false);
    expect(PcClicarInput.safeParse({ n: 1, x: 10 }).success).toBe(false);
    expect(PcClicarInput.safeParse({ x: 10 }).success).toBe(false);
    expect(PcClicarInput.safeParse({ y: 10 }).success).toBe(false);
    expect(PcClicarInput.safeParse({}).success).toBe(false);
    expect(PcClicarInput.safeParse({ n: 0 }).success).toBe(false);
    expect(PcClicarInput.safeParse({ n: 1, extra: 1 }).success).toBe(false);
    expect(PcClicarInput.safeParse({ n: 1, botao: 'meio' }).success).toBe(false);
  });
  it('PcRolarInput: x and y together or neither', () => {
    expect(PcRolarInput.safeParse({ direcao: 'baixo' }).success).toBe(true);
    expect(PcRolarInput.safeParse({ direcao: 'baixo', x: 1, y: 2 }).success).toBe(true);
    expect(PcRolarInput.safeParse({ direcao: 'baixo', x: 1 }).success).toBe(false);
    expect(PcRolarInput.safeParse({ direcao: 'baixo', y: 1 }).success).toBe(false);
    expect(PcRolarInput.safeParse({ direcao: 'diagonal' }).success).toBe(false);
    expect(PcRolarInput.safeParse({ direcao: 'baixo', quantidade: 21 }).success).toBe(false);
  });
  it('other schemas enforce bounds and strictness', () => {
    expect(PcVerInput.safeParse({}).success).toBe(true);
    expect(PcVerInput.safeParse({ tela: 0 }).success).toBe(false);
    expect(PcDigitarInput.safeParse({ texto: '' }).success).toBe(false);
    expect(PcDigitarInput.safeParse({ texto: 'oi' }).success).toBe(true);
    expect(PcTeclaInput.safeParse({ nome: 'enter', vezes: 11 }).success).toBe(false);
    expect(PcTeclaInput.safeParse({ nome: 'enter', vezes: 2, final: true }).success).toBe(true);
    expect(PcFocarInput.safeParse({ n: 1 }).success).toBe(true);
    expect(PcFocarInput.safeParse({}).success).toBe(false);
  });
});

describe('texts', () => {
  it('helperRefusal maps the helper codes to Portuguese', () => {
    expect(helperRefusal('jarbas_window')).toMatch(/janela do próprio Jarbas/);
    expect(helperRefusal('blocked_app:cmd')).toContain('cmd');
    expect(helperRefusal('no_window')).toMatch(/não existe mais/);
    expect(helperRefusal('weird')).toMatch(/Windows recusou/);
  });
  it('describePcVer lists elements, or explains why there are none', () => {
    const v = { jpg: '', largura: 1280, altura: 720, tela: 1, telas: 2, janela: { title: 'Bloco', proc: 'notepad' }, elementos: [{ n: 1, papel: 'botão', nome: 'OK', x: 1, y: 2, w: 3, h: 4 }], semLista: false };
    const t = describePcVer(v);
    expect(t).toContain('Tela 1 de 2, print de 1280x720');
    expect(t).toContain('[1] botão «OK» x=1 y=2 3x4');
    expect(describePcVer({ ...v, elementos: [], semLista: true })).toContain('não respondeu');
    expect(describePcVer({ ...v, elementos: [], janela: { title: '', proc: '' } })).toContain('Nenhuma janela em primeiro plano');
  });
  it('describeJanelas', () => {
    expect(describeJanelas([])).toBe('Nenhuma janela aberta.');
    expect(describeJanelas([{ n: 1, title: 'A', proc: 'a', min: true }])).toContain('[1] «A» (a) minimizada');
  });
});

describe('idle guard maths', () => {
  it('idleFromTicks is the plain difference, and survives the 32-bit tick wraparound', () => {
    expect(idleFromTicks(10_000, 4000)).toBe(6000);
    expect(idleFromTicks(5, 4_294_967_290)).toBe(11);
    expect(idleFromTicks(0, 4_294_967_295)).toBe(1);
    expect(idleFromTicks(7, 7)).toBe(0);
  });

  it('userIsBusy: the threshold decides when the last input is not ours', () => {
    expect(PC_IDLE_MS).toBe(8000);
    expect(userIsBusy({ idleMs: 7999 })).toBe(true);
    expect(userIsBusy({ idleMs: 8000 })).toBe(false);
    expect(userIsBusy({ idleMs: 500, thresholdMs: 300 })).toBe(false);
  });

  it('userIsBusy: only input inside OUR latest action [t0, t1 + grace] is ours', () => {
    expect(PC_OWN_GRACE_MS).toBe(250);
    const own = { t0: 1000, t1: 1100 };
    expect(userIsBusy({ idleMs: 50, last: 1000, own })).toBe(false);
    expect(userIsBusy({ idleMs: 50, last: 1100, own })).toBe(false);
    expect(userIsBusy({ idleMs: 50, last: 1350, own })).toBe(false); // the boundary is inclusive
    expect(userIsBusy({ idleMs: 50, last: 1351, own })).toBe(true); // 1 ms later: the user
    expect(userIsBusy({ idleMs: 50, last: 999, own })).toBe(true); // before our action: the user
    expect(userIsBusy({ idleMs: 50, last: 1100 })).toBe(true); // no own action known: nothing is ours
    expect(userIsBusy({ idleMs: 30_000, last: 1, own })).toBe(false);
  });

  it('the own-input window survives the tick wraparound', () => {
    const own = { t0: 4_294_967_200, t1: 50 };
    expect(userIsBusy({ idleMs: 50, last: 20, own })).toBe(false);
    expect(userIsBusy({ idleMs: 50, last: 4_294_967_250, own })).toBe(false);
    expect(userIsBusy({ idleMs: 50, last: 400, own })).toBe(true);
  });
});

describe('new tool inputs and texts', () => {
  it('pc_ver accepts janela (1..60); pc_preencher needs n and a non-empty texto', () => {
    expect(PcVerInput.safeParse({ janela: 2, print: false }).success).toBe(true);
    expect(PcVerInput.safeParse({ janela: 0 }).success).toBe(false);
    expect(PcPreencherInput.safeParse({ n: 2, texto: 'oi' }).success).toBe(true);
    expect(PcPreencherInput.safeParse({ n: 2, texto: '' }).success).toBe(false);
    expect(PcPreencherInput.safeParse({ texto: 'oi' }).success).toBe(false);
    expect(PcPreencherInput.safeParse({ n: 2, texto: 'oi', x: 1 }).success).toBe(false);
  });

  it('helper refusals for elements and fields are sentences', () => {
    expect(helperRefusal('no_element')).toMatch(/pc_ver/);
    expect(helperRefusal('no_value')).toMatch(/não aceita escrita direta/);
    expect(helperRefusal('password_field')).toMatch(/não aceita escrita direta/);
  });
});

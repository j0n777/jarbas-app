import { describe, expect, it } from 'vitest';
import { CARD_NEEDS_NUMBER, VoiceController, cardNotUnderstood, type SpokenCardAnswer } from '../src/controller';
import { cardPhrase, type VoiceCard } from '../src/tts';
import { FakeClock } from './fake-clock';

const card = (number: number, voice: VoiceCard['spoken']['voice'] = 'yes', over: Partial<VoiceCard> = {}): VoiceCard => ({
  id: `c${number}`,
  number,
  title: 'Landing page',
  spoken: { agent: 'claude', asks: voice === 'yes' ? 'rodar um comando' : 'apagar arquivos ou pastas', voice },
  ...over,
});

const tick = () => new Promise((r) => setTimeout(r, 0));

/** A controller with scripted transcripts; `said` are the spoken lines, `answers` what reached the daemon port. */
function setup(onFinalInfo?: (info: { answering?: boolean }) => void) {
  const clock = new FakeClock();
  const said: string[] = [];
  const answers: SpokenCardAnswer[] = [];
  const sent: string[] = [];
  let transcript = '';
  let stopped = 0;
  let listening = false;
  const c = new VoiceController(
    {
      capture: (on) => {
        listening = on;
      },
      transcribePartial: () => '',
      transcribeFinal: (_pcm, _signal, info) => {
        onFinalInfo?.(info);
        return transcript;
      },
      send: (text) => {
        sent.push(text);
        return undefined;
      },
      answerCard: (a) => {
        answers.push(a);
        return { notice: a.yes ? 'Autorizado.' : 'Recusado.' };
      },
      speak: (text) => {
        said.push(text);
      },
      stopSpeaking: () => {
        stopped++;
      },
      brainStop: () => {},
      playSound: () => {},
      focusWindow: () => {},
      setPlaybackActive: () => {},
      audit: () => {},
      onState: () => {},
    },
    clock,
    { segmenter: { push: (p: number) => (p > 0.5 ? { kind: 'phrase' as const, reason: 'silence' as const, start: 0, end: 1 } : undefined), reset: () => {} } },
  );
  c.enable(true);
  /** The line plays to its end. */
  const play = () => {
    c.speechBusy(true);
    c.speechBusy(false);
  };
  /** The user says `text` into the open window. */
  const say = async (text: string) => {
    transcript = text;
    c.frame(new Int16Array(160), 0.9);
    await tick();
  };
  /** A wake, then the words. */
  const wakeSay = async (text: string) => {
    clock.advance(1_000);
    c.wake({ by: 'word', peakDb: 0, outputDb: -120 });
    await say(text);
  };
  return { c, clock, said, answers, sent, play, say, wakeSay, listening: () => listening, stopped: () => stopped };
}

describe('the line of a card', () => {
  it('names the agent, the session, what is asked and the number, and asks', () => {
    expect(cardPhrase(card(3))).toBe('Jarbas pede: pedido 3: Claude Code, na sessão Landing page, quer rodar um comando; autoriza ou não?');
    expect(cardPhrase(card(4, 'yes', { spoken: { agent: 'codex', asks: 'editar arquivos', voice: 'yes' }, title: undefined }))).toBe('Jarbas pede: pedido 4: Codex quer editar arquivos; autoriza ou não?');
    expect(cardPhrase(card(4, 'yes', { spoken: { agent: 'antigravity', asks: 'editar arquivos', voice: 'yes' }, title: undefined }))).toBe('Jarbas pede: pedido 4: Gemini (Antigravity) quer editar arquivos; autoriza ou não?');
  });
  it('leaves out a title that holds a path, and never ends with the words that release a destructive card', () => {
    expect(cardPhrase(card(3, 'yes', { title: 'C:\\\\Users\\\\x\\\\proj' }))).not.toContain('sessão');
    const phrase = cardPhrase(card(3, 'phrase'));
    expect(phrase).toContain('autorizo o pedido 3');
    expect(phrase.endsWith('autorizo o pedido 3, com o número. Autoriza ou não?')).toBe(true);
    expect(cardPhrase(card(3, 'click'))).toContain('só com o clique no cartão');
    expect(cardPhrase(card(3, 'click'))).not.toContain('autorizo o pedido');
  });
});

describe('a permission card by voice', () => {
  it('is announced, opens the window, and a bare "sim" answers that card; the notice opens no window', async () => {
    const t = setup();
    t.c.cardOpened(card(3));
    expect(t.said).toEqual([cardPhrase(card(3))]);
    expect(t.listening()).toBe(false);
    t.play();
    expect(t.listening()).toBe(true);
    await t.say('Sim.');
    expect(t.answers).toEqual([{ number: 3, yes: true, form: 'bound' }]);
    expect(t.said.at(-1)).toBe('Autorizado.');
    t.play();
    expect(t.listening()).toBe(false);
    expect(t.sent).toEqual([]);
  });

  it.each(['sim mas', 'não sei', 'pode abrir o projeto', 'autoriza'])('%j answers nothing: a short notice, the card stays', async (words) => {
    const t = setup();
    t.c.cardOpened(card(3));
    t.play();
    await t.say(words);
    expect(t.answers).toEqual([]);
    expect(t.sent).toEqual([]);
    expect(t.said.at(-1)).toBe(cardNotUnderstood(3));
  });

  it('"cancela" and "para" keep their meaning: they never refuse', async () => {
    for (const words of ['cancela', 'para']) {
      const t = setup();
      t.c.cardOpened(card(3));
      t.play();
      await t.say(words);
      expect(t.answers).toEqual([]);
    }
  });

  it('several cards: one at a time, the next after the previous ends; "sim" means only the one heard', async () => {
    const t = setup();
    t.c.cardOpened(card(3));
    t.c.cardOpened(card(4));
    t.c.cardOpened(card(5));
    expect(t.said).toHaveLength(1);
    t.play();
    await t.say('sim');
    expect(t.answers).toEqual([{ number: 3, yes: true, form: 'bound' }]);
    t.c.cardClosed('c3');
    await tick();
    expect(t.said.at(-1)).toBe('Autorizado.');
    t.play();
    expect(t.said.at(-1)).toBe(cardPhrase(card(4)));
    // 4 expires before anyone answers: 5 is next, and 4 is never answered by a late "sim"
    t.play();
    t.c.cardClosed('c4');
    expect(t.answers).toHaveLength(1);
  });

  it('a card that ends while its line waits or sounds: the line is dropped or cut, and no window opens for it', async () => {
    const t = setup();
    t.c.cardOpened(card(3));
    t.c.cardOpened(card(4));
    t.c.cardClosed('c4');
    t.c.speechBusy(true);
    t.c.cardClosed('c3');
    expect(t.stopped()).toBe(1);
    t.c.speechBusy(false);
    expect(t.listening()).toBe(false);
    expect(t.said).toHaveLength(1);
  });

  it('a card that ends while the user answers: the answer still names it (the daemon changes nothing), never the next card', async () => {
    const t = setup();
    t.c.cardOpened(card(3));
    t.c.cardOpened(card(4));
    t.play();
    t.c.cardClosed('c3');
    expect(t.said).toHaveLength(1);
    await t.say('sim');
    expect(t.answers).toEqual([{ number: 3, yes: true, form: 'bound' }]);
  });

  it('a line the engine could not say does not count as heard: no window, and a bare word after a wake asks the number', async () => {
    const t = setup();
    t.c.cardOpened(card(3));
    t.c.speechBusy(true);
    t.c.speechFailed();
    t.c.speechBusy(false);
    expect(t.listening()).toBe(false);
    await t.wakeSay('Jarbas, autorizo.');
    expect(t.answers).toEqual([]);
    expect(t.said.at(-1)).toBe(CARD_NEEDS_NUMBER);
  });

  it('echo: nothing Jarbas is saying is heard (no window while it speaks), and its own words are no answer', async () => {
    const t = setup();
    t.c.cardOpened(card(3, 'phrase'));
    t.c.speechBusy(true);
    await t.say(cardPhrase(card(3, 'phrase')));
    await t.say('sim');
    expect(t.listening()).toBe(false);
    expect(t.answers).toEqual([]);
    t.c.speechBusy(false);
    await t.say(cardPhrase(card(3, 'phrase')));
    expect(t.answers).toEqual([]);
  });

  it('with a wake and no window: the only open card that was heard; otherwise the number is asked', async () => {
    const t = setup();
    t.c.cardOpened(card(3));
    t.play();
    await t.say('que horas são'); // the window is used up
    t.play();
    await t.wakeSay('Jarbas, autorizo.');
    expect(t.answers).toEqual([{ number: 3, yes: true, form: 'only' }]);

    const two = setup();
    two.c.cardOpened(card(3));
    two.c.cardOpened(card(4));
    two.play();
    await two.say('bom');
    two.play();
    await two.wakeSay('Jarbas, autorizo');
    expect(two.answers).toEqual([]);
    expect(two.said.at(-1)).toBe(CARD_NEEDS_NUMBER);
  });

  it('a card whose line was cut off by a wake was not heard: "autorizo" asks for the number', async () => {
    const t = setup();
    t.c.cardOpened(card(3));
    t.c.speechBusy(true);
    t.clock.advance(1_000);
    expect(t.c.wake({ by: 'word', peakDb: 20, outputDb: -20 })).toBe(true);
    t.c.speechBusy(false);
    await t.say('Jarbas, autorizo');
    expect(t.answers).toEqual([]);
    expect(t.said.at(-1)).toBe(CARD_NEEDS_NUMBER);
  });

  it('numbers work at any time, with their form; above 20 too', async () => {
    const t = setup();
    t.c.cardOpened(card(57, 'phrase'));
    t.play();
    await t.say('autorizo o pedido 57');
    expect(t.answers).toEqual([{ number: 57, yes: true, form: 'phrase' }]);
    t.play();
    await t.wakeSay('Jarbas, confirmo 57');
    await t.wakeSay('Jarbas, não autorizo o pedido 57');
    expect(t.answers.slice(1)).toEqual([
      { number: 57, yes: true, form: 'phrase' },
      { number: 57, yes: false, form: 'numbered' },
    ]);
  });

  it('a brain request\'s "confirmo N" still travels as before', async () => {
    const t = setup();
    t.c.cardOpened(card(3));
    t.play();
    await t.say('confirmo 9');
    expect(t.answers).toEqual([]);
    expect(t.sent).toEqual(['confirmo 9']);
  });

  it('another spoken line after the card: a bare word no longer means it', async () => {
    const t = setup();
    t.c.cardOpened(card(3));
    t.play();
    await t.say('o que você acha');
    expect(t.said.at(-1)).toBe(cardNotUnderstood(3));
    t.play();
    expect(t.listening()).toBe(false);
  });

  it('muted: nothing is announced; unmuted, the waiting card is', () => {
    const t = setup();
    t.c.setMuted(true);
    t.c.cardOpened(card(3));
    expect(t.said).toEqual([]);
    t.c.setMuted(false);
    expect(t.said).toHaveLength(1);
  });

  it('cards cleared (the daemon is gone): nothing left to announce', () => {
    const t = setup();
    t.c.setMuted(true);
    t.c.cardOpened(card(3));
    t.c.cardsCleared();
    t.c.setMuted(false);
    expect(t.said).toEqual([]);
  });
});

describe('the recognizer is told when an answer is awaited', () => {
  it('flags the final transcription only while a card waits', async () => {
    const infos: { answering?: boolean }[] = [];
    const t = setup((info) => infos.push(info));
    await t.wakeSay('que horas são');
    t.c.cardOpened(card(3));
    await t.wakeSay('autorizo três');
    expect(infos.map((i) => i.answering === true)).toEqual([false, true]);
  });
});

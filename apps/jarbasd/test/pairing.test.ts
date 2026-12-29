import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ControlTokens,
  PAIR_COOLDOWN_MS,
  PAIR_DISABLED,
  PAIR_INVALID,
  PAIR_LOCKED,
  PAIR_LOCK_MS,
  PAIR_MAX_CODES_PER_HOUR,
  PAIR_RATE_LIMITED,
  PAIRED_ALERT,
  PAIRED_TAG,
  PAIR_TAG,
  PAIR_TTL_MS,
  type PairNotification,
  Pairing,
} from '../src/pairing';

function setup(codes: number[] = [42]) {
  let t = 1_000_000;
  const shown: PairNotification[] = [];
  const withdrawn: { tag: string; group: string }[] = [];
  const audits: { actor: string; action: string; detail: Record<string, unknown> }[] = [];
  const tokens = new ControlTokens();
  const queue = [...codes];
  let n = 0;
  const pairing = new Pairing({
    notify: async (x) => {
      shown.push(x);
    },
    withdraw: async (x) => {
      withdrawn.push(x);
    },
    tokens,
    audit: (actor, action, detail) => audits.push({ actor, action, detail }),
    now: () => t,
    randomCode: () => queue.shift() ?? 100_000 + ++n,
  });
  const lastCode = () => /(\d{3}) (\d{3})/.exec(shown.at(-1)!.body)!.slice(1).join('');
  return { pairing, tokens, shown, withdrawn, audits, lastCode, advance: (ms: number) => (t += ms) };
}

const bearer = (t: string) => `Bearer ${t}`;
const wrongFor = (code: string) => (code === '000000' ? '000001' : '000000');
/** Makes `count` wrong attempts on a fresh code (waiting out expiry/cooldown first). */
async function fail(s: ReturnType<typeof setup>, count: number) {
  s.advance(PAIR_TTL_MS + 1);
  await s.pairing.request();
  const errors: string[] = [];
  for (let i = 0; i < count; i++) {
    try {
      s.pairing.confirm(wrongFor(s.lastCode()));
    } catch (err) {
      errors.push((err as Error).message);
    }
  }
  return errors;
}

describe('Pairing', () => {
  it('a successful pairing raises an OS alert (a failed one does not)', async () => {
    const { pairing, shown } = setup([42]);
    await pairing.request();
    expect(() => pairing.confirm('000043')).toThrow(PAIR_INVALID);
    expect(shown).toHaveLength(1);
    pairing.confirm('000042');
    expect(shown).toHaveLength(2);
    expect(shown[1]).toMatchObject({ title: 'Jarbas', body: PAIRED_ALERT, tag: PAIRED_TAG, group: 'jarbas' });
    expect(PAIRED_ALERT).toBe('Um cliente foi pareado com o Jarbas agora. Se não foi você, feche o Jarbas e reinicie.');
    expect(shown[1]!.body).not.toMatch(/\d{3} \d{3}/);
  });

  it('a failing alert notification never fails the pairing', async () => {
    let calls = 0;
    const pairing = new Pairing({
      notify: async () => {
        if (++calls > 1) throw new Error('toast failed');
      },
      tokens: new ControlTokens(),
      audit: () => {},
      randomCode: () => 7,
    });
    await pairing.request();
    expect(pairing.confirm('000007').controlToken).toBeTruthy();
    await new Promise((r) => setImmediate(r));
  });

  it('shows a zero-padded code with the safety warning, an expiring tagged toast, and issues a new control token', async () => {
    const { pairing, tokens, shown, withdrawn, audits, lastCode } = setup([42]);
    const { expiresAt } = await pairing.request();
    expect(expiresAt).toBe(1_000_000 + PAIR_TTL_MS);
    expect(shown[0]!.body).toBe(
      'Código de pareamento do Jarbas: 000 042. Digite SOMENTE na janela de pareamento do app Jarbas — nunca num terminal ou chat. Se você não pediu, ignore.',
    );
    expect(shown[0]).toMatchObject({ title: 'Jarbas', tag: PAIR_TAG, group: 'jarbas', expiresInMs: PAIR_TTL_MS });
    expect(lastCode()).toBe('000042');
    const { controlToken } = pairing.confirm('000042');
    expect(controlToken.length).toBeGreaterThanOrEqual(43);
    expect(tokens.matches(bearer(controlToken))).toBe(true);
    expect(tokens.matches(bearer(`${controlToken}x`))).toBe(false);
    // the toast is withdrawn from the notification history once used (best effort)
    await new Promise((r) => setImmediate(r));
    expect(withdrawn).toEqual([{ tag: PAIR_TAG, group: 'jarbas' }]);
    // single use
    expect(() => pairing.confirm('000042')).toThrow(PAIR_INVALID);
    expect(audits.map((a) => a.action)).toEqual(['pair_request', 'pair_success', 'pair_failed']);
    // success names the minted token by an 8-hex digest prefix, never the token or the code
    const prefix = createHash('sha256').update(controlToken).digest('hex').slice(0, 8);
    expect(audits[1]!.detail).toEqual({ tokenId: prefix });
    expect(JSON.stringify(audits)).not.toContain('000042');
    expect(JSON.stringify(audits)).not.toContain(controlToken);
  });

  it('gives the same answer for a wrong code, an expired code and no pending code', async () => {
    const { pairing, advance } = setup([111_111, 222_222]);
    expect(() => pairing.confirm('123456')).toThrow(PAIR_INVALID); // nothing pending
    await pairing.request();
    expect(() => pairing.confirm('123456')).toThrow(PAIR_INVALID); // wrong
    advance(PAIR_TTL_MS + 1);
    expect(() => pairing.confirm('111111')).toThrow(PAIR_INVALID); // right but expired
    await pairing.request();
    expect(() => pairing.confirm('111111')).toThrow(PAIR_INVALID); // replaced by a new code
    expect(pairing.confirm('222222').controlToken).toBeTruthy();
  });

  it('single-flight: a burst of 1000 parallel requests shows at most one notification', async () => {
    const { pairing, shown } = setup();
    const results = await Promise.all(Array.from({ length: 1000 }, () => pairing.request()));
    expect(shown).toHaveLength(1);
    expect(new Set(results.map((r) => r.expiresAt)).size).toBe(1);
    // and while that code is valid, later requests reuse it too
    expect((await pairing.request()).expiresAt).toBe(results[0]!.expiresAt);
    expect(shown).toHaveLength(1);
  });

  it(`waits ${PAIR_COOLDOWN_MS / 1000}s between new codes and caps new codes per hour`, async () => {
    const { pairing, shown, audits, advance, lastCode } = setup();
    await pairing.request();
    pairing.confirm(lastCode()); // used: no code pending
    advance(PAIR_COOLDOWN_MS - 1);
    await expect(pairing.request()).rejects.toThrow(PAIR_RATE_LIMITED);
    advance(1);
    await pairing.request();
    expect(shown.filter((n) => n.tag === PAIR_TAG)).toHaveLength(2);
    // cap: at most N new codes in any hour
    for (let i = 2; i < PAIR_MAX_CODES_PER_HOUR; i++) {
      advance(PAIR_TTL_MS + 1);
      await pairing.request();
    }
    expect(shown.filter((n) => n.tag === PAIR_TAG)).toHaveLength(PAIR_MAX_CODES_PER_HOUR);
    advance(PAIR_TTL_MS + 1);
    await expect(pairing.request()).rejects.toThrow(PAIR_RATE_LIMITED);
    expect(shown.filter((n) => n.tag === PAIR_TAG)).toHaveLength(PAIR_MAX_CODES_PER_HOUR);
    expect(audits.filter((a) => a.action === 'pair_rate_limited').length).toBeGreaterThanOrEqual(1);
    advance(60 * 60_000);
    await pairing.request();
    expect(shown.filter((n) => n.tag === PAIR_TAG)).toHaveLength(PAIR_MAX_CODES_PER_HOUR + 1);
  });

  it('locks after 5 wrong attempts, even for the right code, and refuses new requests meanwhile', async () => {
    const { pairing, audits, advance, shown } = setup([333_333, 444_444]);
    await pairing.request();
    for (let i = 0; i < 4; i++) expect(() => pairing.confirm('000000')).toThrow(PAIR_INVALID);
    expect(() => pairing.confirm('000000')).toThrow(PAIR_LOCKED);
    expect(() => pairing.confirm('333333')).toThrow(PAIR_LOCKED);
    await expect(pairing.request()).rejects.toThrow(PAIR_LOCKED);
    expect(shown).toHaveLength(1);
    expect(audits.filter((a) => a.action === 'pair_locked')).toHaveLength(1);
    advance(PAIR_LOCK_MS + 1);
    // the code pending at lock time is gone
    expect(() => pairing.confirm('333333')).toThrow(PAIR_INVALID);
    await pairing.request();
    expect(pairing.confirm('444444').controlToken).toBeTruthy();
  });

  it('a new code does not reset the failure count', async () => {
    const s = setup();
    expect(await fail(s, 3)).toEqual(Array(3).fill(PAIR_INVALID));
    expect(await fail(s, 2)).toEqual([PAIR_INVALID, PAIR_LOCKED]);
  });

  it('escalates: locks of 5, 10 and 20 minutes, then pairing is disabled until restart', async () => {
    const s = setup();
    const lockAudits = () => s.audits.filter((a) => a.action === 'pair_locked').map((a) => a.detail.durationMs);
    for (const [i, minutes] of [5, 10, 20].entries()) {
      expect((await fail(s, 5)).at(-1)).toBe(PAIR_LOCKED);
      expect(lockAudits()[i]).toBe(minutes * 60_000);
      s.advance(minutes * 60_000 - 1);
      await expect(s.pairing.request()).rejects.toThrow(PAIR_LOCKED); // still locked just before the end
      s.advance(1);
    }
    // the 4th lock disables pairing for the daemon's lifetime
    expect((await fail(s, 5)).at(-1)).toBe(PAIR_DISABLED);
    expect(s.audits.filter((a) => a.action === 'pair_disabled')).toHaveLength(1);
    s.advance(24 * 60 * 60_000);
    await expect(s.pairing.request()).rejects.toThrow(PAIR_DISABLED);
    expect(() => s.pairing.confirm('123456')).toThrow(PAIR_DISABLED);
  });

  it('drops the pending code when the notification cannot be shown', async () => {
    const tokens = new ControlTokens();
    const pairing = new Pairing({
      notify: () => Promise.reject(new Error('no toast')),
      tokens,
      audit: () => {},
      randomCode: () => 555_555,
    });
    await expect(pairing.request()).rejects.toThrow(/notifica/);
    expect(() => pairing.confirm('555555')).toThrow(PAIR_INVALID);
  });
});

describe('ControlTokens', () => {
  it('keeps only digests and matches in constant time over all of them', () => {
    const tokens = new ControlTokens();
    const a = tokens.issue();
    const b = tokens.issue();
    expect(tokens.matches(bearer(a))).toBe(true);
    expect(tokens.matches(bearer(b))).toBe(true);
    expect(tokens.matches(a)).toBe(false);
    expect(tokens.matches(undefined)).toBe(false);
    expect(JSON.stringify(tokens)).not.toContain(a);
  });
});

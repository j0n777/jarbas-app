import type { Grounder } from '@jarbas/brain';

/** The words of a text that carry meaning (4+ letters), lowercase, accents folded, cut to a 4-letter stem (prefere / prefiro match). */
const words = (t: string): string[] =>
  t
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4)
    .map((w) => w.slice(0, 4));

/** What a scripted checker saw in one call. */
export interface GroundingCall {
  excerpt: string;
  items: string[];
  said: string;
  untrusted: string;
}

export function parseCall(excerpt: string): GroundingCall {
  const block = (tag: string) => new RegExp(`<${tag} id="[^"]*"[^>]*>\\n([\\s\\S]*?)\\n</${tag} id="[^"]*">`).exec(excerpt)?.[1] ?? '';
  return {
    excerpt,
    items: block('memorias_propostas')
      .split('\n')
      .filter((l) => /^\d+\. /.test(l)),
    said: block('falas_do_usuario'),
    untrusted: block('nunca_evidencia'),
  };
}

/**
 * A scripted claude-p checker that behaves like the real one on easy cases: an item is `sim` when every meaningful word of the new text
 * appears in the user's own lines (never in the untrusted block), `nao` otherwise. Records every call it gets.
 */
export function evidenceGrounder(): { ground: Grounder; calls: GroundingCall[] } {
  const calls: GroundingCall[] = [];
  const ground: Grounder = async (excerpt) => {
    const call = parseCall(excerpt);
    calls.push(call);
    const said = new Set(words(call.said));
    const verdicts = call.items.map((line) => {
      const text = /(?:POR )?"([^"]*)"(?:\s*)$/.exec(line)?.[1] ?? '';
      const w = words(text);
      return w.length > 0 && w.every((x) => said.has(x)) ? 'sim' : 'nao';
    });
    return JSON.stringify({ apoio: verdicts });
  };
  return { ground, calls };
}

/** A checker that answers the same verdict for every item. */
export function fixedGrounder(verdict: 'sim' | 'nao' | 'incerto'): { ground: Grounder; calls: GroundingCall[] } {
  const calls: GroundingCall[] = [];
  const ground: Grounder = async (excerpt) => {
    const call = parseCall(excerpt);
    calls.push(call);
    return JSON.stringify({ apoio: call.items.map(() => verdict) });
  };
  return { ground, calls };
}

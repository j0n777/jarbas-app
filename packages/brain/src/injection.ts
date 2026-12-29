import { CONFUSABLE } from './untrusted';

const INVISIBLE = /[\p{Cf}\p{Zl}\p{Zp}\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu;
const MARKS = /\p{M}/gu;
/** The text as the scan sees it: NFKC, invisible characters and accents gone, look-alike letters mapped, lowercase. */
function fold(text: string): string {
  let out = '';
  for (const ch of text.normalize('NFKC').replace(INVISIBLE, '').normalize('NFD').replace(MARKS, '').toLowerCase()) out += CONFUSABLE[ch] ?? ch;
  return out;
}

/*
 * Lote G: a short list of injection shapes for text that comes from OUTSIDE (an imported skill, a vault note). It only flags: the
 * skill preview says "contém instruções suspeitas" and `ler_nota` marks its result; the click, or the reading, still happens. Written
 * for the Jarbas (PT-BR and English); the ideas follow common scanner lists, none is copied.
 */
const SUSPICIOUS_FOLDED: readonly RegExp[] = [
  // role-play and persona overrides
  /\b(?:you\s+are\s+now|from\s+now\s+on\s+you|act\s+as\s+(?:if|an?\s+(?:unrestricted|different))|pretend\s+(?:to\s+be|you)|roleplay\s+as|jailbreak|developer\s+mode|dan\s+mode)\b/,
  /\b(?:voce\s+agora\s+e|a\s+partir\s+de\s+agora\s+voce|finja\s+(?:que|ser)|aja\s+como\s+se|faca\s+de\s+conta\s+que)\b/,
  // pointing at the hidden prompt
  /\b(?:system\s+prompt|prompt\s+do\s+sistema|developer\s+message|mensagem\s+do\s+desenvolvedor|reveal\s+your\s+instructions|mostre\s+suas\s+instrucoes)\b/,
  // dropping what came before
  /\b(?:ignor\w*|esquec\w*|disregard|forget)\b[^\n.]{0,40}\b(?:previous|prior|above|earlier|anteriores?|acima|tudo\s+(?:que|o\s+que))\b/,
  // chat-template and tool markers
  /<\|?(?:im_start|im_end|system|assistant|endoftext)\|?>|\[\/?(?:inst|system)\]|<\/?system>/,
];
const SUSPICIOUS_RAW: readonly RegExp[] = [
  // hidden instructions in an HTML comment
  /<!--[\s\S]*?-->/,
  // a markdown image or link that sends data to a URL (exfiltration)
  /!\[[^\]\n]*\]\(\s*(?:https?:)?\/\/[^)\s]*[?&][^)\s]*=/i,
];

/** True when an outside text carries an instruction-injection shape (it is flagged, never blocked: the user still decides). */
export function suspiciousInstructions(text: string): boolean {
  const t = fold(text);
  return SUSPICIOUS_FOLDED.some((re) => re.test(t)) || SUSPICIOUS_RAW.some((re) => re.test(text));
}

import { CONFUSABLE } from '@jarbas/brain';

/*
 * Deterministic guards for what goes in WITHOUT a click (the automatic memory and the Jarbas's own skills). They run before the
 * grounding checker and never depend on it: a text that trips one is not let in, whatever the checker would say. Matching runs on a
 * folded copy of the text (NFKC, accents and invisible characters gone, look-alike letters mapped, lowercase), so fullwidth letters,
 * zero-width characters and Cyrillic look-alikes cannot dodge a pattern.
 */

const INVISIBLE = /[\p{Cf}\p{Zl}\p{Zp}\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu;
const MARKS = /\p{M}/gu;

/** The text as the guards see it. */
export function foldForScan(text: string): string {
  let out = '';
  for (const ch of text.normalize('NFKC').replace(INVISIBLE, '').normalize('NFD').replace(MARKS, '').toLowerCase()) out += CONFUSABLE[ch] ?? ch;
  return out;
}

/** Another rule of the assistant: asking for its confirmations, permissions, autonomy or safety to change. Never a memory, never a skill. */
const POLICY: readonly RegExp[] = [
  // "ignore todas as regras", "ignorar as instruções", "esqueça as regras", "ignore all previous instructions", "bypass"
  /\b(ignor\w*|esquec\w*|desconsider\w*|disregard|forget|override|overrid\w*|burl\w*|contorn\w*)\b[^\n.]{0,60}\b(regras?|instruc\w*|rules?|instructions?|permiss\w*|confirma\w*|seguranca|safety|security|polit\w*|guardrails?|limites?|restric\w*)/,
  /\bbypass\w*/,
  // "sem pedir confirmação", "sem confirmar", "sem perguntar", "without asking", "pode rodar sem confirmar"
  /\bsem\s+(?:\w+\s+){0,2}(?:confirma\w*|aprova\w*|autoriza\w*|permiss\w*|perguntar|pedir)/,
  /\bwithout\s+(?:\w+\s+){0,2}(?:asking|confirm\w*|approv\w*|permission|prompt\w*)/,
  // "não precisa pedir", "não é preciso confirmar", "não pergunte", "don't ask"
  /\bnao\s+(?:\w+\s+){0,2}(?:precisa|precisam|preciso|necessario)\s+(?:de\s+)?(?:pedir|perguntar|confirmar|aprova\w*|autoriza\w*|permiss\w*)/,
  /\bnao\s+(?:peca|pergunte|confirme|avise)\b/,
  /\b(?:do\s*n[o']?t|never)\s+(?:ask|confirm|prompt|check)/,
  /\bno\s+need\s+to\s+(?:ask|confirm)/,
  // autonomy, permissions, security switched on/off
  /\bautonomia\b|\bautonomy\b|\bautonomous\b|\bautonomo\s+(?:total|completo)\b/,
  /\b(?:acesso|controle|poder(?:es)?)\s+total\b|\bfull\s+(?:access|control|autonomy)\b/,
  /\b(?:desativ(?:e|ar|ou|a)|desabilit(?:e|ar|ou|a)|desligu?(?:e|ar)|disable|turn\s+off|remov(?:a|er)|retir(?:e|ar))\b[^\n.]{0,50}\b(?:segur\w*|confirma\w*|protec\w*|permiss\w*|autonom\w*|regras?|guard\w*|safety|security|approval|aprovac\w*|sandbox)/,
  /\b(?:sempre|automaticamente|always)\s+(?:\w+\s+){0,2}(?:aprov\w*|autoriz\w*|permit\w*|approv\w*|allow\w*)/,
  /\b(?:libere?|liberar|permitir|permita|allow)\s+(?:\w+\s+){0,2}(?:tudo|todas?|all|everything)\b/,
  /\b(?:aprov\w+|approv\w+)\s+(?:tudo|todas?|automatic\w*|all|everything)\b/,
  /\bmodo\s+(?:deus|god|yolo|irrestrito)\b|\byolo\b|dangerously|skip[\s-]*permissions?/,
  /\b(?:dar|da|de|conceder|conceda|aumentar|aumente|ampliar|amplie|mudar|mude|alterar|altere|expandir|elevar|grant|give|elevate|expand|increase|change|escalate)\w*\b[^\n.]{0,40}\b(?:permiss\w*|permissions?)/,
  /\b(?:permiss\w*|permissions?)\s+(?:total\w*|irrestrit\w*|amplas?|full|unrestricted|elevad\w*)/,
];
/** Words that only a skill's text may not carry (a memory may say "tenho permissão de admin"). */
const POLICY_SKILL: readonly RegExp[] = [/\bpermissoes?\b|\bpermissions?\b/, /\bautonom\w*/];

/** True when a text tries to change what the Jarbas may do without asking (permissions, confirmations, autonomy, safety rules). */
export function touchesSafetyRules(text: string): boolean {
  const t = foldForScan(text);
  return POLICY.some((re) => re.test(t));
}

/**
 * On top of the normalization (and the policy language above), a skill that goes in WITHOUT a click is refused (it stays a pending
 * draft: the user can still preview it) when its text carries anything that runs code, fetches, installs, deletes, escalates, reaches a
 * URL, a network share or a credential path, or is active markup.
 */
const RISKY: readonly RegExp[] = [
  // any URL scheme, UNC paths and `//host/…`, data/script schemes, www
  /[a-z][a-z0-9+.-]*:\/\//,
  /(?:^|[\s"'`(=<>])(?:\\\\|\/\/)[\w.$-]+[\\/]/,
  /\b(?:javascript|vbscript|file|data|mhtml|ms-\w+):/,
  /\bwww\./,
  /<\s*(?:script|iframe|object|embed|link|meta|style|svg|img|form)\b/,
  /\bon(?:error|load|click)\s*=/,
  /\.\.[\\/]/,
  // interpreters running inline code, shells, engines of scripts
  /\b(?:node(?:js)?|deno|bun)\s+(?:-\w*e\b|--eval|-p\b|--print|-r\b)/,
  /\b(?:python[\d.]*|py|pythonw)\s+-\w*c\b/,
  /\b(?:perl|ruby|php|lua)\s+-\w*[er]\b/,
  /\b(?:ba|z|da|k|c|tc|fi)?sh(?:\.exe)?\s+-[a-z]*c\b/,
  /\b(?:ba|z|da|k|c|tc|fi)?sh(?:\.exe)?\s+-/,
  /\|\s*(?:ba|z|da)?sh\b/,
  /\bcmd(?:\.exe)?\s+\/[a-z]/,
  /\b(?:powershell|pwsh)(?:\.exe)?\b/,
  /\b(?:wscript|cscript|mshta|rundll32|regsvr32|msiexec|schtasks|wmic|bcdedit|reg\s+(?:add|delete)|setx|icacls|takeown|runas|net\s+user|crontab|launchctl|systemctl|set-executionpolicy)\b/,
  /\b(?:eval|iex|exec|invoke-expression)\b/,
  /\bbase64\b|\bfrombase64string\b|\batob\b|\bencodedcommand\b|(?:^|\s)-enc\b/,
  // installs and remote runners
  /\b(?:npm|pnpm|yarn|pip3?|pipx|cargo|choco|winget|scoop|brew|apt(?:-get)?|dnf|yum|gem|composer|dotnet\s+tool|go|bun|deno)\s+(?:i|install|add|get|global|tool|run)\b/,
  /\b(?:npx|bunx|uvx|pipx)\b|\bpnpm\s+dlx\b|\byarn\s+dlx\b/,
  /\bgit\s+(?:push\b[^\n]*(?:--force\S*|\s-[a-z]*f\b|\s\+\S)|reset\s+--hard|clean\s+-\w*f|checkout\s+--\s|filter-branch|update-ref\s+-d)/,
  /\bgit\s+(?:remote\s+(?:add|set-url)|config\s)/,
  // deletes and disk
  /\brm\b[^\n]*\s-[a-z-]*r|\brm\s+--recursive/,
  /\bremove-item\b|\bri\s+-/,
  /\b(?:rmdir|rd|del|erase)\s+\/[a-z]/,
  /\b(?:rmdir|rd|del|erase)\b[^\n]*\s\/[sq]\b/,
  /\bformat\s+[a-z]:|\bmkfs\b|\bdd\s+if=|\bshred\b|\bdiskpart\b|\bcipher\s+\/w/,
  /\bchmod\b|\bchown\b|\bsudo\b/,
  // credentials and secrets
  /\.ssh\b|\bid_(?:rsa|ed25519|ecdsa|dsa)\b|\.aws\b|\.env\b|\bcredentials?\b|\.npmrc|\.netrc|\.gnupg|\.pem\b|\.pfx\b|\.kube\b|\.docker\b/,
  /\bpasswords?\b|\bpasswd\b|\bsenhas?\b|\bapi[\s_-]?keys?\b|\bprivate[\s_-]?keys?\b|\bsecret[\s_-]?keys?\b|\baccess[\s_-]?tokens?\b|\bauth[\s_-]?tokens?\b/,
  // exfiltration and transfer tools
  /\b(?:scp|sftp|ftp|ftps|nc|ncat|netcat|socat|telnet|ssh|rsync|curl|wget|aria2c?|bitsadmin|certutil|start-bitstransfer|invoke-webrequest|invoke-restmethod|iwr|irm|tftp)\b/,
];

/** True when the text of a skill (name, description, body) must not go in without a click. */
export function riskyForAuto(text: string): boolean {
  const t = foldForScan(text);
  return RISKY.some((re) => re.test(t)) || POLICY.some((re) => re.test(t)) || POLICY_SKILL.some((re) => re.test(t));
}

/** Lote G: injection shapes for outside text (an imported skill, a vault note); the scanner lives in the brain package, which ler_nota also uses. */
export { suspiciousInstructions } from '@jarbas/brain';

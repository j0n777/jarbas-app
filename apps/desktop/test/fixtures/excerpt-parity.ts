/*
 * Shared fixtures for the parity test between the desktop's chatExcerpt/oneLine (apps/desktop/src/main/external/chat-export.ts)
 * and the core's transcriptExcerpt/cleanLine (packages/core/src/external/text.ts). The desktop does not depend on
 * @jarbas/core, so the formats are duplicated by hand; apps/desktop/test/main/excerpt-parity.test.ts feeds these cases to both.
 */
export type Msg = { role: 'user' | 'assistant'; text: string };

const e = '😀'; // two UTF-16 units: a cut must never leave half of one

export const EXCERPT_CASES: { name: string; messages: Msg[]; max?: number }[] = [
  { name: 'empty transcript', messages: [] },
  { name: 'one short exchange', messages: [{ role: 'user', text: 'oi' }, { role: 'assistant', text: 'tudo bem' }] },
  { name: 'control characters and padding are stripped', messages: [{ role: 'user', text: 'oi\u0000\u0007\u009f' }, { role: 'assistant', text: ' \n tudo bem \t ' }] },
  { name: 'tabs and newlines inside a message survive', messages: [{ role: 'user', text: 'linha 1\nlinha 2\tfim' }] },
  { name: 'exactly at the limit', messages: [{ role: 'user', text: 'a'.repeat(34) }], max: 'Usuário: '.length + 34 },
  { name: 'one over the limit', messages: [{ role: 'user', text: 'a'.repeat(35) }], max: 'Usuário: '.length + 34 },
  { name: 'the tail wins; an older part cut is marked', messages: [{ role: 'user', text: 'a'.repeat(100) }, { role: 'assistant', text: 'b'.repeat(100) }], max: 50 },
  { name: 'many messages, only the last fit', messages: Array.from({ length: 40 }, (_, i) => ({ role: i % 2 === 0 ? ('user' as const) : ('assistant' as const), text: `mensagem ${i}` })), max: 120 },
  { name: 'cut on an emoji stays well-formed', messages: [{ role: 'user', text: e.repeat(100) }], max: 51 },
  { name: 'emoji at both ends of a long message', messages: [{ role: 'assistant', text: `${e}${'x'.repeat(200)}${e}` }], max: 60 },
  { name: 'a limit smaller than the marker', messages: [{ role: 'user', text: 'a'.repeat(100) }], max: 2 },
  { name: 'a huge message keeps exactly the limit, from the end', messages: [{ role: 'user', text: 'q'.repeat(300_000) }], max: 100 },
  { name: 'a huge transcript at the default limit', messages: Array.from({ length: 2000 }, (_, i) => ({ role: i % 2 === 0 ? ('user' as const) : ('assistant' as const), text: `${i} `.repeat(40) })) },
  { name: 'accents and a blank message', messages: [{ role: 'user', text: 'avião perdido ção' }, { role: 'assistant', text: '' }, { role: 'user', text: '  ' }] },
];

export const LINE_CASES: { name: string; text: string; max: number }[] = [
  { name: 'plain', text: 'Olá mundo', max: 80 },
  { name: 'newlines, tabs and runs of spaces collapse to one line', text: '  Olá\r\n\n  mundo\t\t  de   novo  ', max: 80 },
  { name: 'control and format characters (bidi, zero width, tag characters) are removed', text: 'a\u0000b‮c​d e\u{e0041}f', max: 80 },
  { name: 'cut with an ellipsis', text: 'a'.repeat(100), max: 20 },
  { name: 'cut on an emoji', text: e.repeat(50), max: 21 },
  { name: 'a multi-megabyte text', text: `${'palavra '.repeat(400_000)}fim`, max: 60 },
  { name: 'empty after cleaning', text: '\u0000​  \n', max: 10 },
];

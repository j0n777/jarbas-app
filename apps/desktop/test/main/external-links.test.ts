import { describe, expect, it, vi } from 'vitest';
import { chatUrlToOpen, copyText, ExternalLinks } from '../../src/main/external/external-links';

const UUID = '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d';

function setup(known: string[] = [UUID]) {
  const clip: string[] = [];
  const opened: string[] = [];
  const logs: { msg: string; extra?: Record<string, unknown> }[] = [];
  const r = { refused: 0 };
  const links = new ExternalLinks({
    writeClipboard: (t) => void clip.push(t),
    openExternal: async (u) => void opened.push(u),
    knownChat: (id) => known.includes(id.toLowerCase()),
    onOpenRefused: () => void r.refused++,
    log: (msg, extra) => void logs.push({ msg, ...(extra ? { extra } : {}) }),
  });
  return {
    links,
    clip,
    opened,
    logs,
    get refused() {
      return r.refused;
    },
  };
}

describe('ExternalLinks (main: clipboard and browser from a UUID only)', () => {
  it('copyText builds the resume command or the claude.ai link from the id; anything else is refused', () => {
    expect(copyText({ type: 'external_copy', target: 'claude_resume', externalId: UUID })).toBe(`claude --resume ${UUID}`);
    expect(copyText({ type: 'external_copy', target: 'codex_resume', externalId: UUID.toUpperCase() })).toBe(`codex resume ${UUID}`);
    expect(copyText({ type: 'external_copy', target: 'claude_chat_link', externalId: UUID })).toBe(`https://claude.ai/chat/${UUID}`);
    // the schema refuses these before main; the builder refuses them again
    expect(copyText({ type: 'external_copy', target: 'claude_resume', externalId: '--dangerously-skip-permissions' })).toBeUndefined();
    expect(copyText({ type: 'external_copy', target: 'claude_chat_link', externalId: `${UUID}?next=evil` })).toBeUndefined();
  });

  it('copies through the clipboard; never opens anything for a copy', () => {
    const t = setup();
    t.links.onRenderer({ type: 'external_copy', target: 'claude_resume', externalId: UUID });
    t.links.onRenderer({ type: 'external_copy', target: 'claude_chat_link', externalId: UUID });
    expect(t.clip).toEqual([`claude --resume ${UUID}`, `https://claude.ai/chat/${UUID}`]);
    expect(t.opened).toEqual([]);
    t.links.onRenderer({ type: 'external_copy', target: 'claude_resume', externalId: 'x' });
    expect(t.clip).toHaveLength(2);
    expect(t.logs.at(-1)).toEqual({ msg: 'external: copy refused', extra: { code: 'invalid_id' } });
  });

  it('opens only https://claude.ai/chat/<uuid> of an imported conversation; logs codes, never the id or the link', async () => {
    const t = setup();
    t.links.onRenderer({ type: 'external_open_chat', externalId: UUID });
    await new Promise((r) => setTimeout(r, 0));
    expect(t.opened).toEqual([`https://claude.ai/chat/${UUID}`]);
    // a UUID that is not in the imported export: refused (the renderer cannot make main open arbitrary chats)
    const other = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
    t.links.onRenderer({ type: 'external_open_chat', externalId: other });
    // a malformed id (the schema already refuses it): refused again here
    t.links.onRenderer({ type: 'external_open_chat', externalId: 'evil.example' });
    await new Promise((r) => setTimeout(r, 0));
    expect(t.opened).toHaveLength(1);
    expect(t.logs.filter((l) => l.msg === 'external: open refused')).toHaveLength(2);
    expect(t.refused).toBe(2); // each refusal reaches the dialog (external_state.linkRefusedAt)
    expect(JSON.stringify(t.logs)).not.toContain(other);
    expect(chatUrlToOpen({ type: 'external_open_chat', externalId: UUID }, () => false)).toBeUndefined();
    expect(chatUrlToOpen({ type: 'external_open_chat', externalId: UUID.toUpperCase() }, () => true)).toBe(`https://claude.ai/chat/${UUID}`);
  });

  it('a failing clipboard or browser is logged by its error name only', async () => {
    const logs: unknown[] = [];
    const links = new ExternalLinks({
      writeClipboard: () => {
        throw new TypeError(`boom ${UUID}`);
      },
      openExternal: vi.fn(async () => {
        throw new Error(`no browser ${UUID}`);
      }),
      knownChat: () => true,
      log: (msg, extra) => void logs.push({ msg, extra }),
    });
    links.onRenderer({ type: 'external_copy', target: 'claude_resume', externalId: UUID });
    links.onRenderer({ type: 'external_open_chat', externalId: UUID });
    await new Promise((r) => setTimeout(r, 0));
    expect(logs).toEqual([
      { msg: 'external: copy failed', extra: { code: 'TypeError' } },
      { msg: 'external: open failed', extra: { code: 'Error' } },
    ]);
  });
});

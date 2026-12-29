/*
 * The Markdown the wiki pages use (headings, paragraphs, bold, italic, inline code, nested lists, one kind of table), as
 * React elements. Anything else (HTML included) stays literal text; a link shows as "text (address)".
 */
import { type ReactNode } from 'react';
import { parseInline } from '../dock/inline-format';

interface List {
  kind: 'list';
  ordered: boolean;
  start: number;
  indent: number;
  items: { text: string; sub: List[] }[];
}
export type Block = List | { kind: 'heading'; level: number; text: string } | { kind: 'p'; text: string } | { kind: 'table'; rows: string[][] };

const ITEM = /^(\s*)(-|\d+\.)\s+(.*)$/;

export function parseBlocks(body: string): Block[] {
  const out: Block[] = [];
  /** Lists still open, outermost first. */
  let open: List[] = [];
  let joinable = false; // the next plain line continues the last paragraph
  for (const line of body.split('\n')) {
    const item = ITEM.exec(line);
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const last = out[out.length - 1];
    if (line.trim() === '') {
      joinable = false;
    } else if (item) {
      const indent = item[1]!.length;
      const ordered = item[2] !== '-';
      while (open.length > 0 && open[open.length - 1]!.indent > indent) open.pop();
      let list = open[open.length - 1];
      if (!list || list.indent < indent || list.ordered !== ordered) {
        if (list && list.indent === indent) open.pop();
        list = { kind: 'list', ordered, start: ordered ? parseInt(item[2]!, 10) : 1, indent, items: [] };
        const parent = open[open.length - 1];
        if (parent) parent.items[parent.items.length - 1]!.sub.push(list);
        else out.push(list);
        open.push(list);
      }
      list.items.push({ text: item[3]!, sub: [] });
      joinable = false;
    } else if (/^\s/.test(line) && open.length > 0) {
      const items = open[open.length - 1]!.items;
      items[items.length - 1]!.text += ` ${line.trim()}`;
    } else {
      open = [];
      if (heading) out.push({ kind: 'heading', level: heading[1]!.length, text: heading[2]! });
      else if (line.startsWith('|')) {
        const cells = line.split('|').slice(1, -1).map((c) => c.trim());
        if (!cells.every((c) => /^:?-+:?$/.test(c))) {
          if (last?.kind === 'table') last.rows.push(cells);
          else out.push({ kind: 'table', rows: [cells] });
        }
      } else if (joinable && last?.kind === 'p') last.text += ` ${line.trim()}`;
      else out.push({ kind: 'p', text: line.trim() });
      joinable = !heading && !line.startsWith('|');
    }
  }
  return out;
}

function emphasis(text: string): ReactNode[] {
  // the capturing group keeps the *italic* runs at the odd positions
  return text
    .replace(/\[([^\]\n]*)\]\(([^)\s]*)\)/g, '$1 ($2)')
    .split(/\*([^*\s](?:[^*\n]*[^*\s])?)\*/)
    .map((part, i) => (i % 2 === 1 ? <em key={i}>{part}</em> : part));
}

const inline = (text: string): ReactNode =>
  parseInline(text).map((s, i) =>
    s.kind === 'code' ? <code key={i}>{s.text}</code> : s.kind === 'strong' ? <strong key={i}>{inline(s.text)}</strong> : <span key={i}>{emphasis(s.text)}</span>,
  );

function ListView({ list }: { list: List }) {
  const items = list.items.map((it, i) => (
    <li key={i}>
      {inline(it.text)}
      {it.sub.map((s, j) => (
        <ListView key={j} list={s} />
      ))}
    </li>
  ));
  return list.ordered ? <ol start={list.start}>{items}</ol> : <ul>{items}</ul>;
}

/** A wiki page body. "##" is h3: the dialog title is the h2. */
export function Markdown({ body }: { body: string }) {
  return (
    <>
      {parseBlocks(body).map((b, i) => {
        if (b.kind === 'heading') return b.level <= 2 ? <h3 key={i}>{inline(b.text)}</h3> : <h4 key={i}>{inline(b.text)}</h4>;
        if (b.kind === 'list') return <ListView key={i} list={b} />;
        if (b.kind === 'p') return <p key={i}>{inline(b.text)}</p>;
        const [head, ...rows] = b.rows;
        return (
          <table key={i}>
            <thead>
              <tr>
                {head!.map((c, j) => (
                  <th key={j}>{inline(c)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, k) => (
                <tr key={k}>
                  {r.map((c, j) => (
                    <td key={j}>{inline(c)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        );
      })}
    </>
  );
}

import { useMemo, useState } from 'react';
import { Markdown } from '../help/markdown';
import { type HelpPage, filterHelp, helpPages } from '../help/model';
import { Modal } from './Modal';
import './settings.css';

/** The wiki as the app ships it (docs/wiki/*.md, raw text, bundled by Vite). */
const WIKI_FILES = import.meta.glob('../../../../../docs/wiki/*.md', { query: '?raw', import: 'default', eager: true });

export interface HelpDialogProps {
  /** Reopens the "Primeiros passos" tutorial. */
  onOpenTutorial(): void;
  onClose(): void;
  /** Tests: the pages to show instead of the bundled wiki. */
  pages?: readonly HelpPage[];
}

/** "Ajuda e tutorial" (Menu → Sistema): the tutorial button, then the wiki pages (summary list, one page read with its headings and lists). */
export function HelpDialog({ onOpenTutorial, onClose, pages }: HelpDialogProps) {
  const all = useMemo(() => pages ?? helpPages(WIKI_FILES), [pages]);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<string | undefined>();
  const page = all.find((p) => p.id === open);
  const list = useMemo(() => filterHelp(all, query), [all, query]);

  return (
    <Modal title="Ajuda e tutorial" onClose={onClose} className="jdlg-wide jhelp">
      {page ? (
        <>
          {/* the body keeps the list's scroll position: bring the top of the page into view */}
          <p className="jm-note" key={page.id} ref={(el) => el?.scrollIntoView?.({ block: 'nearest' })}>
            <b>{page.titulo}</b> — {page.onde}
          </p>
          <article className="jhelp-page" tabIndex={0} aria-label={`Página: ${page.titulo}`}>
            <Markdown body={page.body} />
          </article>
          <div className="jm-footer">
            <button type="button" className="jd-btn" data-autofocus onClick={() => setOpen(undefined)}>
              Voltar à lista
            </button>
            <button type="button" className="jd-btn" onClick={onClose}>
              Fechar
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="jm-note">O tutorial da primeira vez e as páginas de ajuda do Jarbas (as mesmas que ele consulta para responder você).</p>
          <div>
            <button type="button" className="jd-btn" data-autofocus onClick={onOpenTutorial}>
              Abrir o tutorial (Primeiros passos)
            </button>
          </div>
          <input type="search" aria-label="Buscar na ajuda" placeholder="Buscar na ajuda…" value={query} onChange={(e) => setQuery(e.target.value)} />
          {list.length === 0 ? (
            <p className="jm-note">Nenhuma página encontrada.</p>
          ) : (
            <ul className="jhelp-list" aria-label="Páginas de ajuda">
              {list.map((p) => (
                <li key={p.id}>
                  <button type="button" className="jhelp-item" onClick={() => setOpen(p.id)}>
                    <span className="jhelp-title">{p.titulo}</span>
                    <span className="jhelp-sum">{p.resumo}</span>
                    <span className="jhelp-where">{p.onde}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="jm-footer">
            <button type="button" className="jd-btn" onClick={onClose}>
              Fechar
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}

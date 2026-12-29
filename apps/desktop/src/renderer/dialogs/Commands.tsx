import { useMemo, useState } from 'react';
import { COMPOSE_BOX_NOTE, COMPOSE_COPIED_NOTE, COMPOSE_FAILED_NOTE, type ComposeActions } from '../commands/compose';
import { filterCommands } from '../commands/model';
import { Modal } from './Modal';

export const COMMANDS_TITLE = 'O que pedir';

export interface CommandsDialogProps {
  compose: ComposeActions;
  onClose(): void;
}

/**
 * "O que pedir" (Menu → Sistema → O que pedir): requests the Jarbas really answers, by theme (every one comes from a wiki page, see
 * commands/model.ts), with a search box. "Usar" puts the text in the message box without sending it: the dialog closes and the box
 * takes the focus. With no box in this window (system mode) it copies the text and says so. Nothing is ever sent from here.
 */
export function CommandsDialog({ compose, onClose }: CommandsDialogProps) {
  const [query, setQuery] = useState('');
  const [note, setNote] = useState<string | undefined>();
  const groups = useMemo(() => filterCommands(query), [query]);
  const count = groups.reduce((n, g) => n + g.itens.length, 0);

  const use = async (text: string) => {
    const ok = await compose.use(text);
    if (!ok) return setNote(COMPOSE_FAILED_NOTE);
    if (compose.mode === 'box') return onClose();
    setNote(COMPOSE_COPIED_NOTE);
  };

  return (
    <Modal title={COMMANDS_TITLE} onClose={onClose} className="jdlg-wide jcmd">
      <p className="jm-note">
        Exemplos do que o Jarbas atende, por conversa ou por voz. <b>Usar</b> {compose.mode === 'box' ? 'põe o texto na caixa de mensagem, sem enviar: você revisa e envia.' : 'copia o texto (no modo sistema não há caixa de texto): cole numa sessão ou diga em voz alta.'}
      </p>
      <input type="search" data-autofocus aria-label="Buscar um pedido" placeholder="Buscar um pedido…" value={query} onChange={(e) => setQuery(e.target.value)} />
      {note && (
        <p className="jm-note jcmd-note" role="status">
          {note}
        </p>
      )}
      {count === 0 ? (
        <p className="jm-note">Nenhum pedido encontrado.</p>
      ) : (
        <div className="jcmd-groups">
          {groups.map((g) => (
            <section key={g.id} className="jcmd-group" aria-label={g.titulo}>
              <h3 className="jcmd-title">{g.titulo}</h3>
              <p className="jcmd-sum">{g.resumo}</p>
              <ul className="jcmd-list">
                {g.itens.map((e) => (
                  <li key={e.id} className="jcmd-item">
                    <div className="jcmd-text">
                      <span className="jcmd-prompt">{e.texto}</span>
                      {e.nota && <span className="jcmd-hint">{e.nota}</span>}
                    </div>
                    <button type="button" className="jd-btn jcmd-use" aria-label={`Usar: ${e.texto}`} onClick={() => void use(e.texto)}>
                      Usar
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
      <div className="jm-footer">
        <button type="button" className="jd-btn" onClick={onClose}>
          Fechar
        </button>
      </div>
    </Modal>
  );
}

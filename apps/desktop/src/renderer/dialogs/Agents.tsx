import { type KeyboardEvent, useId, useRef, useState } from 'react';
import type { BridgeActions } from '../bridges/actions';
import { GrokSection } from './GrokSection';
import { HermesSection } from './HermesSection';
import { Modal } from './Modal';
import { MuseSection } from './MuseSection';

export interface AgentsDialogProps {
  actions: BridgeActions;
  onClose(): void;
  /** Only browser-generated (trusted) activations send; tests turn it off. */
  trustedOnly?: boolean;
}

const SECTIONS = [
  { id: 'hermes', label: 'Hermes', Section: HermesSection },
  { id: 'grok', label: 'Grok Bot', Section: GrokSection },
  { id: 'muse', label: 'Muse', Section: MuseSection },
] as const;
type SectionId = (typeof SECTIONS)[number]['id'];

/**
 * "Outros agentes": the bridges to other agents, one tab per bridge. While a section waits for an answer the dialog is
 * held (Esc, "Fechar" and the tabs do nothing): the answer lives only here, so closing would lose it. A section is
 * mounted when first shown (looking at Muse starts its program) and then stays, with what was typed in it.
 */
export function AgentsDialog({ actions, onClose, trustedOnly = true }: AgentsDialogProps) {
  const [busy, setBusy] = useState(false);
  const [current, setCurrent] = useState<SectionId>('hermes');
  const [seen, setSeen] = useState<ReadonlySet<SectionId>>(new Set(['hermes']));
  const prefix = useId();
  const tabs = useRef(new Map<SectionId, HTMLButtonElement>());

  const select = (id: SectionId) => {
    setCurrent(id);
    setSeen((s) => (s.has(id) ? s : new Set([...s, id])));
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const at = SECTIONS.findIndex((s) => s.id === current);
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: SECTIONS.length - 1 }[e.key];
    if (to === undefined || busy) return;
    e.preventDefault();
    const next = SECTIONS[(to + SECTIONS.length) % SECTIONS.length]!.id;
    select(next);
    tabs.current.get(next)?.focus();
  };

  return (
    <Modal title="Outros agentes" onClose={onClose} busy={busy} className="jdlg-wide">
      <div role="tablist" aria-label="Agentes" className="jdlg-tabs" onKeyDown={onKeyDown}>
        {SECTIONS.map(({ id, label }) => (
          <button
            key={id}
            ref={(el) => void (el ? tabs.current.set(id, el) : tabs.current.delete(id))}
            id={`${prefix}tab-${id}`}
            type="button"
            role="tab"
            className="jdlg-tab"
            aria-selected={id === current}
            aria-controls={`${prefix}panel-${id}`}
            tabIndex={id === current ? 0 : -1}
            disabled={busy}
            onClick={() => select(id)}
          >
            {label}
          </button>
        ))}
      </div>
      {SECTIONS.map(({ id, Section }) => (
        <div key={id} id={`${prefix}panel-${id}`} role="tabpanel" aria-labelledby={`${prefix}tab-${id}`} hidden={id !== current}>
          {seen.has(id) && <Section actions={actions} onBusy={setBusy} trustedOnly={trustedOnly} />}
        </div>
      ))}
      <div className="jdlg-buttons">
        <button type="button" className="jdlg-btn ghost" disabled={busy} onClick={onClose}>
          Fechar
        </button>
      </div>
    </Modal>
  );
}

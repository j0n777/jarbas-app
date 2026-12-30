import { useEffect, useState } from 'react';
import type { JarbasApi } from '../../shared/ipc';
import './titlebar.css';

/** Whether the window fills the screen's work area (a maximized window): the button then offers "Restaurar". */
const isMaximized = (): boolean => window.outerWidth >= screen.availWidth - 2 && window.outerHeight >= screen.availHeight - 2;

/**
 * The canvas window's own title area (the window has no native frame): a drag region across the top (Windows toggles
 * the maximize on a double-click on it) and minimize / maximize-restore / close buttons, sent to main as
 * `frame_control`. The buttons are the only things in the strip that are not draggable.
 */
export function TitleBar({ api }: { api: Pick<JarbasApi, 'send'> }) {
  const [maximized, setMaximized] = useState(isMaximized);
  useEffect(() => {
    const onResize = () => setMaximized(isMaximized());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const control = (action: 'minimize' | 'toggle_maximize' | 'close') => () => api.send({ type: 'frame_control', action });
  return (
    <div className="jt-bar" data-ui="titlebar">
      <span className="jt-title">JARBAS</span>
      <div className="jt-controls">
        <button type="button" className="jt-btn" aria-label="Recolher para a ilha" title="Recolher para a ilha (Ctrl+Shift+I)" onClick={() => api.send({ type: 'island_collapse' })}>
          <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true" focusable="false">
            <path d="M3 2.5h6a1.5 1.5 0 0 1 0 3H3a1.5 1.5 0 0 1 0-3z" />
          </svg>
        </button>
        <button type="button" className="jt-btn" aria-label="Minimizar" title="Minimizar" onClick={control('minimize')}>
          <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true" focusable="false">
            <path d="M2 6.5h8" />
          </svg>
        </button>
        <button type="button" className="jt-btn" aria-label={maximized ? 'Restaurar' : 'Maximizar'} title={maximized ? 'Restaurar' : 'Maximizar'} onClick={control('toggle_maximize')}>
          <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true" focusable="false">
            {maximized ? <path d="M3.5 3.5h6v6h-6zM5 3.5V2h5.5v5.5H9.5" /> : <path d="M2.5 2.5h7v7h-7z" />}
          </svg>
        </button>
        <button type="button" className="jt-btn jt-close" aria-label="Fechar" title="Fechar" onClick={control('close')}>
          <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true" focusable="false">
            <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" />
          </svg>
        </button>
      </div>
    </div>
  );
}

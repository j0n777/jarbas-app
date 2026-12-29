import { sanitize } from '@jarbas/client';
import { useId, useSyncExternalStore } from 'react';
import type { HudPrefs } from '../appearance/hud-prefs';
import { Modal } from './Modal';

/**
 * Menu → Sistema → Painel (HUD): the on/off and the display the panel fills. The dialog shows only what main says
 * (hud_state) and sends hud_set / hud_toggle; the panel itself is read-only.
 */
export function HudDialog({ prefs, onClose }: { prefs: HudPrefs; onClose(): void }) {
  const s = useSyncExternalStore(prefs.subscribe, prefs.getState);
  const displayId = useId();
  const value = s.display === 'auto' ? 'auto' : String(s.display);
  return (
    <Modal title="Painel (HUD)" onClose={onClose}>
      <p className="jdlg-hint">
        {s.single ? (
          <>
            <b>Ctrl+Shift+H</b> abre, <b>Esc</b> fecha.
          </>
        ) : (
          'O painel ocupa uma tela inteira, sem tirar o foco.'
        )}
      </p>
      <label className="jdlg-check">
        <input type="checkbox" checked={s.enabled} onChange={(e) => prefs.setEnabled(e.target.checked)} />
        Abrir sozinho numa segunda tela
      </label>
      {!s.single && (
        <div className="jdlg-field">
          <label htmlFor={displayId}>Tela do painel</label>
          <select id={displayId} value={value} disabled={!s.enabled} onChange={(e) => prefs.setDisplay(e.target.value === 'auto' ? 'auto' : Number(e.target.value))}>
            <option value="auto">Automática (a que não tem o canvas)</option>
            {s.displays.map((d) => (
              <option key={d.id} value={String(d.id)}>
                {sanitize(d.label, 80)}
              </option>
            ))}
          </select>
        </div>
      )}
      <div className="jdlg-buttons">
        <button type="button" className="jdlg-btn ghost" onClick={onClose} data-autofocus>
          Fechar
        </button>
        <button type="button" className="jdlg-btn primary" onClick={() => prefs.toggle()}>
          {s.visible ? 'Ocultar agora' : 'Abrir agora'}
        </button>
      </div>
    </Modal>
  );
}

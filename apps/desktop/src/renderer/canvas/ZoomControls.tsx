import { useEffect, useState } from 'react';
import type { PanZoom } from './usePanZoom';
import { MAX_ZOOM, MIN_ZOOM, stepZoom } from './viewport';

/** The canvas zoom in the corner: − / the current zoom (back to 100 %) / + / "Ajustar" (every window in view). */
export function ZoomControls({ pz, onFit }: { pz: Pick<PanZoom, 'view' | 'zoomTo' | 'onZoom'>; onFit(): void }) {
  const [zoom, setZoom] = useState(() => pz.view().zoom);
  useEffect(() => {
    setZoom(pz.view().zoom);
    return pz.onZoom(setZoom);
  }, [pz]);
  const pct = `${Math.round(zoom * 100)}%`;
  return (
    <div className="jc-zoom" data-ui="zoom" role="group" aria-label="Zoom do canvas">
      <button type="button" aria-label="Diminuir o zoom" title="Diminuir o zoom (Ctrl −)" disabled={zoom <= MIN_ZOOM} onClick={() => pz.zoomTo(stepZoom(pz.view().zoom, -1))}>
        −
      </button>
      <button type="button" className="jc-zoom-pct" aria-label={`Zoom: ${pct}. Voltar a 100%`} title="Voltar a 100% (Ctrl 0)" onClick={() => pz.zoomTo(1)}>
        {pct}
      </button>
      <button type="button" aria-label="Aumentar o zoom" title="Aumentar o zoom (Ctrl +)" disabled={zoom >= MAX_ZOOM} onClick={() => pz.zoomTo(stepZoom(pz.view().zoom, 1))}>
        +
      </button>
      <button type="button" title="Ajustar: mostra todas as janelas na tela" onClick={onFit}>
        Ajustar
      </button>
    </div>
  );
}

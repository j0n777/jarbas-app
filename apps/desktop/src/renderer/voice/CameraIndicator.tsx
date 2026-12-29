import { useEffect, useState } from 'react';
import type { VisionState } from '../../shared/vision-ipc';

/**
 * Shown next to the microphone whenever the camera is on (or starting): a visible "câmera ligada" that cannot be missed, and,
 * for a few seconds, what the last gesture did. Fixed PT-BR labels; the notice text is main's own string, shown as text.
 */
export function CameraIndicator({ vision, onOpen }: { vision: VisionState | undefined; onOpen(): void }) {
  const [shown, setShown] = useState<number | undefined>();
  useEffect(() => {
    if (vision?.notice === undefined) return setShown(undefined);
    setShown(vision.notice.id);
    const t = setTimeout(() => setShown(undefined), 6000);
    return () => clearTimeout(t);
  }, [vision?.notice?.id]);
  if (vision === undefined || vision.camera === 'off') return null;
  const label = vision.camera === 'on' ? 'Câmera ligada' : 'Ligando a câmera…';
  // a gesture notice shows for a few seconds; "Jarbas olhou pela câmera…" has its own slot and stays until main drops it
  const notice = vision.notice !== undefined && vision.notice.id === shown ? vision.notice.text : (vision.lookNotice?.text ?? undefined);
  return (
    <span className="jv-camera" data-ui="camera" data-camera={vision.camera} role="status" aria-label={notice ?? label} title={notice ?? `${label} (Voz → Câmera)`}>
      <button type="button" className="jv-open" aria-label="Abrir voz e visão" onClick={onOpen}>
        <span aria-hidden="true">{vision.camera === 'on' ? '● ' : '○ '}</span>
        {notice ?? label}
      </button>
    </span>
  );
}

import { InlineText } from './inline-format';
import type { CaptionLine } from './model';

/**
 * One-line caption next to the reactor: the current line and, only when there is one, a small label (a standing voice
 * notice such as "transcrição em CPU" — the state itself is the reactor's motion and glyph, never filler text). A live
 * utterance (Plan 3B) is shown as corrected text in white followed by the provisional part in grey italic. React text only.
 * `hint` off: an empty line shows nothing (the orb's stage, where the spectrum already says "listening").
 */
export function Caption({ label, line, hint = true }: { label: string; line: CaptionLine; hint?: boolean }) {
  return (
    <span className="jd-cap">
      {label !== '' && <span className="jd-cap-lbl">{label}</span>}
      <span className="jd-cap-line">
        {line.who === 'none' && hint && <span className="jd-cap-empty">Ctrl+J para conversar com o Jarbas</span>}
        {line.who === 'user' && (
          <>
            {line.text && <span className="jd-cap-final">{line.text}</span>}
            {line.partial && <span className="jd-cap-partial">{line.partial}</span>}
          </>
        )}
        {line.who === 'jarbas' && <span className="jd-cap-jarbas">
          <InlineText text={line.text} />
        </span>}
        {line.who === 'notice' && <span className="jd-cap-notice">{line.text}</span>}
        {line.who === 'error' && <span className="jd-cap-error">{line.text}</span>}
      </span>
    </span>
  );
}

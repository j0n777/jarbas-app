import { useRef, useState } from 'react';
import type { Effects3D } from '../../shared/ipc';
import { Caption } from '../dock/Caption';
import type { CaptionLine, ReactorState } from '../dock/model';
import { StageReactor } from '../dock/StageReactor';
import { Core3D } from './Core3D';
import { qualityOf, useEffects3d } from './effects3d';
import { useReducedMotion, useSpectrum } from './hooks';
import { ORB_BARS, type OrbGlyph, orbText, orbVisual } from './model';
import './orb.css';

/** The state as a tiny glyph in the core: no label text, the motion and the colour say the rest. */
function Glyph({ glyph }: { glyph: OrbGlyph }) {
  if (glyph === 'none') return null;
  return (
    <svg className="jo-glyph" data-glyph={glyph} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      {glyph === 'mic' && (
        <>
          <rect x="9" y="3" width="6" height="11" rx="3" />
          <path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3" />
        </>
      )}
      {glyph === 'dots' && (
        <>
          <circle className="jo-dot" cx="5" cy="12" r="1.8" />
          <circle className="jo-dot jo-dot2" cx="12" cy="12" r="1.8" />
          <circle className="jo-dot jo-dot3" cx="19" cy="12" r="1.8" />
        </>
      )}
      {glyph === 'wave' && <path d="M4 10v4M8 6v12M12 3v18M16 7v10M20 10v4" />}
      {glyph === 'alert' && <path d="M12 5v9M12 18.5v.5" />}
    </svg>
  );
}

const BAR_ANGLES = Array.from({ length: ORB_BARS }, (_, i) => (i * 360) / ORB_BARS);

export interface OrbStageProps {
  state: ReactorState;
  line: CaptionLine;
  /** A standing voice notice as a fixed label ("transcrição em CPU"); the only text that is not the transcript or the reply. */
  notice?: string;
  /** Mic level 0…1 when the voice service forwards one (spectrum `live`); absent → the bars follow the transcript. */
  level?: number;
}

/**
 * The orb at full size: the JARVIS reactor with a radial spectrum around it, the state as a glyph in its core, and the
 * transcript (listening) or the reply (speaking) as the one text area under it. The reactor is the panel — there is no
 * separate popup. The spectrum is SVG bars scaled by `transform` from one rAF loop that exists only while the mic is
 * open or Jarbas speaks.
 */
export function OrbStage({ state, line, notice, level }: OrbStageProps) {
  const reduced = useReducedMotion();
  // "Efeitos 3D": the WebGL core replaces the CSS reactor once it has drawn its first frame; `desligado` or a WebGL
  // failure (no GPU, context lost) leaves the CSS reactor exactly as it was
  const effects = useEffects3d();
  // the status belongs to the setting it was reported under: changing "Efeitos 3D" starts over at 'pending' (a failure
  // under the old setting does not stick), while a failure under the current one still falls back to the CSS reactor
  const [report, setReport] = useState<{ for: Effects3D; status: 'ready' | 'failed' }>();
  const core: 'pending' | 'ready' | 'failed' = report && report.for === effects ? report.status : 'pending';
  const core3d = effects !== 'desligado' && core !== 'failed';
  const bars = useRef<(SVGRectElement | null)[]>([]);
  const visual = orbVisual(state, { active: true, hasLevel: level !== undefined });
  const text = orbText(line, state);
  useSpectrum(bars, { mode: visual.spectrum, level, textLength: text.text.length + (text.partial?.length ?? 0) }, reduced);
  return (
    <span className="jo-stage" data-state={state} data-spectrum={visual.spectrum} {...(core3d && core === 'ready' ? { 'data-core3d': '' } : {})}>
      <span className="jo-disc">
        <svg className="jo-spectrum" viewBox="-30 -30 260 260" aria-hidden="true" focusable="false">
          {BAR_ANGLES.map((a, i) => (
            <g key={a} transform={`rotate(${a} 100 100)`}>
              <rect
                ref={(el) => {
                  bars.current[i] = el;
                }}
                className="jo-bar"
                x="98.4"
                y="-25"
                width="3.2"
                height="26"
                rx="1.6"
              />
            </g>
          ))}
        </svg>
        {core3d && (
          <Core3D
            state={state}
            level={level}
            quality={qualityOf(effects as 'ligado' | 'leve')}
            maxFps={30}
            onReady={() => setReport({ for: effects, status: 'ready' })}
            onFail={() => setReport({ for: effects, status: 'failed' })}
          />
        )}
        {!(core3d && core === 'ready') && <StageReactor state={state} />}
        <Glyph glyph={visual.glyph} />
      </span>
      <Caption label={notice ?? ''} line={line} hint={false} />
    </span>
  );
}

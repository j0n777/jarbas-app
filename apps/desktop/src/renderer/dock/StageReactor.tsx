import type { ReactorState } from './model';

/**
 * The big "JARVIS" reactor of the centre stage: concentric rings turning at different speeds and directions, tick marks,
 * segmented arcs, a scanner arc and a pulsing core. Pure SVG + CSS (no canvas); like the small Reactor, the state only
 * changes `data-state` and every animation lives in dock.css (switched off under `prefers-reduced-motion`). The size is
 * the CSS box (`--jd-size`), the drawing a fixed 200 × 200 box centred on (100, 100).
 */
export function StageReactor({ state }: { state: ReactorState }) {
  return (
    <span className="jd-reactor jd-reactor-stage" data-state={state} aria-hidden="true">
      <span className="jd-s-halo" />
      <svg viewBox="0 0 200 200" focusable="false">
        {/* speaking: ripples expanding from the ring */}
        <circle className="jd-r-wave jd-s-wave" cx="100" cy="100" r="56" />
        <circle className="jd-r-wave jd-s-wave jd-r-wave2" cx="100" cy="100" r="56" />
        <circle className="jd-r-wave jd-s-wave jd-s-wave3" cx="100" cy="100" r="56" />
        {/* outermost tick marks, clockwise */}
        <g className="jd-s-turn jd-s-ticks">
          <circle className="jd-s-tick" cx="100" cy="100" r="95" />
        </g>
        {/* long segmented arcs, counter-clockwise */}
        <g className="jd-s-turn jd-s-arcs">
          <circle className="jd-s-seg" cx="100" cy="100" r="86" />
        </g>
        {/* thin full ring with the scanner sweep (thinking) */}
        <circle className="jd-s-hair" cx="100" cy="100" r="77" />
        <g className="jd-r-spin jd-s-scan">
          <circle className="jd-r-arc jd-s-scan-arc" cx="100" cy="100" r="77" />
        </g>
        {/* the main glowing ring */}
        <circle className="jd-r-ring jd-s-ring" cx="100" cy="100" r="62" />
        {/* inner dashed ring, clockwise, and a hexagon turning against it */}
        <g className="jd-s-turn jd-s-inner">
          <circle className="jd-s-dash" cx="100" cy="100" r="50" />
        </g>
        <g className="jd-s-turn jd-s-hex">
          <polygon className="jd-s-hexline" points="100,64 131.2,82 131.2,118 100,136 68.8,118 68.8,82" />
        </g>
        {/* the core */}
        <circle className="jd-s-core-ring" cx="100" cy="100" r="22" />
        <circle className="jd-r-core jd-s-core" cx="100" cy="100" r="14" />
      </svg>
    </span>
  );
}

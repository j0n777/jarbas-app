/**
 * The island's arc reactor: segmented rings and a core, drawn in SVG and moved by CSS only (no WebGL, no script). Its colour is
 * the pill's tone; how fast it turns follows the pill's mode (island-pill.css).
 */
export function ArcReactor({ size }: { size: number }) {
  return (
    <svg className="ip-reactor" width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" focusable="false">
      <circle className="ip-r-halo" cx="24" cy="24" r="12" />
      <g className="ip-r-outer">
        <circle cx="24" cy="24" r="21.5" pathLength="120" strokeDasharray="26 4 8 4 14 4" />
      </g>
      <g className="ip-r-mid">
        <circle cx="24" cy="24" r="16.5" pathLength="96" strokeDasharray="2 2" />
      </g>
      <circle className="ip-r-ring" cx="24" cy="24" r="11" />
      <g className="ip-r-inner">
        <circle cx="24" cy="24" r="8" pathLength="90" strokeDasharray="20 10" />
      </g>
      <circle className="ip-r-core" cx="24" cy="24" r="4.6" />
    </svg>
  );
}

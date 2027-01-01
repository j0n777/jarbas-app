import type { DialogKind } from '../state/types';

export type IconName = DialogKind | 'island' | 'map' | 'mode' | 'quit' | 'close' | 'play';

/** One line-drawing per screen (24x24, stroked): the same mark in the Menu and in the screen's header. */
const PATHS: Record<IconName, string> = {
  tasks: 'M4 6l1.5 1.5L8 5M4 12l1.5 1.5L8 11M4 18l1.5 1.5L8 17M11.5 6.5H20M11.5 12.5H20M11.5 18.5H20',
  sessions: 'M5 9h14M5 15h14M10 4L8 20M16 4l-2 16',
  external: 'M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4',
  register_project: 'M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  project_rules: 'M12 3l7 3v5.5c0 4.3-2.9 7.6-7 9.5-4.1-1.9-7-5.2-7-9.5V6zM9 12l2.2 2.2L15.2 10',
  new_session: 'M4 5h16v14H4zM7.5 9.5L10 12l-2.5 2.5M12.5 15H16',
  memories: 'M6 4h11a1 1 0 0 1 1 1v15l-6.5-4L5 20V5a1 1 0 0 1 1-1z',
  soul: 'M12 20s-7.5-4.4-7.5-10A4.2 4.2 0 0 1 12 7.3A4.2 4.2 0 0 1 19.5 10c0 5.6-7.5 10-7.5 10z',
  vault: 'M5 4h12a2 2 0 0 1 2 2v14H7a2 2 0 0 1-2-2zM5 17a2 2 0 0 1 2-2h12M9 8h6',
  reflections: 'M12 4a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 4zM10 20.5h4',
  brain: 'M8 8h8v8H8zM5 5h14v14H5zM9.5 5V2.5M14.5 5V2.5M9.5 21.5V19M14.5 21.5V19M5 9.5H2.5M5 14.5H2.5M21.5 9.5H19M21.5 14.5H19',
  connections: 'M9 3v5M15 3v5M6.5 8h11v3a5.5 5.5 0 0 1-11 0zM12 16.5V21',
  skills: 'M12 3l2.2 5.8L20 11l-5.8 2.2L12 19l-2.2-5.8L4 11l5.8-2.2zM19 17v4M17 19h4',
  routines: 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16zM12 8v4.5l3 1.8',
  agents: 'M8.5 11.5a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM3 19c.4-3 2.5-4.7 5.5-4.7S13.6 16 14 19M15.5 11.3a2.5 2.5 0 1 0-.6-4.9M16.5 14.3c2.5.2 4.1 1.7 4.5 4.2',
  voice: 'M12 3.5a3 3 0 0 1 3 3v5a3 3 0 0 1-6 0v-5a3 3 0 0 1 3-3zM5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3',
  voice_setup: 'M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4',
  autonomy: 'M4 17a8 8 0 1 1 16 0M12 17l4-5M4 20h16',
  backup: 'M12 4v10M8 10.5l4 4 4-4M4.5 16v2.5a1.5 1.5 0 0 0 1.5 1.5h12a1.5 1.5 0 0 0 1.5-1.5V16',
  hud: 'M3.5 5h17v11.5h-17zM9 20h6M12 16.5V20M7 12.5l2.5-3 2.5 2 4-3.5',
  remote: 'M8 3h8a1.5 1.5 0 0 1 1.5 1.5v15a1.5 1.5 0 0 1-1.5 1.5H8a1.5 1.5 0 0 1-1.5-1.5v-15A1.5 1.5 0 0 1 8 3zM11 18h2',
  help: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17zM9.5 9.5a2.5 2.5 0 1 1 3.6 2.2c-.7.4-1.1.9-1.1 1.8M12 16.5v.2',
  first_run: 'M5 20V4M5 5h12l-2.5 4L17 13H5',
  commands: 'M4 5h16v11H10l-4.5 4v-4H4zM8 9h8M8 12h5',
  map: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17zM3.5 12h17M12 3.5c2.5 2.3 3.8 5.2 3.8 8.5s-1.3 6.2-3.8 8.5c-2.5-2.3-3.8-5.2-3.8-8.5S9.5 5.8 12 3.5z',
  island: 'M7.5 5h9a3 3 0 0 1 0 6h-9a3 3 0 0 1 0-6zM12 15v5M9 17l3 3 3-3',
  mode: 'M3.5 5h17v14h-17zM3.5 15.5h17M8 17.2h8',
  quit: 'M12 3.5v8M7 6.5a7.5 7.5 0 1 0 10 0',
  close: 'M6 6l12 12M18 6L6 18',
  play: 'M8 5.5l11 6.5-11 6.5z',
};

export function Icon({ name, size = 18, className }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d={PATHS[name]} />
    </svg>
  );
}

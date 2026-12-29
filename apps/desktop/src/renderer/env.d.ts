import type { JarbasApi } from '../shared/ipc';

declare global {
  /** Vite's `import.meta.glob` (eager, raw): only the shape this app uses. */
  interface ImportMeta {
    glob(pattern: string, options: { query: '?raw'; import: 'default'; eager: true }): Record<string, string>;
  }
  /** Version and commit of this build ("0.7.0 · d8d7882"), set by electron.vite.config.ts. */
  const __JARBAS_BUILD__: string;
  interface Window {
    jarbas: JarbasApi;
  }
}

// The Navegador pane's <webview> (Electron's tag; its methods come from Electron.WebviewTag)
declare module 'react' {
  namespace JSX {
    interface IntrinsicElements {
      webview: import('react').DetailedHTMLProps<import('react').HTMLAttributes<Electron.WebviewTag>, Electron.WebviewTag> & { src?: string; partition?: string };
    }
  }
}

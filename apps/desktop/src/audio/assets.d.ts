// Vite's `?worker&url`: the bundled AudioWorklet module's URL (an ambient module, so no imports in this file).
declare module '*?worker&url' {
  const url: string;
  export default url;
}

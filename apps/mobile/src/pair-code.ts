/** Reads the one-time pairing code from `#p=<code>` and takes it out of the address bar (and of the history) at once. */
export function takePairCode(loc: Pick<Location, 'hash' | 'pathname' | 'search'> = location, hist: Pick<History, 'replaceState'> = history): string | null {
  if (!loc.hash.startsWith('#p=')) return null;
  const code = loc.hash.slice(3);
  hist.replaceState(null, '', loc.pathname + loc.search);
  return /^[A-Za-z0-9_-]{8,128}$/.test(code) ? code : null;
}

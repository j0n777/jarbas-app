import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useState } from 'react';
import { HUB_TABS, type HubTab, isHubTab, tabForKey } from '../pages/island/model';
import { Icon } from '../ui/Icon';
import './kit.css';

/** The hub's tab, remembered while the app runs (one key per island). */
export function useHubTab(key: string, initial: HubTab): [HubTab, (next: HubTab) => void] {
  const [tab, setTab] = useState<HubTab>(() => {
    try {
      const v = localStorage.getItem(key);
      return isHubTab(v) ? v : initial;
    } catch {
      return initial;
    }
  });
  const select = useCallback(
    (next: HubTab) => {
      setTab(next);
      try {
        localStorage.setItem(key, next);
      } catch {
        // not remembered
      }
    },
    [key],
  );
  return [tab, select];
}

/** The hub every island shares: the reactor column, the tab strip and one view. Its height is fixed: nothing moves between tabs. */
export function Hub({ tab, onTab, rail, children }: { tab: HubTab; onTab(next: HubTab): void; rail: ReactNode; children: ReactNode }) {
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const next = tabForKey(tab, e.key);
    if (!next) return;
    e.preventDefault();
    e.stopPropagation(); // the canvas's own arrow shortcuts must not run too
    onTab(next);
    e.currentTarget.querySelector<HTMLElement>(`#ip-tab-${next}`)?.focus();
  };
  return (
    <div className="ip-hub">
      <div className="ip-rail">{rail}</div>
      <div className="ip-main">
        <div className="ip-tabs" role="tablist" aria-label="Painéis da ilha" onKeyDown={onKey}>
          {HUB_TABS.map((t) => (
            <button key={t.id} id={`ip-tab-${t.id}`} type="button" role="tab" className="ip-tab" aria-selected={tab === t.id} aria-controls="ip-panel" title={t.label} onClick={() => onTab(t.id)}>
              <Icon name={t.icon} size={14} />
              <span>{t.label}</span>
            </button>
          ))}
        </div>
        <div key={tab} id="ip-panel" className="ip-panel" role="tabpanel" aria-labelledby={`ip-tab-${tab}`} data-ui={`island-view-${tab}`}>
          {children}
        </div>
      </div>
    </div>
  );
}

/** The window is hidden: nothing in it moves. */
export function useHidden(): boolean {
  const [hidden, setHidden] = useState(() => document.visibilityState === 'hidden');
  useEffect(() => {
    const onVisibility = () => setHidden(document.visibilityState === 'hidden');
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);
  return hidden;
}

/** The wall clock, refreshed often enough for HH:MM and "há N min". */
export function useMinute(clock: () => number): number {
  const [now, setNow] = useState(clock);
  useEffect(() => {
    const t = setInterval(() => setNow(clock()), 5_000);
    return () => clearInterval(t);
  }, [clock]);
  return now;
}

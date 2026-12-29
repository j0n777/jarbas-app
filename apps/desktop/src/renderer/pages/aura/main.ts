import { type AuraView, applyAura, auraUpdate } from './aura';
import './aura.css';

// The aura page (Plan 3E): no React, no text, no channel to main — a border that follows the voice (read-only).
const root = document.getElementById('aura');
let view: AuraView | undefined;
if (root && window.jarbasAura) {
  window.jarbasAura.on((s) => {
    view = auraUpdate(view, s);
    applyAura(root, view);
  });
}

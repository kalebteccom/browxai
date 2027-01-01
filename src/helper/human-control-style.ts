// The in-page control's stylesheet. Applied as a constructed `CSSStyleSheet` on
// the control's closed shadow root (`adoptedStyleSheets`), so no `<style>`
// element or `style` attribute ever reaches the page, and a page's `style-src`
// has nothing to block.
//
// The page can write rules for the host's tag, and in the cascade a page's
// normal rule beats a shadow tree's `:host` rule. An `!important` rule from
// inside the shadow tree beats the page's, `!important` or not, so every
// `:host` declaration here is important: `all: initial` resets everything the
// page could set (opacity, transform, filter, clip-path, inset, zoom-like
// effects through font size, transitions), and the panel restates the
// inherited properties `all` leaves out (`direction`, `unicode-bidi`). The page
// cannot reach inside the root, so the rules there need no `!important`.
//
// Targets are 44 px, focus is a visible outline, nothing animates, and the
// panel scrolls under a fixed heading when the window is short. The status line
// has its height reserved: a panel that grew when a message appeared would move
// its box, and a box that moved re-arms the control.

export const HUMAN_CONTROL_CSS = `
:host {
  all: initial !important;
  position: fixed !important;
  inset: auto max(16px, env(safe-area-inset-right)) max(16px, env(safe-area-inset-bottom)) auto !important;
  margin: 0 !important;
  padding: 0 !important;
  border: 0 !important;
  background: transparent !important;
  overflow: visible !important;
  pointer-events: auto !important;
  visibility: visible !important;
  direction: ltr !important;
  unicode-bidi: isolate !important;
  zoom: 1 !important;
  color-scheme: light dark !important;
}
:host(:popover-open) { display: block !important; }
:host(:not(:popover-open)) { display: none !important; }
.panel {
  box-sizing: border-box;
  position: relative;
  display: grid;
  gap: 12px;
  width: min(360px, calc(100vw - max(16px, env(safe-area-inset-left)) - max(16px, env(safe-area-inset-right))));
  max-width: min(360px, calc(100vw - max(16px, env(safe-area-inset-left)) - max(16px, env(safe-area-inset-right))));
  max-height: calc(100vh - 32px);
  max-height: calc(100dvh - 32px);
  overflow: auto;
  padding: 0 16px 16px;
  direction: ltr;
  unicode-bidi: isolate;
  writing-mode: horizontal-tb;
  text-align: start;
  text-shadow: none;
  -webkit-text-fill-color: currentcolor;
  -webkit-text-stroke: 0;
  letter-spacing: normal;
  word-spacing: normal;
  text-transform: none;
  visibility: visible;
  font: 14px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  color: #1a1a1a;
  background: #ffffff;
  background-clip: padding-box;
  border: 1px solid #767676;
  border-radius: 12px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.14), 0 1px 3px rgba(0, 0, 0, 0.08);
}
.panel[data-suspended] { display: none !important; }
.head {
  position: sticky;
  top: 0;
  z-index: 1;
  display: grid;
  gap: 4px;
  margin: 0 -16px;
  padding: 16px 16px 8px;
  border-radius: 11px 11px 0 0;
  background-color: #ffffff;
  background-clip: padding-box;
}
.brand, .title, .cue, .prompt, .notice, .status, .announce { margin: 0; }
.brand { font-size: 12px; }
.brand, .notice { color: #4d4d4d; }
.title { font-size: 15px; font-weight: 600; }
.cue { font-size: 13px; font-weight: 600; font-variant-numeric: tabular-nums; }
.prompt { overflow-wrap: anywhere; max-height: 8.4em; overflow: auto; padding-inline-end: 4px; }
.notice, .status { font-size: 13px; }
.status { min-height: 2.8em; font-variant-numeric: tabular-nums; }
.announce { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
[hidden] { display: none !important; }
[data-text]::before { content: attr(data-text); }
.label { display: grid; gap: 4px; }
.row { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; }
button, input, select {
  box-sizing: border-box;
  min-height: 44px;
  font: inherit;
  border: 1px solid #767676;
  border-radius: 6px;
}
button {
  min-width: 44px;
  max-width: 100%;
  padding: 8px 16px;
  overflow-wrap: anywhere;
  color: inherit;
  background: #f2f2f2;
  cursor: pointer;
}
button:hover { background: #e4e4e4; }
button:active { background: #d6d6d6; }
button.primary { color: #ffffff; background: #1f5fbf; border-color: #1f5fbf; }
button.primary:hover { background: #1a51a3; }
button.primary:active { background: #154387; }
button:disabled, input:disabled, select:disabled { opacity: 0.6; cursor: default; }
input, select { width: 100%; padding: 0 12px; color: inherit; background: #ffffff; }
button:focus-visible, input:focus-visible, select:focus-visible {
  outline: 3px solid #1f5fbf;
  outline-offset: 2px;
}
@media (prefers-color-scheme: dark) {
  .panel { color: #f2f2f2; background: #1f1f1f; border-color: #8c8c8c; }
  .head { background-color: #1f1f1f; }
  .brand, .notice { color: #c4c4c4; }
  button { background: #333333; border-color: #8c8c8c; }
  button:hover { background: #404040; }
  button:active { background: #4d4d4d; }
  button.primary { background: #2f6fd0; border-color: #2f6fd0; }
  button.primary:hover { background: #2860b5; }
  button.primary:active { background: #21519a; }
  input, select { background: #2a2a2a; border-color: #8c8c8c; }
  button:focus-visible, input:focus-visible, select:focus-visible { outline-color: #8ab4f8; }
}
@media (forced-colors: active) {
  .panel { border-color: CanvasText; box-shadow: none; }
  button, input, select { border-color: ButtonText; }
  button.primary { border-width: 2px; border-color: Highlight; }
  button:focus-visible, input:focus-visible, select:focus-visible { outline-color: Highlight; }
}
`;

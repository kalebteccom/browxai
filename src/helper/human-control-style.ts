// The in-page control's stylesheet. Applied as a constructed `CSSStyleSheet` on
// the control's closed shadow root (`adoptedStyleSheets`), so no `<style>`
// element or `style` attribute ever reaches the page, and a page's `style-src`
// has nothing to block.
//
// `:host` rules override the user agent's popover box (centred, bordered,
// padded) and pin the control to the bottom right corner. Targets are 44 px,
// focus is a visible outline, and nothing animates.

export const HUMAN_CONTROL_CSS = `
:host {
  position: fixed;
  inset: auto 16px 16px auto;
  margin: 0;
  padding: 0;
  border: 0;
  background: transparent;
  overflow: visible;
  color-scheme: light dark;
}
.panel {
  box-sizing: border-box;
  display: grid;
  gap: 8px;
  width: min(360px, calc(100vw - 32px));
  padding: 16px;
  font: 14px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  color: #1a1a1a;
  background: #ffffff;
  border: 1px solid #767676;
  border-radius: 8px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.25);
  text-align: start;
}
.brand, .title, .prompt, .notice, .status { margin: 0; }
.brand { font-size: 12px; color: #4d4d4d; }
.title { font-size: 15px; font-weight: 600; }
.prompt { overflow-wrap: anywhere; max-height: 8.4em; overflow: auto; }
.notice, .status { font-size: 13px; }
.status:empty { display: none; }
.label { display: grid; gap: 4px; }
.row { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; }
button, input, select {
  box-sizing: border-box;
  min-height: 44px;
  font: inherit;
  border: 1px solid #767676;
  border-radius: 6px;
}
button { min-width: 44px; padding: 0 16px; color: inherit; background: #f2f2f2; cursor: pointer; }
button.primary { color: #ffffff; background: #1f5fbf; border-color: #1f5fbf; }
button:disabled { cursor: default; }
input, select { width: 100%; padding: 0 8px; color: inherit; background: #ffffff; }
button:focus-visible, input:focus-visible, select:focus-visible {
  outline: 3px solid #1f5fbf;
  outline-offset: 2px;
}
@media (prefers-color-scheme: dark) {
  .panel { color: #f2f2f2; background: #1f1f1f; border-color: #8c8c8c; }
  .brand { color: #c4c4c4; }
  button { background: #333333; border-color: #8c8c8c; }
  button.primary { background: #2f6fd0; border-color: #2f6fd0; }
  input, select { background: #2a2a2a; border-color: #8c8c8c; }
  button:focus-visible, input:focus-visible, select:focus-visible { outline-color: #8ab4f8; }
}
`;

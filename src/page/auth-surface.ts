/// <reference lib="dom" />
// Sign-in surface probe, the page-side half of `await_human` `until:"auto"`.
//
// `AUTH_SURFACE_FN` is a REAL function literal. The watcher ships its source to
// a CDP isolated world with `Runtime.callFunctionOn`, so everything it needs is
// declared inside it: a module-scoped constant referenced from the body would
// be undefined in the page realm. The uppercase `*_FN` name carries the
// page-function lint exemptions.
//
// It reports counts only. No field value, label text, URL or attribute value
// crosses back, so nothing a person types can reach a log line or a result.

/** What the probe reports for one document, its open shadow roots and its
 *  same-origin iframes. */
export interface AuthSurfaceCounts {
  /** Visible `input[type=password]` fields. */
  password: number;
  /** Visible one-time-code inputs, a split code (4 to 8 one-character cells)
   *  counting as one. */
  oneTimeCode: number;
  /** Visible identifier fields of a multi-step sign-in
   *  (`autocomplete="username"` or `"webauthn"`). */
  identifier: number;
  /** True when the walk hit its node bound before the end of the document. */
  truncated: boolean;
}

/** Count the visible sign-in fields on the current document. Passed whole to
 *  the page; see the file header on why it is self-contained. */
export const AUTH_SURFACE_FN = (): AuthSurfaceCounts => {
  const maxNodes = 20_000;
  const maxFrames = 16;
  const codeHint =
    /(^|[^a-z])(otp|totp|mfa|2fa|one[-_ ]?time|verification[-_ ]?code|auth(entication)?[-_ ]?code|passcode)([^a-z]|$)/i;
  const shortCodeHint = /(code|pin|token|otp)/i;
  // A payment card's security code (CVV, CVC, CSC) is a short numeric code
  // too. A checkout page is not a sign-in, so it never arms detection.
  const cardHint = /(cvv|cvc|csc|card|security[-_ ]?code)/i;
  const codeTypes = ["text", "tel", "number"];
  const identifierAuto = /(^|\s)(username|webauthn)(\s|$)/;
  const counts: AuthSurfaceCounts = {
    password: 0,
    oneTimeCode: 0,
    identifier: 0,
    truncated: false,
  };

  const visible = (el: HTMLElement): boolean => {
    if (el.hidden || el.getClientRects().length === 0) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    // A honeypot parked off the page's top or left edge (left: -9999px).
    const view = el.ownerDocument.defaultView;
    const sx = view ? view.scrollX : 0;
    const sy = view ? view.scrollY : 0;
    if (r.right + sx <= 0 || r.bottom + sy <= 0) return false;
    if (typeof el.checkVisibility === "function") {
      return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    }
    return true;
  };
  const hints = (el: HTMLInputElement): string =>
    [el.name, el.id, el.getAttribute("aria-label") ?? "", el.placeholder].join(" ");
  const isCodeInput = (el: HTMLInputElement, auto: string): boolean => {
    if (auto.indexOf("one-time-code") !== -1) return true;
    if (/(^|\s)cc-/.test(auto) || cardHint.test(hints(el))) return false;
    if (codeHint.test(hints(el))) return true;
    const numeric = el.inputMode === "numeric" || el.type === "number" || el.type === "tel";
    const max = el.maxLength;
    // A short numeric field counts only with a code-like name, so a postal code
    // or a quantity field does not arm detection.
    return numeric && max >= 4 && max <= 8 && shortCodeHint.test(hints(el));
  };

  const scanInputs = (inputs: HTMLInputElement[]): void => {
    let cells = 0;
    for (const el of inputs) {
      if (el.disabled || !visible(el)) continue;
      const type = el.type.toLowerCase();
      const auto = (el.getAttribute("autocomplete") ?? "").toLowerCase();
      if (type === "password") {
        counts.password++;
        continue;
      }
      const codeCapable = codeTypes.indexOf(type) !== -1;
      if (codeCapable && isCodeInput(el, auto)) counts.oneTimeCode++;
      else if (codeCapable && el.maxLength === 1) cells++;
      else if ((codeCapable || type === "email") && identifierAuto.test(auto)) {
        counts.identifier++;
      }
    }
    if (cells >= 4 && cells <= 8) counts.oneTimeCode++;
  };

  // Walk the document, its open shadow roots and its same-origin iframes.
  // Closed shadow roots and cross-origin frames are out of reach by design.
  const roots: (Document | ShadowRoot)[] = [document];
  let seen = 0;
  let frames = 0;
  for (let i = 0; i < roots.length; i++) {
    const root = roots[i]!;
    const inputs: HTMLInputElement[] = [];
    // A TreeWalker visits one element at a time, so the node bound holds
    // before anything is materialized.
    // `nodeType`, not `instanceof`: a same-origin iframe's document belongs to
    // another realm. 1 is NodeFilter.SHOW_ELEMENT.
    const doc = root.nodeType === 9 ? (root as Document) : root.ownerDocument!;
    const walker = doc.createTreeWalker(root, 1);
    // cap: maxNodes elements across every root (the `seen` check below).
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const el = node as Element;
      if (++seen > maxNodes) {
        counts.truncated = true;
        break;
      }
      if (el instanceof HTMLInputElement || el.localName === "input") {
        inputs.push(el as HTMLInputElement);
      }
      if (el.shadowRoot) roots.push(el.shadowRoot);
      if (el.localName === "iframe" && frames < maxFrames) {
        try {
          const doc = (el as HTMLIFrameElement).contentDocument;
          if (doc) {
            frames++;
            roots.push(doc);
          }
        } catch {
          // Cross-origin: not readable from here.
        }
      }
    }
    scanInputs(inputs);
    if (counts.truncated) break;
  }
  return counts;
};

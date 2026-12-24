/// <reference lib="dom" />
// Fits the replayed page to the width of the stage. A page recorded at 1280 px
// is wider than the space beside the step list, and without scaling its right
// side is cut off. The page is never enlarged, and a tall one scrolls.

export function fitScale(available: number, pageWidth: number): number {
  return available > 0 && pageWidth > 0 ? Math.min(1, available / pageWidth) : 1;
}

/** Keep whatever page is in `stage` fitted to `wrap`. rrweb writes the recorded
 *  viewport to its iframe's `width` and `height`, at the start and again when
 *  the recorded window was resized. */
export function keepFitted(wrap: HTMLElement, stage: HTMLElement): void {
  const fit = (): void => {
    const frame = stage.querySelector("iframe");
    const page = frame?.parentElement;
    const width = Number(frame?.getAttribute("width"));
    const height = Number(frame?.getAttribute("height"));
    if (!page || !(width > 0) || !(height > 0)) {
      stage.removeAttribute("style");
      return;
    }
    const scale = fitScale(wrap.clientWidth, width);
    page.style.transform = `scale(${scale})`;
    stage.style.width = `${width * scale}px`;
    stage.style.height = `${height * scale}px`;
  };
  new ResizeObserver(fit).observe(wrap);
  new MutationObserver(fit).observe(stage, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["width", "height"],
  });
}

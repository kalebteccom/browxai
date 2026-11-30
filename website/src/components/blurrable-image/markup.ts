// Pure markup model for a blurrable image. Components and plain HTML helpers
// both render from `blurrableImageModel`, so they cannot drift on attribute
// order, loading hints or accessibility.

export const imageFormats = ["avif", "webp", "jpeg", "png"] as const;

export type ImageFormat = (typeof imageFormats)[number];

export type SrcSetByFormat = Partial<Readonly<Record<ImageFormat, string>>>;

export const objectFits = ["cover", "contain", "fill", "none", "scale-down"] as const;

export type ObjectFit = (typeof objectFits)[number];

export type BlurrableImageInput = {
  readonly src: string;
  readonly alt: string;
  readonly width: number;
  readonly height: number;
  // Pass an LQIP for a first-screen image only. Below the fold the colour is
  // enough, and each LQIP is up to 400 bytes of HTML on every request.
  readonly lqip?: string;
  readonly color?: string;
  readonly srcSet?: SrcSetByFormat;
  readonly sizes?: string;
  readonly priority?: boolean;
  // Defaults to `!priority`. Pass `false` for UI screenshots where a hard swap
  // over the average colour is preferable to an opacity fade.
  readonly fade?: boolean;
  readonly fit?: ObjectFit;
  readonly className?: string;
};

export type SourceModel = {
  readonly type: `image/${"avif" | "webp"}`;
  readonly srcSet: string;
  readonly sizes: string;
};

export type ImgModel = {
  readonly src: string;
  readonly srcSet: string | null;
  readonly sizes: string | null;
  readonly alt: string;
  readonly width: number;
  readonly height: number;
  readonly loading: "eager" | "lazy";
  readonly decoding: "async";
  readonly fetchPriority: "high" | null;
};

export type BlurrableImageModel = {
  readonly className: string;
  readonly style: string;
  readonly aspectRatio: string;
  readonly fit: ObjectFit;
  readonly color: string | null;
  // null on a priority image, which swaps hard: no LQIP bytes, no fade.
  readonly lqip: string | null;
  readonly fade: boolean;
  readonly sources: readonly SourceModel[];
  readonly img: ImgModel;
};

export class BlurrableImageInputError extends Error {
  readonly code = "blurrable_image_invalid_input";
  readonly field: string;

  constructor(field: string, message: string) {
    super(message);
    this.name = "BlurrableImageInputError";
    this.field = field;
  }
}

// Without a sizes hint the browser assumes 100vw and picks the widest file on
// every layout, which is the usual cause of a 1920 px download for a 400 px card.
export const DEFAULT_SIZES = "100vw";

export const LQIP_MAX_BYTES = 400;

export const BASE_CLASS = "blurrable-image";

// Runs inline in <head>, before first paint. It marks the root so the
// stylesheet may hide a fading image, then settles each container on its
// image's load or error event. Load events do not bubble, but they do pass
// through a capturing listener on document, so one listener covers every
// image on the page, server-rendered or added later. Without this script the
// stylesheet never hides anything, which is the JavaScript-off path.
export const BLURRABLE_IMAGE_INIT_SCRIPT = `(function () {
  var doc = document;
  doc.documentElement.setAttribute("data-blur-ready", "");
  var settle = function (img) {
    var box = img.parentNode && img.parentNode.parentNode;
    if (!box || !img.classList.contains("${BASE_CLASS}__img")) return;
    box.setAttribute("data-loaded", img.naturalWidth > 0 ? "ok" : "error");
  };
  var onEvent = function (event) {
    if (event.target && event.target.tagName === "IMG") settle(event.target);
  };
  doc.addEventListener("load", onEvent, true);
  doc.addEventListener("error", onEvent, true);
  var sweep = function () {
    doc.querySelectorAll(".${BASE_CLASS}__img").forEach(function (img) {
      if (img.complete) settle(img);
    });
  };
  sweep();
  if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", sweep);
})();`;

const HEX_COLOUR = /^#[0-9a-f]{6}$/i;
const LQIP_DATA_URL = /^data:image\/(webp|jpeg|png|avif);base64,/i;

const assertDimension = (field: "width" | "height", value: number): void => {
  if (!Number.isInteger(value) || value <= 0) {
    throw new BlurrableImageInputError(
      field,
      `${field} must be a positive integer, got ${String(value)}`,
    );
  }
};

const validate = (input: BlurrableImageInput): void => {
  assertDimension("width", input.width);
  assertDimension("height", input.height);
  if (typeof input.alt !== "string") {
    throw new BlurrableImageInputError(
      "alt",
      "alt is required; pass an empty string for a decorative image",
    );
  }
  if (input.lqip !== undefined) {
    if (!LQIP_DATA_URL.test(input.lqip)) {
      throw new BlurrableImageInputError(
        "lqip",
        "lqip must be a base64 data URL of type webp, jpeg, png or avif",
      );
    }
    if (input.lqip.length > LQIP_MAX_BYTES) {
      throw new BlurrableImageInputError(
        "lqip",
        `lqip is ${input.lqip.length} bytes, over the ${LQIP_MAX_BYTES}-byte budget`,
      );
    }
  }
  if (input.color !== undefined && !HEX_COLOUR.test(input.color)) {
    throw new BlurrableImageInputError("color", "color must be a six-digit hex colour");
  }
};

export const blurrableImageModel = (input: BlurrableImageInput): BlurrableImageModel => {
  validate(input);

  const srcSet = input.srcSet ?? {};
  const sizes = input.sizes ?? DEFAULT_SIZES;
  const sources: SourceModel[] = [];
  if (srcSet.avif) sources.push({ type: "image/avif", srcSet: srcSet.avif, sizes });
  if (srcSet.webp) sources.push({ type: "image/webp", srcSet: srcSet.webp, sizes });
  const fallbackSet = srcSet.jpeg ?? srcSet.png ?? null;
  const priority = input.priority === true;
  const fade = priority ? false : (input.fade ?? true);
  const aspectRatio = `${input.width} / ${input.height}`;
  const fit = input.fit ?? "cover";
  const color = input.color ?? null;

  return {
    className: input.className ? `${BASE_CLASS} ${input.className}` : BASE_CLASS,
    style: [
      `aspect-ratio: ${aspectRatio}`,
      `--blurrable-image-fit: ${fit}`,
      ...(color ? [`--blurrable-image-color: ${color}`] : []),
    ].join("; "),
    aspectRatio,
    fit,
    color,
    lqip: priority ? null : (input.lqip ?? null),
    fade,
    sources,
    img: {
      src: input.src,
      srcSet: fallbackSet,
      sizes: fallbackSet ? sizes : null,
      alt: input.alt,
      width: input.width,
      height: input.height,
      loading: priority ? "eager" : "lazy",
      decoding: "async",
      fetchPriority: priority ? "high" : null,
    },
  };
};

const escapeAttr = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

// `true` renders a bare boolean attribute, `null` drops the attribute.
const attrs = (pairs: readonly (readonly [string, string | number | true | null])[]): string =>
  pairs
    .filter((pair): pair is readonly [string, string | number | true] => pair[1] !== null)
    .map(([name, value]) => (value === true ? name : `${name}="${escapeAttr(String(value))}"`))
    .join(" ");

// Server-rendered HTML for one image. The real image renders at full opacity;
// only the stylesheet, once BLURRABLE_IMAGE_INIT_SCRIPT has marked the root,
// hides it until it loads.
export const renderBlurrableImageHtml = (input: BlurrableImageInput): string => {
  const model = blurrableImageModel(input);
  const { img } = model;
  const lines = [
    `<span ${attrs([
      ["class", model.className],
      ["data-fade", model.fade ? true : null],
      ["style", model.style],
    ])}>`,
    ...(model.lqip
      ? [
          `  <img ${attrs([
            ["class", `${BASE_CLASS}__placeholder`],
            ["src", model.lqip],
            ["alt", ""],
            ["aria-hidden", "true"],
            ["width", img.width],
            ["height", img.height],
          ])}>`,
        ]
      : []),
    `  <picture>`,
    ...model.sources.map(
      (source) =>
        `    <source ${attrs([
          ["type", source.type],
          ["srcset", source.srcSet],
          ["sizes", source.sizes],
        ])}>`,
    ),
    `    <img ${attrs([
      ["class", `${BASE_CLASS}__img`],
      ["src", img.src],
      ["srcset", img.srcSet],
      ["sizes", img.sizes],
      ["alt", img.alt],
      ["width", img.width],
      ["height", img.height],
      ["loading", img.loading],
      ["decoding", img.decoding],
      ["fetchpriority", img.fetchPriority],
    ])}>`,
    `  </picture>`,
    `</span>`,
  ];
  return lines.join("\n");
};

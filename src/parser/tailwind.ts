/**
 * Tailwind (arbitrary-value) className interpreter.
 *
 * The Figma get_design_context output uses heavily arbitrary-value Tailwind, e.g.
 *   "absolute bg-[rgba(255,162,0,0.2)] h-[60px] left-0 top-0 w-[753px]"
 *   "content-stretch flex gap-[16px] items-start"
 *   "text-[color:var(--color-3,#162a3d)] rounded-[12px]"
 *
 * This module pulls that apart into a {@link Geometry}, a {@link LayoutInfo}, a flat
 * style-prop bag, and a list of {@link TokenRef}s. It is intentionally tolerant: any
 * class it does not recognise is collected verbatim into `unknownClasses` (and never
 * causes a throw) so the parser can keep going on real-world, messy input.
 */

import type { Geometry, LayoutInfo, TokenRef } from "../model/types.js";

export interface TailwindParseResult {
  geometry: Geometry;
  layout: LayoutInfo;
  /** flat css-ish style props that did not become geometry/layout, e.g. { background: "#fff" } */
  style: Record<string, string>;
  /** resolved design-token references (colors, etc.) */
  tokens: TokenRef[];
  /** classes that could not be interpreted, kept for debugging/lossless serializers */
  unknownClasses: string[];
}

/* ----------------------------------------------------------------------------
 * Tokenisation of a className string into individual class atoms.
 * Splitting on whitespace is NOT safe because arbitrary values can contain spaces
 * inside brackets, e.g. font-['Inter:Semi_Bold'] is fine but
 * shadow-[0px_4px_15px_0px_rgba(0,0,0,0.07)] is fine, while
 * "drop-shadow-[0px_4px_2px_rgba(0,0,0,0.25)]" contains no spaces. However Figma
 * emits some bracketed values WITH spaces (none observed) — we still split on
 * top-level whitespace only, respecting [...] and (...) nesting, to be safe.
 * ------------------------------------------------------------------------- */

export function splitClasses(className: string): string[] {
  const out: string[] = [];
  let depthBracket = 0;
  let depthParen = 0;
  let cur = "";
  for (let i = 0; i < className.length; i++) {
    const ch = className[i]!;
    if (ch === "[") depthBracket++;
    else if (ch === "]") depthBracket = Math.max(0, depthBracket - 1);
    else if (ch === "(") depthParen++;
    else if (ch === ")") depthParen = Math.max(0, depthParen - 1);

    if (/\s/.test(ch) && depthBracket === 0 && depthParen === 0) {
      if (cur) out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

/* ----------------------------------------------------------------------------
 * Number parsing helpers.
 * ------------------------------------------------------------------------- */

/** Pulls a px number out of a value like "60px", "20.66px", "12", "0". Returns undefined if not a plain length. */
function pxNumber(raw: string): number | undefined {
  const m = raw.trim().match(/^(-?\d+(?:\.\d+)?)(px)?$/);
  if (!m) return undefined;
  return Number.parseFloat(m[1]!);
}

/** Spacing-scale-ish fixed classes -> px, e.g. left-0 -> 0. Only the literal-0 form is meaningful for Figma output. */
function fixedZero(value: string): number | undefined {
  return value === "0" ? 0 : undefined;
}

/* ----------------------------------------------------------------------------
 * Color / var() handling.
 * ------------------------------------------------------------------------- */

export interface ParsedColorValue {
  /** the concrete value, e.g. "#162a3d" or "rgba(255,162,0,0.2)" */
  value: string;
  /** the css var name in kebab form, e.g. "color-3", when value came from var() */
  varName?: string;
}

/**
 * Interprets a Tailwind arbitrary color value, which may be a raw color, a
 * `var(--name,fallback)`, or a `color:var(--name,fallback)` prefixed form.
 */
export function parseColorValue(raw: string): ParsedColorValue {
  let v = raw.trim();
  // strip a leading "color:" type prefix used in text-[color:var(...)]
  const colonIdx = v.indexOf(":");
  if (colonIdx !== -1 && /^[a-z-]+$/i.test(v.slice(0, colonIdx))) {
    v = v.slice(colonIdx + 1).trim();
  }
  const varMatch = v.match(/^var\(\s*--([a-z0-9-]+)\s*(?:,\s*([\s\S]+?)\s*)?\)$/i);
  if (varMatch) {
    const varName = varMatch[1]!;
    const fallback = varMatch[2]?.trim();
    return { value: fallback ?? "", varName };
  }
  return { value: v };
}

/* ----------------------------------------------------------------------------
 * The main interpreter.
 * ------------------------------------------------------------------------- */

interface MutableState {
  geometry: Geometry;
  layout: LayoutInfo;
  style: Record<string, string>;
  tokens: TokenRef[];
  unknownClasses: string[];
  // padding accumulates from px-/py-/pt-/pr-/pb-/pl-/p- before being flattened
  padTop?: number;
  padRight?: number;
  padBottom?: number;
  padLeft?: number;
}

/** Extracts the bracketed arbitrary value from a class atom, e.g. "w-[753px]" -> "753px". */
function bracketValue(atom: string): string | undefined {
  const start = atom.indexOf("[");
  const end = atom.lastIndexOf("]");
  if (start === -1 || end === -1 || end <= start) return undefined;
  return atom.slice(start + 1, end);
}

/** Records a color-ish token + style prop for a given css property + raw value. */
function recordColor(state: MutableState, property: string, raw: string): void {
  const parsed = parseColorValue(raw);
  if (!parsed.value && !parsed.varName) return;
  state.style[property] = parsed.value || (parsed.varName ? `var(--${parsed.varName})` : "");
  state.tokens.push({
    property,
    value: parsed.value,
    // varName carried through `name` slot only after the parser resolves it; here we
    // stash the kebab var name in `name` so the parser can resolve against variableDefs.
    name: parsed.varName,
    // fallbackUsed is decided by the parser after attempting a variableDefs match.
  });
}

/**
 * Parse one className string. `state` is fresh per call.
 */
export function parseClassName(className: string): TailwindParseResult {
  const state: MutableState = {
    geometry: {},
    layout: {},
    style: {},
    tokens: [],
    unknownClasses: [],
  };

  for (const atom of splitClasses(className)) {
    handleAtom(state, atom);
  }

  flattenPadding(state);

  return {
    geometry: state.geometry,
    layout: state.layout,
    style: state.style,
    tokens: state.tokens,
    unknownClasses: state.unknownClasses,
  };
}

function flattenPadding(state: MutableState): void {
  if (
    state.padTop === undefined &&
    state.padRight === undefined &&
    state.padBottom === undefined &&
    state.padLeft === undefined
  ) {
    return;
  }
  state.layout.padding = [
    state.padTop ?? 0,
    state.padRight ?? 0,
    state.padBottom ?? 0,
    state.padLeft ?? 0,
  ];
}

/**
 * Non-visual / default-noise utilities that carry no design-to-code signal: interaction
 * resets, sizing resets, zero margins, the (default) non-italic style, and experimental
 * text-box trimming. Dropping these is lossless for code generation and removes ~7% of the
 * serialized output on dense screens (verified via benchmark/analyze.ts).
 */
const DROP_EXACT = new Set([
  "pointer-events-none",
  "pointer-events-auto",
  "pointer-events-all",
  "max-w-none",
  "max-h-none",
  "m-0",
  "mx-0",
  "my-0",
  "mt-0",
  "mr-0",
  "mb-0",
  "ml-0",
  "not-italic", // fontStyle:normal is the default
  "isolate",
]);

function isDroppable(atom: string): boolean {
  if (DROP_EXACT.has(atom)) return true;
  // experimental [text-box-edge:*] / [text-box-trim:*] arbitrary props carry no codegen signal
  if (atom.startsWith("[text-box")) return true;
  return false;
}

function handleAtom(state: MutableState, atom: string): void {
  if (!atom) return;
  if (isDroppable(atom)) return;

  /* ----- position ----- */
  if (atom === "absolute" || atom === "relative" || atom === "sticky" || atom === "fixed") {
    state.layout.position = atom;
    return;
  }

  /* ----- display ----- */
  if (atom === "flex") {
    state.layout.display = "flex";
    if (!state.layout.direction) state.layout.direction = "row";
    return;
  }
  if (atom === "flex-col") {
    state.layout.display = "flex";
    state.layout.direction = "col";
    return;
  }
  if (atom === "flex-row") {
    state.layout.display = "flex";
    state.layout.direction = "row";
    return;
  }
  if (atom === "inline-flex") {
    state.layout.display = "flex";
    if (!state.layout.direction) state.layout.direction = "row";
    return;
  }
  if (atom === "grid" || atom === "inline-grid") {
    state.layout.display = "grid";
    return;
  }
  if (atom === "block") {
    state.layout.display = "block";
    return;
  }
  if (atom === "contents") {
    state.layout.display = "contents";
    return;
  }
  if (atom === "hidden") {
    state.layout.display = "none";
    return;
  }
  if (atom === "flex-wrap") {
    state.layout.wrap = true;
    return;
  }
  if (atom === "flex-nowrap") {
    state.layout.wrap = false;
    return;
  }
  if (atom === "flex-none") {
    state.layout.grow = false;
    state.layout.shrink = false;
    return;
  }

  /* ----- grow / shrink ----- */
  if (atom === "grow" || atom === "grow-1" || atom === "flex-1" || atom === "flex-grow") {
    state.layout.grow = true;
    return;
  }
  if (atom === "grow-0" || atom === "flex-grow-0") {
    state.layout.grow = false;
    return;
  }
  if (atom === "shrink" || atom === "flex-shrink") {
    state.layout.shrink = true;
    return;
  }
  if (atom === "shrink-0" || atom === "flex-shrink-0") {
    state.layout.shrink = false;
    return;
  }

  /* ----- alignment ----- */
  if (atom.startsWith("items-")) {
    state.layout.crossAxisAlign = atom.slice("items-".length);
    return;
  }
  if (atom.startsWith("justify-")) {
    state.layout.mainAxisAlign = atom.slice("justify-".length);
    return;
  }
  if (atom.startsWith("content-")) {
    // content-stretch / content-center etc. — describes cross-axis content alignment.
    // Treat content-stretch as a flex hint (Figma emits it on auto-layout frames).
    const v = atom.slice("content-".length);
    state.style["alignContent"] = v;
    return;
  }
  if (atom === "place-items-start" || atom.startsWith("place-items-")) {
    state.style["placeItems"] = atom.slice("place-items-".length);
    return;
  }
  if (atom.startsWith("self-")) {
    state.style["alignSelf"] = atom.slice("self-".length);
    return;
  }

  /* ----- gap ----- */
  if (atom.startsWith("gap-")) {
    const bv = bracketValue(atom);
    const n = bv !== undefined ? pxNumber(bv) : fixedZero(atom.slice("gap-".length));
    if (n !== undefined) state.layout.gap = n;
    else state.unknownClasses.push(atom);
    return;
  }

  /* ----- geometry: width / height / size ----- */
  if (handleGeometry(state, atom)) return;

  /* ----- position offsets: left/top/right/bottom ----- */
  if (handleOffset(state, atom)) return;

  /* ----- padding ----- */
  if (handlePadding(state, atom)) return;

  /* ----- border radius ----- */
  if (atom.startsWith("rounded")) {
    const bv = bracketValue(atom);
    if (bv !== undefined) {
      const n = pxNumber(bv);
      if (n !== undefined) {
        state.style["borderRadius"] = `${n}px`;
        return;
      }
      state.style["borderRadius"] = bv;
      return;
    }
    // bare "rounded" or "rounded-full" — keep as a hint
    state.style["borderRadius"] = atom === "rounded-full" ? "9999px" : "default";
    return;
  }

  /* ----- colors / backgrounds / borders / text color ----- */
  if (handleColor(state, atom)) return;

  /* ----- typography ----- */
  if (handleTypography(state, atom)) return;

  /* ----- shadows ----- */
  if (atom.startsWith("shadow") || atom.startsWith("drop-shadow")) {
    const bv = bracketValue(atom);
    const prop = atom.startsWith("drop-shadow") ? "filter" : "boxShadow";
    if (bv !== undefined) {
      const value = bv.replace(/_/g, " ");
      state.style[prop] = prop === "filter" ? `drop-shadow(${value})` : value;
    } else {
      state.style[prop] = "default";
    }
    return;
  }

  /* ----- overflow ----- */
  if (atom.startsWith("overflow-")) {
    state.style["overflow"] = atom.slice("overflow-".length);
    return;
  }
  if (atom === "overflow-clip") {
    state.style["overflow"] = "clip";
    return;
  }

  /* ----- object-fit (image scaling — visual, so parse + dedupe rather than keep raw) ----- */
  if (atom.startsWith("object-")) {
    const v = atom.slice("object-".length);
    if (v === "cover" || v === "contain" || v === "fill" || v === "none" || v === "scale-down") {
      state.style["objectFit"] = v;
    }
    // object-{position} (object-top, object-center, ...) carries negligible codegen signal: drop.
    return;
  }

  /* ----- opacity ----- */
  if (atom.startsWith("opacity-")) {
    const bv = bracketValue(atom);
    const rest = atom.slice("opacity-".length);
    const n = bv !== undefined ? pxNumber(bv) : Number.parseInt(rest, 10);
    if (n !== undefined && Number.isFinite(n)) {
      state.style["opacity"] = bv !== undefined ? `${n}` : `${n / 100}`;
    }
    return;
  }

  /* anything else: keep verbatim as a hint */
  state.unknownClasses.push(atom);
}

function handleGeometry(state: MutableState, atom: string): boolean {
  // size-[40px] / size-full -> both w and h
  if (atom.startsWith("size-")) {
    const bv = bracketValue(atom);
    if (bv !== undefined) {
      const n = pxNumber(bv);
      if (n !== undefined) {
        state.geometry.w = n;
        state.geometry.h = n;
        return true;
      }
    }
    // size-full etc.
    state.style["size"] = atom.slice("size-".length);
    return true;
  }

  if (atom.startsWith("w-")) {
    const bv = bracketValue(atom);
    const rest = atom.slice("w-".length);
    if (bv !== undefined) {
      const n = pxNumber(bv);
      if (n !== undefined) {
        state.geometry.w = n;
        return true;
      }
      // percentage or calc — keep as style
      state.style["width"] = bv;
      return true;
    }
    const z = fixedZero(rest);
    if (z !== undefined) {
      state.geometry.w = z;
      return true;
    }
    if (rest === "full") {
      state.style["width"] = "100%";
      return true;
    }
    state.unknownClasses.push(atom);
    return true;
  }

  if (atom.startsWith("h-")) {
    const bv = bracketValue(atom);
    const rest = atom.slice("h-".length);
    if (bv !== undefined) {
      const n = pxNumber(bv);
      if (n !== undefined) {
        state.geometry.h = n;
        return true;
      }
      state.style["height"] = bv;
      return true;
    }
    const z = fixedZero(rest);
    if (z !== undefined) {
      state.geometry.h = z;
      return true;
    }
    if (rest === "full") {
      state.style["height"] = "100%";
      return true;
    }
    state.unknownClasses.push(atom);
    return true;
  }

  return false;
}

function handleOffset(state: MutableState, atom: string): boolean {
  const map: Record<string, "x" | "y"> = {
    "left-": "x",
    "top-": "y",
  };
  for (const prefix of Object.keys(map)) {
    if (atom.startsWith(prefix)) {
      const axis = map[prefix]!;
      const bv = bracketValue(atom);
      const rest = atom.slice(prefix.length);
      if (bv !== undefined) {
        const n = pxNumber(bv);
        if (n !== undefined) {
          state.geometry[axis] = n;
          return true;
        }
        // calc()/% offsets — keep as a style hint, not a hard coordinate
        state.style[prefix === "left-" ? "left" : "top"] = bv;
        return true;
      }
      const z = fixedZero(rest);
      if (z !== undefined) {
        state.geometry[axis] = z;
        return true;
      }
      // left-1/2 etc.
      state.style[prefix === "left-" ? "left" : "top"] = rest;
      return true;
    }
  }
  // right-/bottom- are recorded only as style hints (no clean x/y mapping)
  if (atom.startsWith("right-") || atom.startsWith("bottom-")) {
    const bv = bracketValue(atom);
    const prop = atom.startsWith("right-") ? "right" : "bottom";
    const rest = atom.slice(prop.length + 1);
    state.style[prop] = bv ?? rest;
    return true;
  }
  // inset-[...] hints
  if (atom.startsWith("inset-")) {
    const bv = bracketValue(atom);
    state.style["inset"] = bv ?? atom.slice("inset-".length);
    return true;
  }
  return false;
}

function handlePadding(state: MutableState, atom: string): boolean {
  const apply = (which: "all" | "x" | "y" | "t" | "r" | "b" | "l", n: number): void => {
    switch (which) {
      case "all":
        state.padTop = n;
        state.padRight = n;
        state.padBottom = n;
        state.padLeft = n;
        break;
      case "x":
        state.padLeft = n;
        state.padRight = n;
        break;
      case "y":
        state.padTop = n;
        state.padBottom = n;
        break;
      case "t":
        state.padTop = n;
        break;
      case "r":
        state.padRight = n;
        break;
      case "b":
        state.padBottom = n;
        break;
      case "l":
        state.padLeft = n;
        break;
    }
  };

  const prefixes: Array<[string, "all" | "x" | "y" | "t" | "r" | "b" | "l"]> = [
    ["px-", "x"],
    ["py-", "y"],
    ["pt-", "t"],
    ["pr-", "r"],
    ["pb-", "b"],
    ["pl-", "l"],
    ["p-", "all"],
  ];

  for (const [prefix, which] of prefixes) {
    if (atom.startsWith(prefix)) {
      const bv = bracketValue(atom);
      const rest = atom.slice(prefix.length);
      const n = bv !== undefined ? pxNumber(bv) : fixedZero(rest);
      if (n !== undefined) {
        apply(which, n);
        return true;
      }
      // unknown padding form — still consume it so it isn't misclassified
      state.unknownClasses.push(atom);
      return true;
    }
  }
  return false;
}

function handleColor(state: MutableState, atom: string): boolean {
  // background
  if (atom.startsWith("bg-")) {
    const bv = bracketValue(atom);
    if (bv !== undefined) {
      recordColor(state, "background", bv);
      return true;
    }
    const rest = atom.slice("bg-".length);
    // named colors like bg-white / bg-black
    state.style["background"] = namedColor(rest) ?? rest;
    return true;
  }

  // text color
  if (atom.startsWith("text-[color:")) {
    const bv = bracketValue(atom);
    if (bv !== undefined) {
      recordColor(state, "color", bv);
      return true;
    }
  }
  if (atom.startsWith("text-[#") || atom.startsWith("text-[rgb") || atom.startsWith("text-[rgba")) {
    const bv = bracketValue(atom);
    if (bv !== undefined) {
      recordColor(state, "color", bv);
      return true;
    }
  }
  if (atom === "text-black" || atom === "text-white") {
    state.style["color"] = atom === "text-black" ? "#000000" : "#ffffff";
    return true;
  }

  // border color: border-[#xxxxxx] (NOT border-[1.4px] which is a width)
  if (atom.startsWith("border-[")) {
    const bv = bracketValue(atom);
    if (bv !== undefined) {
      if (/^#|^rgb|^rgba|^var\(|^color:/i.test(bv.trim())) {
        recordColor(state, "borderColor", bv);
        return true;
      }
      // border-[1.4px] -> border width
      const n = pxNumber(bv);
      if (n !== undefined) {
        state.style["borderWidth"] = `${n}px`;
        return true;
      }
      state.style["border"] = bv;
      return true;
    }
  }
  // directional border widths: border-b-[0.5px]
  if (/^border-[trbl]-\[/.test(atom)) {
    const bv = bracketValue(atom);
    const side = atom.charAt("border-".length);
    const sideMap: Record<string, string> = { t: "Top", r: "Right", b: "Bottom", l: "Left" };
    if (bv !== undefined) {
      const n = pxNumber(bv);
      const prop = `border${sideMap[side] ?? ""}Width`;
      state.style[prop] = n !== undefined ? `${n}px` : bv;
      return true;
    }
  }
  // numeric border width like border-4
  if (/^border-\d/.test(atom)) {
    const n = Number.parseInt(atom.slice("border-".length), 10);
    if (Number.isFinite(n)) {
      state.style["borderWidth"] = `${n}px`;
      return true;
    }
  }
  if (atom === "border" || atom === "border-solid" || atom === "border-dashed") {
    if (atom !== "border") state.style["borderStyle"] = atom.slice("border-".length);
    else state.style["borderWidth"] = "1px";
    return true;
  }

  // fill (svg) colors
  if (atom.startsWith("fill-[")) {
    const bv = bracketValue(atom);
    if (bv !== undefined) {
      recordColor(state, "fill", bv);
      return true;
    }
  }

  return false;
}

function handleTypography(state: MutableState, atom: string): boolean {
  // font family: font-['Inter:Medium']
  if (atom.startsWith("font-[")) {
    const bv = bracketValue(atom);
    if (bv !== undefined) {
      state.style["fontFamily"] = bv.replace(/^'|'$/g, "").replace(/_/g, " ");
      return true;
    }
  }
  // font weight keywords
  const weights: Record<string, string> = {
    "font-thin": "100",
    "font-extralight": "200",
    "font-light": "300",
    "font-normal": "400",
    "font-medium": "500",
    "font-semibold": "600",
    "font-bold": "700",
    "font-extrabold": "800",
    "font-black": "900",
  };
  if (atom in weights) {
    state.style["fontWeight"] = weights[atom]!;
    return true;
  }

  // font-size: text-[16px]
  if (atom.startsWith("text-[")) {
    const bv = bracketValue(atom);
    if (bv !== undefined) {
      const n = pxNumber(bv);
      if (n !== undefined) {
        state.style["fontSize"] = `${n}px`;
        return true;
      }
    }
  }
  // text alignment
  if (atom === "text-center" || atom === "text-left" || atom === "text-right" || atom === "text-justify") {
    state.style["textAlign"] = atom.slice("text-".length);
    return true;
  }

  // line height: leading-[1.25] / leading-[22.5px] / leading-[0] / leading-[normal]
  if (atom.startsWith("leading-")) {
    const bv = bracketValue(atom);
    if (bv !== undefined) {
      state.style["lineHeight"] = bv;
      return true;
    }
    state.style["lineHeight"] = atom.slice("leading-".length);
    return true;
  }

  // letter spacing: tracking-[-0.2px]
  if (atom.startsWith("tracking-")) {
    const bv = bracketValue(atom);
    state.style["letterSpacing"] = bv ?? atom.slice("tracking-".length);
    return true;
  }

  // italic (not-italic is the default and is dropped upstream in isDroppable)
  if (atom === "italic") {
    state.style["fontStyle"] = "italic";
    return true;
  }

  // whitespace
  if (atom.startsWith("whitespace-")) {
    state.style["whiteSpace"] = atom.slice("whitespace-".length);
    return true;
  }

  return false;
}

function namedColor(name: string): string | undefined {
  const map: Record<string, string> = {
    white: "#ffffff",
    black: "#000000",
    transparent: "transparent",
    current: "currentColor",
  };
  return map[name];
}

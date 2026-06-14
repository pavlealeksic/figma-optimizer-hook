/**
 * The transform core: Figma get_design_context code -> compact, precision-annotated text.
 *
 * Shared by the PostToolUse hook (runtime) and the benchmark. Pure + synchronous: parse the
 * React+Tailwind reference code into a normalized design, annotate hallucination-risk flags,
 * and serialize it in the chosen format. Includes the "never worse" guard so a trivial node
 * is never made larger.
 */

import { parseDesignContext } from "./parser/index.js";
import { precisionLint } from "./precision/linter.js";
import { getSerializer } from "./serializers/index.js";
import type { OutputFormat, SimplifiedDesign } from "./model/types.js";

export function approxTokens(s: string): number {
  return Math.ceil(s.length / 3.7);
}

export interface CompressResult {
  /** true only when a strictly smaller compressed form was produced */
  ok: boolean;
  /** the compressed text when ok, otherwise the original code (passthrough) */
  text: string;
  /** the parsed + linted design, when parsing succeeded */
  design?: SimplifiedDesign;
  originalTokens: number;
  compressedTokens: number;
  reason?: string;
}

export interface CompressOptions {
  format?: OutputFormat;
  variableDefs?: Record<string, string>;
  metadataXml?: string;
}

export function compressDesignContext(code: string, opts: CompressOptions = {}): CompressResult {
  const format = opts.format ?? "C";
  const originalTokens = approxTokens(code);

  const parsed = parseDesignContext({
    code,
    variableDefs: opts.variableDefs,
    metadataXml: opts.metadataXml,
    source: "remote",
  });
  if (!parsed.ok) {
    return { ok: false, text: code, originalTokens, compressedTokens: originalTokens, reason: parsed.reason };
  }

  const design = precisionLint(parsed.design);
  const text = getSerializer(format).serialize(design);
  const compressedTokens = approxTokens(text);

  // Never make it worse: trivial nodes whose scaffolding exceeds the raw code pass through.
  if (compressedTokens >= originalTokens) {
    return { ok: false, text: code, design, originalTokens, compressedTokens, reason: "not smaller than original" };
  }

  return { ok: true, text, design, originalTokens, compressedTokens };
}

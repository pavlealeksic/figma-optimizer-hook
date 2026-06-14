/**
 * M4 serializer tests — driven by the REAL captured Figma fixtures.
 *
 * Parses benchmark/fixtures/large/design_context.txt with the real parser, runs every
 * serializer, and asserts:
 *   (a) each serialization succeeds and is non-empty;
 *   (b) Format B round-trips via JSON.parse and contains a styles table with FEWER entries
 *       than the total node count (dedup actually happened);
 *   (c) every distinct text string and color token from the parsed design appears in each
 *       format's output (no fact loss);
 *   (d) Format A and Format B are both SMALLER (in chars) than the raw design_context.txt.
 *
 * Char counts are printed so the savings are visible in the test output.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { SimNode, SimplifiedDesign } from "../model/types.js";
import { parseDesignContext } from "../parser/index.js";
import { dedupeStyles } from "./dedup.js";
import { formatA } from "./formatA.js";
import { formatB } from "./formatB.js";
import { formatC } from "./formatC.js";
import { getSerializer, serializers } from "./index.js";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(here, "..", "..", "tests", "fixtures");

function loadFixture(size: "small" | "medium" | "large"): {
  code: string;
  variableDefs: Record<string, string>;
  metadataXml?: string;
} {
  const dir = join(FIXTURES, size);
  const code = readFileSync(join(dir, "design_context.txt"), "utf8");
  const variableDefs = JSON.parse(
    readFileSync(join(dir, "variable_defs.json"), "utf8"),
  ) as Record<string, string>;
  let metadataXml: string | undefined;
  try {
    metadataXml = readFileSync(join(dir, "metadata.json"), "utf8");
  } catch {
    metadataXml = undefined;
  }
  return { code, variableDefs, metadataXml };
}

function parseLarge(): { design: SimplifiedDesign; rawLen: number } {
  const { code, variableDefs, metadataXml } = loadFixture("large");
  const result = parseDesignContext({
    code,
    variableDefs,
    metadataXml,
    source: "remote",
    fileKey: "FILEKEY",
    nodeId: "2930:2572",
  });
  expect(result.ok).toBe(true);
  return { design: result.design, rawLen: code.length };
}

/* ----------------------------------------------------------------------------
 * Fact collection helpers (used to assert no loss).
 * ------------------------------------------------------------------------- */

function collectTexts(node: SimNode, out: Set<string>): void {
  if (node.text) out.add(node.text);
  for (const child of node.children ?? []) collectTexts(child, out);
}

function collectColorTokens(design: SimplifiedDesign): Set<string> {
  const out = new Set<string>();
  const walk = (node: SimNode): void => {
    for (const tok of node.tokens ?? []) {
      // semantic name is the lossless reference; value is the resolved color.
      if (tok.name) out.add(tok.name);
      else if (tok.value) out.add(tok.value);
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(design.root);
  for (const comp of Object.values(design.components)) walk(comp.node);
  return out;
}

function allTexts(design: SimplifiedDesign): Set<string> {
  const out = new Set<string>();
  collectTexts(design.root, out);
  for (const comp of Object.values(design.components)) collectTexts(comp.node, out);
  return out;
}

function countNodes(design: SimplifiedDesign): number {
  let count = 0;
  const walk = (node: SimNode): void => {
    count++;
    for (const child of node.children ?? []) walk(child);
  };
  walk(design.root);
  for (const comp of Object.values(design.components)) walk(comp.node);
  return count;
}

/* ----------------------------------------------------------------------------
 * dedup unit behaviour.
 * ------------------------------------------------------------------------- */

describe("dedupeStyles", () => {
  it("hoists repeated inline style bags into a deterministic styles table", () => {
    const { design } = parseLarge();
    expect(Object.keys(design.styles).length).toBe(0); // parser leaves styles empty

    const deduped = dedupeStyles(design);
    const styleIds = Object.keys(deduped.styles);
    expect(styleIds.length).toBeGreaterThan(0);

    // ids are sequential s1..sN
    for (const id of styleIds) expect(id).toMatch(/^s\d+$/);

    // every styled node now references the table and has no inlineStyle left for deduped bags
    let refCount = 0;
    const walk = (node: SimNode): void => {
      if (node.styleRef) {
        refCount++;
        expect(deduped.styles[node.styleRef]).toBeDefined();
        expect(node.inlineStyle).toBeUndefined();
      }
      for (const child of node.children ?? []) walk(child);
    };
    walk(deduped.root);
    for (const comp of Object.values(deduped.components)) walk(comp.node);

    // each hoisted style must be referenced by at least 2 nodes (that's the dedup criterion)
    expect(refCount).toBeGreaterThanOrEqual(styleIds.length * 2);
  });

  it("is deterministic and pure (input untouched)", () => {
    const { design } = parseLarge();
    const before = JSON.stringify(design);
    const a = dedupeStyles(design);
    const b = dedupeStyles(design);
    expect(JSON.stringify(design)).toBe(before); // input not mutated
    expect(JSON.stringify(a)).toBe(JSON.stringify(b)); // deterministic
  });
});

/* ----------------------------------------------------------------------------
 * Per-format checks.
 * ------------------------------------------------------------------------- */

describe("serializers (large fixture)", () => {
  it("every format succeeds and is non-empty", () => {
    const { design } = parseLarge();
    for (const fmt of [formatA, formatB, formatC]) {
      const out = fmt.serialize(design);
      expect(typeof out).toBe("string");
      expect(out.length).toBeGreaterThan(0);
    }
  });

  it("Format B round-trips and dedup produced fewer styles than nodes", () => {
    const { design } = parseLarge();
    const out = formatB.serialize(design);
    const parsed = JSON.parse(out) as {
      s?: Record<string, unknown>;
      tree: unknown;
      meta: unknown;
    };
    expect(parsed.tree).toBeDefined();
    expect(parsed.meta).toBeDefined();
    expect(parsed.s).toBeDefined();

    const styleCount = Object.keys(parsed.s ?? {}).length;
    const nodeCount = countNodes(design);
    expect(styleCount).toBeGreaterThan(0);
    expect(styleCount).toBeLessThan(nodeCount);
  });

  it("no fact loss: every text + color token appears in each format", () => {
    const { design } = parseLarge();
    const texts = allTexts(design);
    const colors = collectColorTokens(design);
    expect(texts.size).toBeGreaterThan(0);

    for (const fmt of [formatA, formatB, formatC]) {
      const out = fmt.serialize(design);
      for (const text of texts) {
        expect(out, `format ${fmt.format} missing text: ${text}`).toContain(text);
      }
      for (const color of colors) {
        expect(out, `format ${fmt.format} missing color token: ${color}`).toContain(color);
      }
    }
  });

  it("Format A and B are both smaller than the raw design_context", () => {
    const { design, rawLen } = parseLarge();
    const aLen = formatA.serialize(design).length;
    const bLen = formatB.serialize(design).length;
    const cLen = formatC.serialize(design).length;

    // visible savings report
    const pct = (n: number) => `${(((rawLen - n) / rawLen) * 100).toFixed(1)}%`;
    // eslint-disable-next-line no-console
    console.log(
      `\n[serializer sizes] raw=${rawLen}` +
        `  A=${aLen} (${pct(aLen)} smaller)` +
        `  B=${bLen} (${pct(bLen)} smaller)` +
        `  C=${cLen} (${pct(cLen)} smaller)`,
    );

    expect(aLen).toBeLessThan(rawLen);
    expect(bLen).toBeLessThan(rawLen);
  });
});

/* ----------------------------------------------------------------------------
 * Format C extras + registry.
 * ------------------------------------------------------------------------- */

describe("Format C extras", () => {
  it("includes an explicit @tokens table and a screenshot pointer when set", () => {
    const { design } = parseLarge();
    design.meta.screenshotResourceUri = "figma-resource://screenshot/2930:2572";
    const out = formatC.serialize(design);
    expect(out).toContain("@tokens");
    expect(out).toContain("@screenshot figma-resource://screenshot/2930:2572");
    // every semantic token name from variable_defs that the design references shows up
    for (const name of collectColorTokens(design)) {
      expect(out).toContain(name);
    }
  });

  it("omits the screenshot line when no uri is set", () => {
    const { design } = parseLarge();
    const out = formatC.serialize(design);
    expect(out).not.toContain("@screenshot");
  });
});

describe("getSerializer registry", () => {
  it("maps each OutputFormat to the matching serializer", () => {
    expect(getSerializer("A")).toBe(formatA);
    expect(getSerializer("B")).toBe(formatB);
    expect(getSerializer("C")).toBe(formatC);
    expect(getSerializer("passthrough").format).toBe("passthrough");
    expect(serializers.passthrough.format).toBe("passthrough");
  });

  it("passthrough serializer emits parseable full JSON of the design", () => {
    const { design } = parseLarge();
    const out = getSerializer("passthrough").serialize(design);
    const parsed = JSON.parse(out) as SimplifiedDesign;
    expect(parsed.root).toBeDefined();
    expect(parsed.meta).toBeDefined();
  });
});

/* ----------------------------------------------------------------------------
 * Small fixture — component dedup + helper component table.
 * ------------------------------------------------------------------------- */

describe("small fixture", () => {
  it("renders helper components and instance text losslessly", () => {
    const { code, variableDefs } = loadFixture("small");
    const result = parseDesignContext({
      code,
      variableDefs,
      source: "remote",
    });
    expect(result.ok).toBe(true);
    const design = result.design;

    const a = formatA.serialize(design);
    const b = formatB.serialize(design);
    const c = formatC.serialize(design);

    for (const out of [a, b, c]) {
      expect(out).toContain("Natasha rescheduled a session with you");
      // the helper component name should be referenced
      expect(out).toContain("DropdownArrow");
    }

    // Format B exposes the component table under "c"
    const parsedB = JSON.parse(b) as { c?: Record<string, unknown> };
    expect(parsedB.c).toBeDefined();
    expect(Object.keys(parsedB.c ?? {})).toContain("DropdownArrow");
  });
});

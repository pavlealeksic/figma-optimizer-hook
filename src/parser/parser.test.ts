import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { parseDesignContext } from "./index.js";
import { parseClassName, splitClasses, parseColorValue } from "./tailwind.js";
import type { SimNode } from "../model/types.js";

const FIXTURES = join(process.cwd(), "tests", "fixtures");

function readFixture(size: "small" | "medium" | "large", file: string): string {
  return readFileSync(join(FIXTURES, size, file), "utf8");
}

function readJson(size: "small" | "medium" | "large", file: string): Record<string, string> {
  return JSON.parse(readFixture(size, file)) as Record<string, string>;
}

/** Depth-first walk over the SimNode tree. */
function* walk(node: SimNode): Generator<SimNode> {
  yield node;
  for (const child of node.children ?? []) {
    yield* walk(child);
  }
}

function collect(root: SimNode): SimNode[] {
  return [...walk(root)];
}

/* ----------------------------------------------------------------------------
 * tailwind.ts unit tests
 * ------------------------------------------------------------------------- */

describe("tailwind className interpreter", () => {
  it("splits classes while respecting brackets and parens", () => {
    const parts = splitClasses(
      "absolute bg-[rgba(255,162,0,0.2)] h-[60px] drop-shadow-[0px_4px_2px_rgba(0,0,0,0.25)]",
    );
    expect(parts).toEqual([
      "absolute",
      "bg-[rgba(255,162,0,0.2)]",
      "h-[60px]",
      "drop-shadow-[0px_4px_2px_rgba(0,0,0,0.25)]",
    ]);
  });

  it("parses geometry and position", () => {
    const r = parseClassName("absolute bg-white h-[60px] left-0 top-0 w-[753px]");
    expect(r.geometry).toEqual({ x: 0, y: 0, w: 753, h: 60 });
    expect(r.layout.position).toBe("absolute");
    expect(r.style.background).toBe("#ffffff");
  });

  it("parses size shorthand", () => {
    const r = parseClassName("overflow-clip relative rounded-[60px] shrink-0 size-[40px]");
    expect(r.geometry.w).toBe(40);
    expect(r.geometry.h).toBe(40);
    expect(r.layout.position).toBe("relative");
    expect(r.style.borderRadius).toBe("60px");
  });

  it("parses flex layout, gap and alignment", () => {
    const r = parseClassName("content-stretch flex gap-[16px] items-start");
    expect(r.layout.display).toBe("flex");
    expect(r.layout.direction).toBe("row");
    expect(r.layout.gap).toBe(16);
    expect(r.layout.crossAxisAlign).toBe("start");
  });

  it("parses flex-col and justify", () => {
    const r = parseClassName("content-stretch flex flex-col items-start justify-end");
    expect(r.layout.display).toBe("flex");
    expect(r.layout.direction).toBe("col");
    expect(r.layout.mainAxisAlign).toBe("end");
    expect(r.layout.crossAxisAlign).toBe("start");
  });

  it("parses padding shorthands into [top,right,bottom,left]", () => {
    const r = parseClassName("px-[16px] py-[8px]");
    expect(r.layout.padding).toEqual([8, 16, 8, 16]);
  });

  it("parses arbitrary background color", () => {
    const r = parseClassName("bg-[rgba(255,162,0,0.2)]");
    expect(r.style.background).toBe("rgba(255,162,0,0.2)");
    expect(r.tokens[0]).toMatchObject({ property: "background", value: "rgba(255,162,0,0.2)" });
  });

  it("parses a color var with fallback", () => {
    const cv = parseColorValue("color:var(--color-3,#162a3d)");
    expect(cv.varName).toBe("color-3");
    expect(cv.value).toBe("#162a3d");
  });

  it("collects unknown classes without throwing", () => {
    const r = parseClassName("totally-made-up-class another-weird-one w-[100px]");
    expect(r.geometry.w).toBe(100);
    expect(r.unknownClasses).toContain("totally-made-up-class");
    expect(r.unknownClasses).toContain("another-weird-one");
  });
});

/* ----------------------------------------------------------------------------
 * SMALL fixture
 * ------------------------------------------------------------------------- */

describe("parseDesignContext — small fixture", () => {
  const code = readFixture("small", "design_context.txt");
  const variableDefs = readJson("small", "variable_defs.json");
  const metadataXml = readFixture("small", "metadata.json");

  const result = parseDesignContext({
    code,
    variableDefs,
    metadataXml,
    source: "remote",
    fileKey: "abc",
    nodeId: "2931:3466",
  });

  it("parses successfully", () => {
    expect(result.ok).toBe(true);
    expect(result.reason).toBeUndefined();
  });

  it("captures the notification text", () => {
    const nodes = collect(result.design.root);
    const texts = nodes.map((n) => n.text).filter(Boolean);
    expect(texts).toContain("Natasha rescheduled a session with you");
  });

  it("captures the DropdownArrow helper as a component (not re-expanded)", () => {
    expect(result.design.components.DropdownArrow).toBeDefined();
    const nodes = collect(result.design.root);
    const refs = nodes.filter((n) => n.componentRef === "DropdownArrow");
    expect(refs.length).toBe(1);
    // it must NOT be re-expanded: the component's inner img const should not appear as a
    // tree node assetRef under the root (the instance is opaque).
    expect(refs[0]!.kind).toBe("instance");
  });

  it("captures the asset const used inside the component", () => {
    expect(result.design.assets.imgDropdownArrow).toContain("/api/mcp/asset/");
  });

  it("merges variable_defs into tokens", () => {
    expect(result.design.tokens["Color 3"]).toBe("#162a3d");
  });

  it("parses geometry from arbitrary tailwind values", () => {
    const nodes = collect(result.design.root);
    const wide = nodes.find((n) => n.geometry?.w === 753);
    expect(wide).toBeDefined();
    expect(wide!.geometry!.h).toBe(60);
  });

  it("records completeness metadata from metadata XML", () => {
    expect(result.design.meta.nodesTotal).toBeGreaterThan(0);
    expect(result.design.meta.nodesReturned).toBeGreaterThan(0);
    expect(result.design.meta.source).toBe("remote");
    expect(result.design.meta.fileKey).toBe("abc");
  });

  it("resolves a token name when variable_defs has a matching display name", () => {
    // Build a synthetic input where a node uses var(--color-3,#162a3d).
    const synthetic = `
      export default function T() {
        return (
          <p className="text-[color:var(--color-3,#162a3d)]" data-node-id="1:1">hi</p>
        );
      }
    `;
    const r = parseDesignContext({
      code: synthetic,
      variableDefs: { "Color 3": "#162a3d" },
      source: "remote",
    });
    expect(r.ok).toBe(true);
    const nodes = collect(r.design.root);
    const tokened = nodes.flatMap((n) => n.tokens ?? []);
    const colorTok = tokened.find((t) => t.property === "color");
    expect(colorTok).toBeDefined();
    expect(colorTok!.name).toBe("Color 3");
    expect(colorTok!.value).toBe("#162a3d");
    expect(colorTok!.fallbackUsed).toBeFalsy();
  });

  it("marks fallbackUsed when var() has no matching token", () => {
    const synthetic = `
      export default function T() {
        return (
          <p className="text-[color:var(--nonexistent,#abcdef)]" data-node-id="1:1">hi</p>
        );
      }
    `;
    const r = parseDesignContext({ code: synthetic, variableDefs: {}, source: "remote" });
    const tokened = collect(r.design.root).flatMap((n) => n.tokens ?? []);
    const colorTok = tokened.find((t) => t.property === "color");
    expect(colorTok).toBeDefined();
    expect(colorTok!.fallbackUsed).toBe(true);
    expect(colorTok!.name).toBeUndefined();
    expect(colorTok!.value).toBe("#abcdef");
  });
});

/* ----------------------------------------------------------------------------
 * MEDIUM fixture
 * ------------------------------------------------------------------------- */

describe("parseDesignContext — medium fixture", () => {
  it("parses a single text node", () => {
    const code = readFixture("medium", "design_context.txt");
    const variableDefs = readJson("medium", "variable_defs.json");
    const r = parseDesignContext({ code, variableDefs, source: "remote" });
    expect(r.ok).toBe(true);
    expect(r.design.root.kind).toBe("text");
    expect(r.design.root.text).toBe("Natasha rescheduled a session with you");
    expect(r.design.root.id).toBe("2930:3338");
  });
});

/* ----------------------------------------------------------------------------
 * LARGE fixture
 * ------------------------------------------------------------------------- */

describe("parseDesignContext — large fixture", () => {
  const code = readFixture("large", "design_context.txt");
  const variableDefs = readJson("large", "variable_defs.json");
  const metadataXml = readFixture("large", "metadata.json");

  const result = parseDesignContext({
    code,
    variableDefs,
    metadataXml,
    source: "remote",
    fileKey: "largeKey",
    nodeId: "2930:2572",
  });

  const nodes = result.ok ? collect(result.design.root) : [];

  it("parses successfully", () => {
    expect(result.ok).toBe(true);
    expect(result.reason).toBeUndefined();
  });

  it("derives the root name 'international user mobile'", () => {
    expect(result.design.rootName).toBe("international user mobile");
    expect(result.design.root.name).toBe("international user mobile");
    expect(result.design.root.id).toBe("2930:2572");
  });

  it("produces a reasonable node count (>30)", () => {
    expect(nodes.length).toBeGreaterThan(30);
    expect(result.design.meta.nodesReturned).toBe(nodes.length);
  });

  it("captures DropdownArrow as a component and references it without re-expanding", () => {
    expect(result.design.components.DropdownArrow).toBeDefined();
    const refs = nodes.filter((n) => n.componentRef === "DropdownArrow");
    expect(refs.length).toBeGreaterThanOrEqual(1);
    refs.forEach((r) => expect(r.kind).toBe("instance"));
  });

  it("collects all 10 asset consts", () => {
    const assetKeys = Object.keys(result.design.assets);
    expect(assetKeys.length).toBe(10);
    expect(result.design.assets.imgFrame10).toContain("/api/mcp/asset/");
    expect(result.design.assets.imgLine2).toContain("/api/mcp/asset/");
  });

  it("has at least one node with an assetRef pointing at a collected asset", () => {
    const withAsset = nodes.filter((n) => n.assetRef);
    expect(withAsset.length).toBeGreaterThan(0);
    for (const n of withAsset) {
      expect(result.design.assets[n.assetRef!]).toBeDefined();
      expect(n.kind).toBe("image");
    }
  });

  it("detects instance node ids of the form I<...>;<...>", () => {
    const instances = nodes.filter((n) => n.instanceOf);
    expect(instances.length).toBeGreaterThan(0);
    expect(instances.some((n) => n.instanceOf === "I2930:2644;1:576")).toBe(true);
    instances.forEach((n) => expect(n.kind).toBe("instance"));
  });

  it("captures specific text strings from the fixture", () => {
    const texts = nodes.map((n) => n.text).filter(Boolean) as string[];
    expect(texts).toContain("Natasha B.");
    expect(texts).toContain("Client");
    expect(texts).toContain("International User - In X timezone");
    expect(texts).toContain("View Details");
    // multi-part template text inside a nested <p> structure
    expect(texts.some((t) => t.includes("4:23 PM"))).toBe(true);
    expect(texts.some((t) => t.includes("Lorem ipsum dolor"))).toBe(true);
  });

  it("parses known geometry to numbers", () => {
    expect(nodes.some((n) => n.geometry?.w === 390 && n.geometry?.h === 367)).toBe(true);
    expect(nodes.some((n) => n.geometry?.h === 104)).toBe(true);
  });

  it("resolves design tokens against variable_defs (Color 3, color-15, color-2)", () => {
    const allTokens = nodes.flatMap((n) => n.tokens ?? []);
    const color3 = allTokens.find((t) => t.name === "Color 3");
    expect(color3).toBeDefined();
    expect(color3!.value).toBe("#162a3d");

    const color15 = allTokens.find((t) => t.name === "Color 15");
    expect(color15).toBeDefined();
    expect(color15!.value).toBe("rgba(100,176,215,0.6)");

    const color2 = allTokens.find((t) => t.name === "Color 2");
    expect(color2).toBeDefined();
    expect(color2!.value).toBe("#dbecf7");

    const greyText = allTokens.find((t) => t.name === "grey text");
    expect(greyText).toBeDefined();
    expect(greyText!.value).toBe("#818181");
  });

  it("populates inlineStyle and rawClassName for dedup by M4, leaving styles empty", () => {
    expect(result.design.styles).toEqual({});
    const styled = nodes.find((n) => n.rawClassName && n.inlineStyle);
    expect(styled).toBeDefined();
  });

  it("computes completeness metadata against metadata XML", () => {
    expect(result.design.meta.nodesTotal).toBeGreaterThan(0);
    expect(typeof result.design.meta.truncated).toBe("boolean");
    expect(result.design.meta.source).toBe("remote");
    expect(result.design.meta.fileKey).toBe("largeKey");
    expect(result.design.meta.nodeId).toBe("2930:2572");
  });
});

/* ----------------------------------------------------------------------------
 * Robustness
 * ------------------------------------------------------------------------- */

describe("parseDesignContext — robustness", () => {
  it("never throws and returns ok:false on garbage input", () => {
    const r = parseDesignContext({ code: "this is not <<< valid jsx ;;;", source: "remote" });
    expect(r.ok).toBe(false);
    expect(r.reason).toBeTruthy();
    expect(r.design.root).toBeDefined();
  });

  it("returns ok:false when there is no default export component", () => {
    const r = parseDesignContext({
      code: "const x = 1; function helper() { return null; }",
      source: "remote",
    });
    expect(r.ok).toBe(false);
  });
});

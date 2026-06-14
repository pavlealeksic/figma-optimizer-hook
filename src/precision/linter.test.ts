import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { parseDesignContext } from "../parser/index.js";
import { precisionLint } from "./linter.js";
import type {
  HallucinationFlag,
  SimNode,
  SimplifiedDesign,
} from "../model/types.js";

const FIXTURES = join(process.cwd(), "tests", "fixtures");

function readFixture(size: "small" | "medium" | "large", file: string): string {
  return readFileSync(join(FIXTURES, size, file), "utf8");
}

function readJson(size: "small" | "medium" | "large", file: string): Record<string, string> {
  return JSON.parse(readFixture(size, file)) as Record<string, string>;
}

function* walk(node: SimNode): Generator<SimNode> {
  yield node;
  for (const child of node.children ?? []) {
    yield* walk(child);
  }
}

function collect(root: SimNode): SimNode[] {
  return [...walk(root)];
}

function parseLarge(): SimplifiedDesign {
  const code = readFixture("large", "design_context.txt");
  const variableDefs = readJson("large", "variable_defs.json");
  const metadataXml = readFixture("large", "metadata.json");
  const res = parseDesignContext({ code, variableDefs, metadataXml, source: "remote" });
  expect(res.ok).toBe(true);
  return res.design;
}

function hasFlag(flags: HallucinationFlag[] | undefined, flag: HallucinationFlag): boolean {
  return (flags ?? []).includes(flag);
}

/* ----------------------------------------------------------------------------
 * Core milestone assertions over the large fixture.
 * ------------------------------------------------------------------------- */

describe("precisionLint over the large fixture", () => {
  it("flags noAutoLayout, unresolvedInstances and defaultModeOnlyVariables at design level", () => {
    const design = parseLarge();
    const linted = precisionLint(design);

    expect(linted.flags).toContain("noAutoLayout");
    expect(linted.flags).toContain("unresolvedInstances");
    expect(linted.flags).toContain("defaultModeOnlyVariables");
  });

  it("also derives codeConnectUnavailable, untokenizedValues, genericLayerNames and screenshotOmitted", () => {
    const linted = precisionLint(parseLarge());

    // instances exist -> Code Connect cannot verify component identity
    expect(linted.flags).toContain("codeConnectUnavailable");
    // raw hex/rgba colors without a token name exist
    expect(linted.flags).toContain("untokenizedValues");
    // many anonymous / auto-generated layer names
    expect(linted.flags).toContain("genericLayerNames");
    // no screenshot resource was attached
    expect(linted.flags).toContain("screenshotOmitted");
  });

  it("does not flag treeTruncated when the returned tree is complete", () => {
    const design = parseLarge();
    expect(design.meta.truncated).toBe(false);
    const linted = precisionLint(design);
    expect(linted.flags).not.toContain("treeTruncated");
  });

  it("design.flags are deduped", () => {
    const linted = precisionLint(parseLarge());
    expect(new Set(linted.flags).size).toBe(linted.flags.length);
  });

  it("sets per-node flags on at least one node", () => {
    const linted = precisionLint(parseLarge());
    const flagged = collect(linted.root).filter((n) => (n.flags?.length ?? 0) > 0);
    expect(flagged.length).toBeGreaterThan(0);
  });

  it("sets unresolvedInstances on the two unresolved instance nodes", () => {
    const linted = precisionLint(parseLarge());
    const instances = collect(linted.root).filter(
      (n) => n.instanceOf && !n.componentRef,
    );
    expect(instances.length).toBe(2);
    for (const node of instances) {
      expect(hasFlag(node.flags, "unresolvedInstances")).toBe(true);
    }
  });

  it("sets untokenizedValues on nodes carrying raw color literals", () => {
    const linted = precisionLint(parseLarge());
    const nodes = collect(linted.root);

    // 2930:2644 has bg-[#edf3f6] (raw hex, no token) -> flagged
    const messageItem = nodes.find((n) => n.id === "2930:2644");
    expect(messageItem).toBeDefined();
    expect(hasFlag(messageItem!.flags, "untokenizedValues")).toBe(true);

    // 2930:2609 has text-[#272727] (raw hex color) -> flagged
    const tuesday = nodes.find((n) => n.id === "2930:2609");
    expect(tuesday).toBeDefined();
    expect(hasFlag(tuesday!.flags, "untokenizedValues")).toBe(true);

    // multiple nodes total carry the flag
    const untok = nodes.filter((n) => hasFlag(n.flags, "untokenizedValues"));
    expect(untok.length).toBeGreaterThan(1);
  });

  it("does NOT flag a node whose color resolves to a known token", () => {
    const linted = precisionLint(parseLarge());
    const nodes = collect(linted.root);

    // 2930:2601 uses text-[color:var(--green1,#409261)] which resolves to token "Green1".
    const client = nodes.find((n) => n.id === "2930:2601");
    expect(client).toBeDefined();
    // It must carry a resolved token (name set) and therefore not be flagged as untokenized.
    const resolved = (client!.tokens ?? []).some((t) => t.name === "Green1");
    expect(resolved).toBe(true);
    expect(hasFlag(client!.flags, "untokenizedValues")).toBe(false);
  });

  it("reports genericLayerNames at design level but NOT per-node (token-bloat avoidance)", () => {
    const linted = precisionLint(parseLarge());
    const nodes = collect(linted.root);
    const anonymous = nodes.filter((n) => n.name === undefined);
    expect(anonymous.length).toBeGreaterThan(0);
    // design-level flag fires (many generic/anonymous names)...
    expect(linted.flags).toContain("genericLayerNames");
    // ...but no node carries it per-node (it would mark the majority of wrapper nodes).
    for (const node of nodes) {
      expect(hasFlag(node.flags, "genericLayerNames")).toBe(false);
    }
  });
});

/* ----------------------------------------------------------------------------
 * Synthetic-design assertions for the rules the large fixture cannot exercise.
 * ------------------------------------------------------------------------- */

function emptyDesign(overrides: Partial<SimplifiedDesign> = {}): SimplifiedDesign {
  return {
    root: { kind: "frame", name: "App", children: [] },
    tokens: {},
    styles: {},
    assets: {},
    components: {},
    meta: { source: "remote", nodesReturned: 1, truncated: false },
    flags: [],
    ...overrides,
  };
}

describe("precisionLint rule coverage", () => {
  it("sets treeTruncated when meta.truncated is true", () => {
    const design = emptyDesign({
      meta: { source: "remote", nodesReturned: 1, nodesTotal: 99, truncated: true },
    });
    const linted = precisionLint(design);
    expect(linted.flags).toContain("treeTruncated");
  });

  it("does not set defaultModeOnlyVariables when there are no tokens", () => {
    const linted = precisionLint(emptyDesign());
    expect(linted.flags).not.toContain("defaultModeOnlyVariables");
  });

  it("sets defaultModeOnlyVariables when tokens are present", () => {
    const linted = precisionLint(emptyDesign({ tokens: { Black: "#000000" } }));
    expect(linted.flags).toContain("defaultModeOnlyVariables");
  });

  it("does not set screenshotOmitted when a screenshot resource is present", () => {
    const design = emptyDesign({
      meta: {
        source: "remote",
        nodesReturned: 1,
        truncated: false,
        screenshotResourceUri: "resource://shot/1",
      },
    });
    const linted = precisionLint(design);
    expect(linted.flags).not.toContain("screenshotOmitted");
  });

  it("flags var() fallback-only colors as untokenized", () => {
    const design = emptyDesign({
      root: {
        kind: "frame",
        name: "Box",
        tokens: [{ property: "background", value: "#abcdef", fallbackUsed: true }],
      },
    });
    const linted = precisionLint(design);
    expect(linted.flags).toContain("untokenizedValues");
    expect(hasFlag(linted.root.flags, "untokenizedValues")).toBe(true);
  });

  it("does not flag a token-backed color (name resolved) as untokenized", () => {
    const design = emptyDesign({
      tokens: { "Color 3": "#162a3d" },
      root: {
        kind: "frame",
        name: "Box",
        tokens: [{ property: "color", name: "Color 3", value: "#162a3d" }],
      },
    });
    const linted = precisionLint(design);
    expect(linted.flags).not.toContain("untokenizedValues");
    expect(hasFlag(linted.root.flags, "untokenizedValues")).toBe(false);
  });

  it("does not set noAutoLayout when flex dominates", () => {
    const design = emptyDesign({
      root: {
        kind: "frame",
        name: "App",
        layout: { display: "flex" },
        children: [
          { kind: "frame", name: "a", layout: { display: "flex", position: "relative" } },
          { kind: "frame", name: "b", layout: { display: "flex", position: "relative" } },
          { kind: "frame", name: "c", layout: { position: "absolute" } },
        ],
      },
    });
    const linted = precisionLint(design);
    expect(linted.flags).not.toContain("noAutoLayout");
  });

  it("sets noAutoLayout when absolute dominates positioned nodes", () => {
    const design = emptyDesign({
      root: {
        kind: "frame",
        name: "App",
        children: [
          { kind: "frame", name: "a", layout: { position: "absolute" } },
          { kind: "frame", name: "b", layout: { position: "absolute" } },
          { kind: "frame", name: "c", layout: { position: "absolute" } },
          { kind: "frame", name: "d", layout: { display: "flex", position: "relative" } },
        ],
      },
    });
    const linted = precisionLint(design);
    expect(linted.flags).toContain("noAutoLayout");
  });

  it("does not set unresolvedInstances when an instance resolves to a component", () => {
    const design = emptyDesign({
      root: {
        kind: "instance",
        name: "Arrow",
        instanceOf: "I1:2;3:4",
        componentRef: "DropdownArrow",
      },
    });
    const linted = precisionLint(design);
    expect(linted.flags).not.toContain("unresolvedInstances");
    // a resolved instance still implies Code Connect is unavailable
    expect(linted.flags).toContain("codeConnectUnavailable");
  });

  it("is pure: does not mutate the input design or its nodes", () => {
    const design = emptyDesign({
      tokens: { Black: "#000000" },
      root: {
        kind: "frame",
        instanceOf: "I9:9;9:9",
      },
    });
    const beforeDesignFlags = [...design.flags];
    const beforeRootFlags = design.root.flags ? [...design.root.flags] : undefined;

    const linted = precisionLint(design);

    expect(design.flags).toEqual(beforeDesignFlags);
    expect(design.root.flags).toEqual(beforeRootFlags);
    expect(linted).not.toBe(design);
    expect(linted.root).not.toBe(design.root);
    // the clone DID get flags
    expect(linted.flags.length).toBeGreaterThan(0);
    expect((linted.root.flags ?? []).length).toBeGreaterThan(0);
  });

  it("never throws on a malformed design and returns it unchanged", () => {
    const broken = { not: "a design" } as unknown as SimplifiedDesign;
    expect(() => precisionLint(broken)).not.toThrow();
    expect(precisionLint(broken)).toBe(broken);
  });
});

/**
 * PostToolUse hook: optimize the official Figma plugin's get_design_context output.
 *
 * This is the whole product. The official `figma` MCP plugin does all the connection, auth
 * and fetching; this hook runs as a Claude Code PostToolUse hook on its
 * `mcp__figma__get_design_context` calls and rewrites the result into a compact,
 * precision-annotated form before it reaches the model — using the transform core in
 * compress.ts (parser + dedup + precision linter + serializer).
 *
 * Claude Code hook contract:
 *   - stdin: JSON { hook_event_name, tool_name, tool_input, tool_response }
 *   - stdout (exit 0): JSON { hookSpecificOutput: { hookEventName: "PostToolUse",
 *                       updatedToolOutput: <replacement> } } to REPLACE the tool result.
 *   - emit NOTHING (exit 0) to leave the original output untouched.
 *
 * SAFETY: this hook can never break the Figma tool. Every uncertain path returns undefined
 * (=> emit nothing => original output passes through): wrong tool, unknown response shape,
 * parse failure, a result that isn't smaller, or any thrown error. The replacement always
 * MIRRORS the exact tool_response shape it received, so it can't malform the result.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { argv } from "node:process";
import { fileURLToPath } from "node:url";
import { compressDesignContext } from "./compress.js";
import type { OutputFormat } from "./model/types.js";

const FORMAT = (process.env.FIGMA_OPTIMIZER_FORMAT as OutputFormat) || "C";
const TARGET_TOOL = "get_design_context"; // matches mcp__<server>__get_design_context
const MATCHER = "mcp__figma__get_design_context";

function debug(obj: unknown): void {
  if (!process.env.FIGMA_OPTIMIZER_DEBUG) return;
  try {
    appendFileSync(process.env.FIGMA_OPTIMIZER_DEBUG, JSON.stringify(obj) + "\n");
  } catch {
    /* ignore */
  }
}

/** True if a text blob looks like the Figma React+Tailwind reference code. */
function looksLikeDesignCode(text: string): boolean {
  return (
    text.includes("data-node-id") ||
    text.includes("className") ||
    /export default function/.test(text) ||
    /const img\w+ =/.test(text)
  );
}

interface Block {
  type?: string;
  text?: string;
  [k: string]: unknown;
}

/** Text of a content block, whether it's a {type:"text",text} object or a bare string. */
function blockText(b: unknown): string | undefined {
  if (typeof b === "string") return b;
  if (b && typeof b === "object" && (b as Block).type === "text" && typeof (b as Block).text === "string") {
    return (b as Block).text;
  }
  return undefined;
}

/** Index of the largest block that looks like design code, or -1. */
function pickCodeBlock(blocks: unknown[]): number {
  let idx = -1;
  let best = -1;
  blocks.forEach((b, i) => {
    const t = blockText(b);
    if (t && looksLikeDesignCode(t) && t.length > best) {
      best = t.length;
      idx = i;
    }
  });
  return idx;
}

/** Rebuilds a blocks array with the code block's text replaced. */
function rebuildBlocks(blocks: unknown[], idx: number, compressed: string): unknown[] {
  return blocks.map((b, i) => (i === idx ? (typeof b === "string" ? compressed : { ...(b as Block), text: compressed }) : b));
}

/**
 * Locates the code text inside an arbitrary tool_response shape + how to rebuild it.
 * The live Figma MCP returns tool_response as a bare content-block ARRAY (the verified
 * shape); we also handle a bare string, { content: string }, and { content: [...] }.
 */
function findCode(
  toolResponse: unknown,
): { code: string; rebuild: (compressed: string) => unknown } | undefined {
  if (typeof toolResponse === "string") {
    if (!looksLikeDesignCode(toolResponse)) return undefined;
    return { code: toolResponse, rebuild: (c) => c };
  }
  if (!toolResponse || typeof toolResponse !== "object") return undefined;

  // Real Figma shape: tool_response IS the array of content blocks.
  if (Array.isArray(toolResponse)) {
    const idx = pickCodeBlock(toolResponse);
    if (idx === -1) return undefined;
    return {
      code: blockText(toolResponse[idx])!,
      rebuild: (c) => rebuildBlocks(toolResponse, idx, c),
    };
  }

  const obj = toolResponse as Record<string, unknown>;

  if (typeof obj.content === "string") {
    if (!looksLikeDesignCode(obj.content)) return undefined;
    return { code: obj.content, rebuild: (c) => ({ ...obj, content: c }) };
  }

  if (Array.isArray(obj.content)) {
    const blocks = obj.content as unknown[];
    const idx = pickCodeBlock(blocks);
    if (idx === -1) return undefined;
    return {
      code: blockText(blocks[idx])!,
      rebuild: (c) => ({ ...obj, content: rebuildBlocks(blocks, idx, c) }),
    };
  }

  return undefined;
}

export interface HookOutput {
  hookSpecificOutput: {
    hookEventName: "PostToolUse";
    updatedToolOutput: unknown;
  };
}

/**
 * Pure core: given a PostToolUse payload, returns the replacement hook output, or undefined
 * to leave the original output untouched. Never throws.
 */
export function transformPayload(
  payload: Record<string, unknown>,
  format: OutputFormat = FORMAT,
): HookOutput | undefined {
  try {
    const toolName = typeof payload.tool_name === "string" ? payload.tool_name : "";
    if (!toolName.endsWith(TARGET_TOOL)) return undefined;

    const found = findCode(payload.tool_response);
    if (!found) return undefined;

    const result = compressDesignContext(found.code, { format });
    if (!result.ok) return undefined;

    debug({ tool: toolName, before: result.originalTokens, after: result.compressedTokens });
    return {
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        updatedToolOutput: found.rebuild(result.text),
      },
    };
  } catch {
    return undefined; // never break the tool
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  let input: string;
  try {
    input = await readStdin();
  } catch {
    return;
  }
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(input) as Record<string, unknown>;
  } catch {
    return; // not JSON -> passthrough
  }
  const out = transformPayload(payload);
  if (out) process.stdout.write(JSON.stringify(out));
}

/**
 * `figma-optimizer-hook install [--global] [--npx]` — registers this hook in Claude Code's
 * settings so users never hand-edit JSON. Idempotent. Writes the project's
 * .claude/settings.json by default, or ~/.claude/settings.json with --global. The registered
 * command defaults to the published bin `figma-optimizer-hook` (requires `npm i -g`); pass
 * --npx for `npx -y figma-optimizer-hook` (zero-install) or --local for `node <this file>`
 * (running from a checkout).
 */
function install(): void {
  const flags = argv.slice(3);
  const global = flags.includes("--global") || flags.includes("-g");
  const selfPath = fileURLToPath(import.meta.url);
  const command = flags.includes("--npx")
    ? "npx -y figma-optimizer-hook"
    : flags.includes("--local")
      ? `node ${selfPath}`
      : "figma-optimizer-hook";

  const dir = join(global ? homedir() : process.cwd(), ".claude");
  const file = join(dir, "settings.json");
  mkdirSync(dir, { recursive: true });

  let settings: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      settings = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    } catch {
      console.error(`Could not parse ${file}; leaving it untouched. Add the hook manually (see README).`);
      process.exit(1);
    }
  }
  const hooks = (settings.hooks ??= {}) as Record<string, unknown>;
  const entries = (hooks.PostToolUse ??= []) as Array<Record<string, unknown>>;

  const already = entries.some(
    (g) =>
      g?.matcher === MATCHER &&
      Array.isArray(g.hooks) &&
      (g.hooks as Array<Record<string, unknown>>).some(
        (h) => typeof h?.command === "string" && (h.command as string).includes("figma-optimizer-hook"),
      ),
  );
  if (already) {
    console.log(`Already registered in ${file}`);
    return;
  }

  entries.push({ matcher: MATCHER, hooks: [{ type: "command", command }] });
  writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");
  console.log(`✓ Registered figma-optimizer-hook in ${file}`);
  console.log(`  matcher: ${MATCHER}`);
  console.log(`  command: ${command}`);
  console.log("Restart Claude Code to activate.");
}

// CLI entry: the `install` subcommand registers the hook; otherwise act as the PostToolUse
// hook (read the payload on stdin). Not run when imported by tests.
const isMain = (() => {
  try {
    return fileURLToPath(import.meta.url) === argv[1];
  } catch {
    return false;
  }
})();
if (isMain) {
  if (argv[2] === "install") install();
  else main().catch(() => process.exit(0));
}

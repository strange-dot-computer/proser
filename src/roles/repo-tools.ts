import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { LlmToolDefinition } from "../types.js";

const IGNORED_DIRS = new Set([
  ".git",
  ".proser",
  ".claude",
  "node_modules",
  "dist",
  "build",
  "coverage",
]);

export const READ_ONLY_REPO_TOOLS: LlmToolDefinition[] = [
  {
    name: "read_file",
    description: "Read a file inside the repository (read-only). Optionally specify 1-based startLine and endLine.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Repository-relative file path." },
        startLine: { type: "number", description: "Optional 1-based start line." },
        endLine: { type: "number", description: "Optional 1-based end line (inclusive)." },
      },
      required: ["path"],
    },
  },
  {
    name: "glob_files",
    description: "List repository-relative file paths matching an optional substring or extension filter.",
    parameters: {
      type: "object",
      properties: {
        directory: { type: "string", description: "Optional repository-relative subdirectory to search." },
        extension: { type: "string", description: "Optional file extension filter such as .ts or .md." },
        contains: { type: "string", description: "Optional case-insensitive path substring filter." },
      },
    },
  },
  {
    name: "grep_files",
    description: "Search repository files for a literal or regex pattern (read-only). Returns up to 40 matching lines.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Search pattern (case-insensitive regex or literal)." },
        directory: { type: "string", description: "Optional repository-relative subdirectory." },
      },
      required: ["pattern"],
    },
  },
];

function resolveSafePath(repoRoot: string, relPath: string): string {
  const absRoot = path.resolve(repoRoot);
  const absTarget = path.resolve(absRoot, relPath);
  if (absTarget !== absRoot && !absTarget.startsWith(`${absRoot}${path.sep}`)) {
    throw new Error(`Path "${relPath}" escapes repository root.`);
  }
  return absTarget;
}

async function walkFiles(
  repoRoot: string,
  dir: string,
  out: string[],
  limit = 400,
): Promise<void> {
  if (out.length >= limit) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= limit) break;
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      await walkFiles(repoRoot, path.join(dir, entry.name), out, limit);
    } else if (entry.isFile()) {
      out.push(path.relative(repoRoot, path.join(dir, entry.name)).replace(/\\/g, "/"));
    }
  }
}

export async function executeReadOnlyRepoTool(
  repoRoot: string,
  toolName: string,
  args: Record<string, unknown>,
  inspected?: Set<string>,
): Promise<string> {
  if (toolName === "read_file") {
    const relPath = String(args.path ?? "");
    const absPath = resolveSafePath(repoRoot, relPath);
    const content = await readFile(absPath, "utf8");
    inspected?.add(path.relative(path.resolve(repoRoot), absPath).split(path.sep).join("/"));
    const lines = content.split("\n");
    const start = Math.max(1, Number(args.startLine ?? 1));
    const end = Math.min(lines.length, Number(args.endLine ?? start + 199));
    const slice = lines
      .slice(start - 1, end)
      .map((line, i) => `${start + i}: ${line}`)
      .join("\n");
    const truncated = end < lines.length ? `\n... (${lines.length - end} more lines)` : "";
    return `${slice}${truncated}`;
  }

  if (toolName === "glob_files") {
    const subDir = args.directory ? resolveSafePath(repoRoot, String(args.directory)) : repoRoot;
    const files: string[] = [];
    await walkFiles(repoRoot, subDir, files, 400);
    const ext = typeof args.extension === "string" ? args.extension.toLowerCase() : null;
    const contains = typeof args.contains === "string" ? args.contains.toLowerCase() : null;
    const filtered = files.filter((f) => {
      const lower = f.toLowerCase();
      if (ext && !lower.endsWith(ext)) return false;
      if (contains && !lower.includes(contains)) return false;
      return true;
    });
    return filtered.slice(0, 120).join("\n") || "(no matching files)";
  }

  if (toolName === "grep_files") {
    const patternStr = String(args.pattern ?? "");
    if (!patternStr) return "Error: pattern is required.";
    let regex: RegExp;
    try {
      regex = new RegExp(patternStr, "i");
    } catch {
      regex = new RegExp(patternStr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    }

    const subDir = args.directory ? resolveSafePath(repoRoot, String(args.directory)) : repoRoot;
    const files: string[] = [];
    await walkFiles(repoRoot, subDir, files, 300);

    const matches: string[] = [];
    for (const rel of files) {
      if (matches.length >= 40) break;
      if (/\.(png|jpg|jpeg|gif|pdf|wasm|ico|lock)$/i.test(rel)) continue;
      let text: string;
      try {
        text = await readFile(path.join(repoRoot, rel), "utf8");
      } catch {
        continue;
      }
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (regex.test(lines[i])) {
          inspected?.add(rel);
          matches.push(`${rel}:${i + 1}: ${lines[i].slice(0, 180)}`);
          if (matches.length >= 40) break;
        }
      }
    }
    return matches.join("\n") || "(no matches)";
  }

  throw new Error(`Unknown read-only repo tool: ${toolName}`);
}

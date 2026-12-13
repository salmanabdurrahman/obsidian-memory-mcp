#!/usr/bin/env node

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createMemoryServer } from "./server.js";

/** Parsed CLI flags for the obsidian-memory-mcp binary. */
export interface CliOptions {
  help: boolean;
  version: boolean;
  vaultPath?: string;
}

function readPackageVersion(): string {
  try {
    const currentDir = dirname(fileURLToPath(import.meta.url));
    const pkgRaw = readFileSync(join(currentDir, "..", "package.json"), "utf8");
    const parsed: unknown = JSON.parse(pkgRaw);
    if (
      parsed &&
      typeof parsed === "object" &&
      "version" in parsed &&
      typeof parsed.version === "string"
    ) {
      return parsed.version;
    }
  } catch {
    // Fall back when package.json is unavailable
  }
  return "0.1.0";
}

/** Parse `--help`, `--version`, and `--vault <path>` arguments. */
export function parseCliArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "-h" || arg === "--help") {
      options.help = true;
      continue;
    }
    if (arg === "-v" || arg === "--version") {
      options.version = true;
      continue;
    }
    if (arg === "--vault") {
      const value = argv[i + 1]?.trim();
      if (!value || value.startsWith("-")) {
        throw new Error("Missing path value for --vault");
      }
      options.vaultPath = value;
      i += 1;
      continue;
    }
    if (arg.startsWith("--vault=")) {
      const value = arg.slice("--vault=".length).trim();
      if (!value) {
        throw new Error("Missing path value for --vault=");
      }
      options.vaultPath = value;
      continue;
    }
    throw new Error(`Unknown CLI argument: ${arg}`);
  }

  return options;
}

function printHelp(): void {
  process.stdout.write(
    [
      "obsidian-memory-mcp - Local MCP server for structured Obsidian agent memory",
      "",
      "Usage:",
      "  obsidian-memory-mcp [options]",
      "",
      "Options:",
      "  --vault <path>  Override vault directory (default: OBSIDIAN_MEMORY_VAULT_PATH or ~/Documents/Obsidian Vault/Agent-Memory)",
      "  -v, --version   Print package version and exit",
      "  -h, --help      Show this help message and exit",
      "",
    ].join("\n"),
  );
}

/** Start the stdio MCP server process. */
export async function runStdioServer(argv: string[] = process.argv.slice(2)): Promise<void> {
  const version = readPackageVersion();
  const options = parseCliArgs(argv);

  if (options.help) {
    printHelp();
    return;
  }

  if (options.version) {
    process.stdout.write(`${version}\n`);
    return;
  }

  const { server, indexManager, noteWriter } = createMemoryServer({
    vaultPath: options.vaultPath,
    version,
  });
  const transport = new StdioServerTransport();

  const previousOnClose = server.server.onclose;
  server.server.onclose = () => {
    indexManager.dispose();
    previousOnClose?.();
  };

  let shuttingDown = false;
  const shutdown = async (shouldExit = true): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        noteWriter.flush(),
        new Promise<void>((resolveDelay) => {
          flushTimer = setTimeout(resolveDelay, 2_000);
          flushTimer.unref();
        }),
      ]);
    } catch {
      // Ignore flush errors during teardown
    } finally {
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
      }
    }
    indexManager.dispose();
    try {
      await server.close();
    } catch {
      // Ignore transport close errors during teardown
    }
    if (shouldExit) {
      process.exit(0);
    }
  };

  process.once("SIGINT", () => {
    void shutdown(true);
  });
  process.once("SIGTERM", () => {
    void shutdown(true);
  });
  process.stdin.once("close", () => {
    void shutdown(false);
  });

  await server.connect(transport);
}

function isMainEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainEntrypoint()) {
  runStdioServer().catch((error: unknown) => {
    // Never write diagnostics to stdout in stdio MCP transport
    console.error("Fatal obsidian-memory-mcp error:", error);
    process.exit(1);
  });
}

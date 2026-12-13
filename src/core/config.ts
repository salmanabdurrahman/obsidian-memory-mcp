import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { GlobalCategory } from "./types.js";

/** Default centralized Obsidian Agent-Memory vault location. */
export const DEFAULT_VAULT_PATH = join(
  homedir(),
  "Documents",
  "Obsidian Vault",
  "Agent-Memory",
);

/** Pi agent home directory, mapped to the canonical `pi-agent` project hub. */
export const PI_AGENT_DIR = resolve(join(homedir(), ".pi", "agent"));

/** Maximum Markdown note size (in bytes) eligible for in-memory indexing. */
export const MAX_NOTE_BYTES = 500_000;

/** TTL (in milliseconds) before vault status and index metadata are re-validated. */
export const VAULT_STATUS_CACHE_TTL_MS = 3_000;

/** Maximum concurrent filesystem operations during vault scanning and indexing. */
export const INDEX_CONCURRENCY = 32;

/** Maximum response size (in bytes) before head truncation is applied. */
export const DEFAULT_MAX_BYTES = 50 * 1024;

/** Maximum response line count before head truncation is applied. */
export const DEFAULT_MAX_LINES = 2_000;

/** Canonical subdirectory mapping for global-scoped memory notes. */
export const GLOBAL_SUBDIR: Readonly<Record<GlobalCategory, string>> = {
  gotcha: "gotchas",
  preference: "preferences",
  security: "security",
};

/** Built-in project alias routing table to prevent vault directory fragmentation. */
export const KNOWN_PROJECT_ALIASES: Readonly<Record<string, string>> = {
  agent: "pi-agent",
  "pi-agent": "pi-agent",
  bv: "veda",
  boringvault: "veda",
  fluid: "instadapp-fluid",
  onre: "onre-sol",
  aera: "aera-contracts-public",
  openmaus: "openmausbot",
  "openmaus-bot": "openmausbot",
  "pentest-lab": "pentest-agent-lab",
};

/** Common generic repository tokens excluded from fuzzy project-name matching. */
export const GENERIC_PROJECT_TOKENS: ReadonlySet<string> = new Set([
  "api",
  "app",
  "web",
  "website",
  "site",
  "sol",
  "bot",
  "backend",
  "frontend",
  "portal",
  "admin",
  "cli",
  "sdk",
  "docs",
  "test",
  "tests",
  "lab",
  "core",
  "server",
  "client",
  "service",
  "services",
  "contracts",
  "protocol",
  "gateway",
  "scraper",
  "landing",
  "v1",
  "v2",
  "v3",
  "dev",
  "prod",
  "staging",
  "local",
  "main",
  "repo",
  "project",
]);

/** Stopwords stripped from BM25 search queries unless doing so leaves zero terms. */
export const SEARCH_STOPWORDS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "how",
  "in",
  "into",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "use",
  "using",
  "via",
  "was",
  "were",
  "when",
  "where",
  "which",
  "with",
  "di",
  "ke",
  "dari",
  "yang",
  "dan",
  "atau",
  "untuk",
  "pada",
  "dengan",
  "saat",
  "jika",
  "ini",
  "itu",
]);

/**
 * Expand a leading `~` or `~/` path segment against the current user's home directory
 * and resolve the result to an absolute path.
 */
function expandHomePath(targetPath: string): string {
  if (targetPath === "~") return homedir();
  if (targetPath.startsWith("~/") || targetPath.startsWith("~\\")) {
    return join(homedir(), targetPath.slice(2));
  }
  return targetPath;
}

/**
 * Resolve the active Obsidian memory vault path.
 *
 * Precedence:
 * 1. Explicit `override` argument (for example `--vault <path>` or tests)
 * 2. `OBSIDIAN_MEMORY_VAULT_PATH` environment variable
 * 3. `DEFAULT_VAULT_PATH` (`~/Documents/Obsidian Vault/Agent-Memory`)
 */
export function resolveVaultPath(override?: string): string {
  const candidate =
    override?.trim() ||
    process.env.OBSIDIAN_MEMORY_VAULT_PATH?.trim() ||
    DEFAULT_VAULT_PATH;
  return resolve(expandHomePath(candidate));
}

/**
 * Return false when `OBSIDIAN_MEMORY_DISABLE_BUILTIN_ALIASES` is set to `"1"` or `"true"`,
 * allowing callers to rely solely on vault `.aliases.json` mappings.
 */
export function shouldUseBuiltinAliases(): boolean {
  const raw = process.env.OBSIDIAN_MEMORY_DISABLE_BUILTIN_ALIASES?.trim().toLowerCase();
  return raw !== "1" && raw !== "true";
}

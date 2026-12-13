import { execFile } from "node:child_process";
import { constants } from "node:fs";
import {
  access as accessAsync,
  readFile as readFileAsync,
  stat as statAsync,
} from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
  GENERIC_PROJECT_TOKENS,
  KNOWN_PROJECT_ALIASES,
  PI_AGENT_DIR,
  shouldUseBuiltinAliases,
  VAULT_STATUS_CACHE_TTL_MS,
} from "./config.js";
import type { ProjectInfo, ProjectResolution } from "./types.js";

const execFileAsync = promisify(execFile);

/** Return true when `targetPath` lies inside the global Pi agent configuration directory. */
export function isPiAgentPath(targetPath: string): boolean {
  const resolved = resolve(targetPath);
  return (
    resolved === PI_AGENT_DIR || resolved.startsWith(`${PI_AGENT_DIR}${sep}`)
  );
}

/** Sanitize a project hub name into a safe single directory name bounded to 100 chars. */
export function sanitizeProjectName(name: string): string {
  const sanitized = name
    .replace(/\0/g, "")
    .replace(/[/\\]+/g, "-")
    .replace(/\.\.+/g, "")
    .replace(/[^a-zA-Z0-9_.-]/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .replace(/-+/g, "-")
    .trim()
    .slice(0, 100)
    .replace(/[.-]+$/, "");
  return sanitized || "default-project";
}

/** Filter existing project hubs matching `query`, optionally enforcing strict non-generic token matching. */
export function searchProjects(
  query: string,
  list: ProjectInfo[],
  strict = false,
): ProjectInfo[] {
  const q = query.toLowerCase().trim();
  const qNorm = q.replace(/[-_.]+/g, "");
  if (!q || qNorm.length === 0) return [];
  const tokens = q
    .split(/[-_.]+/)
    .filter(
      (t) =>
        t.length >= (strict ? 4 : 3) &&
        (!strict || !GENERIC_PROJECT_TOKENS.has(t)),
    );

  return list.filter((p) => {
    const pl = p.name.toLowerCase();
    const plNorm = pl.replace(/[-_.]+/g, "");
    const pTokens = pl.split(/[-_.]+/).filter(Boolean);

    if (strict) {
      if (plNorm === qNorm) return true;
      if (tokens.length === 0) return false;
      return tokens.some((t) =>
        pTokens.some((pt) => pt === t || (t.length >= 5 && pt.startsWith(t))),
      );
    }

    if (
      pl.includes(q) ||
      (pl.length >= 4 && q.includes(pl)) ||
      (qNorm.length > 0 && plNorm.includes(qNorm)) ||
      (plNorm.length >= 4 && qNorm.includes(plNorm))
    ) {
      return true;
    }
    if (tokens.length > 0) {
      return tokens.some((t) =>
        pTokens.some(
          (pt) => pt.includes(t) || (pt.length >= 4 && t.includes(pt)),
        ),
      );
    }
    return false;
  });
}

/**
 * Resolve a raw project input against built-in/custom aliases, exact names,
 * normalized alphanumeric names, and token-boundary subsets to prevent directory fragmentation.
 */
export function resolveProjectName(
  input: string,
  existingProjects: string[],
  aliases: Readonly<Record<string, string>> = KNOWN_PROJECT_ALIASES,
): ProjectResolution {
  const sanitized = sanitizeProjectName(input);
  const lower = sanitized.toLowerCase();
  const existingList = existingProjects;

  const rawAliasTarget = Object.hasOwn(aliases, lower)
    ? aliases[lower]
    : undefined;
  const aliasTarget =
    typeof rawAliasTarget === "string" && rawAliasTarget.trim()
      ? sanitizeProjectName(rawAliasTarget)
      : undefined;
  if (aliasTarget) {
    const existingAliasMatch = existingList.find(
      (p) => p.toLowerCase() === aliasTarget.toLowerCase(),
    );
    const resolvedAlias = existingAliasMatch ?? aliasTarget;
    return {
      resolved: resolvedAlias,
      autoRouted: lower !== resolvedAlias.toLowerCase(),
      isNew: existingAliasMatch === undefined,
      original: input,
    };
  }

  const exact = existingList.find((p) => p.toLowerCase() === lower);
  if (exact) {
    return {
      resolved: exact,
      autoRouted: false,
      isNew: false,
      original: input,
    };
  }

  const normLower = lower.replace(/[-_.]+/g, "");
  if (normLower.length >= 3) {
    const normMatches = existingList.filter(
      (p) => p.toLowerCase().replace(/[-_.]+/g, "") === normLower,
    );
    const matchedNorm = normMatches[0];
    if (normMatches.length === 1 && matchedNorm !== undefined) {
      return {
        resolved: matchedNorm,
        autoRouted: lower !== matchedNorm.toLowerCase(),
        isNew: false,
        original: input,
      };
    }
  }

  const inputTokens = lower
    .split(/[-_.]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  if (inputTokens.length === 1) {
    const token = inputTokens[0];
    if (
      token !== undefined &&
      token.length >= 4 &&
      !GENERIC_PROJECT_TOKENS.has(token)
    ) {
      const tokenCandidates = existingList.filter((p) => {
        const pTokens = p.toLowerCase().split(/[-_.]+/).filter(Boolean);
        return pTokens.some(
          (pt) => pt === token || (pt.startsWith(token) && token.length >= 4),
        );
      });
      const candidate = tokenCandidates[0];
      if (tokenCandidates.length === 1 && candidate !== undefined) {
        return {
          resolved: candidate,
          autoRouted: true,
          isNew: false,
          original: input,
        };
      }
    }
  } else if (inputTokens.length >= 2) {
    const distinctiveInput = inputTokens.filter(
      (t) => t.length >= 2 && !GENERIC_PROJECT_TOKENS.has(t),
    );

    if (distinctiveInput.length > 0) {
      const subsetMatches = existingList.filter((p) => {
        const pTokens = p.toLowerCase().split(/[-_.]+/).filter(Boolean);
        const inputInExisting = inputTokens.every((t) => pTokens.includes(t));
        const firstToken = pTokens[0];
        const existingInInput =
          (pTokens.length >= 2 ||
            (pTokens.length === 1 &&
              firstToken !== undefined &&
              firstToken.length >= 4 &&
              !GENERIC_PROJECT_TOKENS.has(firstToken))) &&
          pTokens.every((pt) => inputTokens.includes(pt));
        return inputInExisting || existingInInput;
      });
      const subsetMatch = subsetMatches[0];
      if (subsetMatches.length === 1 && subsetMatch !== undefined) {
        return {
          resolved: subsetMatch,
          autoRouted: true,
          isNew: false,
          original: input,
        };
      }
    }
  }

  const distinctiveLong = inputTokens.filter(
    (t) => t.length >= 3 && !GENERIC_PROJECT_TOKENS.has(t),
  );
  if (distinctiveLong.length >= 2) {
    const tokenMatches = existingList.filter((p) => {
      const pTokens = p.toLowerCase().split(/[-_.]+/).filter(Boolean);
      return distinctiveLong.every((t) => pTokens.includes(t));
    });
    const tokenMatch = tokenMatches[0];
    if (tokenMatches.length === 1 && tokenMatch !== undefined) {
      return {
        resolved: tokenMatch,
        autoRouted: true,
        isNew: false,
        original: input,
      };
    }
  }

  return {
    resolved: sanitized,
    autoRouted: false,
    isNew: !existingList.includes(sanitized),
    original: input,
  };
}

const MAX_DETECTED_PROJECT_CACHE = 256;

/**
 * Stateful project detector and alias loader scoped to a single Obsidian vault path.
 */
export class ProjectResolver {
  private readonly vaultPath: string;
  private cachedAliases: {
    checkedAt: number;
    mtimeMs: number;
    useBuiltin: boolean;
    value: Record<string, string>;
  } | null = null;
  private readonly detectedProjectCache = new Map<
    string,
    { project: string; isGit: boolean; checkedAt: number }
  >();

  constructor(vaultPath: string) {
    this.vaultPath = resolve(vaultPath);
  }

  /** Clear cached alias mappings and detected workspace git roots. */
  clearCaches(): void {
    this.cachedAliases = null;
    this.detectedProjectCache.clear();
  }

  /** Load built-in aliases (unless disabled) merged with `<vaultPath>/.aliases.json` (TTL and mtime cached). */
  async loadProjectAliases(): Promise<Record<string, string>> {
    const aliasesFile = join(this.vaultPath, ".aliases.json");
    const now = Date.now();
    const useBuiltin = shouldUseBuiltinAliases();

    if (
      this.cachedAliases &&
      this.cachedAliases.useBuiltin === useBuiltin &&
      now - this.cachedAliases.checkedAt < VAULT_STATUS_CACHE_TTL_MS
    ) {
      return this.cachedAliases.value;
    }

    const merged = Object.create(null) as Record<string, string>;
    if (useBuiltin) {
      for (const [k, v] of Object.entries(KNOWN_PROJECT_ALIASES)) {
        merged[k] = v;
      }
    }

    let mtimeMs = 0;
    try {
      const st = await statAsync(aliasesFile);
      mtimeMs = st.mtimeMs;
      if (
        this.cachedAliases &&
        this.cachedAliases.useBuiltin === useBuiltin &&
        this.cachedAliases.mtimeMs === mtimeMs
      ) {
        this.cachedAliases.checkedAt = now;
        return this.cachedAliases.value;
      }
      const parsed: unknown = JSON.parse(
        await readFileAsync(aliasesFile, "utf8"),
      );
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [key, val] of Object.entries(parsed)) {
          const normKey = key.trim().toLowerCase();
          if (
            typeof val === "string" &&
            normKey &&
            normKey !== "__proto__" &&
            normKey !== "constructor" &&
            normKey !== "prototype" &&
            val.trim()
          ) {
            merged[normKey] = sanitizeProjectName(val);
          }
        }
      }
    } catch {
      // Fallback cleanly on missing or malformed .aliases.json
    }

    this.cachedAliases = { checkedAt: now, mtimeMs, useBuiltin, value: merged };
    return merged;
  }

  /**
   * Detect the canonical repository/project directory name for `cwd`,
   * resolving Git worktrees via `--git-common-dir` and mapping `~/.pi/agent` to `pi-agent`.
   */
  async detectProject(cwd: string): Promise<string> {
    const normalizedCwd = resolve(cwd);
    const now = Date.now();
    const cached = this.detectedProjectCache.get(normalizedCwd);
    if (cached) {
      if (cached.isGit) {
        this.detectedProjectCache.delete(normalizedCwd);
        this.detectedProjectCache.set(normalizedCwd, cached);
        return cached.project;
      }
      if (now - cached.checkedAt < VAULT_STATUS_CACHE_TTL_MS) {
        try {
          await accessAsync(join(normalizedCwd, ".git"), constants.F_OK);
          // .git appeared since non-git detection; fall through to refresh
        } catch {
          return cached.project;
        }
      }
    }

    let detected = basename(normalizedCwd) || "default-project";
    let isGit = false;

    if (isPiAgentPath(normalizedCwd)) {
      detected = "pi-agent";
    } else {
      try {
        const { stdout } = await execFileAsync(
          "git",
          ["rev-parse", "--git-common-dir"],
          { cwd: normalizedCwd, timeout: 1000 },
        );
        const commonDirRaw = stdout.trim();

        if (commonDirRaw) {
          isGit = true;
          const commonDir = resolve(normalizedCwd, commonDirRaw);
          let repoRoot = "";
          if (basename(commonDir) === ".git") {
            repoRoot = dirname(commonDir);
          } else {
            const topRes = await execFileAsync(
              "git",
              ["rev-parse", "--show-toplevel"],
              { cwd: normalizedCwd, timeout: 1000 },
            );
            repoRoot = topRes.stdout.trim();
          }

          if (repoRoot) {
            detected = isPiAgentPath(repoRoot)
              ? "pi-agent"
              : basename(repoRoot) || "default-project";
          }
        }
      } catch {
        // Not a git repository
      }
    }

    this.detectedProjectCache.delete(normalizedCwd);
    if (this.detectedProjectCache.size >= MAX_DETECTED_PROJECT_CACHE) {
      const oldestKey = this.detectedProjectCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.detectedProjectCache.delete(oldestKey);
      }
    }
    this.detectedProjectCache.set(normalizedCwd, {
      project: detected,
      isGit,
      checkedAt: now,
    });
    return detected;
  }
}

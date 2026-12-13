import { constants } from "node:fs";
import {
  access as accessAsync,
  readdir as readdirAsync,
  readFile as readFileAsync,
  realpath as realpathAsync,
  stat as statAsync,
} from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  GLOBAL_SUBDIR,
  INDEX_CONCURRENCY,
  KNOWN_PROJECT_ALIASES,
  MAX_NOTE_BYTES,
  shouldUseBuiltinAliases,
  VAULT_STATUS_CACHE_TTL_MS,
} from "./config.js";
import {
  cleanTagsInput,
  normalizeForSearch,
  parseIndexedNote,
  tokenizeSearchTerms,
  truncateHead,
  truncatePillarText,
} from "./markdown.js";
import { ProjectResolver, resolveProjectName } from "./project-resolver.js";
import type {
  IndexedNote,
  ProjectInfo,
  RecallMatchItem,
  RecallParams,
  RecallSearchResult,
  VaultAliasesStructured,
  VaultDiagnosticsStructured,
  VaultInventory,
  VaultReportStructured,
  VaultStatus,
} from "./types.js";

/** In-memory vault index state shared across recall, diagnostics, and writer updates. */
export interface VaultIndexState {
  notes: Map<string, IndexedNote>;
  projectDirs: Set<string>;
  projectCounts: Map<string, number>;
  docFreq: Map<string, number>;
  avgBodyTokens: number;
  lastBuiltAt: number;
}

/** Return true when `filePath` resides inside any `templates/` directory under `vaultPath`. */
export function isTemplatePath(vaultPath: string, filePath: string): boolean {
  const rel = relative(vaultPath, filePath);
  const segments = rel.split(/[\\/]/);
  return segments.slice(0, -1).some((s) => s.toLowerCase() === "templates");
}

/** Execute async work over `items` in bounded batches of size `limit`. */
export async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  for (let i = 0; i < items.length; i += limit) {
    await Promise.all(items.slice(i, i + limit).map(fn));
  }
}

function getSingularPluralVariant(term: string): string | null {
  if (term.length < 4) return null;
  if (
    term.endsWith("s") &&
    !term.endsWith("ss") &&
    !term.endsWith("us") &&
    !term.endsWith("is")
  ) {
    return term.slice(0, -1);
  }
  if (!term.endsWith("s")) {
    return `${term}s`;
  }
  return null;
}

function bm25Tf(tf: number, docLen: number, avgLen: number): number {
  if (tf <= 0) return 0;
  const k1 = 1.2;
  const b = 0.5;
  const normLen = Math.max(0.2, docLen / Math.max(1, avgLen));
  return (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * normLen));
}

function scopeLabelFor(note: IndexedNote): string {
  if (note.scopeDir === "project") {
    return `project: ${note.projectDir ?? "unknown"}`;
  }
  if (note.scopeDir === "global") {
    return `global/${note.categoryDir ?? "gotchas"}`;
  }
  return "other";
}

/**
 * Manages vault Markdown indexing, TTL/mtime cache validation, BM25 recall ranking,
 * and inventory/diagnostics reports for a single Obsidian memory vault.
 */
export class VaultIndexManager {
  readonly vaultPath: string;
  readonly projectResolver: ProjectResolver;

  private cachedVaultStatus: { checkedAt: number; value: VaultStatus } | null =
    null;
  private pendingIndexRefresh: Promise<VaultIndexState> | null = null;
  private generation = 0;
  private readonly inFlightUpserts = new Map<string, IndexedNote>();
  private readonly indexState: VaultIndexState = {
    notes: new Map<string, IndexedNote>(),
    projectDirs: new Set<string>(),
    projectCounts: new Map<string, number>(),
    docFreq: new Map<string, number>(),
    avgBodyTokens: 120,
    lastBuiltAt: 0,
  };

  constructor(vaultPath: string, projectResolver?: ProjectResolver) {
    this.vaultPath = resolve(vaultPath);
    this.projectResolver = projectResolver ?? new ProjectResolver(this.vaultPath);
  }

  /** Invalidate cached vault readiness status. */
  invalidateStatusCache(): void {
    this.cachedVaultStatus = null;
  }

  /** Clear all in-memory index maps and caches. */
  dispose(): void {
    this.generation += 1;
    this.indexState.notes.clear();
    this.indexState.projectDirs.clear();
    this.indexState.projectCounts.clear();
    this.indexState.docFreq.clear();
    this.indexState.lastBuiltAt = 0;
    this.cachedVaultStatus = null;
    this.pendingIndexRefresh = null;
    this.inFlightUpserts.clear();
    this.projectResolver.clearCaches();
  }

  private recomputeIndexStats(): void {
    this.indexState.projectCounts.clear();
    this.indexState.docFreq.clear();
    let totalBodyTokens = 0;

    for (const note of this.indexState.notes.values()) {
      if (note.scopeDir === "project" && note.projectDir) {
        this.indexState.projectDirs.add(note.projectDir);
        this.indexState.projectCounts.set(
          note.projectDir,
          (this.indexState.projectCounts.get(note.projectDir) ?? 0) + 1,
        );
      }
      totalBodyTokens += note.bodyTokenCount;
      for (const tok of note.allTokens) {
        this.indexState.docFreq.set(
          tok,
          (this.indexState.docFreq.get(tok) ?? 0) + 1,
        );
      }
    }

    this.indexState.avgBodyTokens =
      this.indexState.notes.size > 0
        ? Math.max(20, totalBodyTokens / this.indexState.notes.size)
        : 120;
  }

  private async walkVaultAsync(
    dir: string,
    markdownFiles: string[],
  ): Promise<void> {
    try {
      const entries = await readdirAsync(dir, { withFileTypes: true });
      const subDirs: string[] = [];
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name.toLowerCase() === "templates") continue;
          subDirs.push(fullPath);
        } else if (entry.isFile() && entry.name.endsWith(".md")) {
          markdownFiles.push(fullPath);
        }
      }
      if (subDirs.length > 0) {
        await runWithConcurrency(subDirs, INDEX_CONCURRENCY, (subDir) =>
          this.walkVaultAsync(subDir, markdownFiles),
        );
      }
    } catch {
      // Ignore unreadable directories
    }
  }

  /** Read existing non-hidden project hub directories directly from `<vaultPath>/projects`. */
  async readProjectDirsFromDisk(): Promise<Set<string>> {
    const dirs = new Set<string>();
    const projectsRoot = join(this.vaultPath, "projects");
    try {
      const projEntries = await readdirAsync(projectsRoot, {
        withFileTypes: true,
      });
      for (const entry of projEntries) {
        if (entry.isDirectory() && !entry.name.startsWith(".")) {
          dirs.add(entry.name);
        }
      }
    } catch {
      // projects/ directory may not exist yet
    }
    return dirs;
  }

  private async refreshVaultIndex(): Promise<VaultIndexState> {
    const startGen = this.generation;
    const markdownFiles: string[] = [];
    this.inFlightUpserts.clear();

    try {
      const nextProjectDirs = await this.readProjectDirsFromDisk();

      await this.walkVaultAsync(this.vaultPath, markdownFiles);
      if (this.generation !== startGen) return this.indexState;

      const seenFiles = new Set(markdownFiles);
      for (const existingFile of this.indexState.notes.keys()) {
        if (!seenFiles.has(existingFile) && !this.inFlightUpserts.has(existingFile)) {
          this.indexState.notes.delete(existingFile);
        }
      }

      const toRead: Array<{ file: string; mtimeMs: number; size: number }> = [];
      await runWithConcurrency(
        markdownFiles,
        INDEX_CONCURRENCY,
        async (file) => {
          try {
            if (isTemplatePath(this.vaultPath, file)) return;
            const st = await statAsync(file);
            if (!st.isFile() || st.size > MAX_NOTE_BYTES) {
              if (!this.inFlightUpserts.has(file)) {
                this.indexState.notes.delete(file);
              }
              return;
            }
            const existing = this.indexState.notes.get(file);
            if (
              !existing ||
              existing.mtimeMs !== st.mtimeMs ||
              existing.size !== st.size
            ) {
              toRead.push({ file, mtimeMs: st.mtimeMs, size: st.size });
            }
          } catch {
            if (!this.inFlightUpserts.has(file)) {
              this.indexState.notes.delete(file);
            }
          }
        },
      );

      await runWithConcurrency(
        toRead,
        INDEX_CONCURRENCY,
        async ({ file, mtimeMs, size }) => {
          try {
            const raw = await readFileAsync(file, "utf8");
            if (this.generation !== startGen || this.inFlightUpserts.has(file)) {
              return;
            }
            const parsed = parseIndexedNote(
              this.vaultPath,
              file,
              raw,
              mtimeMs,
              size,
            );
            if (parsed.scopeDir === "other") {
              this.indexState.notes.delete(file);
              return;
            }
            this.indexState.notes.set(file, parsed);
          } catch {
            if (!this.inFlightUpserts.has(file)) {
              this.indexState.notes.delete(file);
            }
          }
        },
      );

      if (this.generation !== startGen) {
        this.inFlightUpserts.clear();
        return this.indexState;
      }

      for (const [upFile, upNote] of this.inFlightUpserts) {
        this.indexState.notes.set(upFile, upNote);
        if (upNote.scopeDir === "project" && upNote.projectDir) {
          nextProjectDirs.add(upNote.projectDir);
        }
      }
      this.inFlightUpserts.clear();

      this.indexState.projectDirs = nextProjectDirs;
      this.recomputeIndexStats();
      this.indexState.lastBuiltAt = Date.now();
    } catch {
      this.inFlightUpserts.clear();
      // Keep best-effort state
    }

    return this.indexState;
  }

  /** Return the current vault index, refreshing asynchronously if stale or forced. */
  async ensureVaultIndex(force = false): Promise<VaultIndexState> {
    const now = Date.now();
    if (
      !force &&
      this.indexState.lastBuiltAt > 0 &&
      now - this.indexState.lastBuiltAt < VAULT_STATUS_CACHE_TTL_MS
    ) {
      return this.indexState;
    }

    const startRefresh = (): Promise<VaultIndexState> => {
      const refreshPromise = this.refreshVaultIndex().finally(() => {
        if (this.pendingIndexRefresh === refreshPromise) {
          this.pendingIndexRefresh = null;
        }
      });
      this.pendingIndexRefresh = refreshPromise;
      return refreshPromise;
    };

    if (force) {
      if (this.pendingIndexRefresh) {
        await this.pendingIndexRefresh;
      }
      if (!this.pendingIndexRefresh) {
        return startRefresh();
      }
      return this.pendingIndexRefresh;
    }

    if (this.pendingIndexRefresh) {
      return this.pendingIndexRefresh;
    }

    return startRefresh();
  }

  /** Incrementally update a single note inside the index right after a write. */
  async upsertNoteInIndex(filePath: string, rawContent: string): Promise<void> {
    const resolvedPath = resolve(filePath);
    const startGen = this.generation;
    try {
      const st = await statAsync(resolvedPath);
      if (this.generation !== startGen) return;
      if (!st.isFile() || st.size > MAX_NOTE_BYTES) {
        this.indexState.notes.delete(resolvedPath);
        this.inFlightUpserts.delete(resolvedPath);
        this.recomputeIndexStats();
        this.invalidateStatusCache();
        return;
      }
      const parsed = parseIndexedNote(
        this.vaultPath,
        resolvedPath,
        rawContent,
        st.mtimeMs,
        st.size,
      );
      if (parsed.scopeDir === "other") {
        this.indexState.notes.delete(resolvedPath);
        this.inFlightUpserts.delete(resolvedPath);
        this.recomputeIndexStats();
        this.invalidateStatusCache();
        return;
      }
      this.indexState.notes.set(resolvedPath, parsed);
      if (this.pendingIndexRefresh) {
        this.inFlightUpserts.set(resolvedPath, parsed);
      }
      this.recomputeIndexStats();
      if (this.indexState.lastBuiltAt > 0) {
        this.indexState.lastBuiltAt = Date.now();
      }
    } catch {
      if (this.generation === startGen) {
        this.indexState.lastBuiltAt = 0;
      }
    }
    this.invalidateStatusCache();
  }

  /** Check whether the vault directory exists, is readable/writable, and return note count. */
  async checkVaultStatus(force = false): Promise<VaultStatus> {
    const now = Date.now();
    if (
      !force &&
      this.cachedVaultStatus &&
      now - this.cachedVaultStatus.checkedAt < VAULT_STATUS_CACHE_TTL_MS
    ) {
      return this.cachedVaultStatus.value;
    }

    let result: VaultStatus;
    try {
      const st = await statAsync(this.vaultPath);
      if (!st.isDirectory()) {
        result = {
          isReady: false,
          statusText: "Memory: Vault Not Directory",
          noteCount: 0,
        };
      } else {
        await accessAsync(this.vaultPath, constants.R_OK);
        let isWritable = true;
        try {
          await accessAsync(this.vaultPath, constants.W_OK);
        } catch {
          isWritable = false;
        }
        const idx = await this.ensureVaultIndex(force);
        const count = idx.notes.size;
        result = {
          isReady: true,
          statusText: isWritable
            ? `Memory: ${count} notes`
            : `Memory (read-only): ${count} notes`,
          noteCount: count,
        };
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      result = {
        isReady: false,
        statusText:
          code === "ENOENT"
            ? "Memory: Missing Vault"
            : "Memory: Unreadable Vault",
        noteCount: 0,
      };
    }

    this.cachedVaultStatus = { checkedAt: now, value: result };
    return result;
  }

  /** Verify that the vault root exists as a readable directory before executing read queries. */
  async assertVaultReadable(): Promise<{ ok: true } | { ok: false; error: string }> {
    const status = await this.checkVaultStatus(false);
    if (!status.isReady) {
      return {
        ok: false,
        error: `${status.statusText} at ${this.vaultPath}`,
      };
    }
    return { ok: true };
  }

  /** Return all discovered project hubs sorted by descending note count then name. */
  async getProjectsWithCounts(force = false): Promise<ProjectInfo[]> {
    const idx = await this.ensureVaultIndex(force);
    return Array.from(idx.projectDirs)
      .map((name) => ({
        name,
        count: idx.projectCounts.get(name) ?? 0,
      }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }

  /** Resolve a compact vault inventory snapshot for the given workspace `cwd`. */
  async getVaultInventory(cwd: string): Promise<VaultInventory> {
    const [idx, aliases, detectedProject] = await Promise.all([
      this.ensureVaultIndex(false),
      this.projectResolver.loadProjectAliases(),
      this.projectResolver.detectProject(cwd),
    ]);
    const project = resolveProjectName(
      detectedProject,
      Array.from(idx.projectDirs),
      aliases,
    ).resolved;

    let global = 0;
    for (const note of idx.notes.values()) {
      if (note.scopeDir === "global") global += 1;
    }

    return {
      total: idx.notes.size,
      global,
      projectHubs: idx.projectDirs.size,
      project,
      projectNotes: idx.projectCounts.get(project) ?? 0,
    };
  }

  /** Execute BM25 + coordination + scope + lifecycle ranked search across indexed notes. */
  async runRecallSearch(
    params: RecallParams,
    defaultCwd: string = process.cwd(),
  ): Promise<RecallSearchResult> {
    const readable = await this.assertVaultReadable();
    if (!readable.ok) {
      return readable;
    }

    const searchScope = params.scope ?? "all";
    const activeCwd = params.cwd?.trim() || defaultCwd;
    const explicitProject = params.project?.trim();
    const isGlobalScope = searchScope === "global";
    const [idx, aliases, detectedProject] = await Promise.all([
      this.ensureVaultIndex(false),
      isGlobalScope
        ? Promise.resolve<Record<string, string>>({})
        : this.projectResolver.loadProjectAliases(),
      isGlobalScope
        ? Promise.resolve("global")
        : explicitProject
          ? Promise.resolve(explicitProject)
          : this.projectResolver.detectProject(activeCwd),
    ]);
    const rawProject = explicitProject || detectedProject;
    const currentProject = isGlobalScope
      ? rawProject
      : resolveProjectName(
          rawProject,
          Array.from(idx.projectDirs),
          aliases,
        ).resolved;
    const maxResults = Math.max(1, Math.min(params.limit ?? 5, 20));
    const includeFull = params.include_full ?? false;
    const requiredTags = cleanTagsInput(params.tags);
    const sinceDate = params.since?.trim();
    if (sinceDate && !/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(sinceDate)) {
      return {
        ok: false,
        error: `Invalid 'since' date format: "${params.since}". Expected YYYY-MM-DD (or YYYY-MM).`,
      };
    }

    const queryTerms = Array.from(
      new Set(tokenizeSearchTerms(params.query, true)),
    );
    const normalizedPhrase = normalizeForSearch(params.query);

    if (queryTerms.length === 0) {
      return {
        ok: true,
        query: params.query,
        scope: searchScope,
        project: currentProject,
        includeFull,
        totalMatches: 0,
        matches: [],
        vaultMeta: {
          noteCount: idx.notes.size,
          projectHubs: idx.projectDirs.size,
        },
      };
    }

    const expectedCategoryDir = params.category
      ? GLOBAL_SUBDIR[params.category]
      : undefined;

    const totalDocs = Math.max(1, idx.notes.size);
    const avgBodyTokens = idx.avgBodyTokens;
    const termIdfs = new Map<string, number>();
    let totalQueryIdf = 0;
    for (const term of queryTerms) {
      const variant = getSingularPluralVariant(term);
      const df = Math.max(
        idx.docFreq.get(term) ?? 0,
        variant ? (idx.docFreq.get(variant) ?? 0) : 0,
      );
      const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
      termIdfs.set(term, idf);
      totalQueryIdf += idf;
    }
    const avgQueryIdf = totalQueryIdf / queryTerms.length;

    const todayMs = Date.now();
    const DAY_MS = 86_400_000;
    const allMatches: RecallMatchItem[] = [];

    for (const note of idx.notes.values()) {
      if (searchScope === "global") {
        if (note.scopeDir !== "global") continue;
        if (expectedCategoryDir && note.categoryDir !== expectedCategoryDir) {
          continue;
        }
      } else if (searchScope === "project") {
        if (
          note.scopeDir !== "project" ||
          note.projectDir !== currentProject
        ) {
          continue;
        }
      } else {
        if (note.scopeDir !== "global" && note.scopeDir !== "project") {
          continue;
        }
        if (
          note.scopeDir === "global" &&
          expectedCategoryDir &&
          note.categoryDir !== expectedCategoryDir
        ) {
          continue;
        }
      }

      if (sinceDate && (!note.created || note.created < sinceDate)) {
        continue;
      }

      if (requiredTags.length > 0) {
        const hasAllTags = requiredTags.every(
          (t) => note.tags.includes(t) || note.tagTokens.has(t),
        );
        if (!hasAllTags) continue;
      }

      let rawScore = 0;
      let termHits = 0;

      for (const term of queryTerms) {
        const idf = termIdfs.get(term) ?? 1;
        const variant = getSingularPluralVariant(term);

        const lookupTf = (
          tfMap: Map<string, number>,
        ): { count: number; factor: number } => {
          const exact = tfMap.get(term) ?? 0;
          if (exact > 0) return { count: exact, factor: 1.0 };
          if (variant) {
            const alt = tfMap.get(variant) ?? 0;
            if (alt > 0) return { count: alt, factor: 0.85 };
          }
          return { count: 0, factor: 1.0 };
        };

        const titleHit = lookupTf(note.titleTf);
        const hasExactTag = note.tagTokens.has(term);
        const hasVariantTag =
          !hasExactTag && variant ? note.tagTokens.has(variant) : false;
        const pillarHit = lookupTf(note.pillarTf);
        const bodyHit = lookupTf(note.bodyTf);

        if (
          titleHit.count > 0 ||
          hasExactTag ||
          hasVariantTag ||
          pillarHit.count > 0 ||
          bodyHit.count > 0
        ) {
          termHits += 1;
          const tagScore = hasExactTag ? 2.5 : hasVariantTag ? 2.1 : 0;
          const fieldScore =
            4.0 *
              titleHit.factor *
              bm25Tf(titleHit.count, Math.max(4, note.titleTokenCount), 6) +
            tagScore +
            2.0 *
              pillarHit.factor *
              bm25Tf(pillarHit.count, Math.max(10, note.pillarTokenCount), 40) +
            1.0 *
              bodyHit.factor *
              bm25Tf(bodyHit.count, note.bodyTokenCount, avgBodyTokens);
          rawScore += idf * fieldScore;
        }
      }

      if (rawScore > 0) {
        if (queryTerms.length >= 2 && normalizedPhrase.length >= 4) {
          if (note.titleNorm.includes(normalizedPhrase)) {
            rawScore += 3.0 * avgQueryIdf;
          } else if (note.bodyNorm.includes(normalizedPhrase)) {
            rawScore += 1.5 * avgQueryIdf;
          }
        }

        const coordinationFactor = Math.pow(termHits / queryTerms.length, 1.5);

        let scopeBoost = 1.0;
        if (searchScope === "all") {
          if (
            note.scopeDir === "project" &&
            note.projectDir === currentProject
          ) {
            scopeBoost = 1.35;
          } else if (note.scopeDir === "global") {
            scopeBoost = 1.1;
          }
        }

        let lifecycleFactor = 1.0;
        if (
          note.status === "superseded" ||
          note.status === "deprecated" ||
          note.status === "archived"
        ) {
          lifecycleFactor = 0.35;
        } else if (note.created) {
          const createdMs = Date.parse(note.created);
          if (!Number.isNaN(createdMs)) {
            const ageDays = Math.max(0, (todayMs - createdMs) / DAY_MS);
            if (ageDays <= 30) lifecycleFactor = 1.05;
            else if (ageDays <= 90) lifecycleFactor = 1.02;
          }
        }

        const finalScore =
          rawScore * coordinationFactor * scopeBoost * lifecycleFactor;

        const rawPillars = note.pillars;
        const symptom = includeFull
          ? rawPillars.symptom
          : truncatePillarText(rawPillars.symptom);
        const cause = includeFull
          ? rawPillars.cause
          : truncatePillarText(rawPillars.cause);
        const fix = includeFull
          ? rawPillars.fix
          : truncatePillarText(rawPillars.fix);
        const rule = includeFull
          ? rawPillars.rule
          : truncatePillarText(rawPillars.rule);

        let excerpt = "";
        if (!rule && !fix) {
          const lines = note.body
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(
              (l) => l.length > 0 && !l.startsWith("#") && !l.startsWith("---"),
            );

          let bestLineIdx = 0;
          let maxTermHits = 0;

          for (let i = 0; i < lines.length; i += 1) {
            const line = lines[i] ?? "";
            const lineTokens = new Set(tokenizeSearchTerms(line, false));
            let hits = 0;
            for (const t of queryTerms) {
              if (lineTokens.has(t)) hits += 1;
            }
            if (hits > maxTermHits) {
              maxTermHits = hits;
              bestLineIdx = i;
            }
          }
          excerpt = lines
            .slice(bestLineIdx, bestLineIdx + 3)
            .join(" ")
            .slice(0, includeFull ? 800 : 250);
        }

        allMatches.push({
          file: note.file,
          title: note.title,
          scopeLabel: scopeLabelFor(note),
          created: note.created,
          status: note.status,
          symptom,
          cause,
          fix,
          rule,
          excerpt,
          score: finalScore,
          termHits,
        });
      }
    }

    const strongMatches =
      queryTerms.length >= 2
        ? allMatches.filter((m) => m.termHits >= 2)
        : allMatches;
    const matches = strongMatches.length > 0 ? strongMatches : allMatches;
    matches.sort((a, b) => b.score - a.score);

    return {
      ok: true,
      query: params.query,
      scope: searchScope,
      project: currentProject,
      includeFull,
      totalMatches: matches.length,
      matches: matches.slice(0, maxResults),
      vaultMeta: {
        noteCount: idx.notes.size,
        projectHubs: idx.projectDirs.size,
      },
    };
  }

  /** Format a successful search result with head truncation applied. */
  formatRecallSearchResponse(
    searchRes: Extract<RecallSearchResult, { ok: true }>,
    vaultMeta: { noteCount: number; projectHubs: number } = searchRes.vaultMeta,
  ): { text: string; truncated: boolean } {
    if (searchRes.totalMatches === 0 && searchRes.matches.length === 0) {
      return {
        text: `No memory matched "${searchRes.query}". Retry once with broader synonyms or scope='all'; if you are unsure what memory exists, call obsidian_recall(mode='inventory'). Vault: ${vaultMeta.noteCount} notes (${vaultMeta.projectHubs} project hubs).`,
        truncated: false,
      };
    }

    const output = searchRes.matches
      .map((m, i) => {
        const metaParts = [m.scopeLabel];
        if (m.created) metaParts.push(m.created);
        if (m.status && m.status !== "active") metaParts.push(m.status);
        const lines = [
          `${i + 1}. **${m.title}** [${metaParts.join(" | ")}]`,
          `   - Path: \`${m.file}\``,
        ];
        if (m.rule) lines.push(`   - Rule: ${m.rule}`);
        if (m.fix) lines.push(`   - Fix: ${m.fix}`);
        if (m.symptom) lines.push(`   - Symptom: ${m.symptom}`);
        if (searchRes.includeFull && m.cause) {
          lines.push(`   - Cause: ${m.cause}`);
        }
        if (!m.rule && !m.fix && !m.symptom && m.excerpt) {
          lines.push(`   - Excerpt: ${m.excerpt}...`);
        }
        return lines.join("\n");
      })
      .join("\n\n");

    const rawResponseText = `Found ${searchRes.totalMatches} Obsidian memory note(s) matching "${searchRes.query}" (showing top ${searchRes.matches.length}):\n\n${output}`;
    const truncation = truncateHead(rawResponseText, {
      maxBytes: DEFAULT_MAX_BYTES,
      maxLines: DEFAULT_MAX_LINES,
    });
    const text = truncation.truncated
      ? `${truncation.content}\n\n[Output truncated. Narrow the query, lower limit, or use mode='recent'.]`
      : truncation.content;
    return { text, truncated: truncation.truncated };
  }

  /** Build the `inventory` or `recent` report for `obsidian_recall`. */
  async buildVaultReport(
    mode: "inventory" | "recent",
    cwd: string = process.cwd(),
    limit = 10,
    explicitProject?: string,
  ): Promise<
    | { ok: false; error: string }
    | {
        ok: true;
        text: string;
        truncated: boolean;
        structured: VaultReportStructured;
      }
  > {
    try {
      const readable = await this.assertVaultReadable();
      if (!readable.ok) {
        return readable;
      }

      const trimmedProject = explicitProject?.trim();
      const [idx, aliases, detectedProject] = await Promise.all([
        this.ensureVaultIndex(false),
        this.projectResolver.loadProjectAliases(),
        trimmedProject
          ? Promise.resolve(trimmedProject)
          : this.projectResolver.detectProject(cwd),
      ]);
      const currentProject = resolveProjectName(
        trimmedProject || detectedProject,
        Array.from(idx.projectDirs),
        aliases,
      ).resolved;

      const categories = new Map<string, number>();
      let globalCount = 0;
      const allNotes: IndexedNote[] = [];
      for (const note of idx.notes.values()) {
        allNotes.push(note);
        if (note.scopeDir === "global") {
          globalCount += 1;
          const cat = note.categoryDir ?? "other";
          categories.set(cat, (categories.get(cat) ?? 0) + 1);
        }
      }

      const categoryList = Array.from(categories.entries())
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

      const topHubs = Array.from(idx.projectDirs)
        .map((name) => ({ name, count: idx.projectCounts.get(name) ?? 0 }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
        .slice(0, 15);

      const recentNotes = allNotes
        .slice()
        .sort(
          (a, b) =>
            (b.created ?? "").localeCompare(a.created ?? "") ||
            b.mtimeMs - a.mtimeMs ||
            a.title.localeCompare(b.title),
        )
        .slice(0, Math.max(1, Math.min(limit, 25)));

      const recent = recentNotes.map((note) => ({
        title: note.title,
        scopeLabel: scopeLabelFor(note),
        created: note.created,
      }));

      const structured: VaultReportStructured = {
        mode,
        query: "",
        scope: "all",
        project: currentProject,
        totalMatches: mode === "recent" ? recent.length : idx.notes.size,
        returnedMatches: recent.length,
        inventory: {
          totalNotes: idx.notes.size,
          global: globalCount,
          categories: categoryList,
          projectHubs: idx.projectDirs.size,
          currentProject,
          currentProjectNotes: idx.projectCounts.get(currentProject) ?? 0,
          topHubs,
          recent,
        },
        matches: [],
      };

      let rawText: string;
      if (mode === "inventory") {
        const catStr = categoryList
          .map((c) => `${c.name}: ${c.count}`)
          .join(", ");
        const hubStr = topHubs.map((h) => `${h.name} (${h.count})`).join(", ");
        const recentStr = recentNotes
          .slice(0, 5)
          .map(
            (n) =>
              `${n.title} [${scopeLabelFor(n)}${n.created ? ` | ${n.created}` : ""}]`,
          )
          .join("\n- ");
        rawText = [
          `Obsidian memory inventory (${idx.notes.size} notes):`,
          `- Global: ${globalCount}${catStr ? ` (${catStr})` : ""}`,
          `- Project hubs: ${idx.projectDirs.size}`,
          `- This workspace '${currentProject}': ${idx.projectCounts.get(currentProject) ?? 0} notes`,
          `- Top hubs: ${hubStr || "(none)"}`,
          recentStr
            ? `- Newest notes:\n- ${recentStr}`
            : "- Newest notes: (none)",
          "Next: obsidian_recall(query=...) for ranked matches, or mode='recent' for the full newest list.",
        ].join("\n");
      } else {
        const lines = recentNotes.map((note, i) => {
          const meta = [scopeLabelFor(note)];
          if (note.created) meta.push(note.created);
          const ruleLine = note.pillars.rule
            ? `\n   - Rule: ${truncatePillarText(note.pillars.rule)}`
            : "";
          return `${i + 1}. **${note.title}** [${meta.join(" | ")}]${ruleLine}`;
        });
        rawText =
          recentNotes.length === 0
            ? "Obsidian memory is empty."
            : `Newest ${recentNotes.length} Obsidian memory note(s):\n\n${lines.join("\n\n")}`;
      }

      const truncation = truncateHead(rawText, {
        maxBytes: DEFAULT_MAX_BYTES,
        maxLines: DEFAULT_MAX_LINES,
      });
      const text = truncation.truncated
        ? `${truncation.content}\n\n[Output truncated. Lower limit or narrow the report.]`
        : truncation.content;
      return { ok: true, text, truncated: truncation.truncated, structured };
    } catch (error) {
      return {
        ok: false,
        error: `Failed to build vault report: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /** Build the `stats` or `doctor` health diagnostic report for `obsidian_recall`. */
  async buildVaultDiagnostics(mode: "stats" | "doctor"): Promise<
    | { ok: false; error: string }
    | {
        ok: true;
        text: string;
        truncated: boolean;
        structured: VaultDiagnosticsStructured;
      }
  > {
    try {
      const readable = await this.assertVaultReadable();
      if (!readable.ok) {
        return readable;
      }

      const idx = await this.ensureVaultIndex(false);
      let globalCount = 0;
      let projectNotes = 0;
      const catCounts = new Map<string, number>();

      let missingRuleAndFix = 0;
      let legacyFooters = 0;
      let mixedCaseTags = 0;
      let superseded = 0;
      const missingRuleAndFixPaths: string[] = [];
      const legacyFooterPaths: string[] = [];
      const mixedCaseTagPaths: string[] = [];
      const supersededPaths: string[] = [];
      const titleBuckets = new Map<string, { title: string; files: string[] }>();

      for (const note of idx.notes.values()) {
        if (note.scopeDir === "global") {
          globalCount += 1;
          const cat = note.categoryDir ?? "other";
          catCounts.set(cat, (catCounts.get(cat) ?? 0) + 1);
        } else if (note.scopeDir === "project") {
          projectNotes += 1;
        }

        if (mode === "doctor") {
          if (!note.pillars.rule && !note.pillars.fix) {
            missingRuleAndFix += 1;
            missingRuleAndFixPaths.push(note.relPath);
          }
          if (note.hasLegacyFooter) {
            legacyFooters += 1;
            legacyFooterPaths.push(note.relPath);
          }
          if (note.hasMixedCaseTag) {
            mixedCaseTags += 1;
            mixedCaseTagPaths.push(note.relPath);
          }
          if (
            note.status === "superseded" ||
            note.status === "deprecated" ||
            note.status === "archived"
          ) {
            superseded += 1;
            supersededPaths.push(note.relPath);
          }
          const tKey = note.titleLower.trim();
          const bucket = titleBuckets.get(tKey);
          if (bucket) {
            bucket.files.push(note.relPath);
          } else {
            titleBuckets.set(tKey, { title: note.title, files: [note.relPath] });
          }
        }
      }

      const categories = Array.from(catCounts.entries())
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

      const projects = Array.from(idx.projectDirs)
        .map((name) => ({
          name,
          count: idx.projectCounts.get(name) ?? 0,
        }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
      const singleNoteHubNames = projects
        .filter((p) => p.count === 1)
        .map((p) => p.name);
      const singleNoteHubs = singleNoteHubNames.length;
      const topHubs = projects.slice(0, 15);

      const DOCTOR_DETAIL_LIMIT = 20;
      const duplicateTitleGroups: Array<{ title: string; files: string[] }> = [];
      let duplicateTitles = 0;
      if (mode === "doctor") {
        for (const bucket of titleBuckets.values()) {
          if (bucket.files.length > 1) {
            duplicateTitles += 1;
            duplicateTitleGroups.push({
              title: bucket.title,
              files: bucket.files.slice().sort(),
            });
          }
        }
        duplicateTitleGroups.sort((a, b) => a.title.localeCompare(b.title));
        duplicateTitleGroups.splice(DOCTOR_DETAIL_LIMIT);
      }

      const structured: VaultDiagnosticsStructured = {
        mode,
        totalNotes: idx.notes.size,
        global: globalCount,
        categories,
        projectNotes,
        projectHubs: projects.length,
        singleNoteHubs,
        topHubs,
        ...(mode === "doctor"
          ? {
              doctor: {
                duplicateTitles,
                missingRuleAndFix,
                legacyFooters,
                mixedCaseTags,
                superseded,
                singleNoteHubs,
              },
              doctorDetails: {
                duplicateTitles: duplicateTitleGroups,
                missingRuleAndFix: missingRuleAndFixPaths
                  .sort()
                  .slice(0, DOCTOR_DETAIL_LIMIT),
                legacyFooters: legacyFooterPaths
                  .sort()
                  .slice(0, DOCTOR_DETAIL_LIMIT),
                mixedCaseTags: mixedCaseTagPaths
                  .sort()
                  .slice(0, DOCTOR_DETAIL_LIMIT),
                superseded: supersededPaths
                  .sort()
                  .slice(0, DOCTOR_DETAIL_LIMIT),
                singleNoteHubs: singleNoteHubNames.slice(0, DOCTOR_DETAIL_LIMIT),
              },
            }
          : {}),
      };

      let rawText: string;
      if (mode === "stats") {
        const top5 = projects
          .slice(0, 5)
          .map((p) => `${p.name}(${p.count})`)
          .join(", ");
        const catStr = categories
          .map((c) => `${c.name}:${c.count}`)
          .join(", ");
        rawText = `Obsidian Stats: ${idx.notes.size} notes | global=${globalCount}${catStr ? ` (${catStr})` : ""} | projects=${projectNotes} across ${projects.length} hubs (${singleNoteHubs} single-note) | Top: ${top5 || "(none)"}`;
      } else {
        const detailLines: string[] = [];
        const formatSample = (label: string, items: string[], total: number): void => {
          if (items.length === 0) return;
          const suffix = total > items.length ? ` (+${total - items.length} more)` : "";
          detailLines.push(`- ${label}: ${items.join(", ")}${suffix}`);
        };
        if (duplicateTitleGroups.length > 0) {
          formatSample(
            "Duplicate titles",
            duplicateTitleGroups.map((g) => `"${g.title}" [${g.files.join(", ")}]`),
            duplicateTitles,
          );
        }
        formatSample(
          "Missing rule & fix",
          structured.doctorDetails?.missingRuleAndFix ?? [],
          missingRuleAndFix,
        );
        formatSample(
          "Legacy footers",
          structured.doctorDetails?.legacyFooters ?? [],
          legacyFooters,
        );
        formatSample(
          "Mixed-case tags",
          structured.doctorDetails?.mixedCaseTags ?? [],
          mixedCaseTags,
        );
        formatSample(
          "Superseded/deprecated",
          structured.doctorDetails?.superseded ?? [],
          superseded,
        );
        formatSample(
          "Single-note hubs",
          structured.doctorDetails?.singleNoteHubs ?? [],
          singleNoteHubs,
        );
        const header = `Obsidian Doctor (${idx.notes.size} notes): dupTitles=${duplicateTitles}, missingRuleAndFix=${missingRuleAndFix}, legacyFooters=${legacyFooters}, mixedCaseTags=${mixedCaseTags}, superseded=${superseded}, singleNoteHubs=${singleNoteHubs}`;
        rawText =
          detailLines.length > 0
            ? `${header}\n${detailLines.join("\n")}`
            : header;
      }

      const truncation = truncateHead(rawText, {
        maxBytes: DEFAULT_MAX_BYTES,
        maxLines: DEFAULT_MAX_LINES,
      });
      const text = truncation.truncated
        ? `${truncation.content}\n\n[Output truncated at limit.]`
        : truncation.content;
      return {
        ok: true,
        text,
        truncated: truncation.truncated,
        structured,
      };
    } catch (error) {
      return {
        ok: false,
        error: `Failed to build vault diagnostics: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /** Return built-in and `.aliases.json` project routing aliases for `mode="aliases"`. */
  async buildAliasesReport(): Promise<
    | { ok: false; error: string }
    | {
        ok: true;
        text: string;
        truncated: boolean;
        structured: VaultAliasesStructured;
      }
  > {
    try {
      const readable = await this.assertVaultReadable();
      if (!readable.ok) {
        return readable;
      }

      const useBuiltin = shouldUseBuiltinAliases();
      const aliasesMap = await this.projectResolver.loadProjectAliases();
      const aliases = Object.entries(aliasesMap)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([alias, target]) => ({
          alias,
          target,
          source:
            useBuiltin &&
            Object.hasOwn(KNOWN_PROJECT_ALIASES, alias) &&
            KNOWN_PROJECT_ALIASES[alias] === target
              ? ("built-in" as const)
              : ("custom" as const),
        }));

      const rawText =
        aliases.length === 0
          ? "No project aliases configured."
          : [
              `Obsidian Project Aliases (${aliases.length}):`,
              ...aliases.map(
                (a) => `- ${a.alias} -> ${a.target} [${a.source}]`,
              ),
            ].join("\n");

      const truncation = truncateHead(rawText, {
        maxBytes: DEFAULT_MAX_BYTES,
        maxLines: DEFAULT_MAX_LINES,
      });
      const text = truncation.truncated
        ? `${truncation.content}\n\n[Output truncated at limit.]`
        : truncation.content;
      return {
        ok: true,
        text,
        truncated: truncation.truncated,
        structured: {
          mode: "aliases",
          totalAliases: aliases.length,
          aliases,
        },
      };
    } catch (error) {
      return {
        ok: false,
        error: `Failed to load project aliases: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /**
   * Read the full raw Markdown contents of a scoped vault note identified by
   * its vault-relative POSIX path, rejecting traversal, hidden paths, templates, and symlinks outside the vault.
   */
  async readRawNote(relPath: string): Promise<
    | { ok: false; error: string }
    | { ok: true; relPath: string; content: string }
  > {
    const readable = await this.assertVaultReadable();
    if (!readable.ok) {
      return readable;
    }

    let decodedRaw: string;
    try {
      decodedRaw = decodeURIComponent(relPath);
    } catch {
      return {
        ok: false,
        error: `Malformed URI encoding in note resource path: "${relPath}".`,
      };
    }

    const decoded = decodedRaw.replace(/\\/g, "/").replace(/^\/+/, "");
    const segments = decoded.split("/").filter(Boolean);
    if (
      segments.length < 3 ||
      (segments[0] !== "global" && segments[0] !== "projects") ||
      segments.some((s) => s === "." || s === ".." || s.startsWith("."))
    ) {
      return {
        ok: false,
        error: `Invalid note resource path: "${relPath}". Expected global/<category>/<note>.md or projects/<project>/<note>.md.`,
      };
    }

    const normalizedRel = segments.join("/");
    if (!normalizedRel.endsWith(".md")) {
      return {
        ok: false,
        error: `Note resource must reference a Markdown (.md) file: "${normalizedRel}".`,
      };
    }

    const targetPath = resolve(this.vaultPath, ...segments);
    const relFromVault = relative(this.vaultPath, targetPath);
    if (
      !relFromVault ||
      relFromVault.startsWith("..") ||
      isAbsolute(relFromVault) ||
      isTemplatePath(this.vaultPath, targetPath)
    ) {
      return {
        ok: false,
        error: `Note path is outside allowed vault scope: "${normalizedRel}".`,
      };
    }

    try {
      const [vaultReal, targetReal] = await Promise.all([
        realpathAsync(this.vaultPath),
        realpathAsync(targetPath),
      ]);
      const realRel = relative(vaultReal, targetReal);
      const realSegments = realRel.split(/[\\/]/).filter(Boolean);
      if (
        !realRel ||
        realRel.startsWith("..") ||
        isAbsolute(realRel) ||
        realSegments.length < 3 ||
        (realSegments[0] !== "global" && realSegments[0] !== "projects") ||
        realSegments.some((s) => s === "." || s === ".." || s.startsWith(".")) ||
        isTemplatePath(vaultReal, targetReal)
      ) {
        return {
          ok: false,
          error: `Refusing to read note outside allowed vault scope: "${normalizedRel}".`,
        };
      }

      const st = await statAsync(targetReal);
      if (!st.isFile()) {
        return { ok: false, error: `Note path is not a file: "${normalizedRel}".` };
      }
      if (st.size > MAX_NOTE_BYTES) {
        return {
          ok: false,
          error: `Note exceeds MAX_NOTE_BYTES (${MAX_NOTE_BYTES}): "${normalizedRel}".`,
        };
      }

      const content = await readFileAsync(targetReal, "utf8");
      return { ok: true, relPath: normalizedRel, content };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      return {
        ok: false,
        error:
          code === "ENOENT"
            ? `Memory note not found: "${normalizedRel}".`
            : `Failed to read memory note "${normalizedRel}": ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /** Return up to `limit` matching vault-relative note paths for URI template autocomplete. */
  async completeNoteRelPaths(prefix: string, limit = 25): Promise<string[]> {
    const idx = await this.ensureVaultIndex(false);
    const needle = prefix.trim().toLowerCase();
    const matches: string[] = [];
    for (const note of idx.notes.values()) {
      const posixRel = note.relPath.replace(/\\/g, "/");
      if (!needle || posixRel.toLowerCase().includes(needle)) {
        matches.push(posixRel);
      }
    }
    matches.sort();
    return matches.slice(0, limit);
  }
}

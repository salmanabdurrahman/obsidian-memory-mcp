import { randomUUID } from "node:crypto";
import {
  mkdir as mkdirAsync,
  readdir as readdirAsync,
  readFile as readFileAsync,
  rename as renameAsync,
  unlink as unlinkAsync,
  writeFile as writeFileAsync,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { GLOBAL_SUBDIR } from "./config.js";
import {
  cleanPillarText,
  cleanTagsInput,
  escapeRegExp,
  extractCustomFrontmatterBlocks,
  formatLocalDate,
  parseCreatedDateFromNote,
  parseStatusFromNote,
  parseTitleFromNote,
  slugify,
} from "./markdown.js";
import {
  resolveProjectName,
  sanitizeProjectName,
  searchProjects,
} from "./project-resolver.js";
import type {
  IndexedNote,
  NoteStatus,
  ObserveNoteInput,
  ObserveNoteResult,
} from "./types.js";
import type { VaultIndexManager } from "./vault-index.js";

/**
 * Find up to 3 notes in `targetDir` whose slug or title closely overlaps `cleanTitle`
 * (Jaccard token similarity >= 0.65), excluding `excludePath`.
 */
export async function findSimilarNotesInDir(
  targetDir: string,
  cleanTitle: string,
  slug: string,
  excludePath?: string,
  indexedNotes?: Map<string, IndexedNote>,
): Promise<Array<{ filename: string; title: string }>> {
  let entries: string[];
  try {
    entries = (await readdirAsync(targetDir)).filter(
      (name) => name.endsWith(".md") && !name.startsWith("."),
    );
  } catch {
    return [];
  }

  const tokenize = (s: string): Set<string> =>
    new Set(
      s
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
        .split(/\s+/)
        .filter((w) => w.length >= 3),
    );

  const targetWords = tokenize(cleanTitle);
  const similar: Array<{ filename: string; title: string }> = [];

  for (const name of entries) {
    const fullPath = join(targetDir, name);
    if (excludePath && fullPath === excludePath) continue;

    const noteSlug = name
      .replace(/^\d{4}-\d{2}-\d{2}-/, "")
      .replace(/-\d+\.md$/, ".md")
      .replace(/\.md$/, "");

    if (noteSlug === slug) {
      let existingTitle = indexedNotes?.get(fullPath)?.title ?? cleanTitle;
      if (!indexedNotes?.has(fullPath)) {
        try {
          existingTitle = parseTitleFromNote(
            await readFileAsync(fullPath, "utf8"),
            name,
          );
        } catch {
          // Keep fallback
        }
      }
      similar.push({ filename: name, title: existingTitle });
      continue;
    }

    if (targetWords.size < 2) continue;

    // Pre-filter via filename slug words to avoid reading unrelated files
    const slugWords = tokenize(noteSlug);
    if (slugWords.size < 2) continue;
    let slugIntersection = 0;
    for (const w of targetWords) {
      if (slugWords.has(w)) slugIntersection += 1;
    }
    const slugUnion = targetWords.size + slugWords.size - slugIntersection;
    if (slugUnion === 0 || slugIntersection / slugUnion < 0.4) {
      continue;
    }

    try {
      let existingTitle = indexedNotes?.get(fullPath)?.title;
      if (existingTitle === undefined) {
        const raw = await readFileAsync(fullPath, "utf8");
        existingTitle = parseTitleFromNote(raw, "");
      }
      if (!existingTitle) continue;

      const existingWords = tokenize(existingTitle);
      if (existingWords.size < 2) continue;

      let intersection = 0;
      for (const w of targetWords) {
        if (existingWords.has(w)) intersection += 1;
      }
      const union = targetWords.size + existingWords.size - intersection;
      if (union > 0 && intersection / union >= 0.65) {
        similar.push({ filename: name, title: existingTitle });
      }
    } catch {
      // Ignore unreadable note
    }
  }

  return similar.slice(0, 3);
}

const MANAGED_FRONTMATTER_KEYS: ReadonlySet<string> = new Set([
  "type",
  "title",
  "tags",
  "created",
  "scope",
  "category",
  "project",
  "observed_at",
  "status",
]);

const VALID_NOTE_STATUSES: ReadonlySet<string> = new Set<NoteStatus>([
  "active",
  "superseded",
  "deprecated",
  "archived",
]);

/**
 * Locate the most recent existing note in `targetDir` matching `slug`, versioned `slug-<n>`,
 * or case-insensitive `cleanTitle`.
 */
export async function findExistingNotePath(
  targetDir: string,
  slug: string,
  cleanTitle: string,
  indexedNotes?: Map<string, IndexedNote>,
): Promise<string | null> {
  let entries: string[];
  try {
    entries = (await readdirAsync(targetDir)).filter(
      (name) => name.endsWith(".md") && !name.startsWith("."),
    );
  } catch {
    return null;
  }

  if (slug !== "note") {
    const exactSlugRegex = new RegExp(
      `^\\d{4}-\\d{2}-\\d{2}-${escapeRegExp(slug)}\\.md$`,
    );
    const exactMatches = entries
      .filter((name) => exactSlugRegex.test(name))
      .sort();
    const latestExact = exactMatches[exactMatches.length - 1];
    if (latestExact !== undefined) {
      return join(targetDir, latestExact);
    }

    const versionedSlugRegex = new RegExp(
      `^\\d{4}-\\d{2}-\\d{2}-${escapeRegExp(slug)}-(\\d+)\\.md$`,
    );
    const versionedMatches = entries
      .filter((name) => versionedSlugRegex.test(name))
      .sort((a, b) => {
        const dateCmp = a.slice(0, 10).localeCompare(b.slice(0, 10));
        if (dateCmp !== 0) return dateCmp;
        const aNum = Number(a.match(versionedSlugRegex)?.[1] ?? 0);
        const bNum = Number(b.match(versionedSlugRegex)?.[1] ?? 0);
        return aNum - bNum;
      });
    const latestVersioned = versionedMatches[versionedMatches.length - 1];
    if (latestVersioned !== undefined) {
      return join(targetDir, latestVersioned);
    }
  }

  const targetTitleLower = cleanTitle.toLowerCase();
  const titleMatches: string[] = [];
  for (const name of entries) {
    const fullPath = join(targetDir, name);
    try {
      const cached = indexedNotes?.get(fullPath);
      const existingTitle = cached
        ? cached.title
        : parseTitleFromNote(await readFileAsync(fullPath, "utf8"), "");
      if (existingTitle.toLowerCase() === targetTitleLower) {
        titleMatches.push(name);
      }
    } catch {
      // Ignore unreadable candidate
    }
  }
  if (titleMatches.length > 0) {
    titleMatches.sort();
    const latestTitle = titleMatches[titleMatches.length - 1];
    if (latestTitle !== undefined) {
      return join(targetDir, latestTitle);
    }
  }

  return null;
}

/** Write `content` to a unique temp file (`flag: "wx"`) and atomically rename into `filePath`. */
export async function writeFileAtomically(
  filePath: string,
  content: string,
): Promise<void> {
  const dir = dirname(filePath);
  const tempPath = join(
    dir,
    `.tmp-${process.pid}-${randomUUID().slice(0, 8)}.md`,
  );
  try {
    await writeFileAsync(tempPath, content, { encoding: "utf8", flag: "wx" });
    await renameAsync(tempPath, filePath);
  } catch (err) {
    try {
      await unlinkAsync(tempPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

/**
 * Serialized 4-pillar Markdown note writer that protects against parallel tool-call races
 * and updates the shared {@link VaultIndexManager} immediately after persisting.
 */
export class NoteWriter {
  private readonly indexManager: VaultIndexManager;
  private readonly directoryQueues = new Map<string, Promise<unknown>>();

  constructor(indexManager: VaultIndexManager) {
    this.indexManager = indexManager;
  }

  private withWriteQueue<T>(
    queueKey: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = this.directoryQueues.get(queueKey) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    const cleanup = next.then(
      () => {
        if (this.directoryQueues.get(queueKey) === cleanup) {
          this.directoryQueues.delete(queueKey);
        }
      },
      () => {
        if (this.directoryQueues.get(queueKey) === cleanup) {
          this.directoryQueues.delete(queueKey);
        }
      },
    );
    this.directoryQueues.set(queueKey, cleanup);
    return next;
  }

  /** Wait for all currently queued write operations to finish. */
  async flush(): Promise<void> {
    if (this.directoryQueues.size === 0) return;
    await Promise.allSettled(Array.from(this.directoryQueues.values()));
  }

  /** Format, deduplicate, and persist a 4-pillar memory note to the Obsidian vault. */
  async observeNote(
    params: ObserveNoteInput,
    defaultCwd: string = process.cwd(),
  ): Promise<ObserveNoteResult> {
    const scope = params.scope ?? "project";
    const category = params.category ?? "gotcha";
    const activeCwd = params.cwd?.trim() || defaultCwd;
    const explicitProject = params.project?.trim();
    const isProjectScope = scope === "project";

    const cleanTitle =
      params.title.replace(/[\r\n]+/g, " ").trim() || "Untitled Observation";
    const cleanPattern = cleanPillarText(params.pattern, "Symptom|Pattern");
    const cleanCause = cleanPillarText(params.cause, "Root Cause|Cause");
    const cleanFix = cleanPillarText(params.fix, "Resolution|Fix");
    const cleanRule = cleanPillarText(
      params.prevention_rule,
      "Rule|Prevention Rule",
    );
    if (!cleanPattern || !cleanCause || !cleanFix || !cleanRule) {
      const missing = [
        !cleanPattern ? "pattern" : null,
        !cleanCause ? "cause" : null,
        !cleanFix ? "fix" : null,
        !cleanRule ? "prevention_rule" : null,
      ].filter((field): field is string => field !== null);
      throw new Error(
        `Observation pillar(s) must not be empty: ${missing.join(", ")}`,
      );
    }

    const queueKey =
      scope === "project"
        ? "__project_scope__"
        : resolve(
            join(
              this.indexManager.vaultPath,
              "global",
              GLOBAL_SUBDIR[category] ?? "gotchas",
            ),
          );

    return this.withWriteQueue(queueKey, async () => {
      const [latestIdx, diskProjectDirs, aliases, detectedProject] =
        await Promise.all([
          this.indexManager.ensureVaultIndex(false),
          isProjectScope
            ? this.indexManager.readProjectDirsFromDisk()
            : Promise.resolve(new Set<string>()),
          isProjectScope
            ? this.indexManager.projectResolver.loadProjectAliases()
            : Promise.resolve<Record<string, string>>({}),
          isProjectScope
            ? explicitProject
              ? Promise.resolve(explicitProject)
              : this.indexManager.projectResolver.detectProject(activeCwd)
            : Promise.resolve("global"),
        ]);

      const knownProjectDirs = new Set<string>(latestIdx.projectDirs);
      for (const dir of diskProjectDirs) {
        knownProjectDirs.add(dir);
      }

      const rawProject = explicitProject || detectedProject;
      const projectResolution = isProjectScope
        ? resolveProjectName(
            rawProject,
            Array.from(knownProjectDirs),
            aliases,
          )
        : {
            resolved: explicitProject
              ? sanitizeProjectName(explicitProject)
              : "global",
            autoRouted: false,
            isNew: false,
            original: rawProject,
          };
      const projectName = projectResolution.resolved;

      const scopeRoot = resolve(
        this.indexManager.vaultPath,
        isProjectScope ? "projects" : "global",
      );
      const targetDir = resolve(
        scopeRoot,
        isProjectScope
          ? projectName
          : (GLOBAL_SUBDIR[category] ?? "gotchas"),
      );
      const relTarget = relative(scopeRoot, targetDir);
      if (
        !relTarget ||
        relTarget.startsWith("..") ||
        isAbsolute(relTarget)
      ) {
        throw new Error(
          `Resolved target directory escapes vault scope: ${targetDir}`,
        );
      }

      const previousProjects = isProjectScope
        ? Array.from(knownProjectDirs)
            .map((name) => ({
              name,
              count: latestIdx.projectCounts.get(name) ?? 0,
            }))
            .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
        : [];

      const now = new Date();
      const today = formatLocalDate(now);
      const timestamp = now.toISOString();
      const slug = slugify(cleanTitle);

      await mkdirAsync(targetDir, { recursive: true });

      const rawTags = cleanTagsInput(params.tags);
      const tagsList: string[] = [];
      const seenTagsLower = new Set<string>();
      const pushUniqueTag = (tag: string): void => {
        const lowerTag = tag.toLowerCase();
        if (!seenTagsLower.has(lowerTag)) {
          seenTagsLower.add(lowerTag);
          tagsList.push(lowerTag);
        }
      };
      for (const t of rawTags) {
        pushUniqueTag(t);
      }
      pushUniqueTag(scope);
      if (scope === "global") {
        pushUniqueTag(category);
      }
      if (scope === "project") {
        pushUniqueTag(projectName);
      }

      const safeTitle = JSON.stringify(cleanTitle);
      const tagYaml = tagsList
        .map((t) => `  - ${JSON.stringify(t.trim())}`)
        .join("\n");

      const baseFilename = `${today}-${slug}`;
      let filePath = join(targetDir, `${baseFilename}.md`);
      let saved = false;
      let isUpdate = false;
      let collisionPathUsed = false;
      let createdDate = today;
      let existingStatus: NoteStatus | undefined;
      let customFrontmatterBlocks: string[] = [];

      if (params.overwrite) {
        const existingPath = await findExistingNotePath(
          targetDir,
          slug,
          cleanTitle,
          latestIdx.notes,
        );
        if (existingPath) {
          filePath = existingPath;
          isUpdate = true;
          const cachedNote = latestIdx.notes.get(existingPath);
          if (cachedNote?.created) {
            createdDate = cachedNote.created;
          }
          try {
            const existingRaw = await readFileAsync(existingPath, "utf8");
            if (!cachedNote?.created) {
              createdDate = parseCreatedDateFromNote(existingRaw) ?? today;
            }
            const parsedStatus = parseStatusFromNote(existingRaw);
            if (parsedStatus && VALID_NOTE_STATUSES.has(parsedStatus)) {
              existingStatus = parsedStatus as NoteStatus;
            }
            customFrontmatterBlocks = extractCustomFrontmatterBlocks(
              existingRaw,
              MANAGED_FRONTMATTER_KEYS,
            );
          } catch {
            if (!cachedNote?.created) {
              createdDate = today;
            }
          }
        }
      }

      const effectiveStatus: NoteStatus | undefined =
        params.status ?? existingStatus;
      const customFmLines =
        customFrontmatterBlocks.length > 0
          ? `${customFrontmatterBlocks.join("\n")}\n`
          : "";
      const statusFmLine = effectiveStatus
        ? `status: ${JSON.stringify(effectiveStatus)}\n`
        : "";

      const content = `---
type: memory-lesson
title: ${safeTitle}
tags:
${tagYaml}
created: ${createdDate}
scope: ${JSON.stringify(scope)}
${scope === "global" ? `category: ${JSON.stringify(category)}\n` : ""}${scope === "project" ? `project: ${JSON.stringify(projectName)}\n` : ""}${statusFmLine}${customFmLines}observed_at: ${JSON.stringify(timestamp)}
---

# ${cleanTitle}

## Pattern
- **Symptom**: ${cleanPattern}

## Cause
- **Root Cause**: ${cleanCause}

## Fix
- **Resolution**: ${cleanFix}

## Prevention Rule
- **Rule**: ${cleanRule}
`;

      if (isUpdate) {
        await writeFileAtomically(filePath, content);
        saved = true;
      } else {
        for (let counter = 0; counter < 25; counter += 1) {
          const candidate =
            counter === 0
              ? filePath
              : join(targetDir, `${baseFilename}-${counter}.md`);
          try {
            await writeFileAsync(candidate, content, {
              encoding: "utf8",
              flag: "wx",
            });
            filePath = candidate;
            saved = true;
            collisionPathUsed = counter > 0;
            break;
          } catch (writeErr) {
            if ((writeErr as NodeJS.ErrnoException)?.code === "EEXIST") {
              continue;
            }
            throw writeErr;
          }
        }
      }

      if (!saved) {
        throw new Error(
          `Failed to allocate a unique file path for note: ${baseFilename}`,
        );
      }

      await this.indexManager.upsertNoteInIndex(filePath, content);

      const notices: string[] = [];
      if (scope === "project" && projectResolution.autoRouted) {
        notices.push(
          `Target project '${projectResolution.original}' was auto-routed to existing '${projectResolution.resolved}' to prevent folder fragmentation.`,
        );
      } else if (scope === "project" && projectResolution.isNew) {
        const similar = searchProjects(
          projectResolution.resolved,
          previousProjects,
          true,
        ).filter((p) => p.name !== projectResolution.resolved);

        if (similar.length > 0) {
          notices.push(
            `Created NEW project directory '${projectResolution.resolved}'. Did you mean an existing project hub: ${similar.map((s) => `'${s.name}'`).join(", ")}? (Call obsidian_projects() to view all active project hubs).`,
          );
        } else {
          notices.push(
            `Created NEW project directory: '${projectResolution.resolved}'. Call obsidian_projects() to inspect existing project hubs.`,
          );
        }
      }

      if (isUpdate) {
        notices.push(
          "Existing note was updated with latest observation (overwrite=true).",
        );
      } else {
        if (collisionPathUsed) {
          notices.push(
            `Note with same title/date already existed. Saved versioned copy: ${basename(filePath)}. Pass overwrite=true to update the existing note.`,
          );
        }
        if (!params.overwrite) {
          const similarNotes = await findSimilarNotesInDir(
            targetDir,
            cleanTitle,
            slug,
            filePath,
            latestIdx.notes,
          );
          if (similarNotes.length > 0) {
            const listStr = similarNotes
              .map((s) => `'${s.filename}' ("${s.title}")`)
              .join(", ");
            notices.push(
              `Similar existing note(s) found in target scope: ${listStr}. Call obsidian_observe(overwrite=true) with the existing title to refine it instead of adding a near-duplicate.`,
            );
          }
        }
      }

      return {
        path: filePath,
        scope,
        ...(scope === "global" ? { category } : {}),
        project: projectName,
        isUpdate,
        autoRouted: projectResolution.autoRouted,
        isNewProject: projectResolution.isNew,
        notices,
        status: isUpdate ? "updated" : "saved",
        ...(effectiveStatus ? { noteStatus: effectiveStatus } : {}),
      };
    });
  }

  /** Render human-readable text output for a saved or updated memory observation. */
  formatObserveResponse(result: ObserveNoteResult): string {
    const noticeBlock =
      result.notices.length > 0
        ? `\n- Notices:\n${result.notices.map((n) => `  * ${n}`).join("\n")}`
        : "";
    return `Memory note saved directly to Obsidian Vault:\n- Path: ${result.path}\n- Scope: ${result.scope}${result.scope === "global" ? ` (${result.category ?? "gotcha"})` : ""}\n- Project: ${result.project}${noticeBlock}`;
  }
}

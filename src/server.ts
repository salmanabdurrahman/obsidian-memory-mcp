import {
  McpServer,
  ResourceTemplate,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import { RootsListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { stat as statAsync } from "node:fs/promises";
import { homedir } from "node:os";
import { parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  resolveVaultPath,
} from "./core/config.js";
import { truncateHead } from "./core/markdown.js";
import { NoteWriter } from "./core/note-writer.js";
import {
  isPiAgentPath,
  resolveProjectName,
  searchProjects,
} from "./core/project-resolver.js";
import { VaultIndexManager } from "./core/vault-index.js";

/** Configuration options for creating an Obsidian memory MCP server instance. */
export interface CreateMemoryServerOptions {
  vaultPath?: string;
  defaultCwd?: string;
  version?: string;
}

/** Created MCP server bundle including underlying core managers. */
export interface MemoryServerContext {
  server: McpServer;
  indexManager: VaultIndexManager;
  noteWriter: NoteWriter;
  vaultPath: string;
}

const projectCountSchema = z.object({
  name: z.string(),
  count: z.number().int(),
});

const categoryCountSchema = z.object({
  name: z.string(),
  count: z.number().int(),
});

const recallMatchSchema = z.object({
  title: z.string(),
  path: z.string(),
  scopeLabel: z.string(),
  created: z.string().nullable(),
  status: z.string().nullable(),
  rule: z.string(),
  fix: z.string(),
  symptom: z.string(),
  cause: z.string().optional(),
  score: z.number(),
});

const recentNoteSchema = z.object({
  title: z.string(),
  scopeLabel: z.string(),
  created: z.string().nullable(),
});

const noteStatusSchema = z.enum([
  "active",
  "superseded",
  "deprecated",
  "archived",
]);

const duplicateTitleGroupSchema = z.object({
  title: z.string(),
  files: z.array(z.string()),
});

const aliasEntrySchema = z.object({
  alias: z.string(),
  target: z.string(),
  source: z.enum(["built-in", "custom"]),
});

const SERVER_INSTRUCTIONS = [
  "obsidian_recall is a cheap local index read (<10 ms, no network). Call it before assuming—especially when starting work in a repo, touching unread code/config, debugging errors or flaky tests, choosing libraries/APIs/architecture, handling past-work references, or after user corrections.",
  "Query with 2-4 technical keywords (scope='all' default). If 0 matches occur, retry once with broader synonyms or scope='all', then call obsidian_recall(mode='inventory') before concluding no memory exists.",
  "Always pass cwd (active workspace path) or project on obsidian_recall and obsidian_observe so Git repository and worktree detection resolves the right hub (MCP Roots are used as fallback when supported).",
  "Route universal tool, runtime, OS, or workflow learnings to scope='global' (category='gotcha'|'preference'|'security'); route repo-specific architecture and schemas to scope='project'.",
  "Before obsidian_observe, recall the topic and pass overwrite=true to refine an existing note (or status='superseded' to retire an outdated one) instead of creating duplicates. Capture durable insights mid-task in clear technical English using the 4-pillar format.",
].join(" ");

/**
 * Create and configure an {@link McpServer} wired to `VaultIndexManager` and `NoteWriter`
 * for the target Obsidian memory vault.
 */
export function createMemoryServer(
  options: CreateMemoryServerOptions = {},
): MemoryServerContext {
  const vaultPath = resolveVaultPath(options.vaultPath);
  const defaultCwd = options.defaultCwd ?? process.cwd();
  const indexManager = new VaultIndexManager(vaultPath);
  const noteWriter = new NoteWriter(indexManager);

  const server = new McpServer(
    {
      name: "obsidian-memory",
      version: options.version ?? "0.1.0",
    },
    {
      instructions: SERVER_INSTRUCTIONS,
    },
  );

  let cachedRootCwd: string | null | undefined;
  let rootsGeneration = 0;
  let pendingRootsLookup: Promise<void> | null = null;
  server.server.setNotificationHandler(
    RootsListChangedNotificationSchema,
    () => {
      rootsGeneration += 1;
      cachedRootCwd = undefined;
    },
  );

  const isUnsafeFallbackCwd = (dir: string): boolean => {
    const resolved = resolve(dir);
    if (isPiAgentPath(resolved)) return false;
    return parse(resolved).root === resolved || resolved === resolve(homedir());
  };

  const fetchMcpRootCwd = async (): Promise<string | null> => {
    while (
      cachedRootCwd === undefined &&
      server.server.getClientCapabilities()?.roots
    ) {
      if (pendingRootsLookup) {
        await pendingRootsLookup;
        continue;
      }
      const startGen = rootsGeneration;
      let lookupFailed = false;
      const lookupPromise = (async () => {
        try {
          const { roots } = await server.server.listRoots(undefined, {
            timeout: 1_000,
          });
          let resolvedRoot: string | null = null;
          for (const root of roots) {
            if (!root.uri.startsWith("file://")) continue;
            try {
              const fsPath = fileURLToPath(root.uri);
              const st = await statAsync(fsPath);
              if (st.isDirectory()) {
                resolvedRoot = fsPath;
                break;
              }
            } catch {
              // Ignore unreachable root URI
            }
          }
          if (rootsGeneration === startGen) {
            cachedRootCwd = resolvedRoot;
          }
        } catch {
          lookupFailed = true;
        }
      })().finally(() => {
        if (pendingRootsLookup === lookupPromise) {
          pendingRootsLookup = null;
        }
      });
      pendingRootsLookup = lookupPromise;
      await lookupPromise;
      if (lookupFailed && rootsGeneration === startGen) {
        return null;
      }
    }
    return cachedRootCwd ?? null;
  };

  const resolveActiveCwd = async (
    explicitCwd?: string,
    explicitProject?: string,
  ): Promise<{
    cwd: string;
    source: "explicit" | "roots" | "default";
    unsafeDefault: boolean;
  }> => {
    const trimmedCwd = explicitCwd?.trim();
    if (trimmedCwd) {
      return { cwd: trimmedCwd, source: "explicit", unsafeDefault: false };
    }
    if (explicitProject?.trim()) {
      return { cwd: defaultCwd, source: "default", unsafeDefault: false };
    }
    const mcpRoot = await fetchMcpRootCwd();
    if (mcpRoot) {
      return {
        cwd: mcpRoot,
        source: "roots",
        unsafeDefault: isUnsafeFallbackCwd(mcpRoot),
      };
    }
    return {
      cwd: defaultCwd,
      source: "default",
      unsafeDefault: isUnsafeFallbackCwd(defaultCwd),
    };
  };

  // 1. Tool: obsidian_observe
  server.registerTool(
    "obsidian_observe",
    {
      title: "Obsidian Observe",
      description:
        "Save a structured memory note to the Obsidian Vault using the canonical 4-pillar format. " +
        "Requires no symlinks or per-repo setup. Automatically routes target projects to existing project directories to prevent fragmentation. " +
        "Recall the topic first and use overwrite=true to refine an existing note instead of creating a duplicate.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: z.object({
        title: z
          .string()
          .trim()
          .min(1, "title must not be empty")
          .describe("Concise title for the memory note in English (3-7 words)"),
        pattern: z
          .string()
          .trim()
          .min(1, "pattern must not be empty")
          .describe(
            "Symptom, erroneous behavior, or flawed assumption observed",
          ),
        cause: z
          .string()
          .trim()
          .min(1, "cause must not be empty")
          .describe("Technical root cause explaining why it occurred"),
        fix: z
          .string()
          .trim()
          .min(1, "fix must not be empty")
          .describe(
            "Concrete resolution (code snippet, config setting, or command)",
          ),
        prevention_rule: z
          .string()
          .trim()
          .min(1, "prevention_rule must not be empty")
          .describe(
            "Single imperative rule to prevent recurrence in future sessions",
          ),
        scope: z
          .enum(["project", "global"])
          .optional()
          .describe(
            "Scope: 'project' for repo-specific logic/architecture; 'global' for cross-project tools/gotchas/preferences. Default: project.",
          ),
        category: z
          .enum(["gotcha", "preference", "security"])
          .optional()
          .describe(
            "Global category: 'gotcha' (tool/library/runtime quirk, default), 'preference' (user style/workflow convention), or 'security' (audit criteria, vulnerability finding, doctrine). Only used when scope='global'.",
          ),
        project: z
          .string()
          .optional()
          .describe(
            "Project directory name (defaults to Git repository root name from cwd). Auto-routes to existing projects if a close match is found.",
          ),
        cwd: z
          .string()
          .optional()
          .describe(
            "Active workspace path used to detect the Git repository or worktree when project is omitted.",
          ),
        tags: z
          .string()
          .optional()
          .describe(
            "Optional space-separated or comma-separated tags (e.g. 'auth redis race-condition')",
          ),
        overwrite: z
          .boolean()
          .optional()
          .describe(
            "If true, overwrites an existing note with the same title/slug instead of creating a versioned -1.md copy. Default: false.",
          ),
        status: noteStatusSchema
          .optional()
          .describe(
            "Optional lifecycle status ('active', 'superseded', 'deprecated', 'archived'). Preserved on overwrite when omitted.",
          ),
      }),
      outputSchema: z.object({
        path: z.string(),
        scope: z.enum(["project", "global"]),
        category: z.enum(["gotcha", "preference", "security"]).optional(),
        project: z.string(),
        isUpdate: z.boolean(),
        autoRouted: z.boolean(),
        isNewProject: z.boolean(),
        notices: z.array(z.string()),
        status: z.enum(["saved", "updated"]),
        noteStatus: noteStatusSchema.optional(),
      }),
    },
    async (params) => {
      try {
        const scope = params.scope ?? "project";
        const workspace =
          scope === "project"
            ? await resolveActiveCwd(params.cwd, params.project)
            : {
                cwd: params.cwd?.trim() || defaultCwd,
                source: "default" as const,
                unsafeDefault: false,
              };
        if (scope === "project" && workspace.unsafeDefault) {
          return {
            content: [
              {
                type: "text",
                text: `Refusing to infer a project hub from server working directory '${workspace.cwd}'. Pass 'cwd' (active workspace path), 'project', or scope='global'.`,
              },
            ],
            isError: true,
          };
        }
        const result = await noteWriter.observeNote(
          { ...params, cwd: workspace.cwd },
          defaultCwd,
        );
        return {
          content: [
            {
              type: "text",
              text: noteWriter.formatObserveResponse(result),
            },
          ],
          structuredContent: { ...result },
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Failed to save Obsidian note: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    },
  );

  // 2. Tool: obsidian_recall
  server.registerTool(
    "obsidian_recall",
    {
      title: "Obsidian Recall",
      description:
        "Search the Obsidian memory vault or inspect its inventory and diagnostics. Local index read (<10 ms, no network). " +
        "Returns BM25-ranked Prevention Rules, Fixes, Symptoms, and note paths without context dumping. " +
        "Pass cwd so project affinity resolves against the active workspace.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: z.object({
        query: z
          .string()
          .optional()
          .describe(
            "2-4 search keywords (e.g. 'token refresh race condition', 'vite port'). Required for mode='search'.",
          ),
        mode: z
          .enum(["search", "inventory", "recent", "stats", "doctor", "aliases"])
          .optional()
          .describe(
            "What to return: 'search' (default) ranks notes for query; 'inventory' summarizes scopes, categories, and project hubs; 'recent' lists the newest notes; 'stats' summarizes counts; 'doctor' audits note health with offending paths; 'aliases' lists project alias routes.",
          ),
        scope: z
          .enum(["all", "project", "global"])
          .optional()
          .describe("Search scope: 'all' (default), 'project', or 'global'"),
        category: z
          .enum(["gotcha", "preference", "security"])
          .optional()
          .describe(
            "Optional global category filter: 'gotcha', 'preference', or 'security'.",
          ),
        project: z
          .string()
          .optional()
          .describe(
            "Filter by project name (defaults to Git repository root name from cwd).",
          ),
        cwd: z
          .string()
          .optional()
          .describe(
            "Active workspace path used for Git repository and worktree project detection.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe("Maximum number of notes to return (1-20, default 5)."),
        tags: z
          .string()
          .optional()
          .describe(
            "Optional space- or comma-separated tags filter (matches notes containing all specified tags).",
          ),
        since: z
          .string()
          .optional()
          .describe(
            "Optional minimum created date filter in YYYY-MM-DD (or YYYY-MM) format.",
          ),
        include_full: z
          .boolean()
          .optional()
          .describe(
            "If true, returns untruncated Rule/Fix/Symptom/Cause sections instead of 320-char summaries. Default: false.",
          ),
      }),
      outputSchema: z.object({
        mode: z.string(),
        query: z.string().optional(),
        scope: z.string().optional(),
        project: z.string().optional(),
        totalMatches: z.number().int().optional(),
        returnedMatches: z.number().int().optional(),
        truncated: z.boolean().optional(),
        inventory: z
          .object({
            totalNotes: z.number().int(),
            global: z.number().int(),
            categories: z.array(categoryCountSchema),
            projectHubs: z.number().int(),
            currentProject: z.string(),
            currentProjectNotes: z.number().int(),
            topHubs: z.array(projectCountSchema),
            recent: z.array(recentNoteSchema),
          })
          .optional(),
        matches: z.array(recallMatchSchema).optional(),
        totalNotes: z.number().int().optional(),
        global: z.number().int().optional(),
        categories: z.array(categoryCountSchema).optional(),
        projectNotes: z.number().int().optional(),
        projectHubs: z.number().int().optional(),
        singleNoteHubs: z.number().int().optional(),
        topHubs: z.array(projectCountSchema).optional(),
        doctor: z
          .object({
            duplicateTitles: z.number().int(),
            missingRuleAndFix: z.number().int(),
            legacyFooters: z.number().int(),
            mixedCaseTags: z.number().int(),
            superseded: z.number().int(),
            singleNoteHubs: z.number().int(),
          })
          .optional(),
        doctorDetails: z
          .object({
            duplicateTitles: z.array(duplicateTitleGroupSchema),
            missingRuleAndFix: z.array(z.string()),
            legacyFooters: z.array(z.string()),
            mixedCaseTags: z.array(z.string()),
            superseded: z.array(z.string()),
            singleNoteHubs: z.array(z.string()),
          })
          .optional(),
        totalAliases: z.number().int().optional(),
        aliases: z.array(aliasEntrySchema).optional(),
      }),
    },
    async (params) => {
      try {
        const mode = params.mode ?? "search";

        if (mode === "inventory" || mode === "recent") {
          const workspace = await resolveActiveCwd(params.cwd, params.project);
          const report = await indexManager.buildVaultReport(
            mode,
            workspace.cwd,
            params.limit ?? 10,
            params.project,
          );
          if (!report.ok) {
            return {
              content: [{ type: "text", text: report.error }],
              isError: true,
            };
          }
          return {
            content: [{ type: "text", text: report.text }],
            structuredContent: {
              ...report.structured,
              truncated: report.truncated,
            },
          };
        }

        if (mode === "stats" || mode === "doctor") {
          const diag = await indexManager.buildVaultDiagnostics(mode);
          if (!diag.ok) {
            return {
              content: [{ type: "text", text: diag.error }],
              isError: true,
            };
          }
          return {
            content: [{ type: "text", text: diag.text }],
            structuredContent: {
              ...diag.structured,
              truncated: diag.truncated,
            },
          };
        }

        if (mode === "aliases") {
          const aliasReport = await indexManager.buildAliasesReport();
          if (!aliasReport.ok) {
            return {
              content: [{ type: "text", text: aliasReport.error }],
              isError: true,
            };
          }
          return {
            content: [{ type: "text", text: aliasReport.text }],
            structuredContent: {
              ...aliasReport.structured,
              truncated: aliasReport.truncated,
            },
          };
        }

        const query = (params.query ?? "").trim();
        if (!query) {
          return {
            content: [
              {
                type: "text",
                text: "obsidian_recall mode='search' requires query. Use mode='inventory' to see what memory exists, mode='recent' for the newest notes, mode='stats'|'doctor' for vault diagnostics, or mode='aliases' for project aliases.",
              },
            ],
            isError: true,
          };
        }

        const workspace =
          params.scope === "global"
            ? { cwd: params.cwd?.trim() || defaultCwd }
            : await resolveActiveCwd(params.cwd, params.project);
        const searchRes = await indexManager.runRecallSearch(
          {
            query,
            scope: params.scope,
            category: params.category,
            project: params.project,
            cwd: workspace.cwd,
            limit: params.limit,
            tags: params.tags,
            since: params.since,
            include_full: params.include_full,
          },
          defaultCwd,
        );

        if (!searchRes.ok) {
          return {
            content: [{ type: "text", text: searchRes.error }],
            isError: true,
          };
        }

        const formatted = indexManager.formatRecallSearchResponse(searchRes);

        const structured = {
          mode: "search",
          query: searchRes.query,
          scope: searchRes.scope,
          project: searchRes.project,
          totalMatches: searchRes.totalMatches,
          returnedMatches: searchRes.matches.length,
          truncated: formatted.truncated,
          matches: searchRes.matches.map((m) => ({
            title: m.title,
            path: m.file,
            scopeLabel: m.scopeLabel,
            created: m.created,
            status: m.status,
            rule: m.rule,
            fix: m.fix,
            symptom: m.symptom,
            ...(searchRes.includeFull ? { cause: m.cause } : {}),
            score: m.score,
          })),
        };

        return {
          content: [{ type: "text", text: formatted.text }],
          structuredContent: structured,
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Failed to search Obsidian memory: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    },
  );

  // 3. Tool: obsidian_projects
  server.registerTool(
    "obsidian_projects",
    {
      title: "Obsidian Projects",
      description:
        "Inspect the Obsidian memory inventory: all project hubs with note counts, or resolve one project name. " +
        "Use it to answer 'what memory do I have about X' and to reuse an existing directory before writing.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: z.object({
        query: z
          .string()
          .optional()
          .describe(
            "Optional keyword to search or match against existing project directories (e.g. 'onre', 'matter', 'aera').",
          ),
      }),
      outputSchema: z.object({
        totalProjects: z.number().int(),
        query: z.string().optional(),
        resolvedProject: z.string().optional(),
        autoRouted: z.boolean().optional(),
        matched: z.array(projectCountSchema).optional(),
        projects: z.array(projectCountSchema).optional(),
        truncated: z.boolean().optional(),
      }),
    },
    async (params) => {
      try {
        const readable = await indexManager.assertVaultReadable();
        if (!readable.ok) {
          return {
            content: [{ type: "text", text: readable.error }],
            isError: true,
          };
        }

        const [projects, aliases] = await Promise.all([
          indexManager.getProjectsWithCounts(false),
          indexManager.projectResolver.loadProjectAliases(),
        ]);
        const query = params.query?.trim();

        if (query) {
          const matched = searchProjects(query, projects);
          const resolution = resolveProjectName(
            query,
            projects.map((p) => p.name),
            aliases,
          );

          let rawText = "";
          if (resolution.autoRouted) {
            rawText += resolution.isNew
              ? `Notice: Query '${query}' auto-routes to '${resolution.resolved}' (new project directory will be created if used).\n\n`
              : `Notice: Query '${query}' auto-routes to existing project '${resolution.resolved}'.\n\n`;
          }

          let effectiveMatched = matched.slice();
          if (resolution.autoRouted && !resolution.isNew) {
            const resolvedEntry = projects.find(
              (p) => p.name === resolution.resolved,
            );
            if (
              resolvedEntry &&
              !effectiveMatched.some((m) => m.name === resolvedEntry.name)
            ) {
              effectiveMatched = [resolvedEntry, ...effectiveMatched];
            }
          }

          if (effectiveMatched.length > 0) {
            rawText +=
              `Matching project directories in Obsidian Vault (${effectiveMatched.length}):\n` +
              effectiveMatched
                .map(
                  (m) =>
                    `- **${m.name}** (${m.count} note${m.count === 1 ? "" : "s"})${m.name === resolution.resolved ? " [Default auto-route match]" : ""}`,
                )
                .join("\n");
          } else {
            rawText +=
              `No existing project matches '${query}'. If you proceed with this name, a NEW project directory will be created.\n\n` +
              `Top active project hubs (${projects.length} total):\n` +
              projects
                .slice(0, 15)
                .map((p) => `- ${p.name} (${p.count} notes)`)
                .join("\n") +
              (projects.length > 15
                ? `\n... and ${projects.length - 15} more directories.`
                : "");
          }

          const truncation = truncateHead(rawText, {
            maxBytes: DEFAULT_MAX_BYTES,
            maxLines: DEFAULT_MAX_LINES,
          });
          const text = truncation.truncated
            ? `${truncation.content}\n\n[Output truncated at limit.]`
            : truncation.content;
          const structured = {
            query,
            resolvedProject: resolution.resolved,
            autoRouted: resolution.autoRouted,
            matched: effectiveMatched,
            totalProjects: projects.length,
            truncated: truncation.truncated,
          };

          return {
            content: [{ type: "text", text }],
            structuredContent: structured,
          };
        }

        const projectListText = projects
          .map(
            (p) =>
              `- **${p.name}** (${p.count} note${p.count === 1 ? "" : "s"})`,
          )
          .join("\n");

        const rawText = `Active Project Hubs in Obsidian Vault (${projects.length} directories):\n\n${projectListText}\n\nTip: Pass project='<name>' in obsidian_observe to save to an existing project hub.`;
        const truncation = truncateHead(rawText, {
          maxBytes: DEFAULT_MAX_BYTES,
          maxLines: DEFAULT_MAX_LINES,
        });
        const text = truncation.truncated
          ? `${truncation.content}\n\n[Output truncated at limit; pass query='<keyword>' to filter project hubs.]`
          : truncation.content;
        const structured = {
          totalProjects: projects.length,
          projects,
          truncated: truncation.truncated,
        };

        return {
          content: [{ type: "text", text }],
          structuredContent: structured,
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Failed to inspect Obsidian projects: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    },
  );

  // 4. MCP Resources
  server.registerResource(
    "obsidian-inventory",
    "obsidian://inventory",
    {
      title: "Obsidian Vault Inventory",
      description:
        "JSON summary of vault note counts, global categories, project hubs, and newest notes.",
      mimeType: "application/json",
    },
    async (uri) => {
      const workspace = await resolveActiveCwd();
      const report = await indexManager.buildVaultReport(
        "inventory",
        workspace.cwd,
        10,
      );
      if (!report.ok) {
        throw new Error(report.error);
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(report.structured.inventory, null, 2),
          },
        ],
      };
    },
  );

  server.registerResource(
    "obsidian-aliases",
    "obsidian://aliases",
    {
      title: "Obsidian Project Aliases",
      description:
        "JSON table of active built-in and .aliases.json project routing mappings.",
      mimeType: "application/json",
    },
    async (uri) => {
      const aliasReport = await indexManager.buildAliasesReport();
      if (!aliasReport.ok) {
        throw new Error(aliasReport.error);
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(aliasReport.structured, null, 2),
          },
        ],
      };
    },
  );

  server.registerResource(
    "obsidian-note",
    new ResourceTemplate("obsidian://note/{+relPath}", {
      list: undefined,
      complete: {
        relPath: (value) => indexManager.completeNoteRelPaths(value),
      },
    }),
    {
      title: "Obsidian Memory Note",
      description:
        "Full raw Markdown content of a scoped memory note (global/<category>/<file>.md or projects/<project>/<file>.md).",
      mimeType: "text/markdown",
    },
    async (uri, variables) => {
      const rawVar = variables.relPath;
      const relPath = Array.isArray(rawVar) ? rawVar.join("/") : (rawVar ?? "");
      const res = await indexManager.readRawNote(relPath);
      if (!res.ok) {
        throw new Error(res.error);
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/markdown",
            text: res.content,
          },
        ],
      };
    },
  );

  // 5. MCP Prompts
  server.registerPrompt(
    "obsidian-recall",
    {
      title: "Obsidian Recall",
      description:
        "Recall relevant 4-pillar memory notes before implementing, debugging, or making architectural assumptions.",
      argsSchema: {
        query: z
          .string()
          .trim()
          .min(1)
          .describe("2-4 technical keywords to search in Obsidian memory"),
        scope: z
          .enum(["all", "project", "global"])
          .optional()
          .describe("Optional search scope (defaults to all)"),
      },
    },
    ({ query, scope }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Call obsidian_recall with query="${query}"${scope ? `, scope="${scope}"` : ""}, and the active workspace cwd.`,
              "If 0 matches are returned, retry once with broader technical synonyms (scope='all'), then call obsidian_recall(mode='inventory') before concluding no memory exists.",
              "Summarize applicable Prevention Rules, Fixes, and Symptoms, and read the full obsidian://note/<relPath> resource if deeper context is needed.",
            ].join(" "),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "obsidian-inventory",
    {
      title: "Obsidian Inventory",
      description:
        "Inspect vault inventory, newest notes, stats, or project alias mappings.",
      argsSchema: {
        mode: z
          .enum(["inventory", "recent", "stats", "aliases"])
          .optional()
          .describe("Report mode (defaults to inventory)"),
      },
    },
    ({ mode }) => {
      const chosen = mode ?? "inventory";
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Call obsidian_recall(mode="${chosen}") with the active workspace cwd and summarize the vault state clearly.`,
            },
          },
        ],
      };
    },
  );

  server.registerPrompt(
    "obsidian-doctor",
    {
      title: "Obsidian Vault Doctor",
      description:
        "Audit vault note health (duplicates, missing pillars, legacy footers, mixed-case tags, single-note hubs) and propose fixes.",
    },
    () => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: "Call obsidian_recall(mode=\"doctor\") to inspect vault health, inspect any flagged notes via obsidian://note/<relPath> or include_full=true, and recommend or apply targeted cleanup using obsidian_observe(overwrite=true).",
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "obsidian-observe",
    {
      title: "Obsidian Observe",
      description:
        "Capture a durable 4-pillar technical lesson mid-task after checking for existing notes to refine.",
      argsSchema: {
        topic: z
          .string()
          .trim()
          .min(1)
          .describe("Bug fix, gotcha, or preference to capture"),
        scope: z
          .enum(["project", "global"])
          .optional()
          .describe("Target memory scope"),
      },
    },
    ({ topic, scope }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Before saving "${topic}", call obsidian_recall(query="${topic}") with the active workspace cwd to check if a matching note already exists.`,
              scope === "project"
                ? "If needed, call obsidian_projects() to reuse an existing project hub."
                : "Classify scope='global' (gotcha|preference|security) for universal tool/runtime/workflow lessons or scope='project' for repo-specific findings.",
              "Then call obsidian_observe in clear technical English using the 4-pillar format (Pattern, Cause, Fix, Prevention Rule), passing overwrite=true when refining an existing note.",
            ].join(" "),
          },
        },
      ],
    }),
  );

  return { server, indexManager, noteWriter, vaultPath };
}

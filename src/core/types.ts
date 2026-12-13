/** Memory storage scope for observations. */
export type MemoryScope = "project" | "global";

/** Search scope filter for recall queries. */
export type RecallScope = "all" | "project" | "global";

/** Canonical category subdirectories under `global/`. */
export type GlobalCategory = "gotcha" | "preference" | "security";

/** Supported execution modes for `obsidian_recall`. */
export type RecallMode = "search" | "inventory" | "recent" | "stats" | "doctor";

/** Extracted 4-pillar fields from a memory note. */
export interface NotePillars {
  symptom: string;
  cause: string;
  fix: string;
  rule: string;
}

/** In-memory indexed representation of a single Markdown note in the vault. */
export interface IndexedNote {
  file: string;
  relPath: string;
  mtimeMs: number;
  size: number;
  rawLength: number;
  scopeDir: "global" | "project" | "other";
  categoryDir?: string;
  projectDir?: string;
  title: string;
  titleLower: string;
  titleNorm: string;
  tags: string[];
  tagsText: string;
  created: string | null;
  status: string | null;
  body: string;
  bodyNorm: string;
  pillars: NotePillars;
  titleTf: Map<string, number>;
  titleTokenCount: number;
  tagTokens: Set<string>;
  pillarTf: Map<string, number>;
  pillarTokenCount: number;
  bodyTf: Map<string, number>;
  bodyTokenCount: number;
  allTokens: Set<string>;
  hasLegacyFooter: boolean;
  hasMixedCaseTag: boolean;
}

/** Health and readiness summary for the target Obsidian vault directory. */
export interface VaultStatus {
  isReady: boolean;
  statusText: string;
  noteCount: number;
}

/** Summary of vault note counts for the active workspace. */
export interface VaultInventory {
  total: number;
  global: number;
  projectHubs: number;
  project: string;
  projectNotes: number;
}

/** Project directory hub metadata and note count. */
export interface ProjectInfo {
  name: string;
  count: number;
}

/** Output of anti-fragmentation project hub resolution. */
export interface ProjectResolution {
  resolved: string;
  autoRouted: boolean;
  isNew: boolean;
  original: string;
}

/** Single ranked search result item returned by `obsidian_recall`. */
export interface RecallMatchItem {
  file: string;
  title: string;
  scopeLabel: string;
  created: string | null;
  status: string | null;
  symptom: string;
  cause: string;
  fix: string;
  rule: string;
  excerpt: string;
  score: number;
  termHits: number;
}

/** Input parameters for BM25 recall search. */
export interface RecallParams {
  query: string;
  scope?: RecallScope;
  category?: GlobalCategory;
  project?: string;
  cwd?: string;
  limit?: number;
  tags?: string;
  since?: string;
  include_full?: boolean;
}

/** Result union for BM25 recall search. */
export type RecallSearchResult =
  | { ok: false; error: string }
  | {
      ok: true;
      query: string;
      scope: RecallScope;
      project: string;
      includeFull: boolean;
      totalMatches: number;
      matches: RecallMatchItem[];
      vaultMeta: {
        noteCount: number;
        projectHubs: number;
      };
    };

/** Structured inventory/recent report payload returned by `obsidian_recall`. */
export interface VaultReportStructured {
  mode: "inventory" | "recent";
  query: string;
  scope: "all";
  project: string;
  totalMatches: number;
  returnedMatches: number;
  inventory: {
    totalNotes: number;
    global: number;
    categories: Array<{ name: string; count: number }>;
    projectHubs: number;
    currentProject: string;
    currentProjectNotes: number;
    topHubs: Array<{ name: string; count: number }>;
    recent: Array<{
      title: string;
      scopeLabel: string;
      created: string | null;
    }>;
  };
  matches: never[];
}

/** Structured vault health diagnostics payload for `mode="stats"` and `mode="doctor"`. */
export interface VaultDiagnosticsStructured {
  mode: "stats" | "doctor";
  totalNotes: number;
  global: number;
  categories: Array<{ name: string; count: number }>;
  projectNotes: number;
  projectHubs: number;
  singleNoteHubs: number;
  topHubs: Array<{ name: string; count: number }>;
  doctor?: {
    duplicateTitles: number;
    missingRuleAndFix: number;
    legacyFooters: number;
    mixedCaseTags: number;
    superseded: number;
    singleNoteHubs: number;
  };
}

/** Input payload for saving or updating a 4-pillar memory note. */
export interface ObserveNoteInput {
  title: string;
  pattern: string;
  cause: string;
  fix: string;
  prevention_rule: string;
  scope?: MemoryScope;
  category?: GlobalCategory;
  project?: string;
  cwd?: string;
  tags?: string;
  overwrite?: boolean;
}

/** Structured result produced after persisting a memory note. */
export interface ObserveNoteResult {
  path: string;
  scope: MemoryScope;
  category?: GlobalCategory;
  project: string;
  isUpdate: boolean;
  autoRouted: boolean;
  isNewProject: boolean;
  notices: string[];
  status: "saved" | "updated";
}

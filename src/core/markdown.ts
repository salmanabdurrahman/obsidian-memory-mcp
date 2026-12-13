import { basename, relative } from "node:path";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  SEARCH_STOPWORDS,
} from "./config.js";
import type { IndexedNote, NotePillars } from "./types.js";

/** Result returned by {@link truncateHead}. */
export interface TruncationResult {
  content: string;
  truncated: boolean;
  truncatedBy: "lines" | "bytes" | null;
  totalLines: number;
  totalBytes: number;
  outputLines: number;
  outputBytes: number;
  firstLineExceedsLimit: boolean;
  maxLines: number;
  maxBytes: number;
}

/** Options accepted by {@link truncateHead}. */
export interface TruncationOptions {
  maxLines?: number;
  maxBytes?: number;
}

function splitLinesForCounting(content: string): string[] {
  if (content.length === 0) return [];
  const lines = content.split("\n");
  if (content.endsWith("\n")) {
    lines.pop();
  }
  return lines;
}

/**
 * Truncate text from the head by line count and UTF-8 byte length (whichever hits first).
 * Never splits a line; returns empty content with `firstLineExceedsLimit=true` if line 1 alone exceeds `maxBytes`.
 */
export function truncateHead(
  content: string,
  options: TruncationOptions = {},
): TruncationResult {
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const totalBytes = Buffer.byteLength(content, "utf-8");
  const lines = splitLinesForCounting(content);
  const totalLines = lines.length;

  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return {
      content,
      truncated: false,
      truncatedBy: null,
      totalLines,
      totalBytes,
      outputLines: totalLines,
      outputBytes: totalBytes,
      firstLineExceedsLimit: false,
      maxLines,
      maxBytes,
    };
  }

  const firstLine = lines[0] ?? "";
  if (Buffer.byteLength(firstLine, "utf-8") > maxBytes) {
    return {
      content: "",
      truncated: true,
      truncatedBy: "bytes",
      totalLines,
      totalBytes,
      outputLines: 0,
      outputBytes: 0,
      firstLineExceedsLimit: true,
      maxLines,
      maxBytes,
    };
  }

  const outputLinesArr: string[] = [];
  let outputBytesCount = 0;
  let truncatedBy: "lines" | "bytes" = "lines";

  for (let i = 0; i < lines.length && i < maxLines; i += 1) {
    const line = lines[i] ?? "";
    const lineBytes = Buffer.byteLength(line, "utf-8") + (i > 0 ? 1 : 0);
    if (outputBytesCount + lineBytes > maxBytes) {
      truncatedBy = "bytes";
      break;
    }
    outputLinesArr.push(line);
    outputBytesCount += lineBytes;
  }

  if (outputLinesArr.length >= maxLines && outputBytesCount <= maxBytes) {
    truncatedBy = "lines";
  }

  const outputContent = outputLinesArr.join("\n");
  return {
    content: outputContent,
    truncated: true,
    truncatedBy,
    totalLines,
    totalBytes,
    outputLines: outputLinesArr.length,
    outputBytes: Buffer.byteLength(outputContent, "utf-8"),
    firstLineExceedsLimit: false,
    maxLines,
    maxBytes,
  };
}

/** Normalize text with NFKD diacritic folding, lowercase, and space-separated alphanumeric tokens. */
export function normalizeForSearch(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Convert a note title into a URL/filename-safe kebab-case slug bounded by `maxLen`. */
export function slugify(text: string, maxLen = 60): string {
  const words = normalizeForSearch(text).split(" ").filter(Boolean);

  let slug = "";
  for (const w of words) {
    if (slug && `${slug}-${w}`.length > maxLen) break;
    slug = slug ? `${slug}-${w}` : w;
  }

  return (slug || "note").slice(0, maxLen).replace(/-+$/, "");
}

/**
 * Strip explicit leading markdown/colon label prefixes (e.g. `- **Symptom**: `, `**Fix:** `, `Root Cause: `)
 * without corrupting ordinary prose that starts with words like `Fixed`, `Rules`, or `Caused`.
 */
export function cleanPillarText(text: string, labelRegexStr: string): string {
  const cleaned = text.trim();
  const regex = new RegExp(
    `^\\s*(?:[-*]\\s+)?(?:\\*\\*(?:${labelRegexStr}):?\\*\\*:?|(?:${labelRegexStr}):)\\s*`,
    "i",
  );
  return cleaned.replace(regex, "").trim();
}

/** Normalize space- or comma-separated tags into lowercase slug tokens. */
export function cleanTagsInput(input?: string): string[] {
  if (!input) return [];
  return input
    .replace(/,/g, " ")
    .split(/\s+/)
    .map((t) =>
      t
        .replace(/[^a-zA-Z0-9_-]/g, "")
        .trim()
        .toLowerCase(),
    )
    .filter(Boolean);
}

/** Escape regex metacharacters for safe literal matching. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Format a local `YYYY-MM-DD` date string without UTC day-shift surprises. */
export function formatLocalDate(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** Remove the legacy `*Observed: ... via obsidian_observe*` footer from a note body. */
export function stripObservedFooter(body: string): string {
  return body.replace(
    /(?:\r?\n+---[ \t]*)?(?:\r?\n)+\*Observed:\s*[^\n]*?\bvia obsidian_observe\*\s*$/i,
    "",
  );
}

/** Extract the raw YAML frontmatter block if present at the top of a Markdown file. */
export function extractFrontmatter(raw: string): string {
  const match = raw.match(/^---\r?\n(?:([\s\S]*?)\r?\n)?---(?:\r?\n|$)/);
  return match?.[1] ?? "";
}

/** Strip line-anchored YAML frontmatter from the top of a Markdown file. */
export function stripFrontmatter(raw: string): string {
  return raw.replace(/^---\r?\n(?:[\s\S]*?\r?\n)?---(?:\r?\n|$)/, "");
}

/** Parse the `created` (`YYYY-MM-DD`) field from note frontmatter. */
export function parseCreatedDateFromNote(raw: string): string | null {
  const fm = extractFrontmatter(raw);
  if (!fm) return null;
  const match = fm.match(/^created:\s*["']?(\d{4}-\d{2}-\d{2})["']?\s*$/m);
  return match?.[1] ?? null;
}

/** Parse note title from YAML frontmatter, falling back to first H1 heading or `fallbackName`. */
export function parseTitleFromNote(raw: string, fallbackName: string): string {
  const fm = extractFrontmatter(raw);
  const titleLineMatch = fm ? fm.match(/^title:\s*(.+)$/m) : null;
  const rawTitleCaptured = titleLineMatch?.[1];
  if (rawTitleCaptured !== undefined) {
    const rawTitleVal = rawTitleCaptured.trim();
    try {
      const parsed: unknown = JSON.parse(rawTitleVal);
      if (typeof parsed === "string" && parsed.trim()) {
        return parsed.trim();
      }
    } catch {
      const stripped = rawTitleVal.replace(/^["']|["']$/g, "").trim();
      if (stripped) return stripped;
    }
  }

  const body = stripFrontmatter(raw);
  const h1Match = body.match(/^#\s+(.+)$/m);
  const h1Captured = h1Match?.[1];
  if (h1Captured && h1Captured.trim()) {
    return h1Captured.trim();
  }

  return fallbackName;
}

/** Tokenize text into lowercase alphanumeric terms, folding diacritics and optionally removing stopwords. */
export function tokenizeSearchTerms(
  text: string,
  stripStopwords = true,
): string[] {
  const normalized = normalizeForSearch(text);
  const rawTokens = normalized
    .split(" ")
    .filter((t) => t.length >= 2 || t === "x" || /^\d$/.test(t));

  if (!stripStopwords) return rawTokens;
  const filtered = rawTokens.filter((t) => !SEARCH_STOPWORDS.has(t));
  return filtered.length > 0 ? filtered : rawTokens;
}

/** Build a term-frequency map from an array of normalized tokens. */
export function buildTermFreqMap(tokens: string[]): Map<string, number> {
  const tf = new Map<string, number>();
  for (const t of tokens) {
    tf.set(t, (tf.get(t) ?? 0) + 1);
  }
  return tf;
}

/** Collapse multi-line whitespace and truncate an extracted pillar summary at `maxLen` characters. */
export function truncatePillarText(text: string, maxLen = 320): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > maxLen ? `${compact.slice(0, maxLen - 3)}...` : compact;
}

/** Parse YAML frontmatter tags (inline array or bullet list) and flag mixed-case entries. */
export function parseTagsFromNote(raw: string): {
  tags: string[];
  hasMixedCaseTag: boolean;
} {
  const fm = extractFrontmatter(raw);
  if (!fm) return { tags: [], hasMixedCaseTag: false };

  const cleanTagValue = (val: string): string =>
    val
      .trim()
      .replace(/^["']|["']$/g, "")
      .trim();

  let rawValues: string[] = [];
  const inlineTagsMatch = fm.match(/^tags:\s*\[(.*?)\]/m);
  const inlineBody = inlineTagsMatch?.[1];
  if (inlineBody !== undefined) {
    rawValues = inlineBody.split(",").map(cleanTagValue).filter(Boolean);
  } else {
    const bulletTagsMatch = fm.match(/^tags:\r?\n((?:[ \t]*-.*(?:\r?\n|$))+)/m);
    const bulletBody = bulletTagsMatch?.[1];
    if (bulletBody !== undefined) {
      rawValues = bulletBody
        .split(/\r?\n/)
        .map((line) => line.replace(/^[ \t]*-\s*/, ""))
        .map(cleanTagValue)
        .filter(Boolean);
    }
  }

  let hasMixedCaseTag = false;
  const tags = rawValues.map((t) => {
    const lower = t.toLowerCase();
    if (t !== lower) hasMixedCaseTag = true;
    return lower;
  });
  return { tags, hasMixedCaseTag };
}

/** Parse lowercase `status` field from YAML frontmatter. */
export function parseStatusFromNote(raw: string): string | null {
  const fm = extractFrontmatter(raw);
  if (!fm) return null;
  const match = fm.match(/^status:\s*["']?([a-zA-Z0-9_-]+)["']?\s*$/m);
  return match?.[1] ? match[1].toLowerCase() : null;
}

/**
 * Extract top-level YAML frontmatter blocks whose keys are not in `managedKeys`,
 * preserving indented multi-line list/object entries on note updates.
 */
export function extractCustomFrontmatterBlocks(
  raw: string,
  managedKeys: ReadonlySet<string>,
): string[] {
  const fm = extractFrontmatter(raw);
  if (!fm) return [];

  const blocks: string[] = [];
  let currentBlock: string[] | null = null;
  let keepCurrent = false;

  for (const line of fm.split(/\r?\n/)) {
    const topKeyMatch = line.match(/^([a-zA-Z0-9_-]+):(?:\s|$)/);
    if (topKeyMatch && topKeyMatch[1]) {
      if (currentBlock && keepCurrent) {
        blocks.push(currentBlock.join("\n"));
      }
      const keyLower = topKeyMatch[1].toLowerCase();
      keepCurrent = !managedKeys.has(keyLower);
      currentBlock = [line];
      continue;
    }

    if (currentBlock && keepCurrent && (line.trim() === "" || /^[ \t-]+/.test(line))) {
      if (line.trim() !== "") {
        currentBlock.push(line);
      }
    }
  }

  if (currentBlock && keepCurrent) {
    blocks.push(currentBlock.join("\n"));
  }

  return blocks;
}

/**
 * Extract canonical 4-pillar sections (`Pattern`, `Cause`, `Fix`, `Prevention Rule`)
 * while ignoring `##` headings inside fenced code blocks.
 */
export function parsePillars(raw: string): NotePillars {
  const body = stripObservedFooter(stripFrontmatter(raw));
  const lines = body.split(/\r?\n/);

  type PillarKey = "symptom" | "cause" | "fix" | "rule";
  const buckets: Record<PillarKey, string[]> = {
    symptom: [],
    cause: [],
    fix: [],
    rule: [],
  };
  const labels: Record<PillarKey, string> = {
    symptom: "Symptom|Pattern",
    cause: "Root Cause|Cause",
    fix: "Resolution|Fix",
    rule: "Rule|Prevention Rule",
  };

  let activeSection: PillarKey | null = null;
  let activeFence: { marker: string; length: number } | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    const fenceCandidate: string =
      !activeFence && activeSection
        ? cleanPillarText(trimmed, labels[activeSection])
        : trimmed;
    const fenceTarget: string = activeFence ? trimmed : fenceCandidate;
    const fenceMatch: RegExpMatchArray | null =
      fenceTarget.match(/^(`{3,}|~{3,})/);

    if (fenceMatch && fenceMatch[1]) {
      const marker: string = fenceMatch[1].charAt(0);
      const length: number = fenceMatch[1].length;
      const wasInFence = activeFence !== null;
      if (!activeFence) {
        // Ignore single-line closed inline fences like ```code``` or ```code``` prose
        const afterOpen = fenceCandidate.slice(length);
        const inlineClose = new RegExp(`${marker}{${length},}`);
        if (!inlineClose.test(afterOpen)) {
          activeFence = { marker, length };
        }
      } else if (
        activeFence.marker === marker &&
        length >= activeFence.length &&
        trimmed.replace(new RegExp(`^${marker}+`), "").trim() === ""
      ) {
        activeFence = null;
      }
      const inFence = wasInFence || activeFence !== null;
      if (
        activeSection &&
        (inFence
          ? line.trimEnd().length > 0 || buckets[activeSection].length > 0
          : trimmed.length > 0)
      ) {
        buckets[activeSection].push(inFence ? line.trimEnd() : trimmed);
      }
      continue;
    }

    if (!activeFence) {
      const h2Match = trimmed.match(/^##\s+(.+)$/);
      const headingRaw = h2Match?.[1];
      if (headingRaw !== undefined) {
        const heading = headingRaw.trim().toLowerCase();
        if (heading.startsWith("pattern") || heading.startsWith("symptom")) {
          activeSection = "symptom";
        } else if (
          heading.startsWith("cause") ||
          heading.startsWith("root cause")
        ) {
          activeSection = "cause";
        } else if (
          heading.startsWith("fix") ||
          heading.startsWith("resolution")
        ) {
          activeSection = "fix";
        } else if (
          heading.startsWith("prevention rule") ||
          heading === "rule" ||
          heading.startsWith("rule:") ||
          heading.startsWith("rule ")
        ) {
          activeSection = "rule";
        } else {
          activeSection = null;
        }
        continue;
      }
    }

    const isHorizontalRule = /^-{3,}$/.test(trimmed);
    if (
      activeSection &&
      (activeFence || (trimmed.length > 0 && !isHorizontalRule))
    ) {
      buckets[activeSection].push(activeFence ? line.trimEnd() : trimmed);
    }
  }

  const finalize = (key: PillarKey): string => {
    const sectionLines = buckets[key];
    const first = sectionLines[0];
    if (first === undefined) return "";
    sectionLines[0] = cleanPillarText(first, labels[key]);
    while (sectionLines.length > 0 && sectionLines[0]?.trim() === "") {
      sectionLines.shift();
    }
    while (
      sectionLines.length > 0 &&
      sectionLines[sectionLines.length - 1]?.trim() === ""
    ) {
      sectionLines.pop();
    }
    return sectionLines.join("\n");
  };

  return {
    symptom: finalize("symptom"),
    cause: finalize("cause"),
    fix: finalize("fix"),
    rule: finalize("rule"),
  };
}

/** Parse a raw Markdown vault note into an indexed representation for BM25 search and diagnostics. */
export function parseIndexedNote(
  vaultPath: string,
  file: string,
  raw: string,
  mtimeMs: number,
  size: number,
): IndexedNote {
  const relPath = relative(vaultPath, file);
  const segments = relPath.split(/[\\/]/);
  let scopeDir: "global" | "project" | "other" = "other";
  let categoryDir: string | undefined;
  let projectDir: string | undefined;

  if (segments[0] === "global" && segments.length >= 3 && segments[1]) {
    scopeDir = "global";
    categoryDir = segments[1];
  } else if (segments[0] === "projects" && segments.length >= 3 && segments[1]) {
    scopeDir = "project";
    projectDir = segments[1];
  }

  const title = parseTitleFromNote(raw, basename(file, ".md"));
  const rawBody = stripFrontmatter(raw);
  const body = stripObservedFooter(rawBody);
  const hasLegacyFooter = body.length < rawBody.length;
  const { tags, hasMixedCaseTag } = parseTagsFromNote(raw);
  const tagsText = tags.join(" ");
  const pillars = parsePillars(raw);

  const titleTokenList = tokenizeSearchTerms(title, false);
  const tagTokenList = tokenizeSearchTerms(tagsText, false);
  const pillarTokenList = tokenizeSearchTerms(
    `${pillars.rule} ${pillars.fix} ${pillars.symptom} ${pillars.cause}`,
    false,
  );
  const bodyTokenList = tokenizeSearchTerms(body, false);

  const allTokens = new Set<string>([
    ...titleTokenList,
    ...tagTokenList,
    ...pillarTokenList,
    ...bodyTokenList,
  ]);

  return {
    file,
    relPath,
    mtimeMs,
    size,
    rawLength: raw.length,
    scopeDir,
    categoryDir,
    projectDir,
    title,
    titleLower: title.toLowerCase(),
    titleNorm: normalizeForSearch(title),
    tags,
    tagsText,
    created: parseCreatedDateFromNote(raw),
    status: parseStatusFromNote(raw),
    body,
    bodyNorm: normalizeForSearch(body),
    pillars,
    titleTf: buildTermFreqMap(titleTokenList),
    titleTokenCount: titleTokenList.length,
    tagTokens: new Set(tagTokenList),
    pillarTf: buildTermFreqMap(pillarTokenList),
    pillarTokenCount: pillarTokenList.length,
    bodyTf: buildTermFreqMap(bodyTokenList),
    bodyTokenCount: bodyTokenList.length,
    allTokens,
    hasLegacyFooter,
    hasMixedCaseTag,
  };
}

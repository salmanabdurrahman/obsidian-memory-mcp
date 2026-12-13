import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  cleanPillarText,
  cleanTagsInput,
  extractCustomFrontmatterBlocks,
  formatLocalDate,
  normalizeForSearch,
  parseCreatedDateFromNote,
  parseIndexedNote,
  parsePillars,
  parseStatusFromNote,
  parseTagsFromNote,
  parseTitleFromNote,
  slugify,
  stripObservedFooter,
  tokenizeSearchTerms,
  truncateHead,
  truncatePillarText,
} from "../src/core/markdown.js";

describe("markdown helpers", () => {
  it("slugifies titles and bounds length cleanly", () => {
    expect(slugify("Token Refresh Race Condition!")).toBe(
      "token-refresh-race-condition",
    );
    expect(slugify("   ---   ")).toBe("note");
    expect(slugify("alpha beta gamma delta", 12)).toBe("alpha-beta");
  });

  it("cleans explicit pillar label prefixes without corrupting prose", () => {
    expect(cleanPillarText("- **Symptom**: Cache miss loop", "Symptom|Pattern")).toBe(
      "Cache miss loop",
    );
    expect(cleanPillarText("**Fix:** Use lock", "Resolution|Fix")).toBe(
      "Use lock",
    );
    expect(cleanPillarText("Fixed the race condition", "Resolution|Fix")).toBe(
      "Fixed the race condition",
    );
    expect(cleanPillarText("Rules must be strict", "Rule|Prevention Rule")).toBe(
      "Rules must be strict",
    );
    expect(cleanPillarText("Caused by stale cache", "Root Cause|Cause")).toBe(
      "Caused by stale cache",
    );
    expect(cleanTagsInput("Auth, Redis, Race-Condition, AUTH")).toEqual([
      "auth",
      "redis",
      "race-condition",
      "auth",
    ]);
    expect(slugify("Café Résumé Fix")).toBe("cafe-resume-fix");
    expect(tokenizeSearchTerms("Café résumé", false)).toEqual(["cafe", "resume"]);
  });

  it("strips legacy observed footers and formats local YYYY-MM-DD", () => {
    const raw = "## Fix\n- **Resolution**: Use lock\n\n---\n*Observed: 2026-11-01 via obsidian_observe*\n";
    expect(stripObservedFooter(raw)).toBe("## Fix\n- **Resolution**: Use lock");
    expect(formatLocalDate(new Date(2026, 10, 5))).toBe("2026-11-05");
  });

  it("parses frontmatter metadata, mixed-case tags, and fallback H1 titles", () => {
    const note = `---
title: "Auth \\"Token\\" Race"
tags:
  - Auth
  - redis
created: 2026-11-20
status: Superseded
---

# Ignored Heading
`;
    expect(parseTitleFromNote(note, "fallback")).toBe('Auth "Token" Race');
    expect(parseCreatedDateFromNote(note)).toBe("2026-11-20");
    expect(parseStatusFromNote(note)).toBe("superseded");
    expect(parseTagsFromNote(note)).toEqual({
      tags: ["auth", "redis"],
      hasMixedCaseTag: true,
    });

    const h1Only = "# Heading Title\n\nBody";
    expect(parseTitleFromNote(h1Only, "fallback")).toBe("Heading Title");
    expect(parseTitleFromNote("Just body", "fallback")).toBe("fallback");
  });

  it("parses 4 pillars while ignoring headings inside fenced code blocks", () => {
    const note = `---
title: "Code Fence Handling"
tags: [markdown]
created: 2026-12-01
---

# Code Fence Handling

## Pattern
- **Symptom**: Parser splits on markdown inside snippets.

## Cause
- **Root Cause**: Naive line scan sees \`\`\`inline\`\`\` or multiline fences:
\`\`\`markdown
## Fix
Not a real fix section
\`\`\`

## Fix
- **Resolution**: Track active code fence state before matching H2 headings.
~~~text
## Prevention Rule
Fake heading inside tilde fence
~~~

## Prevention Rule
- **Rule**: Always guard heading detection against open code fences.
`;
    const pillars = parsePillars(note);
    expect(pillars.symptom).toBe("Parser splits on markdown inside snippets.");
    expect(pillars.cause).toContain("Naive line scan");
    expect(pillars.cause).toContain("Not a real fix section");
    expect(pillars.fix).toContain(
      "Track active code fence state before matching H2 headings.",
    );
    expect(pillars.fix).toContain("Fake heading inside tilde fence");
    expect(pillars.rule).toBe(
      "Always guard heading detection against open code fences.",
    );
  });

  it("builds IndexedNote metadata and token maps accurately", () => {
    const vaultPath = "/vault";
    const file = join(vaultPath, "projects", "demo-app", "2026-12-01-cache.md");
    const raw = `---
title: "Cache Bug"
tags: [cache]
created: 2026-12-01
---

## Pattern
- **Symptom**: Stale reads

## Fix
- **Resolution**: Check mtime

---
*Observed: 2026-12-01 via obsidian_observe*
`;
    const indexed = parseIndexedNote(vaultPath, file, raw, 1000, raw.length);
    expect(indexed.scopeDir).toBe("project");
    expect(indexed.projectDir).toBe("demo-app");
    expect(indexed.hasLegacyFooter).toBe(true);
    expect(indexed.hasMixedCaseTag).toBe(false);
    expect(indexed.allTokens.has("mtime")).toBe(true);

    const topLevelFile = join(vaultPath, "projects", "README.md");
    const topIndexed = parseIndexedNote(vaultPath, topLevelFile, raw, 1000, raw.length);
    expect(topIndexed.scopeDir).toBe("other");
    expect(topIndexed.projectDir).toBeUndefined();

    const topGlobalFile = join(vaultPath, "global", "README.md");
    const topGlobalIndexed = parseIndexedNote(vaultPath, topGlobalFile, raw, 1000, raw.length);
    expect(topGlobalIndexed.scopeDir).toBe("other");
    expect(topGlobalIndexed.categoryDir).toBeUndefined();

    const dashedTitleRaw = `---
title: "Fix --- Race"
tags: [cache]
created: 2026-12-01
---

## Fix
\`\`\`diff
--- a/file.ts
+++ b/file.ts
\`\`\`
- **Resolution**: Keep fence dashes intact
`;
    const dashedIndexed = parseIndexedNote(vaultPath, file, dashedTitleRaw, 1000, dashedTitleRaw.length);
    expect(dashedIndexed.body).not.toContain("tags: [cache]");
    expect(dashedIndexed.pillars.fix).toContain("--- a/file.ts");
    expect(dashedIndexed.pillars.fix).toContain("Keep fence dashes intact");
  });

  it("strips stopwords unless all terms are stopwords", () => {
    expect(tokenizeSearchTerms("the error with redis", true)).toEqual([
      "error",
      "redis",
    ]);
    expect(tokenizeSearchTerms("the and for", true)).toEqual([
      "the",
      "and",
      "for",
    ]);
  });

  it("truncates content by line and byte limits without partial lines", () => {
    const text = ["alpha", "beta", "gamma", "delta"].join("\n");
    const byLines = truncateHead(text, { maxLines: 2, maxBytes: 1024 });
    expect(byLines.truncated).toBe(true);
    expect(byLines.truncatedBy).toBe("lines");
    expect(byLines.content).toBe("alpha\nbeta");

    const byBytes = truncateHead(text, { maxLines: 100, maxBytes: 10 });
    expect(byBytes.truncated).toBe(true);
    expect(byBytes.truncatedBy).toBe("bytes");
    expect(byBytes.content).toBe("alpha\nbeta");

    const overFirst = truncateHead("0123456789abcdef\nnext", {
      maxBytes: 5,
      maxLines: 10,
    });
    expect(overFirst.firstLineExceedsLimit).toBe(true);
    expect(overFirst.content).toBe("");
  });

  it("preserves multiline code indentation, supports manual pillar headings, and normalizes search text", () => {
    const manualNote = `---
title: "Manual Note Formatting"
tags: [markdown]
created: 2026-12-10
---

## Symptom
\`\`\`inline\`\`\` followed by prose must not open a multiline fence.

## Root Cause
Joining lines with spaces flattened code blocks.

## Resolution
- **Fix**: Keep indentation intact:
  \`\`\`ts
  function demo() {
    const ok = true;

    return ok;
  }
  \`\`\`
Pass --flag without dropping ---flag prose.
---

## Rule
Always preserve code block newlines.
`;
    const pillars = parsePillars(manualNote);
    expect(pillars.symptom).toBe("```inline``` followed by prose must not open a multiline fence.");
    expect(pillars.cause).toBe("Joining lines with spaces flattened code blocks.");
    expect(pillars.fix).toContain("  ```ts\n  function demo() {\n    const ok = true;\n\n    return ok;\n  }\n  ```");
    expect(pillars.fix).toContain("---flag prose.");
    expect(pillars.fix).not.toMatch(/\n---$/);
    expect(pillars.rule).toBe("Always preserve code block newlines.");

    expect(truncatePillarText("Line one\n  Line two\nLine three")).toBe(
      "Line one Line two Line three",
    );
    expect(normalizeForSearch("  Café — Auth/Token!  ")).toBe("cafe auth token");

    const customNote = `---
title: "Custom Props"
aliases:
  - auth-race
  - token-lock
author: platform-team
tags: [auth]
---

# Custom Props
`;
    const customBlocks = extractCustomFrontmatterBlocks(
      customNote,
      new Set(["title", "tags"]),
    );
    expect(customBlocks).toEqual([
      "aliases:\n  - auth-race\n  - token-lock",
      "author: platform-team",
    ]);
  });
});

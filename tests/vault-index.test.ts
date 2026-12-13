import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VaultIndexManager } from "../src/core/vault-index.js";

describe("vault-index", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  async function createTestVault(): Promise<string> {
    const vault = await mkdtemp(join(tmpdir(), "vault-idx-"));
    tempDirs.push(vault);

    await mkdir(join(vault, "global", "gotchas"), { recursive: true });
    await mkdir(join(vault, "global", "preferences"), { recursive: true });
    await mkdir(join(vault, "projects", "alpha-app"), { recursive: true });
    await mkdir(join(vault, "projects", "beta-app"), { recursive: true });
    await mkdir(join(vault, "templates"), { recursive: true });

    await writeFile(
      join(vault, "templates", "4-pillar-lesson.md"),
      "---\ntitle: Template\n---\n## Pattern\nTemplate",
      "utf8",
    );

    await writeFile(
      join(vault, "projects", "alpha-app", "2026-12-01-token-refresh-race.md"),
      `---
title: "Token Refresh Race Condition"
tags:
  - auth
  - redis
created: 2026-12-01
scope: "project"
project: "alpha-app"
---

# Token Refresh Race Condition

## Pattern
- **Symptom**: Concurrent requests trigger duplicate refresh calls.

## Cause
- **Root Cause**: Missing single-flight mutex around refresh promise.

## Fix
- **Resolution**: Deduplicate refresh calls behind a shared in-flight promise.

## Prevention Rule
- **Rule**: Guard token refresh with a single-flight lock.
`,
      "utf8",
    );

    await writeFile(
      join(vault, "projects", "beta-app", "2026-10-01-legacy-token-note.md"),
      `---
title: "Legacy Token Note"
tags: [Auth]
created: 2026-10-01
status: superseded
---

# Legacy Token Note

Body mentioning token refresh without pillars.

---
*Observed: 2026-10-01 via obsidian_observe*
`,
      "utf8",
    );

    await writeFile(
      join(vault, "global", "gotchas", "2026-12-05-docker-bind.md"),
      `---
title: "Docker Bind 0.0.0.0"
tags: [docker, network]
created: 2026-12-05
scope: "global"
category: "gotcha"
---

# Docker Bind 0.0.0.0

## Pattern
- **Symptom**: Container unreachable on localhost.

## Cause
- **Root Cause**: Server bound to 127.0.0.1 inside container.

## Fix
- **Resolution**: Bind HTTP server to 0.0.0.0.

## Prevention Rule
- **Rule**: Always bind containerized servers to 0.0.0.0.
`,
      "utf8",
    );

    return vault;
  }

  it("ignores templates, checks readiness, and ranks matching project notes first", async () => {
    const vault = await createTestVault();
    const manager = new VaultIndexManager(vault);

    const status = await manager.checkVaultStatus(true);
    expect(status.isReady).toBe(true);
    expect(status.noteCount).toBe(3);

    const res = await manager.runRecallSearch({
      query: "token refresh",
      project: "alpha-app",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.totalMatches).toBe(2);
    expect(res.matches[0]?.title).toBe("Token Refresh Race Condition");
    expect(res.matches[0]?.rule).toBe(
      "Guard token refresh with a single-flight lock.",
    );

    const compactText = manager.formatRecallSearchResponse(res, {
      noteCount: status.noteCount,
      projectHubs: 2,
    });
    expect(compactText.text).not.toContain("Cause:");

    const fullRes = await manager.runRecallSearch({
      query: "token refresh",
      project: "alpha-app",
      include_full: true,
    });
    expect(fullRes.ok).toBe(true);
    if (fullRes.ok) {
      expect(fullRes.matches[0]?.cause).toContain("single-flight mutex");
      const fullText = manager.formatRecallSearchResponse(fullRes, {
        noteCount: status.noteCount,
        projectHubs: 2,
      });
      expect(fullText.text).toContain("Cause: Missing single-flight mutex");
    }
  });

  it("applies scope, category, tag, and since filters and validates since format", async () => {
    const vault = await createTestVault();
    const manager = new VaultIndexManager(vault);

    const invalid = await manager.runRecallSearch({
      query: "docker",
      since: "12-01-2026",
    });
    expect(invalid.ok).toBe(false);

    const globalRes = await manager.runRecallSearch({
      query: "docker",
      scope: "global",
      category: "gotcha",
      tags: "docker",
      since: "2026-12-01",
    });
    expect(globalRes.ok).toBe(true);
    if (globalRes.ok) {
      expect(globalRes.totalMatches).toBe(1);
      expect(globalRes.matches[0]?.title).toBe("Docker Bind 0.0.0.0");
    }
  });

  it("builds inventory, recent, stats, and doctor reports accurately", async () => {
    const vault = await createTestVault();
    const manager = new VaultIndexManager(vault);

    const inv = await manager.buildVaultReport("inventory", vault, 5);
    expect(inv.ok).toBe(true);
    if (inv.ok) {
      expect(inv.structured.inventory.totalNotes).toBe(3);
      expect(inv.structured.inventory.global).toBe(1);
      expect(inv.structured.inventory.projectHubs).toBe(2);
    }

    const recent = await manager.buildVaultReport("recent", vault, 2);
    expect(recent.ok).toBe(true);
    if (recent.ok) {
      expect(recent.structured.inventory.recent[0]?.title).toBe(
        "Docker Bind 0.0.0.0",
      );
    }

    const stats = await manager.buildVaultDiagnostics("stats");
    expect(stats.ok).toBe(true);
    if (stats.ok) {
      expect(stats.structured.totalNotes).toBe(3);
      expect(stats.structured.singleNoteHubs).toBe(2);
    }

    const doctor = await manager.buildVaultDiagnostics("doctor");
    expect(doctor.ok).toBe(true);
    if (doctor.ok) {
      expect(doctor.structured.doctor).toEqual({
        duplicateTitles: 0,
        missingRuleAndFix: 1,
        legacyFooters: 1,
        mixedCaseTags: 1,
        superseded: 1,
        singleNoteHubs: 2,
      });
    }
  });

  it("does not hide existing vault notes when upsertNoteInIndex runs before initial scan", async () => {
    const vault = await createTestVault();
    const manager = new VaultIndexManager(vault);
    const extraPath = join(vault, "global", "gotchas", "2026-12-06-extra.md");
    const extraRaw = `---
title: "Extra Gotcha"
tags: [extra]
created: 2026-12-06
---
## Fix
- **Resolution**: Added note
`;
    await writeFile(extraPath, extraRaw, "utf8");

    await manager.upsertNoteInIndex(extraPath, extraRaw);
    const idx = await manager.ensureVaultIndex(false);
    expect(idx.notes.size).toBe(4);
  });

  it("preserves concurrently upserted notes during in-flight refresh and supports forced refresh", async () => {
    const vault = await createTestVault();
    const manager = new VaultIndexManager(vault);

    const inFlight = manager.ensureVaultIndex(true);
    const newDir = join(vault, "projects", "gamma-app");
    await mkdir(newDir, { recursive: true });
    const newPath = join(newDir, "2026-12-07-concurrent-note.md");
    const newRaw = `---
title: "Concurrent Upsert Note"
tags: [race]
created: 2026-12-07
---
## Fix
- **Resolution**: Preserved across refresh
`;
    await writeFile(newPath, newRaw, "utf8");
    await manager.upsertNoteInIndex(newPath, newRaw);

    const idx = await inFlight;
    expect(idx.notes.has(newPath)).toBe(true);
    expect(idx.projectDirs.has("gamma-app")).toBe(true);

    const forced = await manager.ensureVaultIndex(true);
    expect(forced.notes.has(newPath)).toBe(true);
  });

  it("supports singular/plural fallback, strong-match filtering, and excerpt fallback", async () => {
    const vault = await createTestVault();
    const manager = new VaultIndexManager(vault);

    const pluralRes = await manager.runRecallSearch({
      query: "locks",
      project: "alpha-app",
    });
    expect(pluralRes.ok).toBe(true);
    if (pluralRes.ok) {
      expect(pluralRes.matches[0]?.title).toBe("Token Refresh Race Condition");
    }

    const legacyExcerpt = await manager.runRecallSearch({
      query: "legacy token",
      project: "beta-app",
    });
    expect(legacyExcerpt.ok).toBe(true);
    if (legacyExcerpt.ok) {
      expect(legacyExcerpt.matches[0]?.excerpt).toContain(
        "Body mentioning token refresh",
      );
    }
  });

  it("reports missing vaults explicitly and enforces MAX_NOTE_BYTES on upsert", async () => {
    const missingPath = join(tmpdir(), `missing-vault-${Date.now()}-${Math.random()}`);
    const missingManager = new VaultIndexManager(missingPath);
    const missingRecall = await missingManager.runRecallSearch({ query: "test" });
    expect(missingRecall.ok).toBe(false);
    const missingReport = await missingManager.buildVaultReport("inventory");
    expect(missingReport.ok).toBe(false);

    const vault = await createTestVault();
    const manager = new VaultIndexManager(vault);
    await manager.ensureVaultIndex(true);
    const oversizedPath = join(vault, "global", "gotchas", "2026-12-08-huge.md");
    const hugeRaw = `---\ntitle: "Huge"\n---\n${"x".repeat(500_100)}`;
    await writeFile(oversizedPath, hugeRaw, "utf8");
    await manager.upsertNoteInIndex(oversizedPath, hugeRaw);
    const idx = await manager.ensureVaultIndex(false);
    expect(idx.notes.has(oversizedPath)).toBe(false);
  });

  it("skips project git detection when recall scope is global", async () => {
    const vault = await createTestVault();
    const manager = new VaultIndexManager(vault);
    const detectSpy = vi.spyOn(manager.projectResolver, "detectProject");

    const res = await manager.runRecallSearch({
      query: "docker",
      scope: "global",
      cwd: vault,
    });
    expect(res.ok).toBe(true);
    expect(detectSpy).not.toHaveBeenCalled();
  });

  it("excludes out-of-scope files from index, preserves multiline full pillars, and matches diacritic phrases", async () => {
    const vault = await createTestVault();
    await writeFile(join(vault, "README.md"), "# Vault Root Readme\n\nIgnored body.", "utf8");
    await writeFile(join(vault, "projects", "README.md"), "# Projects Readme\n", "utf8");
    await writeFile(join(vault, "global", "README.md"), "# Global Readme\n", "utf8");

    const codeNotePath = join(
      vault,
      "global",
      "gotchas",
      "2026-12-12-cafe-auth-snippet.md",
    );
    await writeFile(
      codeNotePath,
      `---
title: "Café Auth Snippet"
tags: [auth, cafe]
created: 2026-12-12
scope: "global"
category: "gotcha"
---

## Pattern
- **Symptom**: Token header fails parsing.

## Cause
- **Root Cause**: Missing trim on bearer token.

## Fix
- **Resolution**: Parse header cleanly:
\`\`\`ts
export function parseBearer(h: string) {
  return h.trim();
}
\`\`\`

## Prevention Rule
- **Rule**: Trim auth headers before parsing.
`,
      "utf8",
    );

    const manager = new VaultIndexManager(vault);
    const status = await manager.checkVaultStatus(true);
    expect(status.noteCount).toBe(4);

    const doctor = await manager.buildVaultDiagnostics("doctor");
    expect(doctor.ok).toBe(true);
    if (doctor.ok) {
      expect(doctor.structured.totalNotes).toBe(4);
      expect(doctor.structured.doctor?.missingRuleAndFix).toBe(1);
    }

    const compact = await manager.runRecallSearch({
      query: "cafe auth",
      scope: "global",
    });
    expect(compact.ok).toBe(true);
    if (compact.ok) {
      expect(compact.matches[0]?.title).toBe("Café Auth Snippet");
      expect(compact.matches[0]?.fix).not.toContain("\n");
    }

    const full = await manager.runRecallSearch({
      query: "cafe auth",
      scope: "global",
      include_full: true,
    });
    expect(full.ok).toBe(true);
    if (full.ok) {
      expect(full.matches[0]?.fix).toContain(
        "export function parseBearer(h: string) {\n  return h.trim();\n}",
      );
    }

    const detailedDoctor = await manager.buildVaultDiagnostics("doctor");
    expect(detailedDoctor.ok).toBe(true);
    if (detailedDoctor.ok) {
      expect(detailedDoctor.structured.doctorDetails?.mixedCaseTags).toEqual([
        "projects/beta-app/2026-10-01-legacy-token-note.md",
      ]);
      expect(detailedDoctor.structured.doctorDetails?.missingRuleAndFix).toEqual([
        "projects/beta-app/2026-10-01-legacy-token-note.md",
      ]);
      expect(detailedDoctor.structured.doctorDetails?.singleNoteHubs).toEqual([
        "alpha-app",
        "beta-app",
      ]);
      expect(detailedDoctor.structured.doctorDetails?.legacyFooters).toEqual([
        "projects/beta-app/2026-10-01-legacy-token-note.md",
      ]);
      expect(detailedDoctor.text).toContain("Mixed-case tags:");
      expect(detailedDoctor.text).toContain("Legacy footers:");
    }

    const projectScopeSearch = await manager.runRecallSearch({
      query: "token",
      scope: "project",
      project: "alpha-app",
      since: "2026-12",
      tags: "auth, redis",
    });
    expect(projectScopeSearch.ok).toBe(true);
    if (projectScopeSearch.ok) {
      expect(projectScopeSearch.totalMatches).toBe(1);
      expect(projectScopeSearch.matches[0]?.title).toBe(
        "Token Refresh Race Condition",
      );
    }

    const invByProject = await manager.buildVaultReport(
      "inventory",
      vault,
      5,
      "beta-app",
    );
    expect(invByProject.ok).toBe(true);
    if (invByProject.ok) {
      expect(invByProject.structured.project).toBe("beta-app");
      expect(invByProject.structured.inventory.currentProjectNotes).toBe(1);
    }

    await writeFile(
      join(vault, ".aliases.json"),
      JSON.stringify({ customhub: "alpha-app" }),
      "utf8",
    );
    manager.projectResolver.clearCaches();
    const aliasesRes = await manager.buildAliasesReport();
    expect(aliasesRes.ok).toBe(true);
    if (aliasesRes.ok) {
      expect(aliasesRes.structured.mode).toBe("aliases");
      expect(
        aliasesRes.structured.aliases.some(
          (a) =>
            a.alias === "customhub" &&
            a.target === "alpha-app" &&
            a.source === "custom",
        ),
      ).toBe(true);
      expect(
        aliasesRes.structured.aliases.some(
          (a) =>
            a.alias === "bv" &&
            a.target === "veda" &&
            a.source === "built-in",
        ),
      ).toBe(true);
    }

    const rawNote = await manager.readRawNote(
      "global/gotchas/2026-12-12-cafe-auth-snippet.md",
    );
    expect(rawNote.ok).toBe(true);
    if (rawNote.ok) {
      expect(rawNote.content).toContain("export function parseBearer");
    }

    expect((await manager.readRawNote("../outside.md")).ok).toBe(false);
    expect((await manager.readRawNote("global/gotchas/100%ZZ.md")).ok).toBe(
      false,
    );
    expect((await manager.readRawNote("templates/4-pillar-lesson.md")).ok).toBe(
      false,
    );
    expect((await manager.readRawNote("global/.hidden.md")).ok).toBe(false);
    expect((await manager.readRawNote("global/gotchas/notes.txt")).ok).toBe(false);

    await symlink(
      join(vault, "templates", "4-pillar-lesson.md"),
      join(vault, "global", "gotchas", "2026-12-13-template-link.md"),
    );
    expect(
      (await manager.readRawNote("global/gotchas/2026-12-13-template-link.md"))
        .ok,
    ).toBe(false);

    const outsideSecret = join(tmpdir(), `outside-secret-${Date.now()}.md`);
    tempDirs.push(outsideSecret);
    await writeFile(outsideSecret, "secret", "utf8");
    await symlink(
      outsideSecret,
      join(vault, "global", "gotchas", "2026-12-13-symlink-escape.md"),
    );
    const symlinkRes = await manager.readRawNote(
      "global/gotchas/2026-12-13-symlink-escape.md",
    );
    expect(symlinkRes.ok).toBe(false);

    const completed = await manager.completeNoteRelPaths("cafe-auth");
    expect(completed).toEqual([
      "global/gotchas/2026-12-12-cafe-auth-snippet.md",
    ]);
  });
});

import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NoteWriter } from "../src/core/note-writer.js";
import { VaultIndexManager } from "../src/core/vault-index.js";

describe("note-writer", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  async function setupWriter(): Promise<{
    vault: string;
    index: VaultIndexManager;
    writer: NoteWriter;
  }> {
    const vault = await mkdtemp(join(tmpdir(), "vault-writer-"));
    tempDirs.push(vault);
    const index = new VaultIndexManager(vault);
    const writer = new NoteWriter(index);
    return { vault, index, writer };
  }

  it("saves 4-pillar notes, handles collisions, and detects near-duplicates", async () => {
    const { index, writer } = await setupWriter();

    const first = await writer.observeNote({
      title: "Redis Lock Timeout",
      pattern: "- **Symptom**: Worker lock expires early",
      cause: "Root Cause: Long job exceeds TTL",
      fix: "Resolution: Renew lock lease periodically",
      prevention_rule: "Rule: Renew distributed locks before half TTL.",
      scope: "project",
      project: "worker-api",
      tags: "Redis, Lock",
    });

    expect(first.status).toBe("saved");
    expect(first.isUpdate).toBe(false);
    expect(basename(first.path)).toMatch(/^\d{4}-\d{2}-\d{2}-redis-lock-timeout\.md$/);

    const content = await readFile(first.path, "utf8");
    expect(content).toContain("- **Symptom**: Worker lock expires early");
    expect(content).toContain("- **Root Cause**: Long job exceeds TTL");
    expect(content).toContain("- \"redis\"\n  - \"lock\"\n  - \"project\"\n  - \"worker-api\"");

    const collision = await writer.observeNote({
      title: "Redis Lock Timeout",
      pattern: "Second occurrence",
      cause: "Still timing out",
      fix: "Increase TTL",
      prevention_rule: "Keep lock heartbeat active.",
      scope: "project",
      project: "worker-api",
    });
    expect(basename(collision.path)).toMatch(/-redis-lock-timeout-1\.md$/);
    expect(collision.notices.some((n) => n.includes("Saved versioned copy"))).toBe(
      true,
    );

    const recall = await index.runRecallSearch({
      query: "redis lock",
      project: "worker-api",
    });
    expect(recall.ok).toBe(true);
    if (recall.ok) {
      expect(recall.totalMatches).toBe(2);
    }

    const nearDup = await writer.observeNote({
      title: "Redis Lock Timeout Issue",
      pattern: "Similar symptom",
      cause: "Same root cause",
      fix: "Same fix",
      prevention_rule: "Same rule.",
      scope: "project",
      project: "worker-api",
    });
    expect(
      nearDup.notices.some((n) => n.includes("Similar existing note(s) found")),
    ).toBe(true);
  });

  it("updates existing note with overwrite=true while preserving created date", async () => {
    const { vault, writer } = await setupWriter();
    const dir = join(vault, "global", "gotchas");
    await mkdir(dir, { recursive: true });
    const existingFile = join(dir, "2026-10-01-bun-timer-leak.md");
    await writeFile(
      existingFile,
      `---
type: memory-lesson
title: "Bun Timer Leak"
tags:
  - bun
created: 2026-10-01
scope: "global"
category: "gotcha"
---

# Bun Timer Leak

## Pattern
- **Symptom**: Old symptom

## Fix
- **Resolution**: Old fix

## Prevention Rule
- **Rule**: Old rule
`,
      "utf8",
    );

    const updated = await writer.observeNote({
      title: "Bun Timer Leak",
      pattern: "Timers keep process alive",
      cause: "Unref missing on interval",
      fix: "Call timer.unref() in cleanup",
      prevention_rule: "Always unref or clear intervals in teardown.",
      scope: "global",
      category: "gotcha",
      overwrite: true,
    });

    expect(updated.status).toBe("updated");
    expect(updated.isUpdate).toBe(true);
    expect(updated.path).toBe(existingFile);

    const raw = await readFile(existingFile, "utf8");
    expect(raw).toContain("created: 2026-10-01");
    expect(raw).toContain("Call timer.unref() in cleanup");
  });

  it("serializes parallel observe calls in the same directory cleanly", async () => {
    const { writer } = await setupWriter();

    const [a, b, c] = await Promise.all([
      writer.observeNote({
        title: "Parallel Check",
        pattern: "P1",
        cause: "C1",
        fix: "F1",
        prevention_rule: "R1",
        scope: "project",
        project: "parallel-app",
      }),
      writer.observeNote({
        title: "Parallel Check",
        pattern: "P2",
        cause: "C2",
        fix: "F2",
        prevention_rule: "R2",
        scope: "project",
        project: "parallel-app",
      }),
      writer.observeNote({
        title: "Parallel Check",
        pattern: "P3",
        cause: "C3",
        fix: "F3",
        prevention_rule: "R3",
        scope: "project",
        project: "parallel-app",
      }),
    ]);

    const paths = new Set([a.path, b.path, c.path]);
    expect(paths.size).toBe(3);
  });

  it("prevents fragmentation and duplicate new-project notices for parallel variant project names", async () => {
    const { writer } = await setupWriter();

    const [first, second] = await Promise.all([
      writer.observeNote({
        title: "First Hub Note",
        pattern: "P1",
        cause: "C1",
        fix: "F1",
        prevention_rule: "R1",
        scope: "project",
        project: "gamma-service",
      }),
      writer.observeNote({
        title: "Second Hub Note",
        pattern: "P2",
        cause: "C2",
        fix: "F2",
        prevention_rule: "R2",
        scope: "project",
        project: "gamma",
      }),
    ]);

    expect(first.project).toBe("gamma-service");
    expect(first.isNewProject).toBe(true);
    expect(second.project).toBe("gamma-service");
    expect(second.autoRouted).toBe(true);
    expect(second.isNewProject).toBe(false);

    const formatted = writer.formatObserveResponse(second);
    expect(formatted).toContain("Memory note saved directly to Obsidian Vault:");
    expect(formatted).toContain("- Project: gamma-service");
  });

  it("creates a new note when overwrite=true has no existing match", async () => {
    const { writer } = await setupWriter();
    const res = await writer.observeNote({
      title: "Brand New Overwrite Note",
      pattern: "Patterns in logs show retries",
      cause: "Caused by timeout",
      fix: "Fixed the race condition",
      prevention_rule: "Rules must be strict",
      scope: "global",
      category: "preference",
      overwrite: true,
    });
    expect(res.status).toBe("saved");
    expect(res.isUpdate).toBe(false);
    expect(res.category).toBe("preference");

    const written = await readFile(res.path, "utf8");
    expect(written).toContain("- **Symptom**: Patterns in logs show retries");
    expect(written).toContain("- **Root Cause**: Caused by timeout");
    expect(written).toContain("- **Resolution**: Fixed the race condition");
    expect(written).toContain("- **Rule**: Rules must be strict");
  });

  it("sorts versioned collision suffixes numerically and avoids overwriting unrelated non-ASCII notes", async () => {
    const { vault, writer } = await setupWriter();
    const dir = join(vault, "projects", "num-app");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "2026-12-01-cache-bug-9.md"),
      "---\ntitle: \"Cache Bug\"\ncreated: 2026-12-01\n---\n",
      "utf8",
    );
    await writeFile(
      join(dir, "2026-12-01-cache-bug-10.md"),
      "---\ntitle: \"Cache Bug\"\ncreated: 2026-12-01\n---\n",
      "utf8",
    );

    const updated10 = await writer.observeNote({
      title: "Cache Bug",
      pattern: "P",
      cause: "C",
      fix: "Updated 10",
      prevention_rule: "R",
      scope: "project",
      project: "num-app",
      overwrite: true,
    });
    expect(basename(updated10.path)).toBe("2026-12-01-cache-bug-10.md");

    const jpA = await writer.observeNote({
      title: "メモ一",
      pattern: "PA",
      cause: "CA",
      fix: "FA",
      prevention_rule: "RA",
      scope: "project",
      project: "num-app",
      overwrite: true,
    });
    const jpB = await writer.observeNote({
      title: "メモ二",
      pattern: "PB",
      cause: "CB",
      fix: "FB",
      prevention_rule: "RB",
      scope: "project",
      project: "num-app",
      overwrite: true,
    });
    expect(jpA.path).not.toBe(jpB.path);
    expect(jpA.isUpdate).toBe(false);
    expect(jpB.isUpdate).toBe(false);
    expect(basename(jpB.path)).toMatch(/-note-1\.md$/);
  });

  it("rejects empty or label-only 4-pillar fields and handles long-filename atomic overwrites", async () => {
    const { vault, writer } = await setupWriter();

    await expect(
      writer.observeNote({
        title: "Empty Pillar Check",
        pattern: "   ",
        cause: "Valid cause",
        fix: "Valid fix",
        prevention_rule: "Valid rule",
        scope: "global",
      }),
    ).rejects.toThrow("pattern");

    await expect(
      writer.observeNote({
        title: "Label Only Check",
        pattern: "Valid symptom",
        cause: "Root Cause:",
        fix: "Resolution:   ",
        prevention_rule: "Valid rule",
        scope: "global",
      }),
    ).rejects.toThrow("cause, fix");

    const dir = join(vault, "global", "gotchas");
    await mkdir(dir, { recursive: true });
    const longSlug = "a".repeat(210);
    const longFile = join(dir, `2026-12-01-${longSlug}.md`);
    await writeFile(
      longFile,
      `---\ntitle: "Long Name Target"\ncreated: 2026-12-01\n---\n`,
      "utf8",
    );

    const updated = await writer.observeNote({
      title: "Long Name Target",
      pattern: "Long filename triggers temp path overflow",
      cause: "Temp path embedded full base filename",
      fix: "Use short random temp filename",
      prevention_rule: "Keep atomic temp filenames short and bounded.",
      scope: "global",
      category: "gotcha",
      overwrite: true,
    });
    expect(updated.isUpdate).toBe(true);
    expect(updated.path).toBe(longFile);
  });

  it("detects cross-process project directories created during TTL cache window and avoids git detection for global notes", async () => {
    const { vault, index, writer } = await setupWriter();
    await index.ensureVaultIndex(true);

    // Simulate another process creating a new project hub while index TTL is still warm
    const externalHub = join(vault, "projects", "delta-service");
    await mkdir(externalHub, { recursive: true });
    await writeFile(
      join(externalHub, "2026-12-10-init.md"),
      `---\ntitle: "Init"\ncreated: 2026-12-10\n---\n## Fix\n- **Resolution**: Done\n`,
      "utf8",
    );

    const routed = await writer.observeNote({
      title: "Cross Process Routing",
      pattern: "Warm TTL missed new hub",
      cause: "Only cached index projectDirs were consulted",
      fix: "Read live projects subdirectories before resolving",
      prevention_rule: "Check live project dirs before creating a new hub.",
      scope: "project",
      project: "delta",
    });
    expect(routed.project).toBe("delta-service");
    expect(routed.autoRouted).toBe(true);
    expect(routed.isNewProject).toBe(false);

    const globalSaved = await writer.observeNote({
      title: "Global Without Git",
      pattern: "Global write spawned git",
      cause: "detectProject ran unconditionally",
      fix: "Skip detectProject for global scope",
      prevention_rule: "Skip repo detection when scope is global.",
      scope: "global",
      category: "gotcha",
      cwd: "/nonexistent/cwd/path",
    });
    expect(globalSaved.project).toBe("global");
    expect(globalSaved.scope).toBe("global");

    const mixedCaseProj = await writer.observeNote({
      title: "Mixed Case Project Tags",
      pattern: "Uppercase project tag triggers doctor warning",
      cause: "pushUniqueTag preserved original case",
      fix: "Push lowercased tag into frontmatter",
      prevention_rule: "Always normalize frontmatter tags to lowercase.",
      scope: "project",
      project: "MyApp",
      tags: "TypeScript, Auth",
    });
    const mixedContent = await readFile(mixedCaseProj.path, "utf8");
    expect(mixedContent).toContain('- "typescript"\n  - "auth"\n  - "project"\n  - "myapp"');
    expect(mixedContent).toContain('project: "MyApp"');
    const mixedDiag = await index.buildVaultDiagnostics("doctor");
    expect(mixedDiag.ok).toBe(true);
    if (mixedDiag.ok) {
      expect(mixedDiag.structured.doctor?.mixedCaseTags).toBe(0);
    }

    await writer.flush();
  });

  it("writes lifecycle status and preserves existing status and custom frontmatter on overwrite", async () => {
    const { vault, writer } = await setupWriter();
    const dir = join(vault, "projects", "lifecycle-app");
    await mkdir(dir, { recursive: true });
    const existing = join(dir, "2026-11-01-old-cache-rule.md");
    await writeFile(
      existing,
      `---
type: memory-lesson
title: "Old Cache Rule"
aliases:
  - cache-v1
author: core-team
tags:
  - cache
created: 2026-11-01
status: superseded
scope: "project"
project: "lifecycle-app"
---

# Old Cache Rule

## Pattern
- **Symptom**: Old symptom

## Fix
- **Resolution**: Old fix
`,
      "utf8",
    );

    const preserved = await writer.observeNote({
      title: "Old Cache Rule",
      pattern: "Updated symptom",
      cause: "Updated cause",
      fix: "Updated fix",
      prevention_rule: "Updated rule",
      scope: "project",
      project: "lifecycle-app",
      overwrite: true,
    });
    expect(preserved.noteStatus).toBe("superseded");
    const preservedRaw = await readFile(existing, "utf8");
    expect(preservedRaw).toContain('status: "superseded"');
    expect(preservedRaw).toContain("aliases:\n  - cache-v1");
    expect(preservedRaw).toContain("author: core-team");

    const reactivated = await writer.observeNote({
      title: "Old Cache Rule",
      pattern: "Reactivated symptom",
      cause: "Reactivated cause",
      fix: "Reactivated fix",
      prevention_rule: "Reactivated rule",
      scope: "project",
      project: "lifecycle-app",
      overwrite: true,
      status: "active",
    });
    expect(reactivated.noteStatus).toBe("active");
    const reactivatedRaw = await readFile(existing, "utf8");
    expect(reactivatedRaw).toContain('status: "active"');
    expect(reactivatedRaw).toContain("aliases:\n  - cache-v1");
  });
});

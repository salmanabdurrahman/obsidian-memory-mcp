import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { PI_AGENT_DIR } from "../src/core/config.js";
import {
  ProjectResolver,
  resolveProjectName,
  sanitizeProjectName,
  searchProjects,
} from "../src/core/project-resolver.js";

const execFileAsync = promisify(execFile);

describe("project-resolver", () => {
  const tempDirs: string[] = [];
  const originalDisableAliasesEnv =
    process.env.OBSIDIAN_MEMORY_DISABLE_BUILTIN_ALIASES;

  afterEach(async () => {
    if (originalDisableAliasesEnv === undefined) {
      delete process.env.OBSIDIAN_MEMORY_DISABLE_BUILTIN_ALIASES;
    } else {
      process.env.OBSIDIAN_MEMORY_DISABLE_BUILTIN_ALIASES =
        originalDisableAliasesEnv;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("sanitizes unsafe path characters and bounds long project names", () => {
    expect(sanitizeProjectName("../evil/repo")).toBe("evil-repo");
    expect(sanitizeProjectName("..")).toBe("default-project");
    expect(sanitizeProjectName("my app@v2")).toBe("my-app-v2");
    expect(sanitizeProjectName("a".repeat(150)).length).toBeLessThanOrEqual(100);
  });

  it("handles prototype-named projects and sanitizes .aliases.json targets safely", async () => {
    const existing = ["pi-agent"];
    expect(resolveProjectName("constructor", existing).resolved).toBe("constructor");
    expect(resolveProjectName("__proto__", existing).resolved).toBe("__proto__");

    const vault = await makeTempDir("vault-alias-sec-");
    await writeFile(
      join(vault, ".aliases.json"),
      JSON.stringify({
        evil: "../../outside",
        constructor: "bad",
      }),
      "utf8",
    );
    const resolver = new ProjectResolver(vault);
    const aliases = await resolver.loadProjectAliases();
    expect(resolveProjectName("evil", existing, aliases).resolved).toBe("outside");
    expect(resolveProjectName("constructor", existing, aliases).resolved).toBe(
      "constructor",
    );
  });

  it("resolves built-in aliases, normalized names, and token boundaries without false generic routing", () => {
    const existing = [
      "pi-agent",
      "instadapp-fluid",
      "bisakerja-api",
      "recova-backend-v2",
    ];

    expect(resolveProjectName("agent", existing)).toEqual({
      resolved: "pi-agent",
      autoRouted: true,
      isNew: false,
      original: "agent",
    });

    expect(resolveProjectName("PI_AGENT", existing)).toEqual({
      resolved: "pi-agent",
      autoRouted: true,
      isNew: false,
      original: "PI_AGENT",
    });

    expect(resolveProjectName("bisakerja", existing)).toEqual({
      resolved: "bisakerja-api",
      autoRouted: true,
      isNew: false,
      original: "bisakerja",
    });

    expect(resolveProjectName("api", existing)).toEqual({
      resolved: "api",
      autoRouted: false,
      isNew: true,
      original: "api",
    });

    expect(resolveProjectName("recova-v2-backend", existing)).toEqual({
      resolved: "recova-backend-v2",
      autoRouted: true,
      isNew: false,
      original: "recova-v2-backend",
    });
  });

  it("filters project hubs in normal and strict modes", () => {
    const hubs = [
      { name: "bisakerja-api", count: 4 },
      { name: "other-api", count: 2 },
    ];
    expect(searchProjects("api", hubs, false)).toHaveLength(2);
    expect(searchProjects("api", hubs, true)).toHaveLength(0);
    expect(searchProjects("---", hubs, false)).toHaveLength(0);
    expect(searchProjects("   ", hubs, false)).toHaveLength(0);
    expect(searchProjects("bisakerja", hubs, true)).toEqual([
      { name: "bisakerja-api", count: 4 },
    ]);
  });

  it("loads custom .aliases.json overrides from the vault directory", async () => {
    const vault = await makeTempDir("vault-alias-");
    await writeFile(
      join(vault, ".aliases.json"),
      JSON.stringify({ MyAlias: "target-hub" }),
      "utf8",
    );

    const resolver = new ProjectResolver(vault);
    const aliases = await resolver.loadProjectAliases();
    expect(aliases.myalias).toBe("target-hub");
    expect(aliases.agent).toBe("pi-agent");

    await writeFile(join(vault, ".aliases.json"), "{ invalid json", "utf8");
    resolver.clearCaches();
    const fallbackAliases = await resolver.loadProjectAliases();
    expect(fallbackAliases.agent).toBe("pi-agent");

    await writeFile(
      join(vault, ".aliases.json"),
      JSON.stringify({ custom: "custom-hub" }),
      "utf8",
    );
    process.env.OBSIDIAN_MEMORY_DISABLE_BUILTIN_ALIASES = "1";
    const customOnly = await resolver.loadProjectAliases();
    expect(customOnly.agent).toBeUndefined();
    expect(customOnly.custom).toBe("custom-hub");
  });

  it("detects Pi agent path, plain directories, git repos, and git worktrees", async () => {
    const vault = await makeTempDir("vault-detect-");
    const resolver = new ProjectResolver(vault);

    expect(await resolver.detectProject(PI_AGENT_DIR)).toBe("pi-agent");

    const plainDir = await makeTempDir("plain-proj-");
    const detectedPlain = await resolver.detectProject(plainDir);
    expect(detectedPlain.startsWith("plain-proj-")).toBe(true);

    const repoParent = await makeTempDir("git-parent-");
    const mainRepo = join(repoParent, "alpha-service");
    const subDir = join(mainRepo, "packages", "core");
    await mkdir(subDir, { recursive: true });
    await execFileAsync("git", ["init"], { cwd: mainRepo });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], {
      cwd: mainRepo,
    });
    await execFileAsync("git", ["config", "user.name", "Test"], {
      cwd: mainRepo,
    });
    await writeFile(join(mainRepo, "README.md"), "hi\n", "utf8");
    await execFileAsync("git", ["add", "README.md"], { cwd: mainRepo });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: mainRepo });

    expect(await resolver.detectProject(subDir)).toBe("alpha-service");

    const worktreeDir = join(repoParent, "alpha-worktree");
    await execFileAsync(
      "git",
      ["worktree", "add", worktreeDir, "-b", "feat/wt"],
      { cwd: mainRepo },
    );
    expect(await resolver.detectProject(worktreeDir)).toBe("alpha-service");
  });
});

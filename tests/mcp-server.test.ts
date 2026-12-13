import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { parseCliArgs } from "../src/index.js";
import { createMemoryServer } from "../src/server.js";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST_ENTRY = join(REPO_ROOT, "dist", "index.js");

describe("mcp server & stdio entrypoint", () => {
  const tempDirs: string[] = [];

  beforeAll(async () => {
    await execFileAsync("npm", ["run", "build"], { cwd: REPO_ROOT });
  });

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  function firstText(res: Record<string, unknown>): string {
    const content = res.content;
    if (!Array.isArray(content)) return "";
    const first = content[0] as { type?: unknown; text?: unknown } | undefined;
    return first?.type === "text" && typeof first.text === "string"
      ? first.text
      : "";
  }

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function makeGitWorkspace(name: string): Promise<string> {
    const parent = await makeTempDir("mcp-repo-");
    const repoDir = join(parent, name);
    await mkdir(repoDir, { recursive: true });
    await execFileAsync("git", ["init"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], {
      cwd: repoDir,
    });
    await execFileAsync("git", ["config", "user.name", "Test"], {
      cwd: repoDir,
    });
    await writeFile(join(repoDir, "README.md"), "# test\n", "utf8");
    await execFileAsync("git", ["add", "README.md"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });
    return repoDir;
  }

  it("parses CLI flags cleanly", () => {
    expect(parseCliArgs([])).toEqual({ help: false, version: false });
    expect(parseCliArgs(["-h"])).toEqual({ help: true, version: false });
    expect(parseCliArgs(["--help"])).toEqual({ help: true, version: false });
    expect(parseCliArgs(["-v"])).toEqual({ help: false, version: true });
    expect(parseCliArgs(["--version"])).toEqual({ help: false, version: true });
    expect(parseCliArgs(["--vault", "/tmp/v"])).toEqual({
      help: false,
      version: false,
      vaultPath: "/tmp/v",
    });
    expect(parseCliArgs(["--vault=/tmp/v2"])).toEqual({
      help: false,
      version: false,
      vaultPath: "/tmp/v2",
    });
    expect(() => parseCliArgs(["--vault"])).toThrow();
    expect(() => parseCliArgs(["--vault", "   "])).toThrow();
    expect(() => parseCliArgs(["--vault", "--other"])).toThrow();
    expect(() => parseCliArgs(["--vault="])).toThrow();
    expect(() => parseCliArgs(["--unknown"])).toThrow();
  });

  it("exposes tools, annotations, instructions, and validates all recall/observe/projects modes over InMemoryTransport", async () => {
    const vault = await makeTempDir("mcp-mem-vault-");
    const repoDir = await makeGitWorkspace("orders-api");
    const { server, indexManager } = createMemoryServer({ vaultPath: vault });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();

    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    try {
      expect(client.getInstructions()).toContain("obsidian_recall");
      expect(client.getInstructions()).toContain("cwd");

      const listRes = await client.listTools();
      const toolMap = new Map(listRes.tools.map((t) => [t.name, t]));
      expect(Array.from(toolMap.keys()).sort()).toEqual([
        "obsidian_observe",
        "obsidian_projects",
        "obsidian_recall",
      ]);
      expect(toolMap.get("obsidian_recall")?.annotations?.readOnlyHint).toBe(
        true,
      );
      expect(toolMap.get("obsidian_projects")?.annotations?.readOnlyHint).toBe(
        true,
      );
      expect(toolMap.get("obsidian_observe")?.annotations?.readOnlyHint).toBe(
        false,
      );

      const obsRes = await client.callTool({
        name: "obsidian_observe",
        arguments: {
          title: "Idempotency Key Conflict",
          pattern: "Duplicate order inserts on retry",
          cause: "Missing unique index on idempotency_key",
          fix: "Add unique constraint and return stored order",
          prevention_rule: "Enforce DB unique index for idempotency keys.",
          cwd: repoDir,
          tags: "orders postgres",
        },
      });
      expect(obsRes.isError).toBeFalsy();
      const obsStruct = obsRes.structuredContent as {
        project: string;
        status: string;
      };
      expect(obsStruct.project).toBe("orders-api");
      expect(obsStruct.status).toBe("saved");

      const compactRecall = await client.callTool({
        name: "obsidian_recall",
        arguments: {
          query: "idempotency key",
          cwd: repoDir,
        },
      });
      expect(compactRecall.isError).toBeFalsy();
      const compactStruct = compactRecall.structuredContent as {
        totalMatches: number;
        matches: Array<{ title: string; cause?: string }>;
      };
      expect(compactStruct.totalMatches).toBe(1);
      expect(compactStruct.matches[0]?.title).toBe("Idempotency Key Conflict");
      expect(compactStruct.matches[0]?.cause).toBeUndefined();

      const fullRecall = await client.callTool({
        name: "obsidian_recall",
        arguments: {
          query: "idempotency key",
          cwd: repoDir,
          include_full: true,
        },
      });
      const fullStruct = fullRecall.structuredContent as {
        matches: Array<{ cause?: string }>;
      };
      expect(fullStruct.matches[0]?.cause).toContain("unique index");

      for (const mode of ["inventory", "recent", "stats", "doctor", "aliases"] as const) {
        const modeRes = await client.callTool({
          name: "obsidian_recall",
          arguments: { mode, cwd: repoDir },
        });
        expect(modeRes.isError).toBeFalsy();
        expect(
          (modeRes.structuredContent as { mode: string }).mode,
        ).toBe(mode);
      }

      const missingQuery = await client.callTool({
        name: "obsidian_recall",
        arguments: { mode: "search" },
      });
      expect(missingQuery.isError).toBe(true);

      const blankQuery = await client.callTool({
        name: "obsidian_recall",
        arguments: { query: "   " },
      });
      expect(blankQuery.isError).toBe(true);

      const invalidSince = await client.callTool({
        name: "obsidian_recall",
        arguments: { query: "idempotency", since: "not-a-date" },
      });
      expect(invalidSince.isError).toBe(true);

      const emptyPillar = await client.callTool({
        name: "obsidian_observe",
        arguments: {
          title: "   ",
          pattern: "P",
          cause: "C",
          fix: "F",
          prevention_rule: "R",
        },
      });
      expect(emptyPillar.isError).toBe(true);

      const labelOnlyPillar = await client.callTool({
        name: "obsidian_observe",
        arguments: {
          title: "Label Only",
          pattern: "Symptom:",
          cause: "C",
          fix: "F",
          prevention_rule: "R",
        },
      });
      expect(labelOnlyPillar.isError).toBe(true);

      const zeroMatch = await client.callTool({
        name: "obsidian_recall",
        arguments: { query: "nonexistent-topic-xyz", cwd: "   " },
      });
      expect(zeroMatch.isError).toBeFalsy();
      expect((zeroMatch.structuredContent as { totalMatches: number }).totalMatches).toBe(0);

      const updatedObs = await client.callTool({
        name: "obsidian_observe",
        arguments: {
          title: "Idempotency Key Conflict",
          pattern: "Duplicate order inserts on retry",
          cause: "Missing unique index on idempotency_key",
          fix: "Add unique constraint and return stored order idempotently",
          prevention_rule: "Enforce DB unique index for idempotency keys.",
          cwd: repoDir,
          overwrite: true,
        },
      });
      expect(updatedObs.isError).toBeFalsy();
      const updatedStruct = updatedObs.structuredContent as {
        isUpdate: boolean;
        status: string;
      };
      expect(updatedStruct.isUpdate).toBe(true);
      expect(updatedStruct.status).toBe("updated");

      const allProjectsRes = await client.callTool({
        name: "obsidian_projects",
        arguments: {},
      });
      expect(allProjectsRes.isError).toBeFalsy();
      expect(
        (allProjectsRes.structuredContent as { projects: Array<{ name: string }> })
          .projects[0]?.name,
      ).toBe("orders-api");

      const unmatchedProjectsRes = await client.callTool({
        name: "obsidian_projects",
        arguments: { query: "unrelated-xyz" },
      });
      expect(unmatchedProjectsRes.isError).toBeFalsy();
      expect(
        (unmatchedProjectsRes.structuredContent as { matched: unknown[] }).matched,
      ).toHaveLength(0);

      const projectsRes = await client.callTool({
        name: "obsidian_projects",
        arguments: { query: "orders" },
      });
      expect(projectsRes.isError).toBeFalsy();
      const projStruct = projectsRes.structuredContent as {
        resolvedProject: string;
        totalProjects: number;
      };
      expect(projStruct.resolvedProject).toBe("orders-api");
      expect(projStruct.totalProjects).toBe(1);

      const resourcesList = await client.listResources();
      expect(resourcesList.resources.map((r) => r.uri).sort()).toEqual([
        "obsidian://aliases",
        "obsidian://inventory",
      ]);

      const templatesList = await client.listResourceTemplates();
      expect(
        templatesList.resourceTemplates.map((t) => t.uriTemplate),
      ).toContain("obsidian://note/{+relPath}");

      const invResource = await client.readResource({
        uri: "obsidian://inventory",
      });
      const invFirst = invResource.contents[0];
      expect(invFirst && "text" in invFirst ? invFirst.text : "").toContain(
        '"totalNotes": 1',
      );

      const aliasResource = await client.readResource({
        uri: "obsidian://aliases",
      });
      const aliasFirst = aliasResource.contents[0];
      expect(aliasFirst && "text" in aliasFirst ? aliasFirst.text : "").toContain(
        '"mode": "aliases"',
      );

      const recallMatches = compactStruct as unknown as {
        matches: Array<{ path: string }>;
      };
      const firstPath = recallMatches.matches[0]?.path ?? "";
      const relPart = firstPath.slice(vault.length + 1).replace(/\\/g, "/");
      const noteResource = await client.readResource({
        uri: `obsidian://note/${relPart}`,
      });
      const noteFirst = noteResource.contents[0];
      expect(noteFirst && "text" in noteFirst ? noteFirst.text : "").toContain(
        "Idempotency Key Conflict",
      );

      await expect(
        client.readResource({ uri: "obsidian://note/../outside.md" }),
      ).rejects.toThrow();

      const promptsList = await client.listPrompts();
      expect(promptsList.prompts.map((p) => p.name).sort()).toEqual([
        "obsidian-doctor",
        "obsidian-inventory",
        "obsidian-observe",
        "obsidian-recall",
      ]);

      const recallPrompt = await client.getPrompt({
        name: "obsidian-recall",
        arguments: { query: "idempotency", scope: "project" },
      });
      const promptMsg = recallPrompt.messages[0]?.content;
      expect(
        promptMsg && promptMsg.type === "text" ? promptMsg.text : "",
      ).toContain('query="idempotency"');

      const doctorPrompt = await client.getPrompt({
        name: "obsidian-doctor",
      });
      const docMsg = doctorPrompt.messages[0]?.content;
      expect(docMsg && docMsg.type === "text" ? docMsg.text : "").toContain(
        'mode="doctor"',
      );
    } finally {
      await client.close();
      await server.close();
      indexManager.dispose();
    }
  });

  it("communicates cleanly over compiled stdio entrypoint without stdout framing pollution", async () => {
    const vault = await makeTempDir("mcp-stdio-vault-");

    const { stdout: verOut } = await execFileAsync(process.execPath, [
      DIST_ENTRY,
      "--version",
    ]);
    expect(verOut.trim()).toBe("0.1.0");

    const { stdout: helpOut } = await execFileAsync(process.execPath, [
      DIST_ENTRY,
      "--help",
    ]);
    expect(helpOut).toContain("obsidian-memory-mcp");
    expect(helpOut).toContain("--vault <path>");

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [DIST_ENTRY, "--vault", vault],
      stderr: "pipe",
    });

    const stderrChunks: string[] = [];
    transport.stderr?.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk.toString("utf8"));
    });

    const client = new Client({ name: "stdio-test-client", version: "1.0.0" });
    await client.connect(transport);

    try {
      const tools = await client.listTools();
      expect(tools.tools).toHaveLength(3);

      const saved = await client.callTool({
        name: "obsidian_observe",
        arguments: {
          title: "Stdio Transport Check",
          pattern: "Stdout logging breaks JSON-RPC",
          cause: "console.log writes to stdout",
          fix: "Write internal logs only to stderr",
          prevention_rule: "Never use console.log in stdio MCP servers.",
          scope: "global",
          category: "gotcha",
        },
      });
      expect(saved.isError).toBeFalsy();

      const recalled = await client.callTool({
        name: "obsidian_recall",
        arguments: { query: "stdio transport" },
      });
      expect(recalled.isError).toBeFalsy();
      const struct = recalled.structuredContent as { totalMatches: number };
      expect(struct.totalMatches).toBe(1);
      expect(stderrChunks.join("")).toBe("");
    } finally {
      await client.close();
    }
  });

  it("returns explicit error when vault directory does not exist on read tools", async () => {
    const missingVault = join(tmpdir(), `missing-mcp-vault-${Date.now()}`);
    const { server, indexManager } = createMemoryServer({
      vaultPath: missingVault,
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "missing-vault-client", version: "1.0.0" });
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    try {
      const recallErr = await client.callTool({
        name: "obsidian_recall",
        arguments: { query: "anything" },
      });
      expect(recallErr.isError).toBe(true);

      const projErr = await client.callTool({
        name: "obsidian_projects",
        arguments: {},
      });
      expect(projErr.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
      indexManager.dispose();
    }
  });

  it("resolves workspace via MCP roots, guards unsafe defaultCwd, and handles non-substring aliases", async () => {
    const vault = await makeTempDir("mcp-roots-vault-");
    const repoA = await makeGitWorkspace("roots-alpha");
    const repoB = await makeGitWorkspace("roots-beta");

    let activeRoots = [{ uri: pathToFileURL(repoA).href, name: "alpha" }];
    const { server, indexManager } = createMemoryServer({
      vaultPath: vault,
      defaultCwd: homedir(),
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client(
      { name: "roots-client", version: "1.0.0" },
      { capabilities: { roots: { listChanged: true } } },
    );
    client.setRequestHandler(ListRootsRequestSchema, async () => ({
      roots: activeRoots,
    }));

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    try {
      const obsA = await client.callTool({
        name: "obsidian_observe",
        arguments: {
          title: "Root Resolved Note",
          pattern: "Missing cwd param",
          cause: "Client relies on MCP roots",
          fix: "Fallback to listRoots",
          prevention_rule: "Use MCP roots when cwd is omitted.",
          status: "superseded",
        },
      });
      expect(obsA.isError).toBeFalsy();
      expect((obsA.structuredContent as { project: string }).project).toBe(
        "roots-alpha",
      );
      expect(
        (obsA.structuredContent as { noteStatus?: string }).noteStatus,
      ).toBe("superseded");

      activeRoots = [{ uri: pathToFileURL(repoB).href, name: "beta" }];
      await client.notification({ method: "notifications/roots/list_changed" });

      const obsB = await client.callTool({
        name: "obsidian_observe",
        arguments: {
          title: "Updated Root Note",
          pattern: "Roots changed",
          cause: "Workspace switched",
          fix: "Invalidate cached root on notification",
          prevention_rule: "Refresh root cache on list_changed.",
        },
      });
      expect(obsB.isError).toBeFalsy();
      expect((obsB.structuredContent as { project: string }).project).toBe(
        "roots-beta",
      );

      // Non-substring alias when target hub does not exist yet
      const aliasNewRes = await client.callTool({
        name: "obsidian_projects",
        arguments: { query: "bv" },
      });
      const aliasNewText = firstText(aliasNewRes);
      expect(aliasNewText).toContain("new project directory will be created");
      expect(aliasNewText).not.toContain("auto-routes to existing project 'veda'");

      // Non-substring alias when target hub exists
      await client.callTool({
        name: "obsidian_observe",
        arguments: {
          title: "Veda Hub Seed",
          pattern: "P",
          cause: "C",
          fix: "F",
          prevention_rule: "R",
          project: "veda",
        },
      });
      const aliasExistingRes = await client.callTool({
        name: "obsidian_projects",
        arguments: { query: "bv" },
      });
      const aliasExistingText = firstText(aliasExistingRes);
      expect(aliasExistingText).toContain(
        "auto-routes to existing project 'veda'",
      );
      expect(aliasExistingText).not.toContain(
        "NEW project directory will be created",
      );

      // Coexisting substring-matching hub still includes the auto-routed alias target
      await client.callTool({
        name: "obsidian_observe",
        arguments: {
          title: "BV Tools Seed",
          pattern: "P",
          cause: "C",
          fix: "F",
          prevention_rule: "R",
          project: "bv-tools",
        },
      });
      const coexistingRes = await client.callTool({
        name: "obsidian_projects",
        arguments: { query: "bv" },
      });
      const coexistingText = firstText(coexistingRes);
      expect(coexistingText).toContain("veda");
      expect(coexistingText).toContain("[Default auto-route match]");
      expect(coexistingText).toContain("bv-tools");

      // Inventory respects explicit project when cwd is omitted
      const invWithProject = await client.callTool({
        name: "obsidian_recall",
        arguments: { mode: "inventory", project: "veda" },
      });
      expect(invWithProject.isError).toBeFalsy();
      expect(
        (invWithProject.structuredContent as { project: string }).project,
      ).toBe("veda");
    } finally {
      await client.close();
      await server.close();
      indexManager.dispose();
    }

    // Unsafe defaultCwd without MCP roots refuses project writes but allows global writes
    const noRoots = createMemoryServer({
      vaultPath: vault,
      defaultCwd: homedir(),
    });
    const [ct2, st2] = InMemoryTransport.createLinkedPair();
    const noRootsClient = new Client({ name: "no-roots", version: "1.0.0" });
    await Promise.all([
      noRoots.server.connect(st2),
      noRootsClient.connect(ct2),
    ]);

    try {
      const unsafeProject = await noRootsClient.callTool({
        name: "obsidian_observe",
        arguments: {
          title: "Unsafe Home Cwd",
          pattern: "P",
          cause: "C",
          fix: "F",
          prevention_rule: "R",
        },
      });
      expect(unsafeProject.isError).toBe(true);

      const safeGlobal = await noRootsClient.callTool({
        name: "obsidian_observe",
        arguments: {
          title: "Safe Global Without Cwd",
          pattern: "P",
          cause: "C",
          fix: "F",
          prevention_rule: "R",
          scope: "global",
        },
      });
      expect(safeGlobal.isError).toBeFalsy();
    } finally {
      await noRootsClient.close();
      await noRoots.server.close();
      noRoots.indexManager.dispose();
    }
  });
});

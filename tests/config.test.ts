import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_VAULT_PATH,
  GENERIC_PROJECT_TOKENS,
  GLOBAL_SUBDIR,
  KNOWN_PROJECT_ALIASES,
  PI_AGENT_DIR,
  resolveVaultPath,
  SEARCH_STOPWORDS,
} from "../src/core/config.js";

describe("core config", () => {
  const originalVaultEnv = process.env.OBSIDIAN_MEMORY_VAULT_PATH;

  afterEach(() => {
    if (originalVaultEnv === undefined) {
      delete process.env.OBSIDIAN_MEMORY_VAULT_PATH;
    } else {
      process.env.OBSIDIAN_MEMORY_VAULT_PATH = originalVaultEnv;
    }
  });

  it("defaults to Obsidian Vault/Agent-Memory when no override or env var is set", () => {
    delete process.env.OBSIDIAN_MEMORY_VAULT_PATH;
    expect(resolveVaultPath()).toBe(resolve(DEFAULT_VAULT_PATH));
  });

  it("uses OBSIDIAN_MEMORY_VAULT_PATH when no explicit override is passed", () => {
    process.env.OBSIDIAN_MEMORY_VAULT_PATH = "~/custom-vault";
    expect(resolveVaultPath()).toBe(resolve(join(homedir(), "custom-vault")));
  });

  it("prefers explicit override over OBSIDIAN_MEMORY_VAULT_PATH", () => {
    process.env.OBSIDIAN_MEMORY_VAULT_PATH = "/tmp/env-vault";
    expect(resolveVaultPath("/tmp/explicit-vault")).toBe(
      resolve("/tmp/explicit-vault"),
    );
  });

  it("expands bare ~ to homedir", () => {
    expect(resolveVaultPath("~")).toBe(resolve(homedir()));
  });

  it("keeps canonical global category, alias, token, and stopword mappings", () => {
    expect(GLOBAL_SUBDIR).toEqual({
      gotcha: "gotchas",
      preference: "preferences",
      security: "security",
    });
    expect(KNOWN_PROJECT_ALIASES["pi-agent"]).toBe("pi-agent");
    expect(KNOWN_PROJECT_ALIASES.agent).toBe("pi-agent");
    expect(PI_AGENT_DIR).toBe(resolve(join(homedir(), ".pi", "agent")));
    expect(GENERIC_PROJECT_TOKENS.has("api")).toBe(true);
    expect(SEARCH_STOPWORDS.has("the")).toBe(true);
    expect(SEARCH_STOPWORDS.has("dengan")).toBe(true);
  });
});

# obsidian-memory-mcp

Local Model Context Protocol (MCP) server for structured, zero-setup Obsidian agent memory with BM25 recall ranking, 4-pillar technical note capture, and anti-fragmentation project hub resolution.

Designed to share a single centralized Obsidian vault (`~/Documents/Obsidian Vault/Agent-Memory/`) across multiple coding harnesses (such as Antigravity, Claude Code, OpenCode, Codex, and Cursor) alongside Pi's native extension.

## Features

- **Structured 4-Pillar Notes (`obsidian_observe`)**: Captures non-empty `Pattern`, `Cause`, `Fix`, and `Prevention Rule` in standardized Markdown with lowercase-normalized tags, optional lifecycle `status` (`active`, `superseded`, `deprecated`, `archived`), preserved custom frontmatter on `overwrite`, atomic writes, collision suffixes, live project directory checks for concurrent agents, and near-duplicate detection.
- **Ranked Local Recall (`obsidian_recall`)**: Fast in-memory BM25 + coordination ranking across scoped `global/<category>/` and `projects/<project>/` notes (titles, tags, pillars, and body) with diacritic-folded normalization, preserved multiline pillars in `include_full` mode, project affinity boost, status decay, and `inventory` / `recent` / `stats` / `doctor` (with offending paths) / `aliases` inspection modes.
- **Anti-Fragmentation Project Resolution (`obsidian_projects`)**: Worktree-aware Git root resolution (`git rev-parse --git-common-dir`), built-in and `.aliases.json` alias routing, and token-boundary matching to keep project notes consolidated.
- **MCP Resources & Prompts**: Exposes read-only resources (`obsidian://inventory`, `obsidian://aliases`, and `obsidian://note/{+relPath}` with path/symlink confinement) alongside reusable prompts (`obsidian-recall`, `obsidian-inventory`, `obsidian-doctor`, `obsidian-observe`) across MCP clients.

## Requirements

- Node.js `>=20.0.0`

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
npm run check
```

## Configuration

The vault directory defaults to `~/Documents/Obsidian Vault/Agent-Memory` and can be overridden with the `OBSIDIAN_MEMORY_VAULT_PATH` environment variable or `--vault <path>`. Set `OBSIDIAN_MEMORY_DISABLE_BUILTIN_ALIASES=1` to disable built-in project aliases and rely exclusively on `<vault>/.aliases.json`.

CLI options:

```bash
node dist/index.js --vault "/path/to/Agent-Memory"
node dist/index.js --version
node dist/index.js --help
```

Example stdio client entry (`mcp_config.json`):

```json
{
  "mcpServers": {
    "obsidian-memory": {
      "command": "node",
      "args": ["/path/to/obsidian-memory-mcp/dist/index.js"]
    }
  }
}
```

Pass `cwd` (active workspace path) or `project` in `obsidian_recall` and `obsidian_observe` tool calls so Git repository and worktree detection resolves the right hub regardless of the MCP process working directory. When `cwd` and `project` are omitted, the server falls back to MCP Roots (`roots/list`) if advertised by the client and guards project-scoped writes against falling back to `/` or `$HOME`.

The package also exports `createMemoryServer` (`obsidian-memory-mcp`) and core modules (`obsidian-memory-mcp/core/*`) for programmatic embedding.

## Project Layout

```txt
src/
├── index.ts                 # CLI flags and stdio MCP transport entrypoint
├── server.ts                # McpServer setup, instructions, roots, tools, resources, and prompts
└── core/
    ├── config.ts            # Vault path resolution, limits, stopwords, and alias defaults
    ├── types.ts             # Shared domain interfaces for notes, search, and diagnostics
    ├── markdown.ts          # Frontmatter, 4-pillar fence-aware parsing, tokenization, truncation
    ├── project-resolver.ts  # Worktree-safe Git root detection, .aliases.json, hub resolution
    ├── vault-index.ts       # Concurrent indexer, TTL/mtime cache, BM25 ranking, diagnostics
    └── note-writer.ts       # Serialized atomic 4-pillar writer, collision & duplicate checks
tests/
├── config.test.ts           # Configuration and vault path resolution tests
├── markdown.test.ts         # Markdown, 4-pillar parsing, and truncation tests
├── project-resolver.test.ts # Alias, token-boundary, Git repo, and worktree tests
├── vault-index.test.ts      # BM25 ranking, filter, inventory, stats, and doctor tests
├── note-writer.test.ts      # Atomic writes, collisions, overwrite, and concurrency tests
└── mcp-server.test.ts       # In-memory and stdio MCP server integration tests
```

## License

MIT

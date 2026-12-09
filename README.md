# obsidian-memory-mcp

> **Note:** This repository currently implements the core engine modules (`src/core/`) and unit test suite (`tests/`). The runnable stdio MCP server entrypoint (`src/index.ts` → `dist/index.js`) is upcoming.

Local Model Context Protocol (MCP) server for structured, zero-setup Obsidian agent memory with BM25 recall ranking, 4-pillar technical note capture, and anti-fragmentation project hub resolution.

Designed to share a single centralized Obsidian vault (`~/Documents/Obsidian Vault/Agent-Memory/`) across multiple coding harnesses (such as Antigravity, Claude Code, OpenCode, Codex, and Cursor) alongside Pi's native extension.

## Features

- **Structured 4-Pillar Notes (`obsidian_observe`)**: Captures `Pattern`, `Cause`, `Fix`, and `Prevention Rule` in standardized Markdown with atomic writes, collision suffixes, `overwrite` refinement, and near-duplicate detection.
- **Ranked Local Recall (`obsidian_recall`)**: Fast in-memory BM25 + coordination ranking across titles, tags, pillars, and body with project affinity boost, status decay, and `inventory` / `recent` / `stats` / `doctor` inspection modes.
- **Anti-Fragmentation Project Resolution (`obsidian_projects`)**: Worktree-aware Git root resolution (`git rev-parse --git-common-dir`), built-in and `.aliases.json` alias routing, and token-boundary matching to keep project notes consolidated.

## Requirements

- Node.js `>=20.0.0`

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
```

## Configuration

The vault directory defaults to `~/Documents/Obsidian Vault/Agent-Memory` and can be overridden with the `OBSIDIAN_MEMORY_VAULT_PATH` environment variable.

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

## Project Layout

```txt
src/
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
└── note-writer.test.ts      # Atomic writes, collisions, overwrite, and concurrency tests
```

The stdio MCP server layer (`src/server.ts`, `src/index.ts` -> `dist/index.js`) builds on top of these core modules.

## License

MIT

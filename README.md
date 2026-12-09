# obsidian-memory-mcp

> **Note:** This repository is at the initial foundation stage (`src/core/config.ts` and `src/core/types.ts`). Core engine modules and the runnable stdio MCP entrypoint (`src/index.ts` → `dist/index.js`) are not implemented yet.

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
    ├── config.ts   # Vault path resolution, limits, stopwords, and alias defaults
    └── types.ts    # Shared domain interfaces for notes, search, and diagnostics
tests/
└── config.test.ts  # Configuration and vault path resolution unit tests
```

The core engine modules (Markdown parsing, project resolution, BM25 indexing, atomic note writing) and the stdio MCP server entrypoint (`src/index.ts` -> `dist/index.js`) build on top of this foundation.

## License

MIT

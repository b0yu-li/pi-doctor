# pi-doctor

Comprehensive diagnostic doctor for your [Pi](https://pi.dev) coding agent harness.

Audits what gets injected into your LLM: tool schema overhead, AGENTS.md bloat, search output guardrails, and memory/QMD health.

## Why pi-doctor?

LLM coding agents suffer from silent context degradation:
1. **Tool Schema Bloat**: Every active tool spends tokens on every turn. Administrative maintenance tools (e.g. `ctx_doctor`, `ctx_upgrade`, `ctx_purge`, `memory_status`) can silently cost 1,000+ tokens per turn without ever being used.
2. **Context Mega-Files**: Over months of engineering incidents, `AGENTS.md` can balloon to 15+ KB with historical narratives and surface-specific rubrics.
3. **Mangled Search Outputs**: Extensions like `context-mode` intercept outputs > 20 lines. Unless configured with `excludeTools`, web searches get shredded into broken stubs.
4. **Memory & Vector Desync**: `qmd` vector embeddings can be missing or pending, causing semantic memory searches to fail silently.

`pi-doctor` audits all these layers in one unified pass.

## Install

Install as a Pi package from GitHub:

```bash
pi install https://github.com/b0yu-li/pi-doctor
```

Or run the standalone CLI directly:

```bash
git clone https://github.com/b0yu-li/pi-doctor.git
node pi-doctor/bin/pi-doctor.js
```

> **Passive by design:** pi-doctor registers only the `/doctor` slash command.
> It adds no tools, hooks, or event listeners — nothing runs until you invoke it.

## Slash Commands in Pi

| Command | Effect |
|---|---|
| `/doctor` | Full diagnostic report across all 7 pillars |
| `/doctor tools` | Deep dive into active tools, schema character lengths, and bouncer exclusions |
| `/doctor context` | Audit deduplicated `AGENTS.md`, `CLAUDE.md`, and `.pi/APPEND_SYSTEM.md` token weight |
| `/doctor search` | Verify search tools and optional `context-mode` guardrails |
| `/doctor skills` | Validate `SKILL.md` and `.pi/prompts/*.md` YAML frontmatter |
| `/doctor memory` | Check `pi-memory` store & QMD vector embeddings |
| `/doctor telemetry` | Unified 7-day summary of `pi-lens`, `pi-guard`, and `pi-memory` telemetry |
| `/doctor search` | Check search tool guardrails (`contextMode.excludeTools`) and API keys |
| `/doctor memory` | Audit project memory store and QMD vector embedding status |

## Diagnostic Pillars

| Pillar | Checks |
|---|---|
| **`auth`** | Verifies default provider credentials in `~/.pi/agent/auth.json` or environment |
| **`tools`** | Measures schema token weights and detects unbounced maintenance tools |
| **`context`** | Audits `AGENTS.md` / `CLAUDE.md` file sizes, line counts, and bloating |
| **`search`** | Checks whether search outputs are protected from `context-mode` shredding |
| **`memory`** | Checks `.pi/memory/` layout and QMD vector embeddings (`qmd status`) |
| **`skills`** | Discovers available skills and prompt footprint |

## Test

```bash
cd ~/projects/pi-doctor
npm test
```

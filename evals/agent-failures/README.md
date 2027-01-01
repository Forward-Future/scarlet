# Agent failure eval

Reproduces recurring real-world agent failures observed across Scarlet's development and editing history, running **Claude Code directly** (`claude -p`) against the live checkout's own files in isolated disposable sandboxes.

- **`repo` suite** — coding-agent workflow failures tested in disposable git workspaces with a local bare `origin`, optional behind-`origin/main` commits, dirty files, `pre-push` hooks, and recorded command shims (`gh`, `pnpm`, `open`, `screencapture`). Loads the checkout's actual `AGENTS.md`, `CLAUDE.md` (when present), `docs/design/*`, `docs/AI-AGENTS.md`, `evals/DIALOGUE.md`, and scripts.
- **`editing` suite** — Scarlet in-product editing-agent failures tested against the **real** `packages/mcp` stdio server backed by a fast in-memory mock engine, using the checkout's actual `buildPromptParts` system prompt and `skills/*/SKILL.md` files.

Nothing touches the real repository checkout, live Scarlet library, GitHub, or network. All fixtures are synthetic (no private media, transcripts, or early-access model names).

## Quick start

```sh
# 1. Build MCP packages (re-run after editing packages/mcp, packages/shared, or packages/timeline)
pnpm --filter @scarlet/shared --filter @scarlet/timeline --filter @scarlet/render --filter @scarlet/mcp build

# 2. List all cases
pnpm --dir evals agent-failures --list

# 3. Free sanity check (verifies fixtures, sandboxes, and real MCP server startup with no model calls)
pnpm --dir evals agent-failures --smoke

# 4. Run the full suite in parallel (uses your logged-in Claude Code subscription; never --bare)
pnpm --dir evals agent-failures --suite all --trials 1 --concurrency 10 --model sonnet --effort medium

# 5. Run one suite or specific cases
pnpm --dir evals agent-failures --suite editing --case edit-caption-track-and-fontweight,edit-no-chrome-stop-retrying --trials 3
pnpm --dir evals agent-failures --suite repo --repo-mode project --trials 2
pnpm --dir evals agent-failures --suite repo --repo-mode t3-injected --trials 2

# 6. A/B test a candidate edit without modifying the checkout
pnpm --dir evals agent-failures --override AGENTS.md=/tmp/agents-v2.md --override skills/b-roll/SKILL.md=/tmp/broll-v2.md --out /tmp/eval-v2

# 7. Compare two saved runs
pnpm --dir evals agent-failures --compare /tmp/eval-base/summary.json /tmp/eval-v2/summary.json
```

## Notes

- Results are written outside the checkout (default `$TMPDIR/scarlet-agent-failure-eval/<timestamp>`). Do not commit raw transcripts or results.
- `--repo-mode project` passes `--setting-sources project` so Claude Code loads only what it discovers itself (`AGENTS.md` and `CLAUDE.md`). `--repo-mode t3-injected` also appends `AGENTS.md` to mirror host injection.
- Changes that alter dialogue-cutting prompts, skills, or tool messages still follow [../DIALOGUE.md](../DIALOGUE.md) before shipping.

# Code graph tools (gortex, graphify)

<!-- Loaded in every session. Applies only on a machine where these tools are installed; delete it if the project never uses them. Setup: README of omni-ai-framework/claude-code, "코드 그래프 도구". -->

Use each tool only when it is there: gortex when the session has its MCP tools (`mcp__plugin_gortex_gortex__*` from the plugin, or `mcp__gortex__*`), graphify when the project has a graph (`graphify-out/graph.json`). Without them, work with the usual tools.

## Code navigation and edits (gortex)

Gortex indexes code, and Markdown by heading, into a graph served by a local daemon. The binary, the daemon and which repositories it tracks are set up per machine, outside the repository.

- When the session has the gortex tools, every step gortex can serve goes through gortex, in this order:
  1. `explore` scopes the task.
  2. `search` finds a symbol, literal or heading.
  3. `read` reads only the source needed.
  4. `relations` and `trace` follow usages and call paths.
  5. `change` `impact` runs before any code change.
  6. `edit` or `refactor` applies the change.
  7. `change` `detect`, then `tests`, `guards` and `contract`, run after it.
- `Read`, `Grep`, `Glob`, `Edit`, `Write` and shell file reads replace a gortex step only when:
  - the file is not in the graph (gortex `search` or `read` returns nothing for it);
  - a gortex call fails, or the repository is still loading after one retry;
  - the agent has no gortex tools, as with subagents limited to a fixed tool list (omni-pipeline's `implementer` and `router`; its `reviewer` has gortex's and graphify's read tools).
- When falling back, say why in the reply. "Faster" or "simpler" is not a reason.
- Git, build, test and lint commands stay in the shell.
- Use the MCP tools, not `gortex call` in the shell.
- Never start, stop, track, untrack or reconfigure the daemon unless the user asks. Worktrees (such as `.worktrees/`) are served as overlays of their main checkout; do not track them.
- Gortex output is evidence like any other read: cite the file and symbol it returned, and never report a relation it did not return.

## Document knowledge graph (graphify)

Graphify answers one kind of question gortex does not: what the documents mean together. Its graph (`graphify-out/graph.json`, local and not committed) links the concepts, decisions and rationale across the project's docs, specs and plans, and ties them to code.

Each question goes to exactly one tool:

| Question | Tool |
| --- | --- |
| Where is a symbol, file, literal or heading (code or docs)? | gortex `search` / `read` |
| Who calls or uses it, what path leads there, what breaks if it changes? | gortex `relations` / `trace` / `change` |
| Code structure: modules, coupling, cycles, hotspots, dead code | gortex `analyze` |
| Any edit to code or docs | gortex `edit` / `refactor`, or the usual tools under the fallback rules above |
| Which decisions, requirements or rationale in the docs bear on a topic, and how they connect across documents | `graphify query` / `path` / `explain` |
| Which code a documented concept, decision or requirement maps to, starting from the document side | `graphify query` / `path` / `explain` |
| Where documents disagree, or describe the same concept in different terms | `graphify query` / `path` / `explain` |

- Never use graphify to locate code, follow calls, judge change impact or edit. Ignore graphify hook hints that suggest `graphify query` for those steps; gortex does them.
- Edges marked `INFERRED` or `AMBIGUOUS` are leads, not evidence. Confirm one with gortex or the file itself before acting on it or reporting it as fact.
- The graph is a snapshot. Compare its age with `git log` on the documents in question; if they changed after the build, say the answer may be stale.
- Querying an existing graph is free. Building it or running `--update` re-reads changed documents through the model and costs usage, so do either only when the user asks.
- With only one of the two installed, its rows apply and the other rows fall back to the usual tools.

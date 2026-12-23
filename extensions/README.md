# Pi agent extension pack

Extra tools and behavior for the Pi coding agent (`packages/coding-agent`), collected in one place.
Every file is a standalone Pi extension: copy the folder into `~/.pi/agent/extensions/` (or your
`--agent-dir`) and Pi loads it at startup.

## Extensions

| File | Tools | What it does |
| --- | --- | --- |
| `memory.ts` | `memory` | Persistent curated memory across chats. Two stores: `MEMORY.md` (agent notes) and `USER.md` (user profile), injected into the system prompt every turn. Batch `add`/`patch`/`remove` with character limits. |
| `user-model.ts` | `user_model` | A local, file-backed model of the user (preferences, style, goals, patterns), separate from plain memory. Inspired by Honcho's dialectic user modeling. |
| `session-search.ts` | `session_search` | Full-text search over all past Pi sessions (SQLite FTS5 index in `state/session-index.sqlite`), with snippets, session ids and timestamps. |
| `skills.ts` | `skills_list`, `skill_view`, `skill_manage` | List, read, create, edit, patch and delete skills in `<agentDir>/skills/`. |
| `skills-hub.ts` | `skills_search`, `skills_install` | Search the public skills.sh catalog and install a skill from GitHub into `<agentDir>/skills/`, with a safety scan (pipe-to-shell, secret exfiltration, destructive commands...). High risk is blocked, medium risk needs `confirm: true`. |
| `todo.ts` | `todo_list` | Revisioned multi-step task list per session, with merge-by-id and active-list injection at the start of each turn. |
| `clarify.ts` | `clarify` | Structured single-select / multi-select / open-ended questions. Uses the dialog UI when available; in headless chat (e.g. Telegram) returns an `ASK_USER` block for the model to ask in its reply. |
| `delegate-task.ts` | `delegate_task` | Hermes-style task delegation on top of `subagent`: per-task `model` / `thinking` override, `goal` + `context` shape, and an action to read the spawn ledger. |
| `subagent/` | `subagent` | Isolated Pi subagents (single, parallel, chain) with per-task model/thinking override and a spawn ledger at `state/subagent-ledger.jsonl`. Based on the Pi subagent extension from HamdiMaz/pi-sub-agent, extended here. |
| `vision.ts` | `vision` | Asks a local Qwen2.5-VL llama.cpp server about an image. Paths/scripts are examples; edit them for your machine. |
| `ocr.ts` | `ocr_fa`, `ocr_en` | Local OCR for Persian and English images via local CLI tools. Edit the command paths. |
| `transcribe.ts` | `transcribe` | Local Persian speech-to-text via a local script. Edit the script path. |
| `web-search.ts` | `web_search`, `web_fetch` | Web search (Bing result page, no API key) and page text extraction. |
| `cortexkg.ts` | `cortex_remember`, `cortex_recall`, `cortex_forget`, `cortex_review`, `cortex_stats` | Knowledge-graph memory that shares CortexKG's on-disk `graph_memory.json` format, so the CortexKG Streamlit app can open the same graph. Extraction goes through an OpenAI-compatible router. |
| `prune.ts` | (none) | Hermes-style proactive context pruning: before each LLM call, trims the middle of old, very large tool results without calling the model. Keeps the newest 20 messages intact. |

## Enabling deferred tools (`tool_search`)

The memory, skills, todo, clarify, delegate, search and cortex tools use `exposure: "deferred"`, so they are
not declared to the model on every request. To let the model discover and activate them with
`tool_search`, add `tool_search` to `defaultTools` in `settings.json` (see `settings.example.json`).

When embedding Pi through the SDK (instead of the CLI), register the built-in tool-search extension:

```ts
import { createToolSearchExtension } from "@earendil-works/pi-coding-agent";

resourceLoaderOptions: {
  extensionFactories: [createToolSearchExtension()],
}
```

Then add the list of discoverable tools to your `AGENTS.md` (see `AGENTS.snippet.md`).

## Notes

- No API keys, tokens, chat ids or account details are stored here. Model providers and credentials
  are configured separately in `models.json` / `auth.json`.
- `vision.ts`, `ocr.ts`, `transcribe.ts` and `cortexkg.ts` call local servers/scripts at example paths; adapt them. `cortexkg.ts` reads `CORTEXKG_DIR`, `CORTEXKG_ROUTER_URL`, `CORTEXKG_MODEL` and `CORTEXKG_API_KEY` from the environment.
- This folder is not part of the upstream build. It is an add-on pack kept in this fork.

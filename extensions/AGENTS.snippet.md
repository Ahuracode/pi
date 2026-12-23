# Discoverable tools (tool_search)

Some tools are not declared up front. When you need one of them, first call
`tool_search(query="...")` so it is loaded for the next call:

- `memory`: persistent memory across chats (your notes and the user profile)
- `user_model`: evolving model of the user's style and patterns
- `session_search`: search past chats
- `skills_list` / `skill_view` / `skill_manage`: list, read and write skills
- `skills_search` / `skills_install`: find and install a ready-made skill from GitHub
- `todo_list`: task list for multi-step work
- `clarify`: ask the user a clear question when something is ambiguous
- `delegate_task`: send work to an isolated subagent with a model override and spawn ledger
- `cortex_remember` / `cortex_recall` / `cortex_forget` / `cortex_review` / `cortex_stats`: knowledge-graph memory shared with CortexKG

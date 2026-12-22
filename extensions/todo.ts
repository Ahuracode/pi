/**
 * Todo list tool (adapted from Hermes agent todo_tool).
 *
 * Revisioned task list for multi-step work, persisted per session:
 *   <agentDir>/state/todos/<sessionId>.json
 * One `todo_list` tool: pass `todos` to write (replace, or merge by id); omit to read.
 * Active items are re-injected at the start of every turn so they survive compaction.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const AGENT_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const TODO_DIR = join(AGENT_DIR, "state", "todos");
const VALID_STATUSES = new Set(["pending", "in_progress", "completed", "cancelled"]);
const MAX_TODO_CONTENT_CHARS = 4000;
const MAX_TODO_ITEMS = 256;
const STATUS_MARKERS: Record<string, string> = { completed: "[x]", in_progress: "[>]", pending: "[ ]", cancelled: "[~]" };

interface TodoItem {
	id: string;
	content: string;
	status: string;
	parent?: string;
}

interface TodoState {
	todos: TodoItem[];
	revision: number;
}

function stateFile(sessionId: string): string {
	const safe = (sessionId || "default").replace(/[^A-Za-z0-9._-]/g, "_");
	return join(TODO_DIR, safe + ".json");
}

function load(sessionId: string): TodoState {
	const f = stateFile(sessionId);
	if (!existsSync(f)) return { todos: [], revision: 0 };
	try {
		const parsed = JSON.parse(readFileSync(f, "utf8"));
		return { todos: Array.isArray(parsed.todos) ? parsed.todos : [], revision: Number(parsed.revision) || 0 };
	} catch {
		return { todos: [], revision: 0 };
	}
}

function save(sessionId: string, state: TodoState): void {
	mkdirSync(TODO_DIR, { recursive: true });
	writeFileSync(stateFile(sessionId), JSON.stringify(state), "utf8");
}

function normalize(raw: unknown): TodoItem {
	if (!raw || typeof raw !== "object") throw new Error("Each todo must be an object with id, content, status.");
	const t = raw as Record<string, unknown>;
	const id = String(t.id ?? "").trim();
	if (!id) throw new Error("Todo id is required and must be non-empty.");
	const content = String(t.content ?? "").trim();
	if (!content) throw new Error(`Todo '${id}' needs content.`);
	const status = String(t.status ?? "").trim().toLowerCase();
	if (!VALID_STATUSES.has(status)) throw new Error(`Todo '${id}' has invalid status '${status}'. Use pending, in_progress, completed or cancelled.`);
	const item: TodoItem = { id, content: content.slice(0, MAX_TODO_CONTENT_CHARS), status };
	const parent = t.parent === undefined || t.parent === null ? "" : String(t.parent).trim();
	if (parent) item.parent = parent;
	return item;
}

function dedupeById(items: unknown[]): unknown[] {
	const seen = new Set<string>();
	const out: unknown[] = [];
	for (const it of items) {
		const id = it && typeof it === "object" ? String((it as any).id ?? "").trim() : "";
		if (id && seen.has(id)) continue;
		if (id) seen.add(id);
		out.push(it);
	}
	return out;
}

function sanitizeParents(items: TodoItem[]): void {
	const ids = new Set(items.map((i) => i.id));
	for (const item of items) {
		if (item.parent && !ids.has(item.parent)) delete item.parent;
	}
	// break cycles
	for (const item of items) {
		const visited = new Set<string>([item.id]);
		let cur: TodoItem | undefined = item;
		while (cur?.parent) {
			if (visited.has(cur.parent)) {
				delete cur.parent;
				break;
			}
			visited.add(cur.parent);
			cur = items.find((i) => i.id === cur?.parent);
		}
	}
}

function write(sessionId: string, rawTodos: unknown[], merge: boolean): TodoState {
	if (!Array.isArray(rawTodos)) throw new Error("todos must be an array.");
	const before = load(sessionId);
	let items: TodoItem[] = JSON.parse(JSON.stringify(before.todos));
	if (merge) {
		const existing = new Map(items.map((i) => [i.id, i]));
		for (const raw of dedupeById(rawTodos)) {
			const t = raw as Record<string, unknown>;
			const id = String(t.id ?? "").trim();
			if (!id) continue;
			const cur = existing.get(id);
			if (!cur) {
				const v = normalize(raw);
				existing.set(v.id, v);
				items.push(v);
				continue;
			}
			if (t.content) cur.content = String(t.content).trim().slice(0, MAX_TODO_CONTENT_CHARS);
			const st = String(t.status ?? "").trim().toLowerCase();
			if (st && VALID_STATUSES.has(st)) cur.status = st;
			if ("parent" in t) {
				const p = t.parent ? String(t.parent).trim() : "";
				if (p) cur.parent = p;
				else delete cur.parent;
			}
		}
	} else {
		items = dedupeById(rawTodos).map(normalize);
	}
	items = items.slice(0, MAX_TODO_ITEMS);
	sanitizeParents(items);
	const changed = JSON.stringify(items) !== JSON.stringify(before.todos);
	const next: TodoState = { todos: items, revision: before.revision + (changed ? 1 : 0) };
	save(sessionId, next);
	return next;
}

function formatForInjection(state: TodoState): string | null {
	const items = state.todos;
	if (!items.length) return null;
	const active = items.filter((i) => i.status === "pending" || i.status === "in_progress");
	if (!active.length) return null;
	const lines = ["[فهرست کارهای فعال تو (todo_list)]"];
	const render = (item: TodoItem, depth: number): void => {
		lines.push(`${"  ".repeat(depth)}- ${STATUS_MARKERS[item.status] ?? "[?]"} ${item.id}. ${item.content} (${item.status})`);
		for (const kid of items.filter((i) => i.parent === item.id)) render(kid, depth + 1);
	};
	for (const top of items.filter((i) => !i.parent)) {
		const kids = items.filter((i) => i.parent === top.id);
		const anyActiveKid = kids.some((k) => k.status === "pending" || k.status === "in_progress");
		if (top.status === "pending" || top.status === "in_progress" || anyActiveKid) render(top, 0);
	}
	lines.push("این لیست را با ابزار todo_list به‌روز نگه دار.");
	return lines.join("\n");
}

let currentSessionId: string | undefined;

const todoTool = defineTool({
	name: "todo_list",
	label: "Todo list",
	exposure: "deferred",
	description:
		"Track a task list for multi-step work (3+ steps). Use it for complex tasks or when the user gives several tasks. " +
		"Call with no parameters to read the current list. To write, pass `todos` (full list, or merge:true to update by id); every call returns the full list. " +
		"List order is priority. Only ONE item in_progress at a time. Status: pending | in_progress | completed | cancelled. " +
		"Mark an item completed only after the work is verified done. Optional `parent` nests a subtask under another item id.",
	parameters: Type.Object({
		todos: Type.Optional(
			Type.Array(
				Type.Object({
					id: Type.String(),
					content: Type.String(),
					status: Type.String({ enum: ["pending", "in_progress", "completed", "cancelled"] }),
					parent: Type.Optional(Type.String()),
				}),
				{ description: "Task items to write." },
			),
		),
		merge: Type.Optional(Type.Boolean({ description: "true: update existing items by id, add new ones. false: replace the whole list." })),
	}),
	async execute(_id, params, _signal, _onUpdate, ctx) {
		const sessionId = ctx?.sessionManager?.getSessionId?.() ?? "default";
		currentSessionId = sessionId;
		try {
			let state: TodoState;
			if (params.todos === undefined) {
				state = load(sessionId);
			} else {
				state = write(sessionId, params.todos as unknown[], params.merge === true);
			}
			const summary: Record<string, number> = { total: state.todos.length, pending: 0, in_progress: 0, completed: 0, cancelled: 0 };
			for (const i of state.todos) summary[i.status] = (summary[i.status] ?? 0) + 1;
			return {
				content: [{ type: "text", text: JSON.stringify({ todos: state.todos, revision: state.revision, summary }, null, 2) }],
			};
		} catch (error) {
			return { content: [{ type: "text", text: `Error: ${error instanceof Error ? error.message : String(error)}` }] };
		}
	},
});

export default function todoExtension(pi: ExtensionAPI) {
	pi.registerTool(todoTool);
	pi.on("session_start", (event: any) => {
		const id = event?.sessionManager?.getSessionId?.() ?? event?.sessionId;
		if (typeof id === "string" && id) currentSessionId = id;
	});
	// Re-inject the active list at the start of every turn so it survives compaction and long sessions.
	pi.on("before_agent_start", (event) => {
		try {
			if (!currentSessionId) return;
			const block = formatForInjection(load(currentSessionId));
			if (!block) return;
			return { systemPrompt: event.systemPrompt + "\n\n" + block };
		} catch {
			return;
		}
	});
}

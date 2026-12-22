/**
 * Persistent curated memory for Pi (adapted from Hermes agent memory_tool / memory_tool_store).
 *
 * Two file-backed stores:
 *  - MEMORY.md : the agent's own notes (environment, conventions, lessons)
 *  - USER.md   : who the user is (name, preferences, style)
 * Entries are joined by "\n§\n". Both stores are injected into the system prompt every turn.
 * One `memory` tool: add / patch / remove, batched atomically with `operations`.
 */

import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const AGENT_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const MEM_DIR = join(AGENT_DIR, "memories");
const ENTRY_DELIMITER = "\n§\n";
const LIMITS: Record<string, number> = { memory: 2200, user: 1375 };
const FILES: Record<string, string> = { memory: "MEMORY.md", user: "USER.md" };

function pathFor(target: string): string {
	return join(MEM_DIR, FILES[target] ?? "MEMORY.md");
}

function readEntries(target: string): string[] {
	const p = pathFor(target);
	if (!existsSync(p)) return [];
	return readFileSync(p, "utf8")
		.split(ENTRY_DELIMITER)
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
}

function writeEntries(target: string, entries: string[]): void {
	mkdirSync(MEM_DIR, { recursive: true });
	writeFileSync(pathFor(target), entries.length ? entries.join(ENTRY_DELIMITER) + "\n" : "", "utf8");
}

function usage(target: string, entries: string[]): Record<string, unknown> {
	const limit = LIMITS[target] ?? 2200;
	const chars = entries.join(ENTRY_DELIMITER).length;
	return { target, char_count: chars, limit, remaining: limit - chars };
}

function fail(message: string, extra: Record<string, unknown> = {}): string {
	return JSON.stringify({ success: false, error: message, ...extra }, null, 2);
}

function applyOperations(target: string, ops: Array<Record<string, unknown>>): string {
	const limit = LIMITS[target] ?? 2200;
	const entries = readEntries(target);
	const next = [...entries];

	for (const op of ops) {
		const action = String(op.action ?? "").trim();
		const content = typeof op.content === "string" ? op.content.trim() : typeof op.new_text === "string" ? op.new_text.trim() : "";
		const oldText = typeof op.old_text === "string" ? op.old_text.trim() : "";
		if (!["add", "patch", "remove"].includes(action)) return fail(`Unknown action '${action}'. Use add, patch or remove.`);
		if (action === "add") {
			if (!content) return fail("'add' needs non-empty content.");
			if (next.includes(content)) return fail("This entry already exists.");
			next.push(content);
		} else if (action === "patch") {
			if (!oldText) return fail("'patch' needs old_text.");
			const idx = next.findIndex((e) => e.includes(oldText));
			if (idx === -1) return fail(`No entry contains: ${oldText}`, { entries });
			const occurrences = next[idx].split(oldText).length - 1;
			if (occurrences > 1) return fail(`old_text appears ${occurrences} times in the entry; make it unique.`, { entries });
			next[idx] = next[idx].replace(oldText, content);
			if (content === "") next.splice(idx, 1);
		} else if (action === "remove") {
			if (!oldText) return fail("'remove' needs old_text.");
			const idx = next.findIndex((e) => e.includes(oldText));
			if (idx === -1) return fail(`No entry contains: ${oldText}`, { entries });
			next.splice(idx, 1);
		}
	}

	const finalChars = next.join(ENTRY_DELIMITER).length;
	if (finalChars > limit) {
		return fail(
			`Memory is full: result would be ${finalChars}/${limit} chars. Remove or shorten stale entries in the same batch and retry.`,
			{ entries, char_count: entries.join(ENTRY_DELIMITER).length, limit },
		);
	}
	writeEntries(target, next);
	return JSON.stringify({ success: true, entries: next, ...usage(target, next) }, null, 2);
}

const memoryTool = defineTool({
	name: "memory",
	label: "Memory",
	exposure: "deferred",
	description:
		"Save durable facts to persistent memory that survive across sessions. Memory is injected into every future turn, so keep entries compact and high-signal.\n" +
		"Make ALL your changes to one target in ONE call via an 'operations' array (each item: {action, content?, old_text?}). " +
		"Actions: 'add' (new entry), 'patch' (replace the old_text span inside one entry; rest is kept), 'remove' (delete the entry containing old_text). " +
		"The batch applies atomically and the char limit is checked only on the final result.\n" +
		"TARGETS: 'user' = who the user is (name, role, preferences, style). 'memory' = your notes (environment, conventions, tool quirks, lessons).\n" +
		"Use only for facts that apply to EVERY session. Task procedures belong in a skill.",
	parameters: Type.Object({
		target: Type.Optional(Type.String({ description: "'memory' for personal notes, 'user' for user profile.", enum: ["memory", "user"] })),
		operations: Type.Optional(
			Type.Array(
				Type.Object({
					action: Type.String({ enum: ["add", "patch", "remove"] }),
					content: Type.Optional(Type.String()),
					old_text: Type.Optional(Type.String()),
				}),
				{ description: "Changes applied atomically in one call." },
			),
		),
		action: Type.Optional(Type.String({ description: "Legacy single-op: add | patch | remove" })),
		content: Type.Optional(Type.String({ description: "Legacy single-op content" })),
		old_text: Type.Optional(Type.String({ description: "Legacy single-op old_text" })),
	}),
	async execute(_id, params) {
		const target = params.target === "user" ? "user" : "memory";
		const ops: Array<Record<string, unknown>> = params.operations?.length
			? (params.operations as Array<Record<string, unknown>>)
			: params.action
				? [{ action: params.action, content: params.content, old_text: params.old_text }]
				: [];
		if (ops.length === 0) {
			const entries = readEntries(target);
			return { content: [{ type: "text", text: JSON.stringify({ entries, ...usage(target, entries) }, null, 2) }] };
		}
		const out = applyOperations(target, ops);
		return { content: [{ type: "text", text: out }] };
	},
});

export default function memoryExtension(pi: ExtensionAPI) {
	pi.registerTool(memoryTool);
	pi.on("before_agent_start", (event) => {
		const mem = readEntries("memory");
		const user = readEntries("user");
		if (mem.length === 0 && user.length === 0) return;
		const parts: string[] = ["\n\n# حافظه پایدار (بین چت‌ها)"];
		if (user.length) parts.push("## پروفایل کاربر\n" + user.map((e) => "- " + e).join("\n"));
		if (mem.length) parts.push("## یادداشت‌های تو\n" + mem.map((e) => "- " + e).join("\n"));
		parts.push("برای تغییر این حافظه ابزار `memory` را صدا بزن (اول با tool_search لودش کن).");
		return { systemPrompt: event.systemPrompt + parts.join("\n\n") };
	});
}

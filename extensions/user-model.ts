/**
 * User model (local adaptation of Hermes agent's Honcho dialectic user modeling).
 *
 * Honcho's hosted service needs an API key we do not have, so this keeps the same idea
 * locally: a growing model of who the user is (preferences, style, goals, habits, patterns)
 * in <agentDir>/memories/USER_MODEL.md, separate from the plain user profile in USER.md.
 * It is injected into the system prompt every turn, and the agent curates it with the
 * `user_model` tool after noticing stable patterns.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const AGENT_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const MEM_DIR = join(AGENT_DIR, "memories");
const MODEL_FILE = join(MEM_DIR, "USER_MODEL.md");
const MAX_CHARS = 2000;

function readInsights(): string[] {
	if (!existsSync(MODEL_FILE)) return [];
	return readFileSync(MODEL_FILE, "utf8")
		.split(/\r?\n/)
		.map((l) => l.replace(/^-\s*/, "").trim())
		.filter(Boolean);
}

function writeInsights(items: string[]): void {
	mkdirSync(MEM_DIR, { recursive: true });
	writeFileSync(MODEL_FILE, items.length ? "# مدل کاربر\n\n" + items.map((i) => "- " + i).join("\n") + "\n" : "", "utf8");
}

const userModelTool = defineTool({
	name: "user_model",
	label: "User model",
	exposure: "deferred",
	description:
		"Read or update your evolving model of the user (who they are, preferences, communication style, goals, habits, recurring patterns). " +
		"It is injected into every future turn, so keep it short and high-signal (max 2000 chars total). " +
		"Actions: " +
		"'read' (default) returns all insights; " +
		"'add' {content} adds one insight (deduped); " +
		"'remove' {content} removes the insight containing that text; " +
		"'search' {query} finds insights by words. " +
		"Add an insight only when you notice a stable pattern or preference (not one-off task details). " +
		"Prefer this for 'how the user likes things done'; use `memory` target=user for plain identity facts.",
	parameters: Type.Object({
		action: Type.Optional(Type.String({ enum: ["read", "add", "remove", "search"], description: "Default: read" })),
		content: Type.Optional(Type.String({ description: "Insight text for add/remove" })),
		query: Type.Optional(Type.String({ description: "Search words for search" })),
	}),
	async execute(_id, params) {
		const action = params.action ?? "read";
		const items = readInsights();
		if (action === "read") {
			return { content: [{ type: "text", text: JSON.stringify({ insights: items, max_chars: MAX_CHARS }, null, 2) }] };
		}
		if (action === "search") {
			const q = (params.query ?? "").toLowerCase();
			const hits = items.filter((i) => i.toLowerCase().includes(q));
			return { content: [{ type: "text", text: JSON.stringify({ query: params.query ?? "", hits }, null, 2) }] };
		}
		if (action === "add") {
			const content = (params.content ?? "").trim();
			if (!content) return { content: [{ type: "text", text: JSON.stringify({ success: false, error: "content is required" }) }] };
			if (items.some((i) => i.toLowerCase() === content.toLowerCase())) {
				return { content: [{ type: "text", text: JSON.stringify({ success: true, note: "already known", insights: items }) }] };
			}
			const next = [...items, content];
			const size = next.reduce((n, i) => n + i.length + 3, 0);
			if (size > MAX_CHARS) {
				return {
					content: [{ type: "text", text: JSON.stringify({ success: false, error: `User model is full (${size}/${MAX_CHARS}). Remove a stale insight first.`, insights: items }, null, 2) }],
				};
			}
			writeInsights(next);
			return { content: [{ type: "text", text: JSON.stringify({ success: true, insights: next }, null, 2) }] };
		}
		if (action === "remove") {
			const content = (params.content ?? "").trim().toLowerCase();
			if (!content) return { content: [{ type: "text", text: JSON.stringify({ success: false, error: "content is required" }) }] };
			const idx = items.findIndex((i) => i.toLowerCase().includes(content));
			if (idx === -1) return { content: [{ type: "text", text: JSON.stringify({ success: false, error: "No insight matches.", insights: items }) }] };
			items.splice(idx, 1);
			writeInsights(items);
			return { content: [{ type: "text", text: JSON.stringify({ success: true, insights: items }, null, 2) }] };
		}
		return { content: [{ type: "text", text: JSON.stringify({ success: false, error: `Unknown action '${action}'` }) }] };
	},
});

export default function userModelExtension(pi: ExtensionAPI) {
	pi.registerTool(userModelTool);
	pi.on("before_agent_start", (event) => {
		const items = readInsights();
		if (items.length === 0) return;
		const block =
			"\n\n# مدل کاربر (آنچه در طول زمان درباره کاربر فهمیده‌ای)\n" +
			items.map((i) => "- " + i).join("\n") +
			"\nوقتی الگوی پایدار جدیدی دیدی با ابزار user_model (اول tool_search) اضافه یا اصلاحش کن.";
		return { systemPrompt: event.systemPrompt + block };
	});
}

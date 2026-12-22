/**
 * delegate_task (adapted from Hermes agent delegate_task_tool).
 *
 * Spawns isolated subagents through the local `subagent` tool, adding what Hermes's delegate_task has
 * and TelePi's subagent did not: per-task model/provider choice and a spawn ledger.
 *
 * Ledger: <agentDir>/state/subagent-ledger.jsonl (written by the subagent tool itself).
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const AGENT_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const LEDGER_FILE = join(AGENT_DIR, "state", "subagent-ledger.jsonl");

function withThinking(model: string, thinking?: string): string {
	const clean = model.trim();
	if (!thinking) return clean;
	if (/:(off|minimal|low|medium|high|xhigh)$/.test(clean)) return clean;
	return `${clean}:${thinking.trim()}`;
}

function resultText(outcome: any): string {
	const res = outcome?.result ?? outcome;
	const content = Array.isArray(res?.content) ? res.content : [];
	const text = content
		.filter((c: any) => c && c.type === "text" && typeof c.text === "string")
		.map((c: any) => c.text)
		.join("\n");
	return text || JSON.stringify(res ?? outcome, null, 2);
}

const delegateTaskTool = defineTool({
	name: "delegate_task",
	label: "Delegate task",
	exposure: "deferred",
	description:
		"Spawn isolated subagents (one independent Pi process each) to work in parallel. Each child sees only its own prompt and returns only its final summary. " +
		"Each task: {goal, context?, model?, thinking?, agent?, cwd?}. " +
		"- goal: what the child must accomplish, self-contained and specific. " +
		"- context: background the child needs (paths, error messages, constraints, output language); repeat shared background in every task that needs it. " +
		"- model: optional 'provider/model' to pin this task to another model (default: inherits the parent model). thinking: off | minimal | low | medium | high | xhigh. " +
		"- agent: optional user agent name from ~/.pi/agent/agents; omit for the default general-purpose subagent. " +
		"Use for reasoning-heavy or independent parallel work. Children cannot ask the user questions and cannot call subagent/delegate_task. " +
		"Every spawn is recorded in the spawn ledger; action='ledger' lists recent spawns. " +
		"Done when each task returns a final summary; verify claimed side effects yourself.",
	parameters: Type.Object({
		tasks: Type.Optional(
			Type.Array(
				Type.Object({
					goal: Type.String({ minLength: 1 }),
					context: Type.Optional(Type.String()),
					model: Type.Optional(Type.String()),
					thinking: Type.Optional(Type.String({ enum: ["off", "minimal", "low", "medium", "high", "xhigh"] })),
					agent: Type.Optional(Type.String()),
					cwd: Type.Optional(Type.String()),
				}),
				{ description: "One entry per subagent; up to 8 run in parallel (4 at a time)." },
			),
		),
		goal: Type.Optional(Type.String({ description: "Legacy single-task goal" })),
		context: Type.Optional(Type.String({ description: "Legacy single-task context" })),
		model: Type.Optional(Type.String({ description: "Legacy single-task model override" })),
		action: Type.Optional(Type.String({ enum: ["spawn", "ledger"], description: "Default: spawn. 'ledger' lists recent spawns." })),
		readOnly: Type.Optional(Type.Boolean({ description: "Restrict children to read-only tools (review/audit)." })),
	}),
	async execute(_id, params, signal, _onUpdate, ctx) {
		const action = params.action ?? "spawn";
		if (action === "ledger") {
			if (!existsSync(LEDGER_FILE)) return { content: [{ type: "text", text: JSON.stringify({ entries: [] }) }] };
			const lines = readFileSync(LEDGER_FILE, "utf8").trim().split("\n").filter(Boolean).slice(-30);
			const entries = lines.map((l) => {
				try {
					return JSON.parse(l);
				} catch {
					return { raw: l };
				}
			});
			return { content: [{ type: "text", text: JSON.stringify({ entries }, null, 2) }] };
		}

		let tasks = params.tasks ?? [];
		if (tasks.length === 0 && params.goal) {
			tasks = [{ goal: params.goal, context: params.context, model: params.model }];
		}
		if (tasks.length === 0) {
			return { content: [{ type: "text", text: "Error: pass tasks:[{goal, context?, model?, thinking?}] (or goal for a single task)." }] };
		}
		const subagentTasks = tasks.map((t) => {
			const taskText = t.context ? `${t.goal}\n\nContext:\n${t.context}` : t.goal;
			const item: Record<string, unknown> = { task: taskText };
			if (t.agent) item.agent = t.agent;
			if (t.cwd) item.cwd = t.cwd;
			if (t.model) item.model = withThinking(t.model, t.thinking);
			return item;
		});

		if (!ctx?.executeTool) return { content: [{ type: "text", text: "Error: nested tool execution is not available in this context." }] };
		const args: Record<string, unknown> = { tasks: subagentTasks };
		if (params.readOnly === true) args.readOnly = true;
		const outcome: any = await ctx.executeTool("subagent", args, { signal });
		return {
			content: [{ type: "text", text: resultText(outcome) }],
			details: { isError: Boolean(outcome?.isError), tasks: tasks.length },
		};
	},
});

export default function delegateTaskExtension(pi: ExtensionAPI) {
	pi.registerTool(delegateTaskTool);
}

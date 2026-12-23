/**
 * CortexKG extension for Pi (https://github.com/pooyaphoenix/CortexKG).
 *
 * Knowledge-graph memory that shares CortexKG's on-disk format
 * (graph_memory.json, networkx node_link_data), so the CortexKG Streamlit app
 * can open, browse, visualize and edit the same graph.
 *
 * Extraction runs through the local OpenAI-compatible router (127.0.0.1:9950).
 *
 * Tools:
 *  - cortex_remember : extract entities/relations from text and merge into the graph
 *  - cortex_recall   : search entities, return them with their relationships
 *  - cortex_forget   : delete an entity and its relationships
 *  - cortex_review   : set an entity's status (confirmed / unreviewed / rejected)
 *  - cortex_stats    : graph statistics
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const CORTEX_DIR = process.env.CORTEXKG_DIR || "/data/home/cortexkg/CortexKG";
const GRAPH_FILE = join(CORTEX_DIR, "graph_memory.json");
const ROUTER_URL = process.env.CORTEXKG_ROUTER_URL || "http://127.0.0.1:9950/v1";
const ROUTER_MODEL = process.env.CORTEXKG_MODEL || "auto";
const ROUTER_KEY = process.env.CORTEXKG_API_KEY || "router-local";

const DEFAULT_STATUS = "unreviewed";

interface GNode {
	id: string;
	label?: string;
	entity_type?: string;
	status?: string;
	created_at?: string | null;
	updated_at?: string | null;
	mention_count?: number;
	[key: string]: unknown;
}

interface GLink {
	source: string;
	target: string;
	label?: string;
	title?: string;
	created_at?: string | null;
	updated_at?: string | null;
	mention_count?: number;
	[key: string]: unknown;
}

interface Graph {
	directed: boolean;
	multigraph: boolean;
	graph: Record<string, unknown>;
	nodes: GNode[];
	links: GLink[];
}

function emptyGraph(): Graph {
	return { directed: true, multigraph: false, graph: {}, nodes: [], links: [] };
}

function loadGraph(): Graph {
	if (!existsSync(GRAPH_FILE)) return emptyGraph();
	try {
		const raw = JSON.parse(readFileSync(GRAPH_FILE, "utf8"));
		// networkx <3.4 wrote "links"; newer versions write "edges"
		const links = Array.isArray(raw.links) ? raw.links : Array.isArray(raw.edges) ? raw.edges : [];
		const g: Graph = {
			directed: raw.directed !== false,
			multigraph: !!raw.multigraph,
			graph: raw.graph && typeof raw.graph === "object" ? raw.graph : {},
			nodes: Array.isArray(raw.nodes) ? raw.nodes : [],
			links,
		};
		for (const n of g.nodes) {
			if (!n.label) n.label = String(n.id);
			if (!n.entity_type) n.entity_type = "unknown";
			if (!n.status) n.status = DEFAULT_STATUS;
		}
		return g;
	} catch {
		return emptyGraph();
	}
}

function saveGraph(g: Graph): void {
	mkdirSync(CORTEX_DIR, { recursive: true });
	const out: Record<string, unknown> = {
		directed: g.directed,
		multigraph: g.multigraph,
		graph: g.graph,
		nodes: g.nodes,
		edges: g.links,
	};
	const tmp = GRAPH_FILE + ".tmp-" + process.pid;
	writeFileSync(tmp, JSON.stringify(out, null, 2), "utf8");
	renameSync(tmp, GRAPH_FILE);
}

function nowIso(): string {
	return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function norm(s: unknown): string {
	return String(s ?? "").trim().toLowerCase();
}

function findNode(g: Graph, rawId: unknown): GNode | undefined {
	const target = norm(rawId);
	if (!target) return undefined;
	return g.nodes.find((n) => norm(n.id) === target);
}

function fail(message: string, extra: Record<string, unknown> = {}): string {
	return JSON.stringify({ success: false, error: message, ...extra }, null, 2);
}

function cleanJsonText(text: string): string {
	let t = text.trim();
	const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
	if (fence) t = fence[1].trim();
	const start = t.indexOf("{");
	const end = t.lastIndexOf("}");
	if (start !== -1 && end > start) t = t.slice(start, end + 1);
	return t;
}

interface Extracted {
	nodes: Array<{ id: string; label: string; entity_type: string }>;
	edges: Array<{ source: string; target: string; relation: string }>;
}

async function extractKnowledge(text: string): Promise<Extracted> {
	const prompt =
		"Extract exact entities (names, places, jobs, concepts) and their relationships from the text below.\n" +
		"- Use exact lowercase terms (e.g., \"ali\", \"germany\", \"computer engineer\").\n" +
		"- DO NOT use generic categories like \"person\" or \"location\".\n" +
		"- Keep entity ids short and stable; label is the readable name; entity_type is a short type (person, place, project, tool, organization, concept, date, preference...).\n" +
		"- Relations are short verbs/phrases like \"lives in\", \"works on\", \"likes\".\n" +
		"- Persian text: keep entity names in Persian as written (ids may be Persian too), do not translate them.\n" +
		"- If the text has no durable facts, return empty arrays.\n\n" +
		'Return ONLY JSON: {"nodes":[{"id":"...","label":"...","entity_type":"..."}],"edges":[{"source":"id of node","target":"id of node","relation":"..."}]}\n\n' +
		"Text:\n" +
		text;

	const res = await fetch(`${ROUTER_URL}/chat/completions`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${ROUTER_KEY}` },
		body: JSON.stringify({
			model: ROUTER_MODEL,
			temperature: 0,
			stream: false,
			max_tokens: 4096,
			messages: [
				{ role: "system", content: "You extract knowledge graphs. Reply with JSON only." },
				{ role: "user", content: prompt },
			],
		}),
	});
	if (!res.ok) throw new Error(`router HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
	const data = (await res.json()) as any;
	const content = data?.choices?.[0]?.message?.content;
	if (typeof content !== "string" || !content.trim()) throw new Error("router returned empty content");
	const parsed = JSON.parse(cleanJsonText(content));
	const nodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];
	const edges = Array.isArray(parsed.edges) ? parsed.edges : [];
	return {
		nodes: nodes
			.filter((n: any) => n && String(n.id ?? "").trim())
			.map((n: any) => ({
				id: norm(n.id),
				label: String(n.label ?? n.id).trim().slice(0, 200),
				entity_type: String(n.entity_type ?? "unknown").trim().slice(0, 80) || "unknown",
			})),
		edges: edges
			.filter((e: any) => e && String(e.source ?? "").trim() && String(e.target ?? "").trim())
			.map((e: any) => ({
				source: norm(e.source),
				target: norm(e.target),
				relation: String(e.relation ?? "related to").trim().slice(0, 120) || "related to",
			})),
	};
}

const rememberTool = defineTool({
	name: "cortex_remember",
	label: "CortexKG Remember",
	exposure: "deferred",
	description:
		"CortexKG knowledge-graph memory: extract entities and relationships from text and merge them into the persistent knowledge graph (shared with the CortexKG app). " +
		"Use it when the user shares durable facts, people, projects, tools, preferences or decisions worth remembering long-term. Pass the raw text (conversation snippet or a summary of facts). " +
		"Extraction runs through the local router and may take a few seconds.",
	parameters: Type.Object({
		text: Type.String({ description: "Text to extract knowledge from (facts, conversation snippet, notes)." }),
	}),
	async execute(_id, params) {
		const text = String((params as any).text ?? "").trim();
		if (!text) return { content: [{ type: "text", text: fail("text is required.") }] };
		try {
			const kg = await extractKnowledge(text);
			if (kg.nodes.length === 0) {
				return {
					content: [{ type: "text", text: JSON.stringify({ success: true, added_nodes: [], added_edges: [], note: "No entities extracted." }, null, 2) }],
				};
			}
			const g = loadGraph();
			const ts = nowIso();
			const addedNodes: string[] = [];
			const updatedNodes: string[] = [];
			for (const n of kg.nodes) {
				const existing = findNode(g, n.id);
				if (existing) {
					existing.updated_at = ts;
					existing.mention_count = (Number(existing.mention_count) || 0) + 1;
					updatedNodes.push(existing.id);
				} else {
					g.nodes.push({
						id: n.id,
						label: n.label,
						entity_type: n.entity_type,
						status: DEFAULT_STATUS,
						title: `Type: ${n.entity_type}`,
						shape: "dot",
						size: 20,
						created_at: ts,
						updated_at: ts,
						mention_count: 1,
					});
					addedNodes.push(n.id);
				}
			}
			const addedEdges: string[] = [];
			for (const e of kg.edges) {
				const src = findNode(g, e.source);
				const tgt = findNode(g, e.target);
				if (!src || !tgt) continue;
				const existing = g.links.find((l) => norm(l.source) === norm(src.id) && norm(l.target) === norm(tgt.id));
				if (existing) {
					existing.label = e.relation;
					existing.title = e.relation;
					existing.updated_at = ts;
					existing.mention_count = (Number(existing.mention_count) || 0) + 1;
				} else {
					g.links.push({
						source: src.id,
						target: tgt.id,
						label: e.relation,
						title: e.relation,
						created_at: ts,
						updated_at: ts,
						mention_count: 1,
					});
					addedEdges.push(`${src.id} --[${e.relation}]--> ${tgt.id}`);
				}
			}
			saveGraph(g);
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify(
							{
								success: true,
								added_nodes: addedNodes,
								updated_nodes: updatedNodes,
								added_edges: addedEdges,
								total_nodes: g.nodes.length,
								total_edges: g.links.length,
							},
							null,
							2,
						),
					},
				],
			};
		} catch (err: any) {
			return { content: [{ type: "text", text: fail(String(err?.message || err)) }] };
		}
	},
});

function formatNode(g: Graph, n: GNode, includeRelations: boolean): Record<string, unknown> {
	const out: Record<string, unknown> = {
		id: n.id,
		label: n.label,
		entity_type: n.entity_type,
		status: n.status,
		mention_count: n.mention_count ?? 0,
		created_at: n.created_at ?? null,
		updated_at: n.updated_at ?? null,
	};
	if (includeRelations) {
		const rels: string[] = [];
		for (const l of g.links) {
			if (norm(l.source) === norm(n.id)) rels.push(`--[${l.label || "related to"}]--> ${l.target}`);
			else if (norm(l.target) === norm(n.id)) rels.push(`<--[${l.label || "related to"}]-- ${l.source}`);
		}
		out.relations = rels.slice(0, 40);
	}
	return out;
}

const recallTool = defineTool({
	name: "cortex_recall",
	label: "CortexKG Recall",
	exposure: "deferred",
	description:
		"CortexKG knowledge-graph memory: search entities and relationships in the persistent knowledge graph. " +
		"Returns matching entities with their relations, status and timestamps. Call it before answering questions about the user's past, people, projects or preferences. " +
		"With no query, returns the most connected entities.",
	parameters: Type.Object({
		query: Type.Optional(Type.String({ description: "Words to search in entity names, types and relations (case-insensitive substring). Empty = top entities." })),
		limit: Type.Optional(Type.Number({ description: "Max entities to return (default 10, max 50)." })),
		status: Type.Optional(Type.String({ description: "Filter: confirmed, unreviewed, rejected or all (default all except rejected)." })),
	}),
	async execute(_id, params) {
		const p = params as any;
		const query = norm(p.query);
		const limit = Math.max(1, Math.min(50, Number(p.limit) || 10));
		const status = norm(p.status) || "all";
		const g = loadGraph();
		const degree = new Map<string, number>();
		for (const l of g.links) {
			const s = norm(l.source);
			const t = norm(l.target);
			degree.set(s, (degree.get(s) ?? 0) + 1);
			degree.set(t, (degree.get(t) ?? 0) + 1);
		}
		const matchesRelation = new Set<string>();
		if (query) {
			for (const l of g.links) {
				if (norm(l.label).includes(query)) {
					matchesRelation.add(norm(l.source));
					matchesRelation.add(norm(l.target));
				}
			}
		}
		const nodes = g.nodes.filter((n) => {
			if (status !== "all" && norm(n.status) !== status) return false;
			if (status === "all" && norm(n.status) === "rejected") return false;
			if (!query) return true;
			return (
				norm(n.id).includes(query) ||
				norm(n.label).includes(query) ||
				norm(n.entity_type).includes(query) ||
				matchesRelation.has(norm(n.id))
			);
		});
		nodes.sort((a, b) => (degree.get(norm(b.id)) ?? 0) - (degree.get(norm(a.id)) ?? 0));
		const result = nodes.slice(0, limit).map((n) => formatNode(g, n, true));
		return {
			content: [
				{
					type: "text",
					text: JSON.stringify({ query: p.query ?? "", total_matches: nodes.length, entities: result }, null, 2),
				},
			],
		};
	},
});

const forgetTool = defineTool({
	name: "cortex_forget",
	label: "CortexKG Forget",
	exposure: "deferred",
	description: "CortexKG knowledge-graph memory: delete an entity and all its relationships from the graph. Only use when the user asks to forget something.",
	parameters: Type.Object({
		node_id: Type.String({ description: "Entity id (or label) to delete." }),
	}),
	async execute(_id, params) {
		const g = loadGraph();
		const node = findNode(g, (params as any).node_id);
		if (!node) return { content: [{ type: "text", text: fail("Entity not found.") }] };
		g.nodes = g.nodes.filter((n) => norm(n.id) !== norm(node.id));
		const before = g.links.length;
		g.links = g.links.filter((l) => norm(l.source) !== norm(node.id) && norm(l.target) !== norm(node.id));
		saveGraph(g);
		return {
			content: [
				{
					type: "text",
					text: JSON.stringify({ success: true, deleted: node.id, removed_edges: before - g.links.length }, null, 2),
				},
			],
		};
	},
});

const reviewTool = defineTool({
	name: "cortex_review",
	label: "CortexKG Review",
	exposure: "deferred",
	description: "CortexKG knowledge-graph memory: set an entity's review status to confirmed, unreviewed or rejected.",
	parameters: Type.Object({
		node_id: Type.String({ description: "Entity id (or label)." }),
		status: Type.String({ description: "New status.", enum: ["confirmed", "unreviewed", "rejected"] }),
	}),
	async execute(_id, params) {
		const p = params as any;
		const status = norm(p.status);
		if (!["confirmed", "unreviewed", "rejected"].includes(status)) return { content: [{ type: "text", text: fail("Invalid status.") }] };
		const g = loadGraph();
		const node = findNode(g, p.node_id);
		if (!node) return { content: [{ type: "text", text: fail("Entity not found.") }] };
		node.status = status;
		saveGraph(g);
		return { content: [{ type: "text", text: JSON.stringify({ success: true, id: node.id, status }, null, 2) }] };
	},
});

const statsTool = defineTool({
	name: "cortex_stats",
	label: "CortexKG Stats",
	exposure: "deferred",
	description: "CortexKG knowledge-graph memory: show graph statistics (entities, relations, statuses, entity types).",
	parameters: Type.Object({}),
	async execute() {
		const g = loadGraph();
		const statuses: Record<string, number> = { confirmed: 0, unreviewed: 0, rejected: 0 };
		const types: Record<string, number> = {};
		for (const n of g.nodes) {
			const s = norm(n.status) || DEFAULT_STATUS;
			statuses[s] = (statuses[s] ?? 0) + 1;
			const t = String(n.entity_type || "unknown");
			types[t] = (types[t] ?? 0) + 1;
		}
		return {
			content: [
				{
					type: "text",
					text: JSON.stringify(
						{ file: GRAPH_FILE, nodes: g.nodes.length, edges: g.links.length, statuses, entity_types: types },
						null,
						2,
					),
				},
			],
		};
	},
});

function graphSummary(): string {
	const g = loadGraph();
	if (g.nodes.length === 0) {
		return (
			"\n\n# CortexKG knowledge graph\n" +
			"The graph is empty. When the user shares durable facts, call `cortex_remember` (load it with tool_search first)."
		);
	}
	const degree = new Map<string, number>();
	for (const l of g.links) {
		degree.set(norm(l.source), (degree.get(norm(l.source)) ?? 0) + 1);
		degree.set(norm(l.target), (degree.get(norm(l.target)) ?? 0) + 1);
	}
	const top = [...g.nodes]
		.filter((n) => norm(n.status) !== "rejected")
		.sort((a, b) => (degree.get(norm(b.id)) ?? 0) - (degree.get(norm(a.id)) ?? 0))
		.slice(0, 25)
		.map((n) => `${n.label || n.id} (${n.entity_type || "unknown"})`);
	return (
		"\n\n# CortexKG knowledge graph\n" +
		`${g.nodes.length} entities, ${g.links.length} relationships. Top entities: ${top.join(", ")}.\n` +
		"Search it with `cortex_recall` before answering about people, projects or past facts. " +
		"Save new durable facts with `cortex_remember`. (Both tools load via tool_search if not loaded yet.)"
	);
}

export default function cortexKgExtension(pi: ExtensionAPI) {
	pi.registerTool(rememberTool);
	pi.registerTool(recallTool);
	pi.registerTool(forgetTool);
	pi.registerTool(reviewTool);
	pi.registerTool(statsTool);
	pi.on("before_agent_start", (event) => {
		try {
			return { systemPrompt: event.systemPrompt + graphSummary() };
		} catch {
			return;
		}
	});
}

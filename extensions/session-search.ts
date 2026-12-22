/**
 * Search past Pi sessions (adapted from Hermes agent session_search_tool).
 *
 * Indexes every <agentDir>/sessions/**\/*.jsonl message into a local SQLite FTS5 database
 * (<agentDir>/state/session-index.sqlite) and answers "what did I say a few days ago" with
 * matching snippets, session ids and paths. Files are re-indexed when they change.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
// node:sqlite is experimental in Node 22; loaded lazily inside functions.
// eslint-disable-next-line @typescript-eslint/no-var-requires
import { DatabaseSync } from "node:sqlite";

const AGENT_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const SESSIONS_DIR = join(AGENT_DIR, "sessions");
const STATE_DIR = join(AGENT_DIR, "state");
const DB_PATH = join(STATE_DIR, "session-index.sqlite");

function openDb(): DatabaseSync {
	mkdirSync(STATE_DIR, { recursive: true });
	const db = new DatabaseSync(DB_PATH);
	db.exec(`
		CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, mtime REAL, size INTEGER);
		CREATE TABLE IF NOT EXISTS docs (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			path TEXT, session_id TEXT, cwd TEXT, ts TEXT, role TEXT, text TEXT
		);
		CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(text);
	`);
	return db;
}

function walkJsonl(dir: string, out: string[] = []): string[] {
	if (!existsSync(dir)) return out;
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		let st;
		try {
			st = statSync(p);
		} catch {
			continue;
		}
		if (st.isDirectory()) walkJsonl(p, out);
		else if (name.endsWith(".jsonl")) out.push(p);
	}
	return out;
}

function textOfContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part: any) => (part && typeof part === "object" && typeof part.text === "string" ? part.text : ""))
			.filter(Boolean)
			.join("\n");
	}
	return "";
}

function tokenizeForFts(query: string): string {
	const terms = query
		.split(/[\s,،؛;]+/)
		.map((t) => t.replace(/["'()*^:{}[\]]/g, "").trim())
		.filter((t) => t.length > 1);
	return terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(" AND ");
}

function reindex(db: DatabaseSync): void {
	const known = new Map<string, { mtime: number; size: number }>();
	for (const row of db.prepare("SELECT path, mtime, size FROM files").all() as any[]) {
		known.set(row.path, { mtime: row.mtime, size: row.size });
	}
	const files = walkJsonl(SESSIONS_DIR);
	const seen = new Set<string>();
	for (const file of files) {
		let st;
		try {
			st = statSync(file);
		} catch {
			continue;
		}
		seen.add(file);
		const prev = known.get(file);
		if (prev && prev.mtime === st.mtimeMs && prev.size === st.size) continue;

		for (const old of db.prepare("SELECT id FROM docs WHERE path = ?").all(file) as any[]) {
			db.prepare("DELETE FROM docs_fts WHERE rowid = ?").run(old.id);
		}
		db.prepare("DELETE FROM docs WHERE path = ?").run(file);

		let sessionId = "";
		let cwd = "";
		const insert = db.prepare("INSERT INTO docs (path, session_id, cwd, ts, role, text) VALUES (?, ?, ?, ?, ?, ?)");
		const ftsInsert = db.prepare("INSERT INTO docs_fts (rowid, text) VALUES (?, ?)");
		let lines: string[];
		try {
			lines = readFileSync(file, "utf8").split("\n");
		} catch {
			continue;
		}
		for (const line of lines) {
			if (!line.trim()) continue;
			let entry: any;
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			if (entry.type === "session") {
				sessionId = entry.id ?? sessionId;
				cwd = entry.cwd ?? cwd;
				continue;
			}
			if (entry.type !== "message" || !entry.message) continue;
			const role = String(entry.message.role ?? "");
			if (role !== "user" && role !== "assistant") continue;
			const text = textOfContent(entry.message.content).trim();
			if (!text) continue;
			const info = insert.run(file, sessionId, cwd, String(entry.timestamp ?? ""), role, text);
			ftsInsert.run(info.lastInsertRowid, text);
		}
		db.prepare("INSERT INTO files (path, mtime, size) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET mtime=excluded.mtime, size=excluded.size").run(
			file,
			st.mtimeMs,
			st.size,
		);
	}
	for (const path of [...known.keys()]) {
		if (!seen.has(path)) {
			const ids = db.prepare("SELECT id FROM docs WHERE path = ?").all(path) as any[];
			for (const r of ids) db.prepare("DELETE FROM docs_fts WHERE rowid = ?").run(r.id);
			db.prepare("DELETE FROM docs WHERE path = ?").run(path);
			db.prepare("DELETE FROM files WHERE path = ?").run(path);
		}
	}
}

function snippet(text: string, terms: string[]): string {
	const lower = text.toLowerCase();
	let idx = -1;
	for (const t of terms) {
		const i = lower.indexOf(t.toLowerCase());
		if (i !== -1 && (idx === -1 || i < idx)) idx = i;
	}
	if (idx === -1) idx = 0;
	const start = Math.max(0, idx - 140);
	const end = Math.min(text.length, idx + 360);
	return (start > 0 ? "…" : "") + text.slice(start, end).replace(/\s+/g, " ").trim() + (end < text.length ? "…" : "");
}

const sessionSearchTool = defineTool({
	name: "session_search",
	label: "Session search",
	exposure: "deferred",
	description:
		"Search all past chats/sessions for something the user or assistant said earlier. " +
		"Returns matching messages with session id, session file path, timestamp, role and a snippet. " +
		"Use it for questions like 'what did I say a few days ago about ...', 'where did we discuss ...', or to recover details from earlier conversations instead of asking the user. " +
		"Persian and English text are both searched. Pass an empty query to list the newest messages.",
	parameters: Type.Object({
		query: Type.String({ description: "Words to search for (Persian or English). Empty for recent messages." }),
		limit: Type.Optional(Type.Number({ description: "Max results, default 8" })),
		role: Type.Optional(Type.String({ description: "Filter by author: user | assistant", enum: ["user", "assistant"] })),
	}),
	async execute(_id, params) {
		const limit = Math.min(Math.max(Math.floor(params.limit ?? 8), 1), 30);
		let db: DatabaseSync;
		try {
			db = openDb();
		} catch (error) {
			return { content: [{ type: "text", text: `Session search index unavailable: ${error instanceof Error ? error.message : String(error)}` }] };
		}
		try {
			reindex(db);
			const query = (params.query ?? "").trim();
			let rows: any[] = [];
			let mode = "fts";
			if (!query) {
				mode = "recent";
				rows = db
					.prepare("SELECT path, session_id, cwd, ts, role, text FROM docs ORDER BY ts DESC, id DESC LIMIT ?")
					.all(limit) as any[];
			} else {
				const match = tokenizeForFts(query);
				const roleClause = params.role === "user" || params.role === "assistant" ? " AND d.role = ?" : "";
				const args: any[] = [match];
				if (roleClause) args.push(params.role);
				args.push(limit);
				try {
					rows = db
						.prepare(
							`SELECT d.path, d.session_id, d.cwd, d.ts, d.role, d.text FROM docs_fts f JOIN docs d ON d.id = f.rowid WHERE docs_fts MATCH ?${roleClause} ORDER BY bm25(docs_fts) LIMIT ?`,
						)
						.all(...args) as any[];
				} catch {
					rows = [];
				}
				if (rows.length === 0) {
					mode = "like";
					const like = `%${query}%`;
					const roleClause2 = params.role === "user" || params.role === "assistant" ? " AND role = ?" : "";
					const args2: any[] = [like, like];
					if (roleClause2) args2.push(params.role);
					args2.push(limit);
					rows = db
						.prepare(`SELECT path, session_id, cwd, ts, role, text FROM docs WHERE (text LIKE ? OR text LIKE ?)${roleClause2} ORDER BY ts DESC LIMIT ?`)
						.all(...args2) as any[];
				}
			}
			const terms = query ? query.split(/\s+/).filter((t) => t.length > 1) : [];
			const results = rows.map((r) => ({
				session_id: r.session_id,
				session_file: r.path,
				cwd: r.cwd,
				timestamp: r.ts,
				role: r.role,
				snippet: mode === "recent" ? r.text.slice(0, 400).replace(/\s+/g, " ").trim() : snippet(r.text, terms),
			}));
			return {
				content: [{ type: "text", text: JSON.stringify({ query, mode, count: results.length, results }, null, 2) }],
			};
		} finally {
			try {
				db.close();
			} catch {
				/* ignore */
			}
		}
	},
});

export default function sessionSearchExtension(pi: ExtensionAPI) {
	pi.registerTool(sessionSearchTool);
}

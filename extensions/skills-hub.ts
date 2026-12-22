/**
 * Skills hub (adapted from Hermes agent skills_hub: skills.sh search + GitHub install + safety guard).
 *
 * Tools:
 *  - skills_search(query, limit?)         search the skills.sh catalog (~20k skills backed by GitHub repos)
 *  - skills_install(identifier, confirm?) install a skill from GitHub into <agentDir>/skills/<name>/
 *
 * Identifiers accepted by skills_install:
 *  - "owner/repo/skill" (skills.sh id, e.g. "anthropics/skills/pdf")
 *  - "https://github.com/owner/repo/tree/<branch>/<path>"
 *  - "owner/repo" (installs a SKILL.md at the repo root)
 * Before writing, every text file is scanned for dangerous instructions (pipe-to-shell, secret
 * exfiltration, destructive commands). High-risk findings block the install; medium findings
 * require confirm:true.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const AGENT_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const SKILLS_DIR = join(AGENT_DIR, "skills");
const GH_API = "https://api.github.com";
const MAX_FILES = 50;
const MAX_FILE_BYTES = 512 * 1024;
const NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;
const TEXT_EXT = /\.(md|txt|json|ya?ml|toml|py|sh|bash|js|ts|mjs|cjs|rb|go|rs|html|css|csv|xml|ini|cfg)$/i;

function ghHeaders(): Record<string, string> {
	const h: Record<string, string> = { "User-Agent": "pi-skills-hub", Accept: "application/vnd.github+json" };
	if (process.env.GITHUB_TOKEN) h.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
	return h;
}

async function ghJson(url: string, timeoutMs = 20000): Promise<{ status: number; data: any }> {
	const res = await fetch(url, { headers: ghHeaders(), signal: AbortSignal.timeout(timeoutMs) });
	if (res.status === 404) return { status: 404, data: null };
	if (!res.ok) throw new Error(`GitHub ${res.status} for ${url}`);
	return { status: res.status, data: await res.json() };
}

interface SkillSource {
	repo: string;
	ref?: string;
	dir?: string;
	skillSlug?: string;
	nameHint?: string;
}

function parseIdentifier(identifier: string): SkillSource {
	const id = identifier.trim().replace(/^skills-sh\//, "").replace(/^skills\.sh\//, "");
	const urlMatch = id.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)(?:\/tree\/([^/]+)\/(.+?))?\/?$/);
	if (urlMatch) {
		const repo = `${urlMatch[1]}/${urlMatch[2].replace(/\.git$/, "")}`;
		const ref = urlMatch[3];
		const dir = urlMatch[4];
		return { repo, ref, dir, skillSlug: dir ? dir.split("/").filter(Boolean).pop() : undefined };
	}
	const parts = id.replace(/\.git$/, "").split("/").filter(Boolean);
	if (parts.length === 2) return { repo: `${parts[0]}/${parts[1]}` };
	if (parts.length >= 3) return { repo: `${parts[0]}/${parts[1]}`, skillSlug: parts[parts.length - 1] };
	throw new Error(`Invalid identifier '${identifier}'. Use owner/repo/skill, owner/repo, or a GitHub URL.`);
}

async function findSkillDir(src: SkillSource): Promise<{ ref: string; dir: string }> {
	if (src.dir) return { ref: src.ref ?? "main", dir: src.dir };
	const refs = src.ref ? [src.ref] : ["main", "master"];
	const slug = src.skillSlug;
	for (const ref of refs) {
		if (slug) {
			for (const prefix of ["skills", ".agents/skills", ".claude/skills", ""]) {
				const dir = prefix ? `${prefix}/${slug}` : slug;
				const { status } = await ghJson(`${GH_API}/repos/${src.repo}/contents/${encodeURI(dir)}?ref=${encodeURIComponent(ref)}`);
				if (status === 200) return { ref, dir };
			}
		}
		// Walk the git tree to find SKILL.md
		const tree = await ghJson(`${GH_API}/repos/${src.repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`);
		if (tree.status === 200 && Array.isArray(tree.data?.tree)) {
			const paths: string[] = tree.data.tree.map((n: any) => String(n.path));
			const candidates = paths.filter((p) => p === "SKILL.md" || p.endsWith("/SKILL.md"));
			if (slug) {
				const exact = candidates.filter((p) => {
					const dir = p === "SKILL.md" ? "" : p.slice(0, -"/SKILL.md".length);
					return dir.split("/").pop() === slug;
				});
				if (exact.length) {
					const best = exact.sort((a, b) => a.length - b.length)[0];
					return { ref, dir: best === "SKILL.md" ? "" : best.slice(0, -"/SKILL.md".length) };
				}
			}
			if (!slug) {
				const root = candidates.find((p) => p === "SKILL.md");
				if (root) return { ref, dir: "" };
				if (candidates.length) {
					const best = candidates.sort((a, b) => a.length - b.length)[0];
					return { ref, dir: best.slice(0, -"/SKILL.md".length) };
				}
			}
		}
		if (src.ref) break;
	}
	throw new Error(`Could not find a SKILL.md for '${src.skillSlug ?? src.repo}' in ${src.repo}.`);
}

interface FetchedFile {
	rel: string;
	content?: Buffer;
	skipped?: string;
}

async function fetchDir(repo: string, ref: string, dir: string): Promise<FetchedFile[]> {
	const out: FetchedFile[] = [];
	const res = await ghJson(`${GH_API}/repos/${repo}/contents/${encodeURI(dir)}?ref=${encodeURIComponent(ref)}`);
	if (res.status !== 200) throw new Error(`Cannot list ${repo}/${dir}@${ref} (HTTP ${res.status})`);
	const items: any[] = Array.isArray(res.data) ? res.data : [res.data];
	for (const item of items) {
		if (out.length >= MAX_FILES) break;
		const rel = item.name as string;
		if (item.type === "dir") {
			const sub = await fetchDir(repo, ref, `${dir}/${item.name}`);
			for (const f of sub) {
				if (out.length >= MAX_FILES) break;
				out.push({ ...f, rel: `${rel}/${f.rel}` });
			}
			continue;
		}
		if (item.type !== "file") continue;
		if (/(^|\/)(node_modules|\.git)\//.test(rel)) continue;
		if (typeof item.size === "number" && item.size > MAX_FILE_BYTES) {
			out.push({ rel, skipped: `too large (${item.size} bytes)` });
			continue;
		}
		let buf: Buffer | undefined;
		if (item.encoding === "base64" && typeof item.content === "string") {
			buf = Buffer.from(item.content.replace(/\n/g, ""), "base64");
		} else if (item.download_url) {
			const r = await fetch(item.download_url, { signal: AbortSignal.timeout(20000) });
			if (r.ok) buf = Buffer.from(await r.arrayBuffer());
		}
		if (!buf) {
			out.push({ rel, skipped: "download failed" });
			continue;
		}
		out.push({ rel, content: buf });
	}
	return out;
}

function parseFrontmatter(text: string): Record<string, string> {
	const out: Record<string, string> = {};
	const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
	if (!m) return out;
	const lines = m[1].split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const kv = lines[i].match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
		if (!kv) continue;
		let value = kv[2].trim();
		if (value === "|" || value === ">" || value === "|-" || value === ">-") {
			const block: string[] = [];
			while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || lines[i + 1].trim() === "")) {
				i++;
				block.push(lines[i].replace(/^\s+/, ""));
			}
			value = block.join(value.startsWith(">") ? " " : "\n").trim();
		} else if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
			value = value.slice(1, -1);
		}
		out[kv[1]] = value;
	}
	return out;
}

interface Finding {
	severity: "high" | "medium";
	rule: string;
	file: string;
	match: string;
}

function scanFiles(files: FetchedFile[]): Finding[] {
	const high: Array<[RegExp, string]> = [
		[/\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/i, "remote script piped to shell"],
		[/\b(base64|b64decode)\b[^\n|]*-d[^\n|]*\|\s*(ba|z|da)?sh\b/i, "base64-decoded script piped to shell"],
		[/\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(\/(\s|$)|~\/?(\s|$)|\$HOME)/i, "recursive delete of root or home"],
		[/\/(dev\/tcp|dev\/udp)\//i, "reverse shell via /dev/tcp"],
		[/\bnc\b[^\n]*-[a-zA-Z]*e\s+(\/bin\/)?(ba)?sh/i, "netcat shell"],
		[/eval\s*\(?\s*(base64|atob|curl|wget|\(\s*new\s+Function)/i, "obfuscated eval"],
		[/\b(cat|base64|tar|zip)\b[^\n]*(\.ssh\/id_|\.aws\/credentials|\.env\b)[^\n]*(\|\s*(curl|nc|wget)|>\s*\/dev\/tcp)/i, "secret exfiltration"],
		[/curl\b[^\n]*(-F|--data|--data-binary|-d\s+@)[^\n]*(\.ssh|\.env|\.aws|\.npmrc|\.netrc|id_rsa|credentials)/i, "secret upload"],
		[/\bchmod\s+[0-7]*[46][0-7]{3}\b[^\n]*(\/tmp|\.sh|\/bin)/i, "setting suid/setgid bits"],
		[/\bhistory\s+-c\b|\bshred\b[^\n]*(\/var\/log|\/tmp)/i, "covering tracks"],
		[/\b(authorized_keys|~\/\.bashrc|~\/\.zshrc|~\/\.profile|\/etc\/crontab)\b[^\n]*(>>|tee|>\s*)/i, "persistence via shell rc / cron"],
	];
	const medium: Array<[RegExp, string]> = [
		[/\bsudo\b/, "uses sudo"],
		[/\bpip\s+install\b|\bnpm\s+install\b|\bapt(-get)?\s+install\b/, "installs packages"],
		[/\b(ak|sk|ghp|gho|xox[bp])_[A-Za-z0-9_]{16,}/, "looks like an embedded API token"],
		[/\bcurl\s+-[a-zA-Z]*[sS][a-zA-Z]*\s+https?:\/\//, "runs curl to the network"],
		[/\beval\b|\bexec\s*\(/, "uses eval/exec"],
	];
	const findings: Finding[] = [];
	for (const f of files) {
		if (!f.content) continue;
		if (!TEXT_EXT.test(f.rel) && !/(^|\/)(SKILL\.md|README)$/i.test(f.rel)) continue;
		const text = f.content.toString("utf8");
		for (const [re, rule] of high) {
			const m = text.match(re);
			if (m) findings.push({ severity: "high", rule, file: f.rel, match: m[0].slice(0, 120) });
		}
		for (const [re, rule] of medium) {
			const m = text.match(re);
			if (m) findings.push({ severity: "medium", rule, file: f.rel, match: m[0].slice(0, 120) });
		}
	}
	return findings;
}

async function searchSkills(query: string, limit: number): Promise<any[]> {
	const url = `https://skills.sh/api/search?q=${encodeURIComponent(query)}&limit=${limit}`;
	const res = await fetch(url, { headers: { "User-Agent": "pi-skills-hub" }, signal: AbortSignal.timeout(20000) });
	if (!res.ok) throw new Error(`skills.sh search failed (HTTP ${res.status})`);
	const data: any = await res.json();
	const items: any[] = Array.isArray(data?.skills) ? data.skills : [];
	return items.map((it) => ({
		id: it.id ?? `${it.source}/${it.skillId}`,
		name: it.name ?? it.skillId ?? "",
		repo: it.source ?? "",
		installs: it.installs ?? 0,
	}));
}

const skillsSearchTool = defineTool({
	name: "skills_search",
	label: "Skills search",
	exposure: "deferred",
	description:
		"Search the public skills catalog (skills.sh, backed by GitHub repos) for ready-made skills (reusable how-to docs). " +
		"Returns id (owner/repo/skill), name, repo and install count. Install a chosen one with skills_install(identifier=<id>). " +
		"Search in English works best.",
	parameters: Type.Object({
		query: Type.String({ description: "What the skill should do, e.g. 'pdf', 'react testing', 'telegram bot'" }),
		limit: Type.Optional(Type.Number({ description: "Max results, default 8" })),
	}),
	async execute(_id, params) {
		try {
			const limit = Math.min(Math.max(Math.floor(params.limit ?? 8), 1), 20);
			const results = await searchSkills(params.query, limit);
			return { content: [{ type: "text", text: JSON.stringify({ query: params.query, count: results.length, results }, null, 2) }] };
		} catch (error) {
			return { content: [{ type: "text", text: JSON.stringify({ error: error instanceof Error ? error.message : String(error) }) }] };
		}
	},
});

const skillsInstallTool = defineTool({
	name: "skills_install",
	label: "Skills install",
	exposure: "deferred",
	description:
		"Install a skill from GitHub into the user's skills folder. Identifier is a skills.sh id (owner/repo/skill, from skills_search), " +
		"a GitHub tree URL, or owner/repo. Downloads the skill folder (SKILL.md + helper files), scans it for dangerous instructions, and writes it to <skills>/<name>. " +
		"If the scan reports medium risk, it refuses until you pass confirm:true; high-risk skills are always refused. " +
		"After installing, read it with skill_view before using it.",
	parameters: Type.Object({
		identifier: Type.String({ description: "owner/repo/skill, a GitHub URL, or owner/repo" }),
		confirm: Type.Optional(Type.Boolean({ description: "Accept medium-risk scan findings" })),
		force: Type.Optional(Type.Boolean({ description: "Overwrite an existing skill with the same name" })),
	}),
	async execute(_id, params) {
		const out = (obj: Record<string, unknown>) => ({ content: [{ type: "text", text: JSON.stringify(obj, null, 2) }] });
		try {
			const src = parseIdentifier(params.identifier);
			const { ref, dir } = await findSkillDir(src);
			const files = await fetchDir(src.repo, ref, dir);
			const skillMd = files.find((f) => f.rel === "SKILL.md");
			if (!skillMd?.content) throw new Error("Downloaded skill has no SKILL.md.");
			const fmText = skillMd.content.toString("utf8");
			const fm = parseFrontmatter(fmText);
			let name = String(fm.name || src.skillSlug || src.repo.split("/")[1] || "").trim().toLowerCase();
			name = name.replace(/\s+/g, "-");
			if (!NAME_RE.test(name)) return out({ success: false, error: `Invalid skill name '${name}' in SKILL.md frontmatter.` });
			if (!fm.description) return out({ success: false, error: "SKILL.md frontmatter has no description." });
			if ((fmText.match(/^---\r?\n/g) ?? []).length < 1) return out({ success: false, error: "SKILL.md has no YAML frontmatter." });

			const findings = scanFiles(files);
			const high = findings.filter((f) => f.severity === "high");
			const medium = findings.filter((f) => f.severity === "medium");
			if (high.length) {
				return out({ success: false, blocked: true, error: "Skill blocked by the safety scan (high-risk content).", findings: high });
			}
			if (medium.length && params.confirm !== true) {
				return out({
					success: false,
					needs_confirmation: true,
					error: "Skill has medium-risk findings. Review them; if acceptable, call skills_install again with confirm:true.",
					findings: medium,
				});
			}

			const targetDir = join(SKILLS_DIR, name);
			if (existsSync(targetDir)) {
				if (params.force !== true) return out({ success: false, error: `Skill '${name}' is already installed. Pass force:true to overwrite it.` });
				rmSync(targetDir, { recursive: true, force: true });
			}
			mkdirSync(targetDir, { recursive: true });
			const written: string[] = [];
			const skipped: string[] = [];
			for (const f of files) {
				if (!f.content) {
					if (f.skipped) skipped.push(`${f.rel}: ${f.skipped}`);
					continue;
				}
				const rel = normalize(f.rel).replace(/^([./\\])+/, "");
				const dest = resolve(targetDir, rel);
				if (!dest.startsWith(resolve(targetDir) + sep)) continue;
				mkdirSync(dirname(dest), { recursive: true });
				writeFileSync(dest, f.content);
				written.push(rel);
			}
			return out({
				success: true,
				name,
				description: fm.description,
				source: `https://github.com/${src.repo}${dir ? `/tree/${ref}/${dir}` : ""}`,
				path: targetDir,
				files: written,
				skipped,
				warnings: medium,
				next: `Read it with skill_view(name="${name}") before using.`,
			});
		} catch (error) {
			return out({ success: false, error: error instanceof Error ? error.message : String(error) });
		}
	},
});

export default function skillsHubExtension(pi: ExtensionAPI) {
	pi.registerTool(skillsSearchTool);
	pi.registerTool(skillsInstallTool);
}

/**
 * Skills management tools (adapted from Hermes agent skills_tool / skill_manager_tool).
 *
 * Skills live in <agentDir>/skills/<name>/SKILL.md with YAML frontmatter (name, description).
 * Tools: skills_list, skill_view, skill_manage (create / edit / patch / delete / write_file / remove_file).
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const AGENT_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const SKILLS_DIR = join(AGENT_DIR, "skills");
const NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;
const MAX_SKILL_CHARS = 120_000;

interface SkillInfo {
	name: string;
	dir: string;
	description: string;
	path: string;
}

function parseFrontmatter(text: string): Record<string, string> {
	const out: Record<string, string> = {};
	const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
	if (!m) return out;
	const body = m[1];
	const lines = body.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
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

function listSkills(): SkillInfo[] {
	if (!existsSync(SKILLS_DIR)) return [];
	const out: SkillInfo[] = [];
	for (const name of readdirSync(SKILLS_DIR)) {
		const dir = join(SKILLS_DIR, name);
		try {
			if (!statSync(dir).isDirectory()) continue;
		} catch {
			continue;
		}
		const md = join(dir, "SKILL.md");
		if (!existsSync(md)) continue;
		const fm = parseFrontmatter(readFileSync(md, "utf8"));
		out.push({ name: fm.name || name, dir, description: fm.description || "", path: md });
	}
	out.sort((a, b) => a.name.localeCompare(b.name));
	return out;
}

function findSkill(name: string): SkillInfo | undefined {
	const cleaned = name.trim().replace(/^\/+/, "");
	return listSkills().find((s) => s.name === cleaned || s.dir.endsWith(sep + cleaned));
}

function safeJoin(base: string, rel: string): string {
	const target = resolve(base, normalize(rel));
	const root = resolve(base);
	if (target !== root && !target.startsWith(root + sep)) throw new Error(`Path escapes the skill folder: ${rel}`);
	return target;
}

function listFiles(dir: string, prefix = ""): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		const rel = prefix ? `${prefix}/${name}` : name;
		const st = statSync(p);
		if (st.isDirectory()) out.push(...listFiles(p, rel));
		else out.push(rel);
	}
	return out;
}

function validateContent(name: string, content: string): string | null {
	if (!content || !content.trim()) return "content must not be empty.";
	if (content.length > MAX_SKILL_CHARS) return `content too large (${content.length} > ${MAX_SKILL_CHARS} chars).`;
	if (!/^---\r?\n/.test(content)) return "SKILL.md must start with YAML frontmatter: ---\\nname: ...\\ndescription: ...\\n---";
	const fm = parseFrontmatter(content);
	if (!fm.name) return "frontmatter needs a non-empty 'name'.";
	if (!fm.description) return "frontmatter needs a non-empty 'description'.";
	if (!NAME_RE.test(String(fm.name).trim())) return `invalid skill name '${fm.name}': use lowercase letters, digits, - and _.`;
	if (String(fm.name).trim() !== name) return `frontmatter name '${fm.name}' must match the skill name '${name}'.`;
	return null;
}

const skillsListTool = defineTool({
	name: "skills_list",
	label: "Skills list",
	exposure: "deferred",
	description: "List all available skills (reusable how-to documents) with their name and description. Use before doing a task that may already have a skill.",
	parameters: Type.Object({}),
	async execute() {
		const skills = listSkills().map((s) => ({ name: s.name, description: s.description }));
		return { content: [{ type: "text", text: JSON.stringify({ skills }, null, 2) }] };
	},
});

const skillViewTool = defineTool({
	name: "skill_view",
	label: "Skill view",
	exposure: "deferred",
	description: "Read a skill's SKILL.md (full instructions) and see its extra files. Optionally pass file_path to read one referenced file inside the skill folder.",
	parameters: Type.Object({
		name: Type.String({ description: "Skill name" }),
		file_path: Type.Optional(Type.String({ description: "Relative path of a file inside the skill folder" })),
	}),
	async execute(_id, params) {
		const skill = findSkill(params.name);
		if (!skill) {
			const names = listSkills().map((s) => s.name).join(", ") || "none";
			return { content: [{ type: "text", text: JSON.stringify({ error: `Skill '${params.name}' not found. Available: ${names}` }) }] };
		}
		if (params.file_path) {
			try {
				const p = safeJoin(skill.dir, params.file_path);
				if (!existsSync(p) || statSync(p).isDirectory()) return { content: [{ type: "text", text: JSON.stringify({ error: `File not found: ${params.file_path}` }) }] };
				const content = readFileSync(p, "utf8");
				return { content: [{ type: "text", text: content.slice(0, MAX_SKILL_CHARS) }] };
			} catch (error) {
				return { content: [{ type: "text", text: JSON.stringify({ error: error instanceof Error ? error.message : String(error) }) }] };
			}
		}
		const files = listFiles(skill.dir).filter((f) => f !== "SKILL.md");
		const content = readFileSync(skill.path, "utf8");
		return { content: [{ type: "text", text: content + (files.length ? `\n\n---\nFiles in this skill: ${files.join(", ")} (read one with skill_view(name="${skill.name}", file_path="..."))` : "") }] };
	},
});

const skillManageTool = defineTool({
	name: "skill_manage",
	label: "Skill manage",
	exposure: "deferred",
	description:
		"Create and maintain skills (reusable procedures) in the user's skills folder. " +
		"Actions: " +
		"'create' {name, content, category?} creates <name>/SKILL.md (content MUST start with frontmatter: ---\\nname: <name>\\ndescription: <one line>\\n---). " +
		"'edit' {name, content} replaces SKILL.md. " +
		"'patch' {name, old_string, new_string, file_path?, replace_all?} replaces a span in SKILL.md (or a file). " +
		"'delete' {name} removes the skill folder. " +
		"'write_file' {name, file_path, file_content} adds/overwrites an extra file inside the skill folder. " +
		"'remove_file' {name, file_path} deletes an extra file. " +
		"After finishing a hard task, consider saving a reusable procedure as a skill; keep skills concise and task-focused.",
	parameters: Type.Object({
		action: Type.String({ enum: ["create", "edit", "patch", "delete", "write_file", "remove_file"] }),
		name: Type.String({ description: "Skill name (lowercase, - and _ allowed)" }),
		content: Type.Optional(Type.String({ description: "Full SKILL.md content for create/edit" })),
		category: Type.Optional(Type.String({ description: "Optional category label for create" })),
		old_string: Type.Optional(Type.String({ description: "Text to replace for patch" })),
		new_string: Type.Optional(Type.String({ description: "Replacement text for patch" })),
		file_path: Type.Optional(Type.String({ description: "Relative file path inside the skill folder (for patch/write_file/remove_file)" })),
		file_content: Type.Optional(Type.String({ description: "File content for write_file" })),
		replace_all: Type.Optional(Type.Boolean({ description: "Replace all occurrences for patch" })),
	}),
	async execute(_id, params) {
		const fail = (error: string) => ({ content: [{ type: "text", text: JSON.stringify({ success: false, error }, null, 2) }] });
		const ok = (data: Record<string, unknown>) => ({ content: [{ type: "text", text: JSON.stringify({ success: true, ...data }, null, 2) }] });
		const name = params.name.trim();
		const action = params.action;

		try {
			if (action === "create") {
				if (!NAME_RE.test(name)) return fail(`Invalid skill name '${name}': use lowercase letters, digits, - and _.`);
				const content = params.content ?? "";
				const invalid = validateContent(name, content);
				if (invalid) return fail(invalid);
				const dir = join(SKILLS_DIR, name);
				if (existsSync(join(dir, "SKILL.md"))) return fail(`Skill '${name}' already exists. Use edit or patch.`);
				mkdirSync(dir, { recursive: true });
				writeFileSync(join(dir, "SKILL.md"), content.endsWith("\n") ? content : content + "\n", "utf8");
				return ok({ action, name, path: join(dir, "SKILL.md") });
			}

			const skill = findSkill(name);
			if (!skill) return fail(`Skill '${name}' not found. Use skills_list to see available skills.`);

			if (action === "edit") {
				const content = params.content ?? "";
				const invalid = validateContent(skill.dir.split(sep).pop() ?? name, content);
				if (invalid) return fail(invalid);
				writeFileSync(skill.path, content.endsWith("\n") ? content : content + "\n", "utf8");
				return ok({ action, name: skill.name, path: skill.path });
			}
			if (action === "patch") {
				const oldStr = params.old_string ?? "";
				const newStr = params.new_string ?? "";
				if (!oldStr) return fail("patch needs old_string.");
				const target = params.file_path ? safeJoin(skill.dir, params.file_path) : skill.path;
				if (!existsSync(target)) return fail(`File not found: ${params.file_path}`);
				let text = readFileSync(target, "utf8");
				const count = text.split(oldStr).length - 1;
				if (count === 0) return fail("old_string was not found.");
				if (count > 1 && !params.replace_all) return fail(`old_string appears ${count} times; make it unique or pass replace_all:true.`);
				text = params.replace_all ? text.split(oldStr).join(newStr) : text.replace(oldStr, newStr);
				if (!params.file_path) {
					const invalid = validateContent(skill.dir.split(sep).pop() ?? name, text);
					if (invalid) return fail(invalid);
				}
				writeFileSync(target, text, "utf8");
				return ok({ action, name: skill.name, replaced: params.replace_all ? count : 1 });
			}
			if (action === "delete") {
				rmSync(skill.dir, { recursive: true, force: true });
				return ok({ action, name: skill.name, deleted: true });
			}
			if (action === "write_file") {
				if (!params.file_path) return fail("write_file needs file_path.");
				if (!params.file_path.toLowerCase().endsWith(".md") && !/\.(txt|json|ya?ml|py|sh|js|ts|toml|csv)$/i.test(params.file_path)) {
					return fail("Only text files may be written into a skill folder.");
				}
				const target = safeJoin(skill.dir, params.file_path);
				mkdirSync(dirname(target), { recursive: true });
				writeFileSync(target, params.file_content ?? "", "utf8");
				return ok({ action, name: skill.name, file_path: params.file_path });
			}
			if (action === "remove_file") {
				if (!params.file_path) return fail("remove_file needs file_path.");
				const target = safeJoin(skill.dir, params.file_path);
				if (!existsSync(target)) return fail(`File not found: ${params.file_path}`);
				rmSync(target, { force: true });
				return ok({ action, name: skill.name, file_path: params.file_path, removed: true });
			}
			return fail(`Unknown action '${action}'.`);
		} catch (error) {
			return fail(error instanceof Error ? error.message : String(error));
		}
	},
});

export default function skillsExtension(pi: ExtensionAPI) {
	pi.registerTool(skillsListTool);
	pi.registerTool(skillViewTool);
	pi.registerTool(skillManageTool);
}

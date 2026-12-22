/**
 * Clarify tool (adapted from Hermes agent clarify_tool).
 *
 * Ask the user 1-5 structured questions (choices or open-ended) instead of guessing.
 * With a dialog UI it asks directly; in headless chat (Telegram) it returns an
 * `ASK_USER` instruction: ask the question in your reply and end the turn.
 */

import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MAX_CHOICES = 4;
const MAX_QUESTIONS = 5;
const MAX_CHOICE_CHARS = 8000;
const RECOMMENDED_LABEL = "(Recommended)";

interface NormalizedQuestion {
	qid: string;
	question: string;
	choices: string[] | null;
	multi_select: boolean;
}

function markRecommended(choices: string[]): string[] {
	if (choices.length < 2) return choices;
	const first = choices[0].trim();
	if (first.endsWith(RECOMMENDED_LABEL)) return choices;
	return [`${first} ${RECOMMENDED_LABEL}`, ...choices.slice(1)];
}

function normalizeQuestions(raw: unknown): { normalized?: NormalizedQuestion[]; error?: string } {
	if (!Array.isArray(raw) || raw.length === 0) return { error: "questions must be a non-empty array. Pass questions=[{question, choices?, multi_select?}]." };
	if (raw.length > MAX_QUESTIONS) return { error: `questions supports at most ${MAX_QUESTIONS} items.` };
	const normalized: NormalizedQuestion[] = [];
	for (let i = 0; i < raw.length; i++) {
		const item = raw[i];
		if (!item || typeof item !== "object") return { error: `questions[${i}] must be an object.` };
		const q = item as Record<string, unknown>;
		const text = String(q.question ?? "").trim();
		if (!text) return { error: `questions[${i}].question must be non-empty text.` };
		let choices: string[] | null = null;
		if (q.choices !== undefined && q.choices !== null) {
			if (!Array.isArray(q.choices) || !q.choices.every((c) => typeof c === "string")) return { error: `questions[${i}].choices must be a list of strings.` };
			const cleaned = (q.choices as string[]).map((c) => c.trim()).filter(Boolean);
			for (const c of cleaned) {
				if (c.length > MAX_CHOICE_CHARS) return { error: `questions[${i}] has a choice longer than ${MAX_CHOICE_CHARS} characters.` };
			}
			if ((q.choices as string[]).length > 0 && cleaned.length === 0) return { error: `questions[${i}].choices are all blank; send real labels or omit choices.` };
			choices = cleaned.slice(0, MAX_CHOICES);
			if (choices.length === 0) choices = null;
		}
		normalized.push({ qid: `q${i}`, question: text, choices, multi_select: Boolean(q.multi_select) && Boolean(choices) });
	}
	return { normalized };
}

function stripRecommended(text: string): string {
	const s = text.trim();
	return s.toLowerCase().endsWith(RECOMMENDED_LABEL.toLowerCase()) ? s.slice(0, -RECOMMENDED_LABEL.length).trim() : s;
}

const clarifyTool = defineTool({
	name: "clarify",
	label: "Clarify",
	exposure: "deferred",
	description:
		"Ask the user one or more questions when you need a decision, missing detail or feedback, instead of guessing. " +
		"Pass every question in `questions` (a single question is a one-entry array); independent questions belong in ONE call. " +
		"Per question: open-ended (omit choices), single-select with choices (put your recommended option FIRST; the result marks it '(Recommended)'), or multi_select=true with choices. " +
		"Options go ONLY in `choices`, never inside the question text. " +
		"In a dialog UI the user answers right away and the result has {responses:[{question, status, user_response}], outcome:'submitted'}. " +
		"On Telegram/headless (outcome:'needs_user_reply') the tool sends an ASK_USER block: copy that question text into your reply to the user, ask nothing else, make no more tool calls and END your turn; the user's next message is the answer. " +
		"Prefer deciding low-stakes questions yourself; do not use this for dangerous-command confirmation.",
	parameters: Type.Object({
		questions: Type.Array(
			Type.Object({
				question: Type.String(),
				choices: Type.Optional(Type.Array(Type.String(), { maxItems: MAX_CHOICES })),
				multi_select: Type.Optional(Type.Boolean()),
			}),
			{ minItems: 1, maxItems: MAX_QUESTIONS },
		),
	}),
	async execute(_id, params, _signal, _onUpdate, ctx) {
		const { normalized, error } = normalizeQuestions(params.questions);
		if (error || !normalized) return { content: [{ type: "text", text: JSON.stringify({ error }, null, 2) }] };

		const responses: Array<Record<string, unknown>> = [];
		let outcome = "submitted";
		const canDialog = Boolean(ctx?.hasUI && ctx?.ui && (ctx.ui as any).select);

		if (!canDialog) {
			for (const q of normalized) {
				const shownChoices = q.choices ? markRecommended(q.choices) : null;
				responses.push({ question: q.question, choices_offered: q.choices, multi_select: q.multi_select, shown_choices: shownChoices, status: "unanswered", user_response: null });
			}
			const lines = normalized.map((q, i) => {
				const choices = q.choices ? "\n" + markRecommended(q.choices).map((c, j) => `${j + 1}. ${c}`).join("\n") : "";
				return `${i + 1}) ${q.question}${choices}`;
			});
			const askText = normalized.length === 1 ? normalized[0].question + (normalized[0].choices ? "\n\n" + markRecommended(normalized[0].choices).map((c, j) => `${j + 1}) ${c}`).join("\n") : "") : lines.join("\n\n");
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify(
							{
								responses,
								outcome: "needs_user_reply",
								instruction:
									"ASK_USER: این متن را عیناً در جوابت به کاربر بپرس (بدون اضافه)، ابزار دیگری صدا نکن و همان‌جا پیامت را تمام کن. جواب بعدی کاربر همان پاسخ است.",
								ask_user: askText,
							},
							null,
							2,
						),
					},
				],
			};
		}

		// Interactive dialog UI (TUI/RPC): ask question by question.
		for (const q of normalized) {
			if (q.choices) {
				const shown = markRecommended(q.choices);
				const picked = await ctx.ui.select(q.question, shown);
				if (picked === undefined) {
					outcome = "cancelled";
					responses.push({ question: q.question, choices_offered: q.choices, status: "skipped", user_response: null });
					continue;
				}
				let value: unknown = stripRecommended(picked);
				if (q.multi_select) {
					const raw = picked
						.split(/[,،]/)
						.map((s) => stripRecommended(s))
						.filter(Boolean);
					value = q.choices.filter((c) => raw.some((r) => c === r || raw.includes(c) || r.includes(c)));
				}
				responses.push({ question: q.question, choices_offered: q.choices, status: "answered", user_response: value });
			} else {
				const typed = await ctx.ui.input(q.question);
				if (typed === undefined || typed.trim() === "") {
					if (typed === undefined) outcome = "cancelled";
					responses.push({ question: q.question, choices_offered: null, status: typed === undefined ? "skipped" : "unanswered", user_response: null });
					continue;
				}
				responses.push({ question: q.question, choices_offered: null, status: "answered", user_response: typed.trim() });
			}
		}
		return { content: [{ type: "text", text: JSON.stringify({ responses, outcome }, null, 2) }] };
	},
});

export default function clarifyExtension(pi: ExtensionAPI) {
	pi.registerTool(clarifyTool);
}

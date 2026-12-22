/**
 * Web search & fetch extension for Pi.
 *
 * Adds two tools:
 *  - web_search:  searches the web (Bing results page, no API key) and returns
 *                 title / URL / snippet entries.
 *  - web_fetch:  fetches a URL and converts it to clean Markdown text via the
 *                 free Jina Reader endpoint (r.jina.ai), with a size cap.
 */

import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const UA =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const MAX_SEARCH_RESULTS = 8;
const MAX_FETCH_CHARS = 40_000;

/** Decode a Bing /ck/a redirect value: "a1" + base64(url) */
function decodeBingUrl(href: string): string {
	const m = href.match(/[?&]u=([^&]+)/);
	if (!m) return href;
	const raw = decodeURIComponent(m[1]);
	if (raw.startsWith("a1")) {
		try {
			const b64 = raw.slice(2) + "=".repeat((4 - (raw.slice(2).length % 4)) % 4);
			const dec = Buffer.from(b64, "base64").toString("utf-8");
			if (dec.startsWith("http")) return dec;
		} catch {
			/* fall through to raw */
		}
	}
	return raw;
}

function stripTags(s: string): string {
	return s.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)));
}

interface SearchResult {
	title: string;
	url: string;
	snippet: string;
}

async function bingSearch(query: string): Promise<SearchResult[]> {
	const url =
		"https://www.bing.com/search?q=" +
		encodeURIComponent(query) +
		"&count=" +
		MAX_SEARCH_RESULTS +
		"&setlang=en-US";
	const res = await fetch(url, { headers: { "user-agent": UA, accept: "text/html" }, signal: AbortSignal.timeout(15000) });
	if (!res.ok) throw new Error(`search engine returned HTTP ${res.status}`);
	const html = await res.text();
	const blocks = html.match(/<li class="b_algo"[\s\S]*?<\/li>/g) ?? [];
	const out: SearchResult[] = [];
	for (const b of blocks) {
		const h = b.match(/<h2[^>]*><a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a><\/h2>/);
		if (!h) continue;
		const title = stripTags(h[2]).replace(/\s+/g, " ").trim();
		const url = decodeBingUrl(h[1].replace(/&amp;/g, "&"));
		const sn = b.match(/<p class="b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/);
		const snippet = sn ? stripTags(sn[1]).replace(/\s+/g, " ").trim() : "";
		if (title && url) out.push({ title, url, snippet });
		if (out.length >= MAX_SEARCH_RESULTS) break;
	}
	return out;
}

const webSearchTool = defineTool({
	name: "web_search",
	label: "Web search",
	description:
		"Search the web for the given query and return a list of results with title, URL and snippet. " +
		"Use this to find sources, current information, or when the user asks about the web. " +
		"Then use web_fetch to read a full page.",
	parameters: Type.Object({
		query: Type.String({ description: "Search query" }),
		max_results: Type.Optional(Type.Integer({ description: `Max results (default ${MAX_SEARCH_RESULTS})` })),
	}),
	async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
		const results = await bingSearch(params.query);
		if (results.length === 0) {
			return {
				content: [{ type: "text", text: "No results found." }],
				details: { results: [] },
			};
		}
		const lines = results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet || "(no snippet)"}`);
		const text = `Search results for "${params.query}":\n\n` + lines.join("\n\n");
		return {
			content: [{ type: "text", text }],
			details: { results },
		};
	},
});

function decodeEntities(s: string): string {
	return s
		.replace(/&nbsp;/g, " ")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&amp;/g, "&")
		.replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)));
}

/** Crude HTML-to-text fallback when the Jina Reader is unavailable/blocked. */
function htmlToText(html: string): string {
	let t = html;
	t = t.replace(/<script[\s\S]*?<\/script>/gi, " ");
	t = t.replace(/<style[\s\S]*?<\/style>/gi, " ");
	t = t.replace(/<head[\s\S]*?<\/head>/gi, " ");
	t = t.replace(/<[^>]+>/g, " ");
	t = decodeEntities(t);
	t = t.replace(/[ \t]+/g, " ");
	t = t.replace(/\n\s*\n/g, "\n");
	t = t.replace(/^\s+|\s+$/g, "");
	return t;
}

async function jinaFetch(target: string): Promise<string | null> {
	try {
		const jina = "https://r.jina.ai/" + target;
		const res = await fetch(jina, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(25000) });
		if (!res.ok) return null;
		return await res.text();
	} catch {
		return null;
	}
}

async function directFetch(target: string): Promise<string | null> {
	try {
		const res = await fetch(target, {
			headers: {
				"user-agent": UA,
				accept: "text/html,application/xhtml+xml",
			},
			signal: AbortSignal.timeout(25000),
			redirect: "follow",
		});
		if (!res.ok) return null;
		const html = await res.text();
		const text = htmlToText(html);
		return text.length > 200 ? text : null;
	} catch {
		return null;
	}
}

const webFetchTool = defineTool({
	name: "web_fetch",
	label: "Web fetch",
	description:
		"Fetch a web page and return its content as clean Markdown/text. " +
		"Use this after web_search to read a full article or page. Results are truncated to ~40k characters.",
	parameters: Type.Object({
		url: Type.String({ description: "Full URL, including https://" }),
	}),
	async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
		const target = params.url.startsWith("http") ? params.url : "https://" + params.url;
		// Prefer the Jina Reader (clean Markdown); fall back to direct fetch + HTML-to-text.
		let text = await jinaFetch(target);
		let via = "jina";
		if (text === null) {
			text = await directFetch(target);
			via = "direct";
		}
		if (text === null) throw new Error(`fetch failed for ${target}`);
		const truncated = text.length > MAX_FETCH_CHARS;
		if (truncated) text = text.slice(0, MAX_FETCH_CHARS) + "\n… [truncated]";
		return {
			content: [{ type: "text", text }],
			details: { url: target, via, truncated },
		};
	},
});

export default function (pi: ExtensionAPI) {
	pi.registerTool(webSearchTool);
	pi.registerTool(webFetchTool);
}

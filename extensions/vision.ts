/**
 * Local vision tool for Pi.
 *
 * Adds one tool:
 *  - vision: asks the local Qwen2.5-VL-3B model about an image file
 *    (screenshots, photos, rendered slides, game frames, UI mockups, diagrams).
 *    Returns the model's answer as text.
 *    The model is loaded on demand for each call and unloaded afterwards to free RAM.
 */

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const VISION_URL = "http://127.0.0.1:9932/v1/chat/completions";
const VISION_MODEL = "qwen2.5-vl-3b";
const VISION_ON = "/data/home/telepi-app/vision-on.sh";
const VISION_OFF = "/data/home/telepi-app/vision-off.sh";

function runScript(script: string, timeout: number): Promise<void> {
	return new Promise((resolve, reject) => {
		execFile(script, [], { timeout }, (error) => {
			if (error) reject(new Error(`${script} failed: ${error.message}`));
			else resolve();
		});
	});
}

function mimeFor(path: string): string {
	const ext = extname(path).toLowerCase();
	if (ext === ".png") return "image/png";
	if (ext === ".webp") return "image/webp";
	if (ext === ".gif") return "image/gif";
	return "image/jpeg";
}

const visionTool = defineTool({
	name: "vision",
	label: "Vision",
	description:
		"Look at an image file with the local vision model (Qwen2.5-VL-3B) and answer a question about it. " +
		"Use this whenever you need to see or check an image: screenshots, photos, game frames, rendered slides, " +
		"UI mockups, diagrams, or when the user asks about an image they sent. " +
		"Supports jpg, png, webp and gif. It can check colors, layout, visual details, and read text inside the image. " +
		"The model is loaded only for this call and freed right after (first call adds a few seconds of load time). " +
		"It runs on CPU and can take 1-2 minutes per call, so ask one clear question at a time. " +
		"For pdf or pptx, render the page or slide to PNG first and then call vision on the PNG.",
	parameters: Type.Object({
		image_path: Type.String({ description: "Path to the image file (jpg, png, webp or gif)" }),
		question: Type.String({ description: "Question about the image, in Persian or English" }),
	}),
	async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
		const imagePath = params.image_path;
		const question = params.question?.trim() || "Describe this image in detail, including any text visible in it.";
		let bytes: Buffer;
		try {
			bytes = await readFile(imagePath);
		} catch (error) {
			throw new Error(`Cannot read image file ${imagePath}: ${error instanceof Error ? error.message : String(error)}`);
		}
		const dataUrl = `data:${mimeFor(imagePath)};base64,${bytes.toString("base64")}`;
		await runScript(VISION_ON, 120000);
		let json: any;
		try {
			const res = await fetch(VISION_URL, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					model: VISION_MODEL,
					max_tokens: 1024,
					messages: [
						{
							role: "user",
							content: [
								{ type: "image_url", image_url: { url: dataUrl } },
								{ type: "text", text: question },
							],
						},
					],
				}),
				signal: AbortSignal.timeout(240000),
			});
			if (!res.ok) {
				const body = await res.text().catch(() => "");
				throw new Error(`Vision model returned HTTP ${res.status}: ${body.slice(0, 300)}`);
			}
			json = await res.json();
		} finally {
			await runScript(VISION_OFF, 30000).catch(() => {});
		}
		const answer = json?.choices?.[0]?.message?.content?.trim();
		if (!answer) throw new Error("Vision model returned no answer");
		return {
			content: [{ type: "text", text: answer }],
			details: { image_path: imagePath, question },
		};
	},
});

export default function (pi: ExtensionAPI) {
	pi.registerTool(visionTool);
}

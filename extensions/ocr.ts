/**
 * Local OCR tools for Pi.
 *
 * Adds two tools:
 *  - ocr_fa: extracts Persian/Farsi (Arabic-script) text from an image file
 *    using Bina-0.4-Microscopy (CPU, ONNX).
 *  - ocr_en: extracts English/Latin text from an image file using Indra OCR
 *    (CPU, ONNX).
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const run = promisify(execFile);

function makeOcrTool(opts: {
	name: string;
	label: string;
	cmd: string;
	description: string;
}) {
	return defineTool({
		name: opts.name,
		label: opts.label,
		description: opts.description,
		parameters: Type.Object({
			image_path: Type.String({ description: "Path to the image file (jpg, png, webp, gif, bmp, tiff or pdf)" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			const imagePath = params.image_path;
			try {
				const { stdout } = await run(opts.cmd, [imagePath], { timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
				const text = (stdout || "").trim();
				if (!text) throw new Error("OCR returned no text");
				return { content: [{ type: "text", text }], details: { image_path: imagePath } };
			} catch (error: any) {
				const stderr = error?.stderr ? String(error.stderr).trim().slice(0, 500) : "";
				throw new Error(`OCR failed for ${imagePath}: ${error instanceof Error ? error.message : String(error)}${stderr ? " | " + stderr : ""}`);
			}
		},
	});
}

const ocrFaTool = makeOcrTool({
	name: "ocr_fa",
	label: "OCR Persian",
	cmd: "/data/home/.local/bin/ocr-fa",
	description:
		"Extract Persian/Farsi (Arabic-script) text from an image file with the local Bina OCR model (highly accurate on Persian print and handwriting). " +
		"Use this for photos of Persian documents, book pages, poems, receipts, screenshots, slides or signs. Supports jpg, png, webp, gif, bmp, tiff and pdf. " +
		"For English/Latin text images use ocr_en instead. For general visual questions about an image (colors, layout, what is in the picture), use the vision tool instead.",
});

const ocrEnTool = makeOcrTool({
	name: "ocr_en",
	label: "OCR English",
	cmd: "/data/home/.local/bin/ocr-en",
	description:
		"Extract English/Latin text from an image file with the local Indra OCR model (accurate and fast, returns markdown-ish reading order). " +
		"Use this for photos of English documents, code, receipts, screenshots, slides or signs. Supports jpg, png, webp, gif, bmp, tiff and pdf. " +
		"For Persian/Farsi text images use ocr_fa instead. For general visual questions about an image (colors, layout, what is in the picture), use the vision tool instead.",
});

export default function (pi: ExtensionAPI) {
	pi.registerTool(ocrFaTool);
	pi.registerTool(ocrEnTool);
}

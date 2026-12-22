/**
 * Local Persian speech-to-text tool for Pi.
 *
 * Adds one tool:
 *  - transcribe: converts a Persian audio file to text using the local Nava model
 *    (Whisper large-v3-turbo fine-tuned on Persian) via whisper.cpp.
 */

import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const SCRIPT = "/data/home/telepi-app/ask-audio.sh";

function runTranscribe(audioPath: string, language: string): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			SCRIPT,
			[audioPath, language],
			{ timeout: 300000, maxBuffer: 8 * 1024 * 1024 },
			(error, stdout, stderr) => {
				if (error) {
					const msg = (stderr || error.message || "").trim().slice(0, 500);
					reject(new Error(`Transcription failed: ${msg || error.message}`));
					return;
				}
				resolve(stdout.trim());
			},
		);
	});
}

const transcribeTool = defineTool({
	name: "transcribe",
	label: "Transcribe",
	description:
		"Convert a Persian speech audio file to text with the local Nava model (Whisper large-v3-turbo fine-tuned for Persian). " +
		"Use this whenever the user sends a voice message or an audio file, or asks to transcribe speech/voice notes. " +
		"Supports common audio formats (ogg/opus, mp3, wav, m4a, webm and others) via ffmpeg. " +
		"Only Persian speech is supported; language is fixed to Persian by default. " +
		"Runs on CPU on demand (the model is loaded only for this call and then freed); a short voice note takes roughly tens of seconds. " +
		"Returns the plain transcript text.",
	parameters: Type.Object({
		audio_path: Type.String({ description: "Path to the audio file (ogg, mp3, wav, m4a, webm, ...)" }),
		language: Type.Optional(Type.String({ description: "Language code, default fa (Persian)" })),
	}),
	async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
		const audioPath = params.audio_path;
		const language = params.language?.trim() || "fa";
		try {
			await access(audioPath);
		} catch (error) {
			throw new Error(`Cannot read audio file ${audioPath}: ${error instanceof Error ? error.message : String(error)}`);
		}
		const text = await runTranscribe(audioPath, language);
		if (!text) throw new Error("Transcription was empty (no speech detected)");
		return {
			content: [{ type: "text", text }],
			details: { audio_path: audioPath, language },
		};
	},
});

export default function (pi: ExtensionAPI) {
	pi.registerTool(transcribeTool);
}

/**
 * Proactive context pruning (pattern borrowed from Hermes agent compression):
 * before each LLM call, trims the middle of old, very large tool results without
 * calling the model. Keeps the newest messages intact and keeps head+tail of old outputs.
 */
const TRIGGER_TOKENS = 48000;
const PROTECT_LAST_N = 20;
const MIN_RESULT_CHARS = 8000;
const HEAD_CHARS = 1500;
const TAIL_CHARS = 600;

function estTokens(messages) {
  let chars = 0;
  for (const m of messages) {
    const c = m && m.content;
    if (typeof c === "string") chars += c.length;
    else if (Array.isArray(c)) {
      for (const p of c) {
        if (p && typeof p.text === "string") chars += p.text.length;
        else if (p && p.type === "toolCall") chars += JSON.stringify(p.arguments || {}).length;
      }
    }
  }
  return Math.ceil(chars / 4);
}

export default function (pi) {
  pi.on("context", (event) => {
    const messages = event.messages;
    if (!Array.isArray(messages) || messages.length === 0) return;
    if (estTokens(messages) <= TRIGGER_TOKENS) return;
    const cutoff = Math.max(0, messages.length - PROTECT_LAST_N);
    let changed = false;
    const out = messages.map((m, i) => {
      if (i >= cutoff || !m || m.role !== "toolResult" || !Array.isArray(m.content)) return m;
      let touched = false;
      const content = m.content.map((p) => {
        if (!p || p.type !== "text" || typeof p.text !== "string" || p.text.length <= MIN_RESULT_CHARS) return p;
        const t = p.text;
        const omitted = t.length - HEAD_CHARS - TAIL_CHARS;
        touched = true;
        return {
          ...p,
          text: t.slice(0, HEAD_CHARS) + `\n\n[... ${omitted} chars of old tool output pruned to save context ...]\n\n` + t.slice(-TAIL_CHARS),
        };
      });
      if (!touched) return m;
      changed = true;
      return { ...m, content };
    });
    if (!changed) return;
    return { messages: out };
  });
}

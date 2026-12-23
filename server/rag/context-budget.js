import { estimateTokenCountFromCharacters } from "./llmops-usage.js";
import { screenUntrustedText } from "./prompt-injection-screen.js";

// These limits control optional data only. Never truncate the current
// question to make memory fit. One Chinese turn of the largest size memory.js
// stores is about 1,620 tokens; the rest is for the question and file names.
const REWRITE_DATA = { chars: 3_200, tokens: 2_400 };
const MAX_MEMORY = { chars: 1_200, tokens: 400 };

// Same ASCII/non-ASCII convention as the embedding batcher. No embedding
// request overhead here. Actual provider usage is metered independently.
const estimateContextTokens = (text) => {
  let ascii = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) ascii++;
  }
  return estimateTokenCountFromCharacters(ascii) + (text.length - ascii);
};

const reserve = (remaining, text) => {
  if (!remaining || text.length > remaining.chars) return null;
  const tokens = remaining.tokens - estimateContextTokens(text);
  return tokens < 0 ? null : { chars: remaining.chars - text.length, tokens };
};

const fitMemory = (block, remaining) => {
  const text = String(block ?? "").trim();
  if (!text || !remaining) return "";
  const budget = {
    chars: Math.min(MAX_MEMORY.chars, remaining.chars),
    tokens: Math.min(MAX_MEMORY.tokens, remaining.tokens),
  };

  // long-memory.js emits a provenance header and a bullet per item. Treat
  // unstructured text as one indivisible item. Keep the original ranking.
  const [header, ...items] = text.split("\n- ");
  let available = reserve(budget, header);
  if (!available) return "";
  if (!items.length) return header;
  let kept = header;
  for (const item of new Set(items)) {
    const bullet = "\n- " + item;
    const next = reserve(available, bullet);
    if (!item.trim() || !next) continue;
    kept += bullet;
    available = next;
  }
  return kept === header ? "" : kept;
};

// The length of the evidence does not matter: dropping at most 400 tokens
// cannot make an oversized prompt fit, and nothing would tell the user.
export const fitAnswerPreferences = (preferenceBlock) =>
  fitMemory(preferenceBlock, MAX_MEMORY) || "Long-term memory: none.";

// Read backwards so a repeated question keeps its latest answer. A turn is
// indivisible. Do not skip an intervening task or oversized turn and silently
// resolve a pronoun against an older subject.
export const packRewriteContext = ({ messages, question, documents, longTermMemory }) => {
  const turns = [];
  const seen = new Set();
  let remaining = [question, documents].reduce(reserve, REWRITE_DATA);
  for (let i = messages.length - 1; i > 0; i -= 2) {
    const user = messages[i - 1];
    const assistant = messages[i];
    if (user.role !== "user" || assistant.role !== "assistant") break;
    const key = JSON.stringify([user.text, user.resolvedQuery, assistant.routeMode]);
    if (seen.has(key)) continue;
    seen.add(key);
    const resolved = user.resolvedQuery
      ? "\nResolved retrieval question: " + user.resolvedQuery
      : "";
    const mode = assistant.routeMode ? " [mode: " + assistant.routeMode + "]" : "";
    // An answer can quote a file name or a passage of an uploaded document.
    const answer = screenUntrustedText(assistant.text).text;
    const turn = `User: ${user.text}${resolved}\n\nAssistant${mode}: ${answer}`;
    const next = reserve(remaining, turns.length ? turn + "\n\n" : turn);
    if (!next) break;
    remaining = next;
    turns.unshift(turn);
  }
  return {
    recentConversation: turns.join("\n\n"),
    longTermMemory: fitMemory(longTermMemory, remaining) || "No long-term memory",
  };
};

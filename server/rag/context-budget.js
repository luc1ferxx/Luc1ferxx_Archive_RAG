import { estimateTokenCountFromCharacters } from "./llmops-usage.js";

// These limits control optional data only. Never truncate the current
// question, citation labels, evidence, or diagnostics to make memory fit.
const ANSWER_DATA = { chars: 24_000, tokens: 8_000 };
const REWRITE_DATA = { chars: 3_200, tokens: 1_200 };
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

export const fitAnswerPreferences = ({
  preferenceBlock,
  questionBlock = "",
  context = "",
  diagnostics = "",
}) => {
  const remaining = [questionBlock, context, diagnostics].reduce(reserve, ANSWER_DATA);
  return fitMemory(preferenceBlock, remaining) || "Long-term memory: none.";
};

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
    const turn = `User: ${user.text}${resolved}\n\nAssistant${mode}: ${assistant.text}`;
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

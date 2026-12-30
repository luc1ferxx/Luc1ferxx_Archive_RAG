// No Chinese entries: tokenize() yields one token per Han character, so a
// two-character word here never matched. The stored index uses these tokens too.
const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "how",
  "in",
  "into",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "their",
  "this",
  "these",
  "those",
  "to",
  "was",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "with",
  "vs",
  "versus",
  "can",
  "could",
  "should",
  "would",
  "will",
  "have",
  "has",
  "had",
  "do",
  "does",
  "did",
  "i",
  "you",
  "we",
  "they",
  "he",
  "she",
  "them",
  "our",
  "your",
  "his",
  "her",
  "its",
  "theirs",
  "ours",
  "yours",
  "about",
  "against",
  "between",
  "policy",
  "policies",
  "document",
  "documents",
  "file",
  "files",
  "than",
  "then",
  "there",
  "here",
  "also",
  "just",
  "compare",
  "comparison",
  "different",
  "difference",
  "same",
  "similar",
  "conflict",
  "contrast",
  "contradict",
  "not",
  "no",
  "yes",
]);

const CODE_LIKE_PATTERN = /\b[a-z0-9]{2,}(?:-[a-z0-9]{1,})+\b/gi;
const QUOTED_PHRASE_PATTERN = /"([^"\n]{2,})"|“([^”\n]{2,})”/g;

const isCjkToken = (value) => /[\u4e00-\u9fff]/.test(value);

// PDFs made by Chrome store 方 as the radical ⽅ (U+2F45) and 长 as ⻓ (U+2ED3): they look the same, and no search and no
// comparison found them. NFKC knows the first block; the pairs are what ten common fonts give for the second.
const HAN_BY_RADICAL = new Map(
  Array.from("⺠民⺩王⺫目⺴网⺽臼⻁虎⻄西⻅见⻆角⻉贝⻋车⻑長⻓长⻔门⻘青⻙韦⻚页⻛风⻜飞⻝食⻢马⻣骨⻤鬼⻥鱼⻦鸟⻧卤⻨麦⻩黄⻪黾⻫斉⻬齐⻭歯⻮齿⻯竜⻰龙⻱龜⻲亀⼾户⾭青".matchAll(/(.)(.)/gu), ([, radical, han]) => [radical, han])
);

export const replaceHanRadicals = (value = "") =>
  value.replace(/[\u2e80-\u2fdf]/g, (radical) => HAN_BY_RADICAL.get(radical) ?? radical.normalize("NFKC"));

export const normalizeWhitespace = (value = "") =>
  replaceHanRadicals(value)
    .replace(/\u0000/g, "")
    .replace(/\r/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();

// Words are letters, marks and digits of every script, so Cyrillic, Greek,
// Arabic, Korean, kana and accented Latin ("Kündigungsfrist") are words too:
// with an ASCII-only alphabet a question or claim in those scripts had no
// terms, and the QA gate and the claim check passed it unread. Han characters
// stay one token each, as before; ASCII and U+4E00-U+9FFF text tokenizes as it
// always did.
export const normalizeToken = (value = "") =>
  value
    .toLowerCase()
    .replace(/^[^\p{L}\p{M}\p{N}]+/u, "")
    .replace(/[^\p{L}\p{M}\p{N}]+$/u, "");

export const normalizeSearchText = (value = "") =>
  normalizeWhitespace(value)
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();

/** A request without its file names: an English one may name Chinese files. */
export const removeFileNames = (value = "") => value.replace(/(?<!\S)\S+\.(?:pdf|docx|pptx|xlsx)\b/gi, "");

export const tokenize = (value = "") =>
  (replaceHanRadicals(value).match(/\p{Script=Han}|(?:(?!\p{Script=Han})[\p{L}\p{M}\p{N}])+/gu) ?? [])
    .map((token) => normalizeToken(token))
    .filter(Boolean);

const isMeaningfulToken = (token) =>
  Boolean(token) && (token.length > 1 || isCjkToken(token)) && !STOP_WORDS.has(token);

export const extractMeaningfulTokens = (value = "") =>
  tokenize(value).filter((token) => isMeaningfulToken(token));

export const buildTermSet = (value = "") =>
  new Set(extractMeaningfulTokens(value));

export const buildTermFrequencyMap = (value = "") => {
  const frequencies = new Map();

  for (const token of extractMeaningfulTokens(value)) {
    frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
  }

  return frequencies;
};

// The words to match two short texts by. tokenize() gives one token per Han
// character, so two unrelated Chinese questions share two as soon as both say
// 这份. Overlapping pairs of characters stand for words here.
export const extractMatchTerms = (value = "") =>
  (value.match(/\p{Script=Han}+|\P{Script=Han}+/gu) ?? []).flatMap((run) => {
    const pairs = [...run.matchAll(/(?=(\p{Script=Han}{2}))/gu)].map(([, pair]) => pair);
    return pairs.length > 0 ? pairs : extractMeaningfulTokens(run);
  });

export const extractTerms = (value = "", { limit = 10 } = {}) => {
  const frequencies = new Map();

  for (const token of tokenize(value)) {
    if (!isMeaningfulToken(token)) {
      continue;
    }

    frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
  }

  return [...frequencies.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, limit)
    .map(([term, count]) => ({
      value: term,
      count,
    }));
};

const addAnchorGroup = (anchorGroups, seenKeys, rawValue, type) => {
  const label = String(rawValue ?? "").trim();
  const normalizedValue = normalizeSearchText(label);
  const terms = [...new Set(extractMeaningfulTokens(label))];

  if (!label || !normalizedValue || terms.length === 0) {
    return;
  }

  const dedupeKey = `${type}:${normalizedValue}`;

  if (seenKeys.has(dedupeKey)) {
    return;
  }

  seenKeys.add(dedupeKey);
  anchorGroups.push({
    type,
    label,
    normalizedValue,
    terms,
  });
};

export const extractAnchorGroups = (value = "") => {
  const anchorGroups = [];
  const seenKeys = new Set();

  for (const match of value.matchAll(CODE_LIKE_PATTERN)) {
    addAnchorGroup(anchorGroups, seenKeys, match[0], "code");
  }

  for (const match of value.matchAll(QUOTED_PHRASE_PATTERN)) {
    addAnchorGroup(
      anchorGroups,
      seenKeys,
      match[1] ?? match[2] ?? "",
      "quoted_phrase"
    );
  }

  return anchorGroups;
};

export const splitParagraphs = (value = "") =>
  normalizeWhitespace(value)
    .split(/\n+/)
    .map((paragraph) => normalizeWhitespace(paragraph))
    .filter(Boolean);

// The naive sentence boundary the evidence renderers and the QASPER short-answer
// score share: sentence-final punctuation followed by whitespace, or a line
// break. (sentence-splitter.js keeps abbreviations together; this one does not,
// and the recorded short-answer figures were computed with it.) The comparison
// fallback in answer-writer.js also cuts at 。！？ without a space.
export const NAIVE_SENTENCE_BOUNDARY = /(?<=[.!?。！？])\s+|\n+/;

// Dash variants (the Unicode dashes U+2010-2015, the minus sign, the two- and
// three-em dashes, the small and full-width hyphens) folded to a hyphen, and
// soft hyphens dropped.
export const foldDashVariants = (value = "") =>
  String(value ?? "")
    .replace(/­/g, "")
    .replace(/[‐-―−⸺⸻﹣－]/g, "-");

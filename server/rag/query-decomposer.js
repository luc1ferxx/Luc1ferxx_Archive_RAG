import {
  getMaxQueryRequirements,
  isQueryDecompositionEnabled,
} from "./config.js";
import { removeComparisonScope } from "./comparison-coverage.js";
import {
  extractMeaningfulTokens,
  normalizeSearchText,
  normalizeWhitespace,
} from "./text-utils.js";

const SPLIT_PATTERN =
  /\s+(?:and|also|plus|as well as)\s+|[;；]|以及|并且|同时|、/i;
const TOPIC_PATTERN =
  /\b(?:the\s+)?([a-z0-9][a-z0-9\s-]{1,70}?\b(?:policy|procedure|manual|handbook|guide|rule|rules|requirement|requirements|window|amount|ceiling|limit|limits))\b/i;
const PRONOUN_REFERENCE_PATTERN = /\b(it|this|that|they|them)\b/i;
const LEADING_TOPIC_FILLER_PATTERN =
  /^(?:(?:when|what|which|where|how|why|who|does|do|is|are|was|were|the|a|an)\s+)+/i;

const WORD_SIGN = String.raw`(?:(?!\p{Script=Han})[\p{L}\p{N}-])`;
const COMPARED_DOCUMENT = "(?:papers?|contracts?|agreements?|documents?|polic(?:y|ies)|handbooks?|manuals?)";
const BETWEEN_NAMES = String.raw`(?:\s*(?:[,，、&/和与跟及比]|对比|相比)\s*|\s+(?:and|or|vs\.?|versus|with|to|against|(?:is\s+|are\s+)?(?:differs?|different)\s+from|compared\s+(?:to|with))\s+)(?:(?:and|the)\s+)*`;

const isNameWord = (word) => /\p{L}/u.test(word) && extractMeaningfulTokens(word).length > 0;

/**
 * The names of documents that the question can have, as patterns: up to four words that a file name begins with, "acme"
 * or "acme confidentiality" of Acme-Confidentiality-Agreement.pdf. Without what all of them begin with ("contract" of
 * contract-acme.pdf and contract-globex.pdf) and leading numbers (2210.03629-react.pdf). A word further on is no name:
 * "confidentiality" is what is asked of both contracts.
 */
const readDocumentNames = (fileNames, question) => {
  const names = fileNames.map((fileName) => normalizeSearchText(String(fileName ?? "").replace(/\.\w+$/u, "")).split(" "));
  const trim = () =>
    names.forEach((words) => {
      while (words.length > 0 && !isNameWord(words[0])) words.shift();
    });

  for (trim(); names[0]?.length > 0 && names.every(([first]) => first === names[0][0]); trim()) {
    names.forEach((words) => words.shift());
  }

  const asked = normalizeSearchText(question);

  // Thousands of files can begin alike: one pattern for all that the question has the same words of.
  return [...new Set(names.map((words) => {
    let length = 0;

    while (length < Math.min(4, words.length) && asked.includes(words.slice(0, length + 1).join(" "))) length += 1;
    return words.slice(0, length).reduceRight((rest, word) => (rest ? `${word}(?:[\\s_-]+${rest})?` : word), "");
  }))].filter(Boolean);
};

// All that is asked of them is how they differ.
const ONLY_COMPARES_PATTERN =
  /\b(?:between|compar\w*|contrast\w*|differ\w*|similar\w*|main|key|major|overall|detail\w*|brief\w*|table|side|summar\w*|explain|list|give|help|want|me)\b|请|详细|总结|主要|核心|关键|异同点?|差异|区别|不同点?|是什么|有哪些|的/giu;
// Beside a row of names nobody speaks of the documents once more: "GDPR and CCPA duties in both policies" asks each of
// them for two things, also when one is GDPR-policy.pdf. Not "queries and documents", which is what papers are about.
const ASKS_BOTH_DOCUMENTS_PATTERN =
  /\b(?<!cit(?:e|ing) )(?:(?:both|two|these)(?: \w+)? documents|(?:both|two|these|the)(?: \w+)? (?:papers|contracts|agreements|policies|handbooks|manuals))\b|[两这那几](?:份|篇|个(?:文档|文件|合同|论文))/iu;

/**
 * What a comparison is about, without the names of the compared: "Compare ReAct and Toolformer in how they use tools"
 * asks each paper how it uses tools. Null when nothing else is asked, or when no names are found: a row of them, not
 * more than there are documents, one of which a file name begins with. The others can be known by their letters (DPR,
 * ColBERT, GPT-4).
 *
 * shortcut: other names ("Acme and Globex" in contract-1.pdf and contract-2.pdf) stay in the question and are searched
 * as items; take them from the text of the documents when that matters.
 */
export const readComparedTopic = (query, fileNames = []) => {
  const question = normalizeWhitespace(query);
  const documentNames = readDocumentNames(fileNames, question);

  if (documentNames.length === 0) {
    return null;
  }

  // \uE000 and \uE001 stand around a name that is found in any case.
  const marked = question.replace(
    new RegExp(`(?<!${WORD_SIGN})(?:${documentNames.join("|")})(?!${WORD_SIGN})`, "giu"),
    "\uE000$&\uE001"
  );
  const lettered = `(?<!${WORD_SIGN})(?=${WORD_SIGN}*\\p{Lu}${WORD_SIGN}*[\\p{Lu}\\p{N}])${WORD_SIGN}+`;
  const name = `(?:\uE000[^\uE001]*\uE001(?:['’]s)?|${lettered})(?:\\s+${COMPARED_DOCUMENT}\\b)?`;
  let hasRow = false;
  const topic = normalizeWhitespace(
    marked
      .replace(new RegExp(`${name}(?:${BETWEEN_NAMES}${name}){1,${fileNames.length - 1}}(?:\\s*这?两[份篇个](?:论文|合同|协议|文档|文件)?)?`, "gu"), (row) => {
        const isRow = row.includes("\uE000");

        hasRow ||= isRow;
        return isRow ? " " : row;
      })
      .replace(/[\uE000\uE001]/gu, "")
      .replace(/^\s*(?:(?:please\s+)?(?:compare|contrast)\b|请?(?:对比|比较))[\s.:,，：。]*/iu, "")
  );

  return hasRow &&
    !ASKS_BOTH_DOCUMENTS_PATTERN.test(topic) &&
    extractMeaningfulTokens(removeComparisonScope(topic).replace(ONLY_COMPARES_PATTERN, " ")).length > 0
    ? topic
    : null;
};

// Every answer cites, so a sentence that asks for nothing else ("Cite both papers.", "请注明出处。") is no part of what is
// searched: it finds the pages on how to cite, and its words are missing from the page that answers. No word is listed
// twice: "page" as itself and as "pages?" is read in 2^n ways when it is written n times.
const CITE_ONLY_PATTERN =
  /^(?:(?:please|always|and|then|also)\s+)*cite\b(?:\s+(?:all|and|any|both|each|every|exact|for|from|in|of|or|relevant|the|two|with|your|answers?|claims?|clauses?|contracts?|documents?|files?|numbers?|pages?|papers?|sections?|sources?|statements?))+[.!]?$|^(?=.*(?:引用|注明|标注|标明|来源|出处|页码))(?:并|同时|回答时|回答)?请?(?:引用|注明|标注|标明|附上|给出)(?:两篇|两份|所有|全部|每篇|每份|相关|原文|论文|文档|文件|合同|的|和|来源|出处|引用|页码)+[。！]?$/iu;

export const dropCiteRequest = (question) => {
  const sentences = normalizeWhitespace(question).split(/(?<=(?<!\bet al)[.!?])\s+|(?<=[。！？])/u);
  const asked = sentences.filter((sentence) => !CITE_ONLY_PATTERN.test(sentence.trim()));

  return asked.length > 0 && asked.length < sentences.length ? asked.join(" ") : question;
};

const toSentence = (value = "") =>
  normalizeWhitespace(value).replace(/[?？.。!！]+$/g, "").trim();

const buildPrimaryRequirement = (query) => ({
  id: "primary",
  label: "Overall question",
  query: normalizeWhitespace(query),
  primary: true,
});

const extractSharedTopic = (query) => {
  const match = normalizeWhitespace(query).match(TOPIC_PATTERN);
  const label = (match?.[1] ?? "")
    .replace(LEADING_TOPIC_FILLER_PATTERN, "")
    .trim();

  if (!label) {
    return null;
  }

  return {
    label,
    terms: new Set(extractMeaningfulTokens(label)),
  };
};

const fragmentHasTopic = (fragment, topic) => {
  if (!topic?.terms?.size) {
    return true;
  }

  const fragmentTerms = new Set(extractMeaningfulTokens(fragment));

  for (const term of topic.terms) {
    if (fragmentTerms.has(term)) {
      return true;
    }
  }

  return false;
};

const addTopicToFragment = (fragment, topic) => {
  if (!topic || fragmentHasTopic(fragment, topic)) {
    return fragment;
  }

  if (PRONOUN_REFERENCE_PATTERN.test(fragment)) {
    return fragment.replace(PRONOUN_REFERENCE_PATTERN, `the ${topic.label}`);
  }

  return `${fragment} for the ${topic.label}`;
};

const splitQueryIntoFragments = (query) =>
  normalizeWhitespace(query)
    .split(SPLIT_PATTERN)
    .map(toSentence)
    .filter((fragment) => extractMeaningfulTokens(fragment).length > 0);

const dedupeRequirements = (requirements) => {
  const seenQueries = new Set();
  const deduped = [];

  for (const requirement of requirements) {
    const key = normalizeSearchText(requirement.query);

    if (!key || seenQueries.has(key)) {
      continue;
    }

    seenQueries.add(key);
    deduped.push(requirement);
  }

  return deduped;
};

export const buildEvidenceRequirements = ({ fileNames, query, mode = "qa" } = {}) => {
  const primary = buildPrimaryRequirement(query);

  if (!isQueryDecompositionEnabled()) {
    return [primary];
  }

  const fragments = splitQueryIntoFragments((mode === "compare" && readComparedTopic(query, fileNames)) || query);

  if (fragments.length < 2) {
    return [primary];
  }

  const topic = extractSharedTopic(query);
  const maxRequirements = getMaxQueryRequirements();
  const requirements = fragments
    .map((fragment, index) => ({
      id: `requirement-${index + 1}`,
      label: addTopicToFragment(fragment, topic),
      query: addTopicToFragment(fragment, topic),
      // The user's own words for comparison coverage: the appended topic can be
      // garbled ("the notice period for the Compare the limit").
      item: fragment,
      primary: false,
      mode,
    }))
    .slice(0, maxRequirements);

  return dedupeRequirements(requirements).length > 1
    ? dedupeRequirements(requirements)
    : [primary];
};

export const buildRetrievalQueries = ({ query, requirements }) => {
  const primary = buildPrimaryRequirement(query);
  const allRequirements = [primary, ...(requirements ?? [])];

  return dedupeRequirements(allRequirements).map((requirement) => ({
    id: requirement.id,
    label: requirement.label,
    query: requirement.query,
    primary: Boolean(requirement.primary),
  }));
};

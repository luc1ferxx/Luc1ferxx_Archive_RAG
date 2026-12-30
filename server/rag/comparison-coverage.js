import { getMaxComparisonSources, getMinQueryTermCoverage } from "./config.js";
import { getResultKey } from "./citations.js";
import { buildTermSet } from "./text-utils.js";

export const getComparisonSourceBudget = (docIds = []) => {
  const limit = getMaxComparisonSources();
  const required = new Set(docIds).size;
  const exceeded = required > limit;
  let reason = null;
  if (exceeded) {
    reason = limit < 2
      ? "Comparing documents requires a source limit of at least 2. Please raise the comparison source limit."
      : `Comparing ${required} documents requires at least one source per document. The source limit is ${limit}. Please select at most ${limit} documents or compare them in smaller groups.`;
  }

  return { limit, required, exceeded, reason };
};

// shortcut: the question's scaffolding is three fixed patterns ("in these two
// contracts", "两份合同的", "…有什么不同"). Other wording ("Help me compare …",
// "我想知道…", "in the lease agreements", "…哪个更高") and a party name ("Globex",
// 甲公司和乙公司的…) still count as item terms and read as missing. Take the
// items from the planner when that costs too many searches.
const SCOPE_EN =
  /(?:^|\s)(?:in|of|for|under|between|across|among)\s+(?:(?:the|these|those|both|each|all|two|three|four|\d+|selected|uploaded|vendor|supplier)\s+)*(?:contracts?|agreements?|documents?|files?|polic(?:y|ies)|versions?|papers?|reports?|handbooks?|manuals?)\b/gi;
// A count (两份) or 这些/那些, then the noun. Without 的 only the count goes,
// and only before a listed noun: 两份合同期限 keeps 合同期限. With 的 any
// short noun is the scope (两篇论文的, 两份年报的).
const SCOPE_ZH =
  /^(?:请问?|帮我)*(?:对比|比较)?(?:一下)?(?:(?:(?:这|那)?(?:两|三|几|\d+)(?:份|个|篇|版)|(?:这|那)些)(?:(?:合同|协议|文档|文件|政策|版本)(?:里|中|之间)?的|(?=合同|协议|文档|文件|政策|版本)|[^的\p{P}]{1,8}?的))?/u;
// English question and comparison words are stop words; Chinese has no
// stop-word list. 出入 and 变化 need 有 or 的 in front: 价格变化 is an item.
const TAIL_ZH =
  /(?:方面|上)?(?:分别|是否)?(?:(?:(?:有(?:什么|哪些|何|无|没有)?|的)(?:出入|变化)|(?:有(?:什么|哪些|何|无|没有)?|的)?(?:不同|不一样|区别|差异|差别|异同|共同点|对比|比较))(?:是什么)?|有(?:什么|哪些)|一致|相同|相似|一样|(?:是|为)(?:多少|什么))[吗呢]?[？?。！!\s]*$/u;
export const removeComparisonScope = (item) => item.replace(SCOPE_ZH, "").replace(SCOPE_EN, "").replace(TAIL_ZH, "");
const HAN_RUN = /\p{Script=Han}+/gu;

// The share of the item's terms the text contains. Han has no word boundaries
// and the tokenizer keeps one character per token, so 违反 + 约定 would cover
// 违约金: Han counts by adjacent character pairs, other scripts by word.
const itemCoverage = (item, text) => {
  const pairs = new Set((item.match(HAN_RUN) ?? []).flatMap((run) => {
    const chars = [...run];
    return chars.length < 2 ? chars : chars.slice(1).map((char, index) => chars[index] + char);
  }));
  const words = [...buildTermSet(item.replace(HAN_RUN, " "))];
  if (pairs.size + words.length === 0) return null;
  // A wrapped PDF line puts a line break or a space inside a Han word.
  const joined = text.replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, "");
  const textWords = buildTermSet(text);
  const found = [...pairs].filter((pair) => joined.includes(pair)).length +
    words.filter((word) => textWords.has(word)).length;
  return found / (pairs.size + words.length);
};

// Only a retrieval signal. A term match does not establish claim support.
// A filename shared by every chunk cannot satisfy a comparison item.
export const matchesComparisonItem = (result, requirement) => {
  const { pageContent, metadata } = result.document;
  const coverage = itemCoverage(
    // The splitter's own fragment: its retrieval query may carry an appended topic.
    removeComparisonScope(requirement.item ?? requirement.query),
    [metadata?.sectionHeading, pageContent].filter(Boolean).join("\n")
  );
  return coverage !== null && coverage >= getMinQueryTermCoverage();
};

export const buildComparisonCoverage = ({ requirements, resultsByDocument, rankedResults }) => {
  if (requirements.length < 2) return [];

  const selected = rankedResults && new Set(rankedResults.map(getResultKey));
  return requirements.map((requirement) => {
    const coveredDocIds = [];
    const missingDocIds = [];
    const omittedDocIds = [];
    for (const [docId, results] of resultsByDocument) {
      const matches = results.filter((result) => matchesComparisonItem(result, requirement));
      if (!matches.length) {
        missingDocIds.push(docId);
      } else if (selected && !matches.some((result) => selected.has(getResultKey(result)))) {
        omittedDocIds.push(docId);
      } else {
        coveredDocIds.push(docId);
      }
    }
    return { requirementId: requirement.id, basis: "query_terms", coveredDocIds, missingDocIds, omittedDocIds };
  });
};

// Within a document, cover as many comparison items as possible per slot.
// Keep the original search order on ties. The writer reserves the first
// slot for every document before assigning any extra slots.
export const prioritizeComparisonItems = (entry, requirements) => {
  if (requirements.length < 2) return entry;

  const remaining = new Set(requirements);
  const candidates = entry.results.map((result) => ({
    result,
    matches: requirements.filter((item) => matchesComparisonItem(result, item)),
  }));
  const priority = [];
  while (remaining.size > 0) {
    let best = null;
    let gain = 0;
    for (const candidate of candidates) {
      const count = candidate.matches.filter((item) => remaining.has(item)).length;
      if (count > gain) {
        best = candidate;
        gain = count;
      }
    }
    if (!best) break;
    priority.push(best.result);
    for (const item of best.matches) remaining.delete(item);
  }
  return {
    ...entry,
    results: [...priority, ...entry.results.filter((result) => !priority.includes(result))],
    priorityCount: priority.length,
  };
};

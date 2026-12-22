import { getMaxComparisonSources, getMinQueryTermCoverage } from "./config.js";
import { computeQueryTermCoverage } from "./confidence.js";
import { getResultKey } from "./citations.js";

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

// Only a retrieval signal. A term match does not establish claim support.
// A filename shared by every chunk cannot satisfy a comparison item.
export const matchesComparisonItem = (result, requirement) => {
  const { pageContent, metadata } = result.document;
  const coverage = computeQueryTermCoverage({
    queryText: requirement.query.replace(/^(?:请)?(?:对比|比较)/u, ""),
    resultText: [metadata?.sectionHeading, pageContent].filter(Boolean).join("\n"),
  });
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

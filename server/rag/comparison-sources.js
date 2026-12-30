import { prepareComparisonSourceBundle } from "./answer-writer.js";
import { getResultKey } from "./citations.js";
import { analyzeAlignedEvidence, buildComparisonAnalysisFromContexts } from "./comparison-analysis-summary.js";
import { getMaxComparisonSources } from "./config.js";

// The sources of a comparison and what they say. Whether the documents are the
// same, or versions of one text, is read from every retrieved excerpt, not
// only from those that become a source: versions differ in a few places, and any
// excerpt can hold one. They get as many sources as the limit allows, the same
// number for each document: an excerpt of one of them alone shows nothing.
export const selectComparisonSources = ({ documents, query, requirements, retrievalAlignment }) => {
  const { analysis: retrieved, summary } = analyzeAlignedEvidence({ alignment: retrievalAlignment, query });
  const { areVersionsOfOneText, shouldShortCircuitNoMaterialDifference: isSame } = retrieved;
  const share = Math.floor(getMaxComparisonSources() / documents.length);
  const select = (resultsPerDocument) => {
    const bundle = prepareComparisonSourceBundle({
      alignment: retrievalAlignment,
      inSearchOrder: !areVersionsOfOneText,
      requirements,
      resultsPerDocument,
    });

    return {
      bundle,
      ...buildComparisonAnalysisFromContexts({ query, documents, retrievedContexts: bundle.retrievedContexts }),
    };
  };
  const isLikeRetrieved = ({ analysis }) => analysis.shouldShortCircuitNoMaterialDifference === isSame;
  let selected = select(areVersionsOfOneText && !isSame ? share : null);

  if (!isLikeRetrieved(selected)) {
    selected = select(share);
  }

  // The limit left out the excerpts that show it.
  if (!isLikeRetrieved(selected)) {
    selected.analysis.shouldShortCircuitNoMaterialDifference = isSame;
    selected.analysis.differenceOutsideSources = !isSame;
    selected.summary = { ...summary, differenceOutsideSources: !isSame };
  }

  const sources = new Set(selected.bundle.rankedResults.map(getResultKey));

  selected.analysis.areVersionsOfOneText = areVersionsOfOneText;
  selected.analysis.hasMoreExcerpts = retrievalAlignment.perDocument.some(({ results }) =>
    results.some((result) => !sources.has(getResultKey(result)))
  );

  return selected;
};

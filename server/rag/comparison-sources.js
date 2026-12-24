import { prepareComparisonSourceBundle } from "./answer-writer.js";
import { buildComparisonAnalysisFromContexts } from "./comparison-analysis-summary.js";
import { analyzeComparison, areVersionsOfOneText } from "./comparison-engine.js";

// The sources of a comparison and what they say. Whether the documents are the
// same is read from every retrieved excerpt, not only from those that become a
// source: versions of one text differ in a few places, and any excerpt can
// hold one. They get as many sources as the limit allows, and so does a
// comparison whose usual two excerpts of each document say something else than
// all of them.
export const selectComparisonSources = ({ documents, query, requirements, retrievalAlignment }) => {
  const retrieved = analyzeComparison({ alignment: retrievalAlignment });
  const isSame = retrieved.shouldShortCircuitNoMaterialDifference;
  const select = (everyExcerpt) => {
    const bundle = prepareComparisonSourceBundle({ alignment: retrievalAlignment, requirements, everyExcerpt });

    return {
      bundle,
      ...buildComparisonAnalysisFromContexts({ query, documents, retrievedContexts: bundle.retrievedContexts }),
    };
  };
  let selected = select(!isSame && areVersionsOfOneText(retrieved));

  if (selected.analysis.shouldShortCircuitNoMaterialDifference !== isSame) {
    selected = select(true);
  }

  if (selected.analysis.shouldShortCircuitNoMaterialDifference && !isSame) {
    selected.analysis.differenceOutsideSources = true;
    selected.analysis.shouldShortCircuitNoMaterialDifference = false;
    selected.summary.shouldShortCircuitNoMaterialDifference = false;
  }

  return selected;
};

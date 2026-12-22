import { evaluateDocumentEvidenceWithJudge } from "./agent-self-check.js";

// Normal requests and manual retries use the same coverage and claim checks.
// Without a plan the intent is unknown, so the default of two documents stays.
export const checkDocumentAnswer = ({ ragResult, docIds, retrievalPlan, evidenceContext }) =>
  evaluateDocumentEvidenceWithJudge({
    ragResult,
    docIds,
    evidenceContext,
    maxRequiredDocCoverage: retrievalPlan && retrievalPlan.intent !== "comparison" ? 1 : 2,
  });

// A successful tool call can still be a failed answer. Approval interrupts
// and manual retries return before the usual answer finalizer runs.
// shortcut: no finalizer here drops an unverified "Yes." beside a supported
// fact, so that answer is refused whole; finalize here if retries must answer it.
export const publicDocumentAnswer = (value, check) => {
  if ((check.passed && !check.claimSupport?.unsupportedClaimCount) || value.abstained) return value;

  return {
    abstained: true,
    abstainReason: "document_evidence_unverified",
    citations: [],
    text: "I could not verify the answer from the selected documents.",
    memoryApplied: Boolean(value.memoryApplied),
    resolvedQuery: value.resolvedQuery,
  };
};

// Keep the failing ranks, reasons and counts for diagnosis, without copying
// rejected model output (including numeric anchors) into a public run.
const redactClaim = (claim) => ({
  ...claim,
  text: "",
  anchors: [],
  missingAnchors: [],
  redacted: true,
});

export const publicDocumentCheck = (check, claimLabels) => {
  if (!check.claimSupport?.unsupportedClaimCount) return check;
  // Gap tracking uses the claim text as its key. A label scoped to this
  // request keeps distinct gaps distinct across both attempts.
  const label = (text) => {
    const key = text.trim().toLowerCase();
    if (!claimLabels.has(key)) {
      claimLabels.set(key, `[Unverified claim ${claimLabels.size + 1}]`);
    }
    return claimLabels.get(key);
  };
  return {
    ...check,
    claimSupport: {
      ...check.claimSupport,
      claims: check.claimSupport.claims.map((claim) =>
        claim.supported ? claim : { ...redactClaim(claim), text: label(claim.text), sectionLabel: "" }
      ),
    },
    gaps: check.gaps.map((gap) =>
      gap.type === "unsupported_claim"
        ? { ...gap, claim: label(gap.claim), missingAnchors: [], redacted: true }
        : gap
    ),
  };
};

export const publicWorkingMemory = (memory) => {
  if (!memory?.unsupportedClaims?.some((claim) => claim.skillId === "document_rag")) {
    return memory;
  }
  return {
    ...memory,
    unsupportedClaims: memory.unsupportedClaims.map((claim) =>
      claim.skillId === "document_rag" ? redactClaim(claim) : claim
    ),
  };
};

import { extractMeaningfulTokens, normalizeSearchText } from "../text-utils.js";
import {
  CHECKABLE_CITATION_FIELDS,
  CHINESE_ATTRIBUTION_PREFIX_PATTERN,
  CHINESE_ATTRIBUTION_VERB_PATTERN,
  CHINESE_DOCUMENT_IDENTITY_PATTERN,
  CJK_SENTENCE_SPLIT_SOURCE,
  DOCUMENT_ATTRIBUTION_PREPOSITIONS,
  DOCUMENT_ATTRIBUTION_VERBS,
  DOCUMENT_IDENTITY_TERMS,
  FILE_EXTENSION_TERMS,
  PROTECTED_PERIOD,
  STRUCTURAL_SECTION_HEADING_PATTERN,
} from "./patterns.js";
import { splitModalityClauses } from "./modality.js";
import { filterCitationsToSourceRanks } from "../source-labels.js";
import { findHanWraps, getHanWrapGap, isWrappedLineContinuation } from "../wrapped-lines.js";
import {
  copyArray,
  copyObjectArray,
  memoizeInEvidenceContext,
} from "./evidence-context.js";
import {
  hasNegativePolarity,
  includesNormalizedPhrase,
  normalizeEvidenceText,
  normalizeSearchTextInContext,
  normalizeStructuralClaimLabel,
  protectAbbreviations,
  protectDottedAbbreviations,
  restoreProtectedPeriods,
  STARTS_SENTENCE_PATTERN,
  TITLE_GOES_ON_PATTERN,
  uniqueValues,
} from "./text.js";

export const getCitationDocIds = (citations = []) =>
  new Set(
    citations
      .map((citation) => citation?.docId)
      .filter((docId) => typeof docId === "string" && docId.trim())
  );

export const hasCheckableCitationText = (citations = []) =>
  citations.some((citation) =>
    CHECKABLE_CITATION_FIELDS.some((field) =>
      normalizeEvidenceText(citation?.[field])
    )
  );

export const getCitationDocumentLabels = (citations = []) =>
  new Set(
    citations.flatMap((citation) => {
      const fileName = normalizeEvidenceText(citation?.fileName);
      const fileNameWithoutExtension = fileName.replace(/\.[^.]+$/, "");

      return [fileName, fileNameWithoutExtension, citation?.docId]
        .map((label) => normalizeSearchTextInContext(label))
        .filter(Boolean);
    })
  );

// File names that tell sibling documents apart by a short suffix -- vendor-a /
// vendor-b, contract_ii, option-beta -- are document labels even without an
// identity noun such as "policy". Topical names (remote-work.pdf) still are not,
// so a claim's subject is never stripped just because a file shares its words.
const VARIANT_LABEL_PATTERN =
  /[-_\s]([a-z]|ii|iii|iv|vi|vii|viii|ix|xi|xii|alpha|beta|gamma|delta)$/i;

const isAliasKeyPart = (value) =>
  value === undefined || value === null || typeof value === "string";

// The entries depend on the citation's file name and docId alone.
export const getCitationDocumentAliasEntries = (citation = {}) =>
  memoizeInEvidenceContext(
    "citationDocumentAliasEntries",
    isAliasKeyPart(citation?.fileName) && isAliasKeyPart(citation?.docId)
      ? JSON.stringify([citation?.fileName ?? "", citation?.docId ?? ""])
      : null,
    () => computeCitationDocumentAliasEntries(citation),
    copyObjectArray
  );

const computeCitationDocumentAliasEntries = (citation = {}) => {
  const fileName = normalizeEvidenceText(citation?.fileName);
  const fileNameWithoutExtension = fileName.replace(/\.[^.]+$/, "");
  const docId = normalizeEvidenceText(citation?.docId);
  const rawLabels = [
    { value: fileName, isDocId: false },
    { value: fileNameWithoutExtension, isDocId: false },
    { value: docId, isDocId: true },
  ].filter((entry) => entry.value);
  const entries = rawLabels.map(({ value, isDocId }) => {
    const normalized = normalizeSearchText(value);
    const terms = extractMeaningfulTokens(normalized);
    const variantSuffix =
      (isDocId ? value : value.replace(/\.[^.]+$/, ""))
        .match(VARIANT_LABEL_PATTERN)?.[1]
        ?.toLowerCase() ?? null;
    const identityLike =
      isDocId ||
      Boolean(variantSuffix) ||
      /\d/.test(value) ||
      CHINESE_DOCUMENT_IDENTITY_PATTERN.test(value) ||
      terms.some((term) => DOCUMENT_IDENTITY_TERMS.has(term));

    return {
      normalized,
      removable:
        identityLike && (terms.length >= 2 || /[-_]/.test(value)),
      variantSuffix,
    };
  });

  for (const entry of [...entries]) {
    const terms = extractMeaningfulTokens(entry.normalized);
    const shortAlias = [...terms]
      .reverse()
      .find(
        (term) =>
          !FILE_EXTENSION_TERMS.has(term) &&
          !DOCUMENT_IDENTITY_TERMS.has(term)
      );

    // When a variant suffix is too short to be a meaningful token (vendor-a), the
    // short alias falls back to the stem every sibling shares ("vendor") and would
    // attribute a claim to all of them. A suffix that survives (alpha) is kept.
    const sharedStemAlias = entry.variantSuffix && shortAlias !== entry.variantSuffix;

    if (entry.removable && !sharedStemAlias && shortAlias?.length >= 3) {
      entries.push({
        normalized: shortAlias,
        removable: true,
      });
    }
  }

  return [...new Map(entries.map((entry) => [entry.normalized, entry])).values()]
    .filter((entry) => entry.normalized)
    .sort((left, right) => right.normalized.length - left.normalized.length);
};

export const getCitationDocumentAliases = (citation = {}) =>
  getCitationDocumentAliasEntries(citation).map((entry) => entry.normalized);

export const isExplicitDocumentAttribution = ({
  claimText = "",
  alias = "",
} = {}) => {
  if (/[一-鿿]/.test(alias) && includesNormalizedPhrase(claimText, alias)) {
    const compactClaim = normalizeSearchText(claimText).replace(/\s+/g, "");
    const compactAlias = normalizeSearchText(alias).replace(/\s+/g, "");
    const aliasIndex = compactClaim.indexOf(compactAlias);
    const beforeAlias = compactClaim.slice(0, aliasIndex);
    const afterAlias = compactClaim.slice(aliasIndex + compactAlias.length);

    if (
      aliasIndex >= 0 &&
      (CHINESE_ATTRIBUTION_PREFIX_PATTERN.test(beforeAlias) ||
        CHINESE_ATTRIBUTION_VERB_PATTERN.test(afterAlias))
    ) {
      return true;
    }
  }

  const claimTerms = normalizeSearchText(claimText).split(/\s+/g).filter(Boolean);
  const aliasTerms = normalizeSearchText(alias).split(/\s+/g).filter(Boolean);

  if (aliasTerms.length === 0 || claimTerms.length < aliasTerms.length) {
    return false;
  }

  const aliasPattern = aliasTerms
    .map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[^a-z0-9一-鿿]+");

  if (
    new RegExp(`(?:^|\\s|[-*])${aliasPattern}\\s*[:：]`, "i").test(
      claimText
    ) ||
    new RegExp(`[（(]\\s*${aliasPattern}\\s*[)）]`, "i").test(claimText)
  ) {
    return true;
  }

  for (let index = 0; index <= claimTerms.length - aliasTerms.length; index += 1) {
    const matches = aliasTerms.every(
      (term, offset) => claimTerms[index + offset] === term
    );

    if (!matches) {
      continue;
    }

    const previousTerm = claimTerms[index - 1] ?? "";
    const nextTerm = claimTerms[index + aliasTerms.length] ?? "";

    if (
      DOCUMENT_ATTRIBUTION_PREPOSITIONS.has(previousTerm) ||
      DOCUMENT_ATTRIBUTION_PREPOSITIONS.has(nextTerm) ||
      DOCUMENT_ATTRIBUTION_VERBS.has(nextTerm)
    ) {
      return true;
    }
  }

  return false;
};

export const getDocumentAttributionTerms = ({
  claimText = "",
  citations = [],
  forceComparisonClaim = false,
} = {}) =>
  new Set(
    citations.flatMap((citation) =>
      getCitationDocumentAliasEntries(citation)
        .filter(
          (entry) =>
            entry.removable &&
            includesNormalizedPhrase(claimText, entry.normalized) &&
            (forceComparisonClaim ||
              isExplicitDocumentAttribution({
                claimText,
                alias: entry.normalized,
              }))
        )
        .flatMap((entry) => extractMeaningfulTokens(entry.normalized))
    )
  );

export const getGenericDocumentAttributionTerms = (claimText = "") => {
  const terms = normalizeSearchText(claimText).split(/\s+/g).filter(Boolean);
  const attributionVerbIndex = terms.findIndex((term) =>
    DOCUMENT_ATTRIBUTION_VERBS.has(term)
  );

  if (
    attributionVerbIndex <= 0 ||
    !terms
      .slice(0, attributionVerbIndex)
      .some((term) => DOCUMENT_IDENTITY_TERMS.has(term))
  ) {
    return new Set();
  }

  return new Set(terms.slice(0, attributionVerbIndex + 1));
};

export const getCitationIdentity = (citation = {}, index = 0) =>
  normalizeEvidenceText(citation?.docId) ||
  normalizeSearchText(citation?.fileName) ||
  `citation-${index + 1}`;

export const getExplicitlyAttributedCitationIdentities = ({
  claimText = "",
  citations = [],
} = {}) =>
  uniqueValues(
    citations.flatMap((citation, index) => {
      const explicitlyAttributed = getCitationDocumentAliasEntries(citation).some(
        (entry) =>
          entry.removable &&
          includesNormalizedPhrase(claimText, entry.normalized) &&
          isExplicitDocumentAttribution({
            claimText,
            alias: entry.normalized,
          })
      );

      return explicitlyAttributed ? [getCitationIdentity(citation, index)] : [];
    })
  );

export const getMetadataFactAnchors = ({ claimText = "", citations = [] } = {}) =>
  uniqueValues(
    citations.flatMap((citation) =>
      getCitationDocumentAliasEntries(citation)
        .filter(
          (entry) =>
            !entry.removable && includesNormalizedPhrase(claimText, entry.normalized)
        )
        .map((entry) => entry.normalized)
    )
  );

export const isStructuralSectionHeading = (value = "") =>
  STRUCTURAL_SECTION_HEADING_PATTERN.test(normalizeStructuralClaimLabel(value));

// Tells the structural lines of one answer (a section heading, or a line that
// only names a cited document) from its claims. The citations' document labels
// are the same for every line of the answer, so they are built once, when a
// line first needs them.
export const createStructuralClaimLabelTest = (citations = []) => {
  let documentLabels = null;

  return (value = "") => {
    const label = normalizeStructuralClaimLabel(value);
    const normalizedLabel = normalizeSearchText(label);

    return (
      isStructuralSectionHeading(label) ||
      (documentLabels ??= getCitationDocumentLabels(citations)).has(normalizedLabel)
    );
  };
};

/** Whether a structural line may stand above a claim with these sources: it names no other document. */
export const isLabelOfSources = ({ citations, label, sourceRanks }) =>
  createStructuralClaimLabelTest(filterCitationsToSourceRanks({ sourceRanks, citations }))(label);

export const groupCitationsByDocument = (citations = []) => {
  const groupsByIdentity = new Map();

  citations.forEach((citation, index) => {
    const identity = getCitationIdentity(citation, index);
    const existing = groupsByIdentity.get(identity);

    if (existing) {
      existing.citations.push(citation);
      return;
    }

    groupsByIdentity.set(identity, {
      identity,
      docId: normalizeEvidenceText(citation?.docId) || null,
      citations: [citation],
    });
  });

  return [...groupsByIdentity.values()];
};

export const getGroupDocumentAliases = (group = {}) =>
  uniqueValues(
    (group.citations ?? []).flatMap((citation) =>
      getCitationDocumentAliases(citation)
    )
  );

const SUPPORT_SENTENCE_SPLIT_PATTERN = new RegExp(
  `(?<=[.!?])\\s+|\\n+|${CJK_SENTENCE_SPLIT_SOURCE}`,
  "g"
);

const cutAtPeriods = (text) =>
  text
    .split(SUPPORT_SENTENCE_SPLIT_PATTERN)
    .map((sentence) => restoreProtectedPeriods(sentence).trim())
    .filter(Boolean);

// "by J. K. Smith in 2020" is cut into "by J. K." and "J. K. Smith in 2020":
// whose initials they are stays readable (hasOtherInitials).
const cutAtInitials = (text) =>
  cutAtPeriods(
    text.replace(/(?<![\p{LC}\p{N}.])((?:\p{Lu}\.[\s-]*){0,5}\p{Lu})\.\s+(?=["'“‘]?\p{LC})/gu, (_match, letters) => {
      const initials = letters.replaceAll(".", PROTECTED_PERIOD);

      return `${initials}. ${initials}${PROTECTED_PERIOD} `;
    })
  );

// A part of a sentence does not stand alone behind a "no": "No E." and "coli
// was found in the samples."
const createNegationFilter = (parts) => {
  const firstNo = parts.findIndex(hasNegativePolarity);

  return (text, start) => firstNo < 0 || start <= firstNo || hasNegativePolarity(text);
};

// "The fee is approx. 500 euros, i.e. 20 euros per hour.": complete without what
// explains it.
const EXPLANATION_PATTERN = /(?<!\p{LC})(?:i\.e|e\.g|incl|excl|vs)\.(?=\s)/giu;
const MAX_ABBREVIATION_CUTS = 8;
const listLeads = (sentence) =>
  [...sentence.matchAll(EXPLANATION_PATTERN)]
    .slice(0, MAX_ABBREVIATION_CUTS)
    .map(({ index }) => sentence.slice(0, index));

// "... is Acme Inc. (USA) The seller ...", "... to Acme Inc. (the “Landlord”) b) The deposit ...": brackets end a
// sentence without a period, but not in "From Acme Inc. (Seller) To Beta Ltd." or "Acme Inc. (USA) (i) shall pay".
const BRACKETS_AND_NEXT_PATTERN =
  /(\.\s+(?![(（](?:19|20)\d\d\p{Ll}?[)）])[[(（](?:[^()（）[\]]|[(（][^()（）]*[)）])*[\])）](?:\s*[[(（][^()（）[\]]{3,}[\])）]){0,3})([^\S\n]*)(?=(\S+\s+\S+))/gu;
const STARTS_BEHIND_BRACKETS_PATTERN =
  /^(?:[(（]?(?![ai1][)）]\s\p{Ll})(?:\p{Ll}{1,2}|[ivx]+|\d{1,2}(?:\.\d{1,2})*)[)）]|\d{1,2}(?:\.\d{1,2})+\.?\s+\p{Lu}|[甲乙丙丁]方|[-–•*]\s|THE\s)/u;
const cutBehindBrackets = (text) =>
  text.replace(BRACKETS_AND_NEXT_PATTERN, (match, end, gap, next) =>
    (gap && STARTS_BEHIND_BRACKETS_PATTERN.test(next) && !/\d[)）\]]\s*[(（]\d/u.test(end + next)) ||
    (STARTS_SENTENCE_PATTERN.test(next.match(/^\p{Lu}\p{Ll}*(?=[\s,，])/u)?.[0] ?? "") &&
      !TITLE_GOES_ON_PATTERN.test(next))
      ? `${end}\n`
      : match
  );

// "4.2 The Seller pays 50 euros.", "(2) The Seller ...", "§ 4 ...": the number of a clause is no figure of it.
export const CLAUSE_NUMBER_PATTERN =
  /^(?:[①-⑳]|[(（]\d{1,2}(?:\.\d{1,2})*[)）]|§+\s*\d+|\d{1,2}(?:[)）、]|\.(?=\p{Script=Han})|(?:\.\d{1,2})+\.?(?=\s)|(?:\.\d{1,2})*\.?(?=[甲乙丙丁双]方|本(?:合同|协议))))\s*(?=["'“‘]?(?:\p{Lu}|(?![万亿千百十倍个元])\p{Script=Han}))/u;

export const splitWholeSentences = (text) => cutAtPeriods(protectAbbreviations(cutBehindBrackets(text)));

// "Acme Inc. signed the contract." is read whole, and in the parts its periods
// make, for a claim that restates one of them.
const splitSupportSentences = (text = "") =>
  memoizeInEvidenceContext(
    "splitSupportSentences",
    text,
    () =>
      splitWholeSentences(text).flatMap((sentence) => {
        const parts = cutAtInitials(sentence);

        return parts.length < 2
          ? sentence
          : uniqueValues([sentence, ...listLeads(sentence), ...parts.filter(createNegationFilter(parts))]);
      }).flatMap((sentence) => uniqueValues([sentence, sentence.replace(CLAUSE_NUMBER_PATTERN, "")])),
    copyArray
  );

/**
 * PDF text keeps the page layout, so a sentence wrapped across lines arrives
 * as "... on thirty (30) days\n\nwritten notice to the other party." Split at
 * every line break, neither half supports a claim that restates the sentence.
 *
 * A line break is a wrap only when the previous line has no sentence-final
 * punctuation and the next one continues in lowercase. That leaves a heading
 * ("Remote Work Policy" / "Employees may ...") apart, so that a comparison can
 * drop it, and never merges list items or labelled values ("Fee: 100" /
 * "Term: 12 months") into one sentence. A line that ends in "Acme Inc." or
 * "approx." goes on where its sentence does (protectAbbreviations).
 * Chinese has no lowercase: there a full line shows that it goes on (findHanWraps).
 */
export const joinWrappedLines = (text = "") =>
  memoizeInEvidenceContext("joinWrappedLines", text, () =>
    computeJoinWrappedLines(text)
  );

const listLines = (text) =>
  protectAbbreviations(text)
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);

const computeJoinWrappedLines = (text = "", getGap = getHanWrapGap) => {
  const lines = listLines(text);
  const hanWraps = findHanWraps(lines);
  const joinedText = lines.reduce((joined, line, index) => {
    if (index === 0) {
      return line;
    }
    if (hanWraps[index - 1]) {
      return joined + getGap(lines[index - 1], line) + line;
    }

    const wrapped =
      lines[index - 1].endsWith(PROTECTED_PERIOD) ||
      isWrappedLineContinuation(lines[index - 1], line);

    return `${joined}${wrapped ? " " : "\n"}${line}`;
  }, "");

  return restoreProtectedPeriods(joinedText);
};

/** For a quote, which nothing checks: a space shows where two Chinese lines meet, since they can be two points of a list. */
export const joinWrappedLinesForQuotes = (text) => computeJoinWrappedLines(text, () => " ");

/** Where Chinese lines were joined: the last characters of the one and the first of the next, an English word whole. */
const listHanSeams = (text) =>
  memoizeInEvidenceContext(
    "hanSeams",
    text,
    () => {
      const lines = listLines(text);

      return findHanWraps(lines).flatMap((goesOn, index) =>
        goesOn
          ? [
              [/[\p{Script=Latin}\d]{0,40}[^。！？；]{0,4}$/u.exec(lines[index])[0] + getHanWrapGap(lines[index], lines[index + 1]), /^[^。！？；]{0,4}[\p{Script=Latin}\d]*/u.exec(lines[index + 1])[0]].map(
                restoreProtectedPeriods
              ),
            ]
          : []
      );
    },
    copyArray
  );

export const buildCitationHanSeams = (citations = []) =>
  citations.flatMap((citation) =>
    CHECKABLE_CITATION_FIELDS.flatMap((field) => (citation?.[field] ? listHanSeams(String(citation[field])) : []))
  );

// Line-level sentences stay; the rejoined ones are added beside them, never in
// their place, so a claim is checked against both readings of the layout.
const splitCitationFieldSentences = (text = "") =>
  memoizeInEvidenceContext(
    "citationFieldSentences",
    text,
    () => [
      ...splitSupportSentences(text),
      ...(text.includes("\n") ? splitSupportSentences(joinWrappedLines(text)) : []),
    ],
    copyArray
  );

export const buildCitationSupportSentences = (citations = []) =>
  uniqueValues(
    citations.flatMap((citation) =>
      CHECKABLE_CITATION_FIELDS.flatMap((field) =>
        splitCitationFieldSentences(String(citation?.[field] ?? ""))
      )
    )
  );

// The sentences a claim can be a copy of: with the period of "8 a.m." inside
// or at the end, "It is open from 8 a.m. to 6 p.m. It is closed on Sundays.".
// The checks by words read the text cut at every period that can end a sentence
// (above): they would take the words of two sentences for one.
const splitCopySentences = (text) =>
  protectDottedAbbreviations(text)
    .split(SUPPORT_SENTENCE_SPLIT_PATTERN)
    .flatMap((sentence) => {
      const parts = cutAtPeriods(restoreProtectedPeriods(sentence));
      const standsAlone = createNegationFilter(parts);

      return parts.flatMap((_, first) =>
        parts
          .slice(first, first + MAX_ABBREVIATION_CUTS)
          .map((_part, count) => parts.slice(first, first + count + 1).join(" "))
          .filter((copy) => standsAlone(copy, first))
      );
    });

export const buildCitationCopySentences = (citations = []) =>
  uniqueValues([
    ...buildCitationSupportSentences(citations),
    ...citations.flatMap((citation) =>
      CHECKABLE_CITATION_FIELDS.flatMap((field) =>
        memoizeInEvidenceContext(
          "citationCopySentences",
          String(citation?.[field] ?? ""),
          () => splitCopySentences(joinWrappedLines(citation?.[field])),
          copyArray
        )
      )
    ),
  ]);

export const buildCitationSupportSegments = (
  citations = [],
  { includeParentSentences = true } = {}
) =>
  uniqueValues(
    buildCitationSupportSentences(citations).flatMap((sentence) => {
      const clauses = splitModalityClauses(sentence);

      if (clauses.length <= 1) {
        return [sentence];
      }

      return includeParentSentences ? [sentence, ...clauses] : clauses;
    })
  );

export const getCitationSourceRank = ({
  citation,
  scopedCitations = [],
  sourceRanks = [],
} = {}) => {
  const explicitRank = Number(citation?.rank);

  if (Number.isInteger(explicitRank) && explicitRank > 0) {
    return explicitRank;
  }

  const citationIndex = scopedCitations.indexOf(citation);
  const fallbackRank = Number(sourceRanks[citationIndex]);

  return Number.isInteger(fallbackRank) && fallbackRank > 0
    ? fallbackRank
    : null;
};

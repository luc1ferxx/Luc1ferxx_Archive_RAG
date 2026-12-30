import { CHINESE_DOCUMENT_IDENTITY_PATTERN, DOCUMENT_IDENTITY_TERMS } from "./patterns.js";
import { normalizeSemanticText } from "./text.js";

const DOCUMENT_NOUN_PATTERN =
  "(?:documents?|polic(?:y|ies)|handbooks?|sources?|agreements?|contracts?)";
const CARDINAL_WORDS = new Map([
  ["one", 1],
  ["two", 2],
  ["three", 3],
  ["four", 4],
  ["five", 5],
  ["six", 6],
  ["seven", 7],
  ["eight", 8],
  ["nine", 9],
  ["ten", 10],
  ["eleven", 11],
  ["twelve", 12],
]);
const REPORTIVE_VERB_PATTERN =
  "(?:states?|stated|says?|said|specif(?:y|ies|ied)|references?|referenced|includes?|included)";
export const GENERIC_REPORTER_PATTERN = new RegExp(
  `^\\s*(?:[-*]\\s*)?(?:(?:both|each|all(?:\\s+(?:[a-z]+|\\d+))?)\\s+${DOCUMENT_NOUN_PATTERN}|both)\\s+(${REPORTIVE_VERB_PATTERN})\\s+(.+)$`,
  "i"
);

export const escapeRegExp = (value = "") =>
  String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const stripOuterQuotes = (value = "") =>
  String(value ?? "")
    .trim()
    .replace(/^["“](.*)["”]$/u, "$1")
    .trim();

const normalizeReportivePayload = ({ payload = "", verb = "" } = {}) => {
  const normalizedPayload = String(payload ?? "").trim();
  const nominalRequirement =
    /^the\s+requirement\s+(?:for|of)\s+(.+)$/i.exec(normalizedPayload);
  let factualClaim = nominalRequirement
    ? `${nominalRequirement[1].replace(/[.!?。！？]+$/u, "").trim()} is required.`
    : normalizedPayload
        .replace(/^that\s+/i, "")
        .replace(/^the\s+(?:condition|rule|term)\s+/i, "")
        .trim();

  if (/^includ|^referenc/i.test(verb)) {
    factualClaim = factualClaim.replace(
      /^["“]?with\s+([^"”]+?)["”]?\s+for\s+(.+)$/iu,
      "$2 with $1"
    );
    factualClaim = factualClaim.replace(
      /^(.+?)\s+for\s+(remote\s+work)([.!?]?)$/iu,
      "$2 $1$3"
    );
  }

  factualClaim = factualClaim.replace(
    /^["“]([^"”]+)["”]\s+for\s+(.+?)([.!?]?)$/u,
    "$2 is $1$3"
  );

  return stripOuterQuotes(factualClaim);
};

const matchExplicitReporter = ({ claimText = "", aliases = [] } = {}) => {
  const aliasPattern = [...new Set(aliases.filter(Boolean))]
    .sort((left, right) => right.length - left.length)
    .map((alias) =>
      String(alias)
        .split(/\s+/g)
        .filter(Boolean)
        .map(escapeRegExp)
        .join("[^a-z0-9一-鿿]+")
    )
    .join("|");

  if (!aliasPattern) {
    return null;
  }

  return new RegExp(
    `^\\s*(?:[-*]\\s*)?(?:${aliasPattern})\\s+(${REPORTIVE_VERB_PATTERN})\\s+(.+)$`,
    "i"
  ).exec(claimText);
};

export const normalizeDocumentReportiveClaim = ({
  claimText = "",
  documentAliases = [],
} = {}) => {
  const normalizedClaim = normalizeSemanticText(claimText).trim();
  const match =
    GENERIC_REPORTER_PATTERN.exec(normalizedClaim) ??
    matchExplicitReporter({
      claimText: normalizedClaim,
      aliases: documentAliases,
    });

  if (!match) {
    return normalizedClaim;
  }

  if (
    /^includ/i.test(match[1]) &&
    !/^the\s+(?:condition|requirement|rule|term)\b/i.test(match[2])
  ) {
    return normalizedClaim;
  }

  return normalizeReportivePayload({
    verb: match[1],
    payload: match[2],
  });
};

export const hasDocumentWord = (name) =>
  CHINESE_DOCUMENT_IDENTITY_PATTERN.test(name) ||
  name.toLowerCase().split(/[^\p{L}]+/u).some((word) => DOCUMENT_IDENTITY_TERMS.has(word));
/** "report-1" and "leave policy" are documents. "rent" of rent.pdf is the topic, and "Smith" of smith.pdf a person. */
export const namesDocument = (name) => /\d/.test(name) || hasDocumentWord(name);

/** The name of a document as an answer writes it: in quotes, bold, "report\_2024.pdf". "a.pdf" is not in "data.pdf". */
export const toNamePattern = (name) =>
  `(?<![\\p{Script=Latin}\\p{N}_.-])(?:the\\s+)?["“《*_\`]{0,3}${escapeRegExp(name).replace(/[\s_‐-―-]+/g, "[\\s_\\\\‐-―-]+")}["”》*_\`]{0,3}(?![\\p{Script=Latin}\\p{N}_-])`;

/**
 * The text with `written` for the name of a citation's document: for the file name wherever it stands, and for the name
 * without the extension only in "according to lease-2024" and "lease-2024 states that". Elsewhere it can be the topic:
 * "covid-19", "the basic policy includes breakfast".
 */
export const writeDocumentName = (text, { fileName } = {}, written) => {
  const name = String(fileName ?? "").trim();
  const stem = name.replace(/\.\p{L}[\p{L}\p{N}]{1,4}$/u, "");

  if (!stem) {
    return text;
  }

  const named = stem === name ? text : text.replace(new RegExp(toNamePattern(name), "giu"), written);

  return namesDocument(stem)
    ? named.replace(
        new RegExp(
          `^([^\\p{L}\\p{N}]*(?:(?:according to|per)\\s+|根据|按照|依据))${toNamePattern(stem)}|^([^\\p{L}\\p{N}]*)${toNamePattern(stem)}(?=\\s+(?:states?|stated|says?|said)\\s+that\\b)`,
          "iu"
        ),
        (_name, before = "", start = "") => `${before}${start}${written}`
      )
    : named;
};

export const getDocumentRelationCardinality = (claimText = "") => {
  const normalizedClaim = normalizeSemanticText(claimText).trim();
  const bothMatch = new RegExp(
    `^\\s*(?:[-*]\\s*)?both(?:\\s+${DOCUMENT_NOUN_PATTERN})?\\b`,
    "i"
  ).exec(normalizedClaim);

  if (bothMatch) {
    return 2;
  }

  const allMatch = new RegExp(
    `^\\s*(?:[-*]\\s*)?all\\s+([a-z]+|\\d+)\\s+${DOCUMENT_NOUN_PATTERN}\\b`,
    "i"
  ).exec(normalizedClaim);

  if (!allMatch) {
    return null;
  }

  const numericCardinality = Number(allMatch[1]);

  return Number.isInteger(numericCardinality) && numericCardinality > 0
    ? numericCardinality
    : CARDINAL_WORDS.get(allMatch[1].toLowerCase()) ?? Number.NaN;
};

import { CLAUSE_NUMBER_PATTERN, getCitationDocumentAliases, splitWholeSentences } from "./attribution.js";
import { hasClaimPredicate } from "./claims.js";
import { memoizeInEvidenceContext } from "./evidence-context.js";
import { writeClaimLikeSources } from "./notation.js";
import { CHECKABLE_CITATION_FIELDS } from "./patterns.js";
import { GENERIC_REPORTER_PATTERN, namesDocument, normalizeDocumentReportiveClaim, writeDocumentName } from "./reportive-claims.js";
import { normalizeSemanticText, stripClaimLeadLabel, stripSourceLabels } from "./text.js";

// The word check (support.js) looks for the terms of a claim in one sentence of its source. It does not see what the
// claim leaves out of that sentence ("if the landlord agrees", "on average"), nor small words, single letters and the
// order of the words: "to 5%" for "by 5%", "Group B" for "Group A", "the buyer owes the seller" for the reverse. No
// list of such words is ever complete. So a claim holds here only when it is a whole sentence of its source, word for
// word. What says the same in other words can be right too: that is for the claim judge.

// "semi-supervised", "Node.js" and "Acme's" are one word. Of the marks between words, those count that change what is
// said: "C#", "BBB-", "free*", ".5", "- 5 °C", "!=", "BERT?", a pause, "§" and any sign that is no punctuation.
const WORD_PATTERN =
  /\p{Script=Han}|(?:(?!\p{Script=Han})[\p{L}\p{N}])+(?:[-.'/](?:(?!\p{Script=Han})[\p{L}\p{N}])+)*|(?<=[\p{L}\p{N}])[-*](?![\p{L}\p{N}*])|(?<![\p{Script=Latin}\p{N}])-(?=\s?\p{Sc}?\d)|\.(?=\d)|!(?==)|[?#%‰&@†‡•§¶‖※\p{S}]|[,;:()[\]、]/gu;
// Stands between two names, "Director¦ Bob Jones¦ Deputy Director", and is no word.
const BREAK = "¦";
// "10⁵" is not "105", which every normalization makes of it.
const markPowers = (text) => text.replace(/[⁰¹²³⁴-⁹]+/gu, (digits) => `^${digits}`);
const readWords = (text) => {
  const words =
    normalizeSemanticText(markPowers(text))
      .replace(/[`|]/g, " ")
      .replace(/[‐‑‒–—−]/g, "-")
      // "The tenants - who paid late - must leave."
      .replace(/(?<=\s)-(?=\s+[^\s\d\p{Sc}])/gu, ",")
      .match(WORD_PATTERN) ?? [];

  return ` ${words
    .map((word, index) => {
      // One pause is as good as another, but none is not: "甲方不同意，乙方可以解除合同". "(500)" is a loss.
      if (/^[,;:)[\]、]$/.test(word) || (word === "(" && !/^\p{Sc}?[\d.,]+$/u.test(words[index + 1] ?? ""))) {
        return ",";
      }

      // The capital that opens a sentence or a heading, but not of a unit: "5 Mg" is not "5 mg".
      return /^\p{Lu}[\p{Ll}-]+$/u.test(word) && !/^\d/.test(words[index - 1] ?? "") ? word.toLowerCase() : word;
    })
    .join(" ")} `;
};
const withoutBreaks = (words) => words.replaceAll(` ${BREAK}`, "");

// What does not end where its period or line does: "50 lbs. for carry-on luggage", "safe. . . only if", "8 a.m. Mondays
// only", an item of a list ("The board denies the following:", "1. The plant is unsafe.") and what somebody is quoted with.
const GOES_ON_WITH = /^[^\p{L}\p{N}]*(?:$|\p{Ll})/u;
const GOES_ON_BEHIND = /\p{L}\.\p{L}\.$|(?:^|[:：¦])\s*(?:\d{1,2}(?:\.\d{1,2})*|\p{L}|[ivx]+)\.$/u;
// The number of a clause goes with its sentence, and that of an item stays: "2. The plant is unsafe" can stand below "The
// board denies the following". Below a colon, both are items.
const CLAUSE_MARK = /^[\s¦]*(?:§+\s*\d+|\d{1,2}(?:\.\d{1,2})+\.?)\s+(?=["'“‘]?[\p{Lu}\p{Script=Han}])/u;
const ITEM_MARK = "(?:•|[①-⑳]|[(（](?:\\d{1,2}|\\p{L}|[ivx]+|[一二三四五六七八九十]+)[)）]|(?:\\d{1,2}|\\p{L}|[ivx]+|[一二三四五六七八九十]+)[.)、](?!\\d)|\\d{1,2}(?:\\.\\d{1,2})+\\.?\\s)";
const OPENS_LIST = new RegExp(`[:：][\\s¦]*${ITEM_MARK}`, "u");
const STARTS_LINE_WITHOUT_MARK = new RegExp(`^\\s*¦[\\s¦]*(?!${ITEM_MARK}|[\\s¦])`, "u");
const count = (text, marks) => text.match(marks)?.length ?? 0;
// „ “ and “ ”, « » and » «. "the tenants’ deposit" closes none.
const isInQuotes = (text) =>
  [/"/g, /[«»]/g, /[‹›]/g].some((marks) => count(text, marks) % 2 === 1) ||
  (text.includes("„") ? count(text, /„/g) > count(text, /[“”]/g) : count(text, /“/g) > count(text, /”/g)) ||
  count(text, /[「『《]/g) > count(text, /[」』》]/g) ||
  count(text, /(?<![\p{L}\p{N}])['‘](?=[\p{L}\p{N}])/gu) > count(text, /(?<=\S)['’](?!\p{L})/gu);
const readSentences = (text) =>
  memoizeInEvidenceContext("wordingSentences", text, () => {
    const sentences = [];
    const inOneLine = text
      // A Word file gives its bullets as signs of its own (\p{Co}).
      .replace(/(?<=^|\n)\s*[-–—*•·●▪◦‣⁃»※・―\p{Co}](?:\s+|(?=\p{L}))/gu, "• ")
      .replace(/\n(?!\s*\p{Ll})/gu, ` ${BREAK} `)
      .replace(/\n/g, " ");

    for (const part of splitWholeSentences(inOneLine)) {
      const before = sentences.at(-1) ?? "";
      const goesOn = before && (GOES_ON_WITH.test(part) || GOES_ON_BEHIND.test(before) || isInQuotes(before));

      sentences.push(goesOn ? `${sentences.pop()} ${part}` : part);
    }

    let isInList = false;

    return sentences.map((sentence, index) => {
      isInList &&= !STARTS_LINE_WITHOUT_MARK.test(sentence);

      const withBreaks = readWords(sentence.replace(CLAUSE_MARK, ""));
      // A passage can begin and end within a sentence: "The tenant may leave early", and on the next page "if ...".
      const isCut =
        isInList ||
        // The note mark in "free**." is no emphasis.
        count(sentence, /\*\*/g) % 2 === 1 ||
        (index === 0 && /^[^\p{L}\p{N}]*\p{Ll}[\p{Ll}'-]*\s\p{Ll}/u.test(sentence)) ||
        (index === sentences.length - 1 && !/[.!?。！？…][\p{P}\s]*$/u.test(sentence));

      isInList ||= OPENS_LIST.test(sentence);
      return { withBreaks, words: isCut ? null : withoutBreaks(withBreaks) };
    });
  });

// "DBpedia", "Common Voice", "a 9-layer LSTM": an answer that only names a thing. The claim judge refuses half of
// these, because they state nothing. Two words can state something too: "Prices rise", "Director: Bob".
export const getName = (text) => {
  const name = stripSourceLabels(text).trim().replace(/^[-*]\s+/, "").replace(/^an?\s+/i, "");

  return /^[^\s:=\p{Script=Han}]+(?:\s+[^\s:=\p{Script=Han}]*[\p{Lu}\p{N}][^\s:=\p{Script=Han}]*)?$/u.test(name) && !hasClaimPredicate(name)
    ? name
    : null;
};
// "everything except DBpedia", "the vice President", "Is it BERT?"
const NOT_THIS =
  /\b(?:not?|none|nobody|nothing|n?or|neither|but|except\w*|exclud\w+|unless|unlike|instead|rather|other than)\b|\b(?:former|previous|ex|vice|deputy|assistant|acting|alleged|proposed|draft) $/iu;
const names = (words, name) => {
  const start = words.indexOf(name);

  return start >= 0 && !words.endsWith(" ? ") && !NOT_THIS.test(words.slice(0, start + 1));
};

// "In lease-2024.pdf, the deposit is 500 euros." says whose words these are, and the claim cites that document.
const OPENS_WITH_DOCUMENT = /^[^\p{L}\p{N}]*(?:in|according to|per|under|根据|按照|依据|在)?\s*the document[中里]?\s*[,:，：]\s*/iu;

/**
 * Whether a source says the claim, or the whole sentence it was cut from at "and", word for word. The claim that is the
 * whole answer (`isOnly`) can also be a name.
 */
export const isSaidInSameWords = ({ citations, claimText, isOnly = false, wholeSentence = claimText }) => {
  // "5 percent" where the source has "5%".
  const written = writeClaimLikeSources({ citations, claimText: markPowers(claimText), wholeSentence: markPowers(wholeSentence) });
  // "Acme states that ..." is no word of acme-contract.pdf.
  const documentAliases = citations.flatMap((citation) => [
    String(citation?.fileName ?? ""),
    ...getCitationDocumentAliases(citation).filter(namesDocument),
  ]);
  const sentences = citations.flatMap((citation) =>
    readSentences(CHECKABLE_CITATION_FIELDS.map((field) => String(citation?.[field] ?? "").trim()).find(Boolean) ?? "")
  );

  return [written.claimText, written.wholeSentence].some((text) => {
    // "Both documents state that ..." is said by none of them.
    const said = GENERIC_REPORTER_PATTERN.test(text) ? text : normalizeDocumentReportiveClaim({ claimText: text, documentAliases });
    const named = citations.reduce((rest, citation) => writeDocumentName(rest, citation, "the document"), said);
    const statement = stripSourceLabels(OPENS_WITH_DOCUMENT.test(named) ? named.replace(OPENS_WITH_DOCUMENT, "") : said).replace(/^[-*]\s+/, "").replace(CLAUSE_NUMBER_PATTERN, "");
    // "Risk: Late notice creates renewal risk." is that sentence with a label. "Unsupported: ..." says more of it.
    const unlabelled = /^(?:unsupported|unknown|gap|difference|agreement)\b/i.test(statement) ? statement : stripClaimLeadLabel(statement);
    const words = withoutBreaks(readWords(unlabelled));
    const name = isOnly ? getName(text) : null;

    return sentences.some((sentence) => sentence.words === words || (name && names(sentence.withBreaks, readWords(name))));
  });
};

import { extractMeaningfulTokens } from "../text-utils.js";
import { buildCitationSupportSentences } from "./attribution.js";
import { CONTRACT_PARTY, writeOneWay } from "./notation.js";
import { CHECKABLE_CITATION_FIELDS, SUPPORT_TOKEN_OVERLAP_THRESHOLD } from "./patterns.js";
import { evaluateClaimAgainstCitations } from "./support.js";
import { normalizeEvidenceText, uniqueValues } from "./text.js";

// ---- Words

const readForms = (forms) =>
  new Map(forms.split("|").flatMap((line) => line.split(" ").map((form, _index, [base]) => [form, base.replace(/e$/, "")])));
const IRREGULAR_VERBS = readForms(
  "become became|begin began begun|break broke broken|bring brought|build built|buy bought|choose chose chosen|draw drew drawn|fall fell fallen|find found|get got gotten|give gave given|go went gone|grow grew grown|hold held|keep kept|know knew known|lead led|leave left|lose lost|make made|meet met|pay paid|rise rose risen|run ran|say said|see saw seen|sell sold|send sent|show shown|speak spoke spoken|spend spent|take took taken|teach taught|tell told|think thought|understand understood|win won|write wrote written"
);
const IRREGULAR_NOUNS = readForms("child children|corpus corpora|criterion criteria|hypothesis hypotheses|index indices|man men|matrix matrices|person people|woman women");
// "Damages" are no "damage", and what is "filled" is not "filed".
const OWN_MEANING =
  /^(?:arms?|contents?|customs?|damages?|fill(?:ed|s)?|forces?|goods?|interest(?:ed|s)?|means?|minutes?|news?|premises?|proceeds?|savings?|securit(?:y|ies)|terms?|times?|united|works?)$/;
// "Organisation" and "organization", "colour", "centre", "cancelled", "licence"
const SPELLINGS = [
  [/is(?=(?:e[ds]?|ing|ations?)$)/, "iz"], [/our(?=(?:s|ed|ing|al|able|ite)?$)/, "or"], [/ogue(?=s?$)/, "og"], [/tre(?=s?$)/, "ter"],
  [/(?<=[aeiou][a-z]*e)ll(?=(?:ed|ing|ers?)$)/, "l"], [/(?<=licen|defen|offen)c(?=e)/, "s"], [/mme(?=s?$)/, "m"], [/dgem/, "dgm"],
];
const getSpelling = (word) => SPELLINGS.reduce((text, [pattern, spelling]) => text.replace(pattern, spelling), word.toLowerCase());
const getSingular = (word) => word.replace(/ies$/, "y").replace(/(?<=ss|x|z|ch|sh)es$|(?<=..)(?<![sui])s$/, "");
/** The same for "delivers", "delivered" and "deliver", and for "loss" and "losses". */
const getStem = (word) => {
  const text = getSpelling(word);

  return OWN_MEANING.test(text)
    ? text
    : (IRREGULAR_VERBS.get(text) ?? IRREGULAR_NOUNS.get(text) ??
        getSingular(text)
          .replace(/ied$/, "y")
          .replace(/(?<=[aeiouy].*[^e])ed$/, "")
          .replace(/([bdglmnprt])\1$/, "$1")
          .replace(/e$/, ""));
};
const getStems = (text) => new Set(extractMeaningfulTokens(text).map(getStem));

// What says nothing by itself, so that one text can have it and the other not.
const FREE_WORD_PATTERN = /^(?:an?|the|this|that|its|their|our|authors'|also|then|thus|therefore|hence|however|do|does|[的了将会是为于在本该其])$/;
const SAME_WORDS = new Map([["are", "is"], ["were", "was"], ["have", "has"], ["each", "all"], ["every", "all"], ["&", "and"], ["天", "日"], ["与", "和"], ["及", "和"]]);
const WORD_PATTERN =
  /\p{Script=Han}|(?<![\p{L}\p{N}])[a-z]{1,2}\$|(?:(?!\p{Script=Han})[\p{L}\p{N}])+(?:(?:[.,:'’]|(?<=\d)\/(?=\d))(?:(?!\p{Script=Han})[\p{L}\p{N}])+)*(?:(?<=s)')?|(?<![\p{L}\p{N}])-(?=[\d.$€£¥])|[%&@#]|\p{S}/gu;
const listWords = (text) =>
  [
    ...text
      // "Group A" is not "a group".
      .replace(/(?<=\p{L}\s)A(?![\p{L}\p{N}'’-])/gu, "a0")
      .toLowerCase()
      .replace(/\b(?:[a-z]\.)+[a-z]\b/g, (letters) => letters.replaceAll(".", ""))
      .replace(/\b(e|co|pre|non|multi|semi|sub|anti|inter|over|under|post)-(?=[a-z])/g, "$1")
      .matchAll(WORD_PATTERN),
  ]
    .map(({ 0: word, index, input }) => ({ before: input.slice(Math.max(0, index - 80), index), word: SAME_WORDS.get(word) ?? word }))
    .filter(({ word }) => !FREE_WORD_PATTERN.test(word));

const HELPERS_BEFORE_PATTERN =
  /\b(?:is|are|was|were|be|been|being|has|have|had|may|might|can|could|would|should|must|will|to|does|do|did|cannot)\s+(?:(?:not|also|then|only|often|always|further|first|\w+ly)\s+)*$/;
const isPast = ({ before, word }) =>
  (/ed$/.test(word) || (IRREGULAR_VERBS.has(word) && getStem(word) !== word.replace(/e$/, ""))) && !HELPERS_BEFORE_PATTERN.test(before);

const NOUN_START_PATTERN = /(?:\b(?:(the|this|that|our|its|their|his|her|an?|one|1)|these|those|all|both|some|several|many|most|other)\s+|^)([a-z-]+\s+)?$/;
/** "The contract" is not "the contracts", nor "a study" "studies", but "an employee gets" is "employees get". */
const isSameNumber = (claim, source) => {
  const [, determiner, adjective = ""] = NOUN_START_PATTERN.exec(source.before) ?? [];

  return (
    !/s$/.test(claim.word) ||
    /s$/.test(source.word) ||
    !determiner ||
    adjective === "authors " ||
    (/^an?$/.test(determiner) ? !claim.before : /^(?:one|1)$/.test(determiner) || !["", adjective].includes(NOUN_START_PATTERN.exec(claim.before)?.[2] ?? ""))
  );
};
// "Car" and "care", "plans" and "planes"
const isOtherWord = (one, other) => one !== other && one.replace(/e$/, "") === other.replace(/e$/, "");
const isSameWord = (claim, source, isTold) => {
  const [one, other] = [claim.word, source.word].map(getSpelling);

  return (
    one === other ||
    (getStem(one) === getStem(other) &&
      !isOtherWord(getSingular(one), getSingular(other)) &&
      isSameNumber(claim, source) &&
      // A paper tells what was done in the present and in the past.
      (isTold || isPast(claim) === isPast(source)))
  );
};

// ---- Sentences

const DENIAL = "(?:not|no|never|none|cannot|neither|nor)";
// What an answer puts before a statement, and a source before one that stands by itself. "Yes" to what is
// denied and "no" to what is not are answers to a question the check does not know.
const OPENING_PATTERN = new RegExp(
  `^(?:(?:yes(?!.*\\b${DENIAL}\\b)|no(?=.*\\b${DENIAL}\\b)|specifically|additionally|in addition|furthermore|moreover|besides|in particular|notably|overall|finally|lastly|first(?:ly)?|second(?:ly)?|third(?:ly)?|next|then|also|indeed|in fact|however|therefore|thus|hence|consequently|accordingly|as a result|for (?:example|instance)|in (?:summary|short|conclusion)|(?:according to|based on|as (?:\\w+ed|shown) in|in) (?:the |this |these )?(?:(?:provided|given|retrieved|cited|available) )?(?:evidence|documents?|text|papers?|sources?|passages?|excerpts?|context|information|article|study|authors?|contract|agreement|policy|report)(?: provided)?)\\s*[,:]\\s*|不得,\\s*(?=.*不得)|可,\\s*(?=[^不无未]*可)|(?:具体来说|具体而言|此外|另外|同时|总之|总的来说|综上所述|例如|是的(?!.*[不无未没])|(?:不是|否)(?=.*[不无未没])|(?:根据|按照)(?:所)?(?:提供的)?(?:文档|文件|合同|资料|来源|材料|文本|内容|原文|协议|政策)(?:的?(?:内容|规定|约定))?)[，,：:]\\s*)+`,
  "i"
);
// "2.1 The fee is ...", "(a) The fee is ...", "第三条 费用为...", but not "2.5 points are given for ..."
const NUMBERING_PATTERN =
  /^\s*(?:[-•*·]\s+|\(?(?:\d{1,2}|[a-zA-Z]|[ivxIVX]{1,4})[.)]\s+|\d{1,2}(?:\.\d{1,2})+\.?\s+(?=\p{Lu}|\p{Script=Han})|第[^\s条款章节]{1,5}[条款章节]\s*|\(?[一二三四五六七八九十\d]{1,3}[)、]\s*(?!\d))+/u;
const writeStatement = (text) =>
  writeOneWay(text).replace(OPENING_PATTERN, "").replace(/^(?:yes|no|是的|不是|否)(?=\s*[,:])/i, "answer").replace(/(?<![ap]\.m)[\s.!?。]+$/, "");

const AUTHORS_PATTERN = /\b(?:the|these|this) (?:authors?|researchers?|paper|study|article|work)(?!['\w]|\s+(?:of|by|in|from|on)\b)/gi;
/** The authors of a paper write "we"; an answer calls them "the authors" or "they". */
const nameAuthors = (text) =>
  text.replace(/\b(?:the authors'|(?:the|this) (?:author|paper|study)'s|our)(?!\w)/gi, "the authors'").replace(/\bwe\b/gi, "the authors").replace(AUTHORS_PATTERN, "the authors");

const PASSIVE_PATTERN =
  /^([^,;:]+?)\s+((?:(?:may|might|can|could|would|should|must|will|cannot|has|have|had|not)\s+)*)(is|are|was|were|be|been)\s+((?:not\s+|\w+ly\s+)*)(\w+(?:ed|en|wn)|paid|sold|sent|built|held|made|kept|led|met|told|won|found|bought|brought)\s+by\s+(?!\d|[$€£¥]|(?:the\s+)?end\b|\w+ing\b)([^,;:]+?)(\s+(?:after|at|before|during|for|from|in|on|since|to|under|until|with|within)\s[^,;:]+)?$/i;
/** "The fee is paid by the buyer" says "the buyer does pay the fee". */
const makeActive = (text) =>
  text.replace(PASSIVE_PATTERN, (_match, object, helpers, be, adverbs, verb, agent, end = "") =>
    `${agent} ${helpers}${/^[ia]/i.test(be) ? "does " : /^w/i.test(be) && /\bnot\b/i.test(adverbs) ? "did " : ""}${adverbs}${verb} ${object}${end}`);
// "We used X for Y" says "X was used for Y".
const WE_DID_PATTERN = /^the authors\s+(?:(?:also|then|further|first)\s+)*([a-z-]+)\s+(.+)$/i;
const WAS_DONE_PATTERN = /\b(?:is|are|was|were)\s+(?:(?:also|then|further|first)\s+)*([a-z-]+)/gi;
// "In 2024, the fee is 5 euros" and "The fee is 5 euros in 2024"
const MOVABLE_OPENING_PATTERN =
  /^((?:after|as of|at|before|by|during|for|from|if|in|on|since|under|unless|until|upon|when|with|within|without)\b[^,]{2,150}),\s+(.+)$/i;

const isSameText = (claimText, evidenceText, isTold) => {
  const [claim, evidence] = [claimText, evidenceText].map((text) => listWords(text.replace(MOVABLE_OPENING_PATTERN, "$2 $1")));
  // "Employees get" what "all employees get", but what is "not for all" can be for some.
  const source = evidence[0]?.word === "all" && claim[0]?.word !== "all" ? evidence.slice(1) : evidence;

  return claim.length > 0 && claim.length === source.length && claim.every((word, index) => isSameWord(word, source[index], isTold));
};
const DUTY_PATTERN = new RegExp(`(?<=\\b(?:${CONTRACT_PARTY})s?\\s+)must\\s+(?!(?:not|be|have)\\b)|(?<=[方人员工户商者])应(?!收|付款)`, "gi");
/** Whether two statements in one notation have the same words in the same order, but for their forms. */
const isSameStatement = (claimText, evidenceText) => {
  const isTold = /\b(?:we|our)\b/i.test(evidenceText);
  const claimOfBan = /\bmust not\b/i.test(evidenceText) ? claimText.replace(/\b(?:cannot|may not)\b/gi, "must not") : claimText;
  const named = isTold ? [nameAuthors(claimOfBan.replace(/\bthey\b/gi, "we")), nameAuthors(evidenceText)] : [claimOfBan, evidenceText];
  const [claim, statement] = PASSIVE_PATTERN.test(named[0]) === PASSIVE_PATTERN.test(named[1]) ? named : named.map(makeActive);
  // What a party must do is what it does: "The buyer pays", "The buyer will pay".
  const evidence = /\bmust\b|应/i.test(claim)
    ? statement
    : statement.replace(DUTY_PATTERN, (duty) => (duty === "应" ? "" : /\bwill\b/i.test(claim) ? "will " : "does "));
  const [, did, object] = (isTold && WE_DID_PATTERN.exec(evidence)) || [];
  const passive = did && [...claim.matchAll(WAS_DONE_PATTERN)].find(([, done]) => getStem(done) === getStem(did) && !/s$/i.test(done));

  return isSameText(claim, evidence, isTold) || Boolean(passive && isSameText(claim.replace(passive[0], ""), object, isTold));
};

const MONTH_NAMES = "January February March April May June July August September October November December".split(" ");
const MONTH_SOURCE = `(?:${MONTH_NAMES.join("|")})`;
/** "On 2024-03-05" as the claim has its dates: "on March 5", "in March 2024", "in 2024". */
const shortenDates = (sentence, claimText) => {
  const getForm = /\d{4}-\d\d-\d\d/.test(claimText)
    ? null
    : new RegExp(`\\b${MONTH_SOURCE} \\d{4}\\b`).test(claimText)
      ? (year, month) => `${MONTH_NAMES[month - 1]} ${year}`
      : new RegExp(`\\b${MONTH_SOURCE} \\d{1,2}\\b`).test(claimText)
        ? (_year, month, day) => `${MONTH_NAMES[month - 1]} ${Number(day)}`
        : (year) => year;

  return getForm
    ? sentence.replace(/(?<!\b(?:before|after|than|to|until|within|by)\s|前)(?<!\d)(on\s)?(\d{4})-(\d\d)-(\d\d)(?!\d|\s*[之以]?[前后])/gi, (_match, on, ...date) =>
        `${on ? (/ \d{1,2}$/.test(getForm(...date)) ? "on " : "in ") : ""}${getForm(...date)}`)
    : sentence;
};

// ---- Parts of a sentence

// What a part of a sentence cannot be cited without: a condition, an exception, a limit, a list for both parts.
const LIMIT_PATTERN =
  /\b(?:if|unless|except|excluding|provided|until|once|upon|when|where(?! \w+ (?:is|are|denotes?|represents?)\b)|after|before|during|within|otherwise|only|minimum|maximum|at (?:least|most)|up to|no (?:more|less|later|longer)|subject to|in (?:the )?(?:case|event)|depending|starting|beginning|whether|respectively|later|formerly|previously|instead|prior|consent|approval|permission|notice|cancel(?:led|s)?|void|wrong|false|incorrect|invalid|outdated|expired|superseded|(?:alleg|assum|believ|claim|den[iy]|disput|hypothe|reject|suppos)\w*|not (?:true|correct|right|valid|the case|appl(?:y|ied)|for|if|in|on|when|where|to))\b|(?:^|\W)and\s+not\b|^\W*n?or\b|:/i;
const CLAUSE_START = "(?=(?:the|an?|we|our|all|each|every|its|their)\\b)";
// Not at ", but": what follows can be an exception. Nor at ", with": it can be a condition.
const HEAD_END_PATTERN = new RegExp(
  `\\s*[,;(–—]\\s*(?:and\\s+${CLAUSE_START}|(?:which|who|whose|while|whereas|because|since|although|though|so)\\b|where(?= \\w+ (?:is|are|denotes?|represents?)\\b)|(?:account|achiev|amount|correspond|includ|indicat|lead|mak|outperform|result|show|suggest|yield)ing\\b)|\\s+(?:because|although|though|whereas|so that|and (?:is|are|was|were|has|have|had))\\b`,
  "gi"
);
const TAIL_START_PATTERN = new RegExp(
  `\\s*[,;–—]\\s*(?:(?:and|but|while|whereas|because|since|although|though|so)\\s+${CLAUSE_START}|where\\s+(?=\\w+ (?:is|are|denotes?|represents?)\\b))`,
  "gi"
);
// "In group 2, the dose is 5 mg, and the patients get 3 pills": both clauses hold there.
const SCOPE_START_PATTERN = /^(?:after|among|as|at|by|during|for|from|given|in|of|on|under|with|without)\b/i;
const OPENING_PART_PATTERN =
  /^(?:(?:Although|Though|Whereas|Because|Since|Due to|Despite|Unlike|In contrast to|Besides|Similar to)\b[^,]{3,120},\s*|(?:In order )?To\b[^,]{3,120},\s*(?=we\b)|(?:As \w+ in|According to|In|From) (?:Table|Figure|Section|Sec\.|Fig\.|Appendix) \S+,\s*)/i;
const HAN_LIMIT_PATTERN =
  /[如若倘除但仅只各或未]|至[少多]|直至|否则|直到|前提|条件|情况|情形|期间|超过|不足|不满|满\d|分别|适用|例外|另有|不得|之前|以前|以内|无效|作废|废止|失效|取消|撤销|错误|假设|据称|声称|否认|(?:[的者]|(?<!小)时)\s*$/;
// "签约后10天内，", "自验收之日起，": what the clauses behind it say holds then or there.
const HAN_SCOPE_PATTERN = /^\s*(?:在|对|就|按|经|自|从|当|于|凡|每当|因)|[后前内中起]\s*$/;

// "56 types (e.g., person)", "(NER)", "(see Table 3)", "(BIBREF12)", but not "2 days (or more)"
const EXPLAINING_BRACKET_PATTERN =
  /\s*\((?:(?:e\.g\.|i\.e\.|cf\.|[Ll]ike|[Ff]or example|[Ss]ee|[Ff]igure|[Tt]able|[Ss]ection|[Aa]ppendix|例如|比如|见|参见|以下简称)(?!\p{Script=Latin})[^()]*|(?:BIBREF\d+[,;\s]*)+)\)|(?<!\d[^()]{0,20})\s*\((?=\p{Lu})[\p{L}\d-]*\p{Lu}[\p{L}\d-]*\)/gu;

const DENIED_PATTERN = /\b(?:not|no|never|without)\s+((?:[a-z'-]+\s*){1,3})/gi;
/** "..., and it is not liable for loss of profit" behind "The supplier is liable for damage". */
const deniesPart = (part, rest) => {
  const stems = getStems(part);

  return (
    [...rest.matchAll(DENIED_PATTERN)].some(([, denied]) => [...getStems(denied)].some((stem) => stems.has(stem))) ||
    [...rest.matchAll(/[不无未没](\p{Script=Han})/gu)].some(([, denied]) => part.includes(denied))
  );
};
/** The sentence and the parts of it that say what they say without the rest. */
const listStatements = (sentence, claimText) => {
  const hasLengthOfClaim = (part) => Math.abs(part.length - claimText.length) <= 40 + claimText.length / 2;
  const listParts = () => {
    if (/\brespectively\b|分别/i.test(sentence)) {
      return [];
    }

    if (/\p{Script=Han}/u.test(sentence)) {
      const clauses = sentence.split(/,(?!\d{3})/);
      const isLimit = clauses.map((clause) => HAN_LIMIT_PATTERN.test(clause));
      const isScope = clauses.map((clause) => HAN_SCOPE_PATTERN.test(clause));

      return clauses.flatMap((clause, index) =>
        isLimit.slice(index + 1).some(Boolean)
          ? []
          : [
              clauses.slice(0, index + 1).join(","),
              ...(isLimit.slice(0, index).some(Boolean) || isScope.slice(0, index).some(Boolean) ? [] : [clause]),
            ].filter((part) => hasLengthOfClaim(part) && !deniesPart(part, clauses.slice(index + 1).join(",")))
      );
    }

    const opening = OPENING_PART_PATTERN.exec(sentence)?.[0];

    return [
      ...(opening ? [[sentence.slice(opening.length), opening]] : []),
      ...[...sentence.matchAll(HEAD_END_PATTERN)].map(({ index }) => [sentence.slice(0, index), sentence.slice(index)]),
      ...(SCOPE_START_PATTERN.test(sentence) ? [] : [...sentence.matchAll(TAIL_START_PATTERN)].map((match) => [sentence.slice(match.index + match[0].length), sentence.slice(0, match.index)])),
    ]
      .filter(([part, rest]) => hasLengthOfClaim(part) && !LIMIT_PATTERN.test(rest) && !deniesPart(part, rest))
      .map(([part]) => part);
  };

  return [sentence, sentence.replace(NUMBERING_PATTERN, ""), ...listParts()]
    .flatMap((part) => uniqueValues([part, part.replace(EXPLAINING_BRACKET_PATTERN, "")]))
    .filter(hasLengthOfClaim);
};

const getFirstText = (citation) => CHECKABLE_CITATION_FIELDS.map((field) => normalizeEvidenceText(citation?.[field])).find(Boolean) ?? "";

/**
 * evaluateClaimAgainstCitations, and a second try for a claim it refuses: does a sentence of the sources, or a
 * part of one that stands by itself, say the same word for word, but for the notation (notation.js), the form
 * of the words and an opening such as "Specifically,"? Nothing may be left out or added, so what the word check
 * does not see (who does it, a condition, "may") cannot get lost here.
 */
export const evaluateClaimInAnyWording = (input) => {
  const asWritten = evaluateClaimAgainstCitations(input);

  if (asWritten.supported || asWritten.missingAnchors.some((anchor) => ["substantive_claim", "numeric_scope_limit"].includes(anchor))) {
    return asWritten;
  }

  const sentences = input.citations.flatMap((citation) => buildCitationSupportSentences([{ evidenceText: getFirstText(citation) }]));
  const isSaid = (claim) => {
    const claimText = writeStatement(claim);
    const claimStems = getStems(claimText);

    return sentences.some((written) => {
      const sentence = shortenDates(writeStatement(written), claimText);
      const stems = getStems(sentence);

      return (
        [...claimStems].filter((stem) => stems.has(stem)).length >= claimStems.size * SUPPORT_TOKEN_OVERLAP_THRESHOLD - 1 &&
        listStatements(sentence, claimText).some((statement) => isSameStatement(claimText, statement))
      );
    });
  };

  // As good as a copy: no words but an opening that names no source stand before it.
  return uniqueValues([input.claimText, input.wholeSentence]).some(isSaid)
    ? { ...asWritten, supported: true, tokenOverlap: 1, missingAnchors: [], copyIntroduction: "" }
    : asWritten;
};

import { ABBREVIATIONS, DOTTED_ACRONYM } from "../sentence-splitter.js";
import { extractMeaningfulTokens, normalizeSearchText, replaceHanRadicals } from "../text-utils.js";
import {
  ABBREVIATION_BEFORE_CAPITALS_PATTERN,
  CHINESE_MODALITY_SURFACE_PATTERN,
  CLAIM_LEAD_LABEL_PATTERN,
  CLAUSE_MARK_PATTERN,
  DATE_ABBREVIATION_PATTERN,
  DATE_PATTERN,
  DOTTED_ABBREVIATION_PATTERN,
  FACT_TERM_ALIASES,
  GROUPED_SOURCE_LABEL_PATTERN,
  NAMED_SOURCE_LABEL_PATTERN,
  ROUND_SOURCE_LABEL_PATTERN,
  LINE_MARK_PATTERN,
  MORE_ABBREVIATIONS,
  NEGATIVE_POLARITY_PATTERN,
  NEVER_LAST_ABBREVIATION_PATTERN,
  NO_NEGATION_PATTERN,
  NUMBERED_CLAUSE_PATTERN,
  NUMBERED_ITEM_PATTERN,
  NUMBERED_NAMES_PATTERN,
  NUMBER_MARK_PATTERN,
  NUMBER_PATTERN,
  NUMERIC_CONSTRAINT_PATTERNS,
  PROTECTED_PERIOD,
  REPORTIVE_STATED_WRAPPER_PATTERN,
  SOURCE_LABEL_PATTERN,
  SOURCE_LABEL_CAPTURE_PATTERN,
  TAKES_NO_NUMBER_PATTERN,
  TAKES_NUMBER_PATTERN,
} from "./patterns.js";
import {
  copyArray,
  copyObjectArray,
  memoizeInEvidenceContext,
} from "./evidence-context.js";

const UNICODE_DECIMAL_DIGIT_BASES = [
  0x0660,
  0x06f0,
  0x0966,
  0x09e6,
];

const UNICODE_DECIMAL_DIGIT_PATTERN = new RegExp(
  `[${UNICODE_DECIMAL_DIGIT_BASES.map(
    (base) =>
      `\\u${base.toString(16).padStart(4, "0")}-\\u${(base + 9)
        .toString(16)
        .padStart(4, "0")}`
  ).join("")}]`
);

// A string without any of these digits comes back unchanged, so it skips the
// per-character pass.
const normalizeUnicodeDecimalDigits = (value = "") => {
  if (!UNICODE_DECIMAL_DIGIT_PATTERN.test(value)) {
    return value;
  }

  return [...value].map((character) => {
    const codePoint = character.codePointAt(0);
    const base = UNICODE_DECIMAL_DIGIT_BASES.find(
      (candidate) => codePoint >= candidate && codePoint <= candidate + 9
    );

    return base === undefined ? character : String(codePoint - base);
  }).join("");
};

export const normalizeSemanticText = (value = "") =>
  normalizeUnicodeDecimalDigits(replaceHanRadicals(String(value ?? "")).normalize("NFKC"))
    .replace(/[\u2018\u2019\u02bc\uff07]/g, "'");

/** "3 月 5 日" and "3月5日" are the same text. */
export const dropSpacesBesideHan = (text) => text.replace(/(?<=\p{Script=Han})\s+|\s+(?=\p{Script=Han})/gu, "");

export const normalizeEvidenceText = (value) =>
  normalizeSemanticText(value).trim();

const QUOTED_TEXT_PATTERN = /["“]([^"”]+)["”]/gu;
const REFUTED_QUOTE_SUFFIX_PATTERN =
  /^\s*(?:(?:is|was|remains?)\s+)?(?:false|incorrect|inaccurate|misleading|untrue)\b/i;

export const isRefutedQuotedClaim = ({
  claimText = "",
  supportText = "",
} = {}) => {
  const normalizedClaim = normalizeSearchText(claimText);
  const text = normalizeSemanticText(supportText);

  if (!normalizedClaim || !text) {
    return false;
  }

  QUOTED_TEXT_PATTERN.lastIndex = 0;
  const refuted = [...text.matchAll(QUOTED_TEXT_PATTERN)].some((match) => {
    const quotedText = normalizeSearchText(match[1]);
    const suffix = text.slice((match.index ?? 0) + match[0].length);

    return (
      quotedText === normalizedClaim &&
      REFUTED_QUOTE_SUFFIX_PATTERN.test(suffix)
    );
  });
  QUOTED_TEXT_PATTERN.lastIndex = 0;

  return refuted;
};

export const uniqueValues = (values = []) => [...new Set(values.filter(Boolean))];

export const canonicalizeFactTerm = (term = "") => FACT_TERM_ALIASES.get(term) ?? term;

const ENGLISH_NUMBER_VALUES = new Map([
  ["zero", 0],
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
  ["thirteen", 13],
  ["fourteen", 14],
  ["fifteen", 15],
  ["sixteen", 16],
  ["seventeen", 17],
  ["eighteen", 18],
  ["nineteen", 19],
  ["twenty", 20],
  ["thirty", 30],
  ["forty", 40],
  ["fifty", 50],
  ["sixty", 60],
  ["seventy", 70],
  ["eighty", 80],
  ["ninety", 90],
]);
const ENGLISH_NUMBER_SCALE_VALUES = new Map([
  ["hundred", 100],
  ["thousand", 1_000],
  ["million", 1_000_000],
]);
const ENGLISH_NUMBER_TOKEN_SOURCE = [
  ...ENGLISH_NUMBER_VALUES.keys(),
  ...ENGLISH_NUMBER_SCALE_VALUES.keys(),
].join("|");
const ENGLISH_NUMBER_SEQUENCE_PATTERN = new RegExp(
  `\\b(?:${ENGLISH_NUMBER_TOKEN_SOURCE})(?:(?:[ -]+and)?[ -]+(?:${ENGLISH_NUMBER_TOKEN_SOURCE}))*\\b`,
  "gi"
);
export const ENGLISH_SIMPLE_NUMBER_SOURCE = [
  ...ENGLISH_NUMBER_VALUES.keys(),
].join("|");
const ENGLISH_MIXED_FRACTION_PATTERN = new RegExp(
  `\\b(${ENGLISH_SIMPLE_NUMBER_SOURCE})\\s+and\\s+a\\s+half\\b`,
  "gi"
);
const ENGLISH_DOZEN_PATTERN = new RegExp(
  `\\b(?:a|(${ENGLISH_SIMPLE_NUMBER_SOURCE}))\\s+dozen\\b`,
  "gi"
);
// All that normalizeEnglishNumberWords reads as a number.
export const ENGLISH_NUMBER_WORDS_PATTERN = new RegExp(
  [ENGLISH_MIXED_FRACTION_PATTERN, /\b(?:one[- ]half|a\s+half|half)\b/, ENGLISH_DOZEN_PATTERN, ENGLISH_NUMBER_SEQUENCE_PATTERN].map(({ source }) => source).join("|"),
  "gi"
);
const CHINESE_NUMBER_VALUES = new Map([
  ["零", 0],
  ["〇", 0],
  ["一", 1],
  ["二", 2],
  ["两", 2],
  ["三", 3],
  ["四", 4],
  ["五", 5],
  ["六", 6],
  ["七", 7],
  ["八", 8],
  ["九", 9],
]);
const CHINESE_NUMBER_WITH_UNIT_PATTERN =
  /([零〇一二两三四五六七八九十百千万]{1,12})(?=\s*(?:%|个|人|元|天|小时|分钟|周|年|日|月|次|章|席|项|页))/g;

const parseEnglishIntegerWords = (value = "") => {
  const words = value.toLowerCase().split(/[\s-]+/).filter(Boolean);
  const conjunctionIndexes = words.flatMap((word, index) =>
    word === "and" ? [index] : []
  );

  if (
    conjunctionIndexes.some(
      (index) =>
        !words
          .slice(0, index)
          .some((word) => ENGLISH_NUMBER_SCALE_VALUES.has(word))
    )
  ) {
    return null;
  }

  let total = 0;
  let current = 0;
  let lastScale = Infinity;

  for (const word of words) {
    if (word === "and") {
      continue;
    }
    if (ENGLISH_NUMBER_VALUES.has(word)) {
      current += ENGLISH_NUMBER_VALUES.get(word);
      continue;
    }
    // "one hundred and two hundred", "two thousand and five thousand": two numbers
    if (word === "hundred") {
      if (current >= 100) {
        return null;
      }
      current = (current || 1) * 100;
      continue;
    }
    const scale = ENGLISH_NUMBER_SCALE_VALUES.get(word);

    if (!scale || scale >= lastScale) {
      return null;
    }

    total += (current || 1) * scale;
    current = 0;
    lastScale = scale;
  }

  return total + current;
};

export const parseChineseIntegerWords = (value = "") => {
  if (!/[十百千万]/.test(value)) {
    const digits = [...value].map((character) =>
      CHINESE_NUMBER_VALUES.get(character)
    );

    return digits.every((digit) => digit !== undefined)
      ? Number(digits.join(""))
      : null;
  }

  const smallUnits = new Map([
    ["十", 10],
    ["百", 100],
    ["千", 1_000],
  ]);
  let total = 0;
  let section = 0;
  let pendingDigit = 0;

  for (const character of value) {
    if (CHINESE_NUMBER_VALUES.has(character)) {
      pendingDigit = CHINESE_NUMBER_VALUES.get(character);
      continue;
    }
    if (character === "万") {
      section += pendingDigit;
      total += (section || 1) * 10_000;
      section = 0;
      pendingDigit = 0;
      continue;
    }
    const unit = smallUnits.get(character);

    if (!unit) {
      return null;
    }

    section += (pendingDigit || 1) * unit;
    pendingDigit = 0;
  }

  return total + section + pendingDigit;
};

export const normalizeEnglishNumberWords = (value = "") =>
  String(value ?? "")
    .replace(ENGLISH_MIXED_FRACTION_PATTERN, (match, wholeWord) => {
      const whole = ENGLISH_NUMBER_VALUES.get(String(wholeWord).toLowerCase());
      return Number.isFinite(whole) ? String(whole + 0.5) : match;
    })
    .replace(/\b(?:one[- ]half|a\s+half|half)\b/gi, "0.5")
    .replace(ENGLISH_DOZEN_PATTERN, (match, countWord) => {
      const count = countWord
        ? ENGLISH_NUMBER_VALUES.get(String(countWord).toLowerCase())
        : 1;
      return Number.isFinite(count) ? String(count * 12) : match;
    })
    .replace(ENGLISH_NUMBER_SEQUENCE_PATTERN, readEnglishNumbers);

// "between thirty and sixty" names two numbers, "one hundred and sixty" one.
const readEnglishNumbers = (words) => {
  const parsed = parseEnglishIntegerWords(words);

  if (Number.isFinite(parsed)) {
    return String(parsed);
  }
  for (const { 0: and, index } of words.matchAll(/\s+and\s+/gi)) {
    const [first, second] = [words.slice(0, index), words.slice(index + and.length)];
    const numbers = [first, second].map(parseEnglishIntegerWords);
    // The first figure of "fifty and one hundred thousand" can be 50,000, and that of "two and three hundred" 200.
    const saysScaleOnce =
      (/(?:thousand|million)$/i.test(second) && !/thousand|million/i.test(first)) || (/hundred$/i.test(second) && numbers[0] < 10);

    if (numbers.every(Number.isFinite) && !saysScaleOnce) {
      return numbers.join(and);
    }
  }

  return words;
};

const normalizeChineseNumberWords = (value = "") =>
  String(value ?? "").replace(
    CHINESE_NUMBER_WITH_UNIT_PATTERN,
    (match, numberWords) => {
      const parsed = parseChineseIntegerWords(numberWords);
      return Number.isFinite(parsed) ? String(parsed) : match;
    }
  );

const KNOWN_ABBREVIATIONS = new Set([...ABBREVIATIONS, ...MORE_ABBREVIATIONS]);
// \p{LC}: letters that have a case. The name in "合同由J. Smith签署" starts after 由.
const WORD_WITH_PERIOD_PATTERN = /(?<![\p{LC}\p{N}.])(\p{LC}+(?:\.\p{LC}+)*)\.(?=(\s+)((?:\[\d[\d,;\s–-]*\](?:[,，]?\s(?=\[\d))?)+\S*|\S+)(\s+\S+)?)/gu;
const GOES_ON_PATTERN = /^(?:[\p{Ll}\p{Script=Han}(（]|&\s+\p{Lu}|\[(?:\d|the\s|\p{Lu}[\p{LC}+]*\d\d)|[-–+±~<>≤≥]?[\d\p{Sc}])/u;
const NUMBER_START_PATTERN = /^[-–+±~<>≤≥]?[\d\p{Sc}]/u;
// Also where a comparison answer quotes one: "contract-a states A. Payment is due".
const SENTENCE_START_PATTERN = /(?:^|\n|[.!?;\]]["'”’)*_]*\s|[。！？；]|(?<!\p{LC})states\s)["'“‘(（*_#>•\s-]*$/u;
/** Words that seldom are a surname, and often start a sentence. */
export const STARTS_SENTENCE_PATTERN =
  /^(?:the|this|that|these|those|it|its|they|their|he|his|she|her|we|our|you|your|there|here|then|thus|in|on|at|if|for|from|to|by|with|within|without|as|an?|all|any|some|each|both|most|many|no|not|only|when|where|while|which|what|who|how|why|such|so|but|and|or|also|however|therefore|moreover|furthermore|although|though|albeit|even|because|since|before|after|during|until|under|based|given|finally|specifically|concretely|note)[,，]?$/i;
/** More of that kind. "U.S. Customers" and "U.S. First Lady" go on, so only for a single letter before them. */
export const STARTS_CLAUSE_PATTERN =
  /^(?:access|according|again|among|analys[ei]s|another|applicants|besides|between|cells|children|clients|companies|compared|consider(?:ing)?|costs|customers|data|deliver(?:y|ies)|despite|different|doctors|due|either|employees|every|except|experiments|fees|figure|first(?:ly)?|following|formally|further|hence|ideally|indeed|insurance|instead|interest|lastly|let|loans|more|neither|nevertheless|next|none|notices?|notwithstanding|now|obviously|once|one|other(?:wise)?|overall|participants|patients|payments?|people|please|prices|provided|pursuant|recall|recently|regarding|rent|results|samples|second(?:ly)?|section|see|several|similar(?:ly)?|subject|suppliers|suppose|table|taxes|tenants?|third(?:ly)?|three|two|unless|unlike|upon|users|using|visitors|whether|\p{L}{4,}(?:tion|sion|ility|ality)s?|\p{L}{5,}(?:ally|ately|ingly|ively|ntly|ously))[,，]?$/iu;
// Only those that are no English word: "Company X. Sun exposure is ..."
const COMMON_SURNAME_PATTERN =
  /^(?:Chen|Cheng|Deng|Feng|Gao|Guo|Hu|Huang|Jiang|Li|Liang|Lin|Liu|Luo|Shen|Tang|Wang|Wu|Xie|Xu|Yang|Yu|Zhang|Zhao|Zheng|Zhou|Zhu)(?!\p{L})/u;
const BEFORE_NAME_PATTERN =
  /(?:[\p{L}\p{Co})）]["'”’]*\s+|(?!\p{LC})\p{L}|[,，、&(（–—:：]\s*|\s-\s+|\b(?:19|20)\d\d\s+|\p{Lu}\.-)["'“‘`(（*_]*$/u;
// "Schedule A.", "Rating: B.", "written in C.", "groups A and B.", "A, B and C."
const TAKES_LETTER_PATTERN =
  /(?<![\p{LC}\p{N}])(?:(?:addendum|algorithm|annexe?|answer|apartment|appendix|area|arm|article|attachment|block|building|category|chapter|choice|class|clause|cohort|column|component|condition|corpus|counter|country|dataset|drug|exhibit|experiment|factor|figure|floor|fund|gate|gender|grade|group|hall|hepatitis|influenza|item|label|level|line|location|lot|matrix|method|model|module|note|option|panel|paragraph|part|party|phase|plan|point|product|program|project|protein|rating|region|relation|rider|room|route|row|sample|scenario|schedule|section|series|set|sex|site|size|stage|station|step|suite|(?:sub-?)?task|system|table|team|terminal|test|tier|tranche|treatment|trial|type|unit|variable|variant|vector|version|vitamin|war|ward|warehouse|wing|word|zone)s?\s+|(?:answer|category|choice|class|gender|grade|group|level|option|rating|sex|size|type)s?[:：]\s*|(?:(?:denoted|represented)\s+by|written\s+in)\s+|(?:app|arts?|ch(?:ap)?|cl|eqs?|figs?|paras?|secs?|sect|vols?)\p{Co}\s+|\p{LC}(?:\s*[,，、和或至&–]\s*|\s+(?:and|or|through|to)\s+)(?:(?:and|or)\s+)?)["'“‘`(（*_]*$/iu;
// These stand before a name as well ("the client J. Smith"), so only with the letters that labels begin with.
const TAKES_FIRST_LETTERS_PATTERN =
  /(?<![\p{LC}\p{N}])(?:allele|annotator|bank|batch|borrower|buffer|buyer|client|company|compound|customer|facility|firm|hospital|lane|lender|medium|mixture|node|participant|patient|person|port|school|seller|server|solvent|strain|subject|substance|supplier|user|vendor)s?\s+$/iu;
// "Company X", "Tower B", but "the company X. Huang founded".
const NAMED_BY_LETTER_PATTERN =
  /(?<![\p{LC}\p{N}])(?:Bank|Client|Company|Customer|Firm|Hospital|Loan|Person|School|Supplier|Tower|Vendor)\s+$/u;
// "signed by the Customer Y. Tanaka in 2019", not "... by the Customer Y. Rooms are cleaned daily."
const isNamedParty = ({ after, before, next }) =>
  /(?<![\p{LC}\p{N}])[Tt]he\s+(?:Borrower|Buyer|Client|Customer|Lender|Seller|Supplier|User|Vendor)\s+$/u.test(before) &&
  /^\p{Lu}\p{Ll}+(?<!s)(?:[.;)]?$|\s+(?:and|at|by|for|from|in|on|to|who|with)$)/u.test(next + after);
// "in the U.S.", "holds a B.A.", "Acme S.A.": no initials of the word behind them, which can
// start a sentence ("in the U.S. Customers pay ..."). FOLLOWS_COUNTRY_PATTERN: what follows
// "the U.S." where the sentence goes on, 35 of 35 times in QASPER papers.
const ACRONYM_NOUN_PATTERN = /(?<!\p{LC})(?:the|an?|his|her|their|our|your)\s+$/iu;
const COMPANY_FORM_PATTERN = /^(?:A\.G|B\.V|C\.V|D\.C|K\.K|L\.L\.[CP]|L\.P|M\.D|N\.[AV]|P\.C|P\.L\.(?:L\.)?C|S\.A(?:\.S|\.R\.L)?|S\.L|S\.R\.L)$/;
// "The U.N. Security Council", "The Washington D.C. Council": not a sentence of its own yet.
const ARTICLE_AND_NAMES_PATTERN = /(?<!\p{LC})(?:The|An?|Our|Their|Your)\s+(?:\p{Lu}[^\s.!?;:]*\s+)*$/u;
const FOLLOWS_COUNTRY_PATTERN =
  /^(?:Air|Army|Attorney|Bureau|Census|Coast|Code|Commission|Congress(?:ional)?|Constitution(?:al)?|Council|Court|Dep(?:artmen)?t|Directive|District|Dollar|Embassy|Environmental|Federal|Food|Geological|Government|House|Marines?|National|Navy|News|Parliament|Patent|Postal|President(?:ial)?|Secretary|Securities|Senat(?:e|ors?)|State|Supreme|Treasury)\b/;
const STREET_PATTERN =
  /(?<![\p{L}\p{N}])\d+[a-z]?\s+(?!(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec))(?:[\p{Lu}\d][^\s.,:;]*\s+){1,3}$/u;

// "A. Delivery takes 5 days", "II. Payment is due", "J. Smith signed", "U.S. Customers pay".
// The line below "... in the U.S." can be a heading.
const opensSentence = ({ before, gap, next, word }) =>
  /^(?:\p{Lu}(?:\.\p{Lu})*|[IVX]+)$/u.test(word) &&
  (word.length === 1 || !gap.includes("\n")) &&
  /^["'“‘(（*_]*[\p{L}\p{N}\p{Sc}]/u.test(next) &&
  SENTENCE_START_PATTERN.test(before);

// Not "Smith et al. (2) showed", "The tenant M. (45) paid" or "Acme Inc. (1) and Beta Ltd. (2) agree".
const startsWithItem = ({ after, before, next, word }) =>
  NUMBERED_ITEM_PATTERN.test(next + after) &&
  word !== "al" &&
  !(/^\p{Lu}$/u.test(word) && /^.\d\d/.test(next)) &&
  (/^(?:etc|[ap]\.m)$/i.test(word) || !NUMBERED_NAMES_PATTERN.test(before));

/** "Lease From Acme Inc. (Landlord) To Beta Ltd. (Tenant)" */
export const TITLE_GOES_ON_PATTERN = /^(?:And|As|By|For|From|In|Of|On|Or|To|With)\s+\p{Lu}/u;

// "Acme Inc. (The Service Provider (SP)) (the “Seller”) signed", "ACME INC. (NEW YORK, USA), BETA LTD. AND ...",
// not "... by Acme Inc. (The seller pays the rent.)"
const hasInsertion = ({ rest }) => {
  const [, behind = ""] =
    rest.match(/^(?:\s*[(（](?:[^()（）]|[(（][^()（）]*[)）])*[)）])+\s*([;；]?\s*\p{Ll}|\p{L}+(?:\s+\p{Lu})?|[,，、&/])/u) ?? [];

  return /^(?:[;；]?\s*[\p{Ll}\p{Script=Han}]|[,，、&/])/u.test(behind) ||
    TITLE_GOES_ON_PATTERN.test(behind) || GOES_ON_IN_CAPITALS_PATTERN.test(behind.split(/\s/)[0]);
};

const startsWithMark = (period) => {
  const { after, gap, next, word } = period;

  // "Acme Inc. (i) shall pay the fee and (ii) shall deliver the goods", "Smith et al. [2] 提出了 ..."
  if (
    (/^[(（][ai1][)）]$/.test(next) &&
      /^\s+(?:is|are|was|were|has|have|had|may|must|can(?:not)?|will|shall|should|to|hereby|(?:agree|deliver|grant|own|pay|provide|represent|sell|undertake|warrant)s)$/.test(after)) ||
    (word === "al" && /^(?:\[[\d,;\s–-]+\]|[(（]\d[\d,;\s–-]+[)）])\s*\p{Script=Han}/u.test(next + after))
  ) {
    return false;
  }

  return (
    CLAUSE_MARK_PATTERN.test(next + after) ||
    // At the end of a line it belongs to that line: "... by Smith et al. (12)\n4.2 The seller"
    (!after.includes("\n") && (NUMBERED_CLAUSE_PATTERN.test(next + after) || startsWithItem(period))) ||
    (/^[(（]\p{Lu}[^)）]*$/u.test(next + after) && !hasInsertion(period)) ||
    (gap.includes("\n") && LINE_MARK_PATTERN.test(next))
  );
};

// "J." of "J. Smith", "E." of "E. coli" and "U.S." of "U.S. Army", but not the
// last letter of "Schedule A. Payment is due" or "groups A and B. Patients were".
const isInitial = (period) => {
  const { after, before, gap, next, word } = period;
  const isAcronym = word.length > 1;

  if (!/^\p{Lu}(?:\.\p{Lu})*$/u.test(word) || (isAcronym && gap.includes("\n"))) {
    return false;
  }

  // "E. coli"; "(45)" and "(Head of Sales)" behind "The tenant M.", not "(Payment is due.)"
  if (/^(?:[\p{Ll}(（]|&\s+(?:(?!The\b)\p{Lu}|(?:van|von|de[nr]?)(?!\S)))/u.test(next + after)) {
    return !startsWithMark(period);
  }

  // "the Customer X. Wang": the letter behind such a word is a label, but not before a surname.
  const isNoun = isAcronym
    ? (ACRONYM_NOUN_PATTERN.test(before) || (COMPANY_FORM_PATTERN.test(word) && /(?:\p{Lu}\S*|de)\s+$/u.test(before))) &&
      !SENTENCE_START_PATTERN.test(before.replace(ARTICLE_AND_NAMES_PATTERN, ""))
    : !COMMON_SURNAME_PATTERN.test(next) && !isNamedParty(period) && (TAKES_LETTER_PATTERN.test(before) ||
      (/[A-D]/.test(word) && TAKES_FIRST_LETTERS_PATTERN.test(before)) ||
      (/[A-DX-Z]/.test(word) && NAMED_BY_LETTER_PATTERN.test(before)));

  // "J. K. Smith", "Smith, J. K., ...", but not "listed in Annex A.\nB. Payment is due".
  if (/^\p{Lu}\.[,，]?$/u.test(next)) {
    return !isNoun;
  }

  return (
    /^\p{Lu}[\p{LC}'’-]/u.test(next) &&
    !STARTS_SENTENCE_PATTERN.test(next) &&
    BEFORE_NAME_PATTERN.test(before) &&
    (isAcronym ? !isNoun || FOLLOWS_COUNTRY_PATTERN.test(next) : !isNoun && !STARTS_CLAUSE_PATTERN.test(next))
  );
};

// "ACME INC. SHALL NOT", but not "SELLER IS ACME INC. BUYER IS ..." or "Smith et al. OR was 2.5".
const GOES_ON_IN_CAPITALS_PATTERN =
  /^(?:AND|OR|NOR|IS|ARE|WAS|WERE|BE|MAY|MUST|CAN|CANNOT|WILL|SHALL|HAS|HAVE|HAD|DOES|DISCLAIMS?|MAKES?|WARRANTS?|ASSUMES?|RESERVES?|AGREES?|HEREBY|EXPRESSLY|SPECIFICALLY|FURTHER)$/;
const goesOn = ({ after, next, word }) =>
  (GOES_ON_PATTERN.test(next + after) || (/^[\p{Lu}.]{2,}$/u.test(word) && GOES_ON_IN_CAPITALS_PATTERN.test(next))) &&
  (DOTTED_ACRONYM.test(word) || KNOWN_ABBREVIATIONS.has(word) || KNOWN_ABBREVIATIONS.has(word.toLowerCase()));

// "... Acme Inc.\n(b) The seller ...", "... at 8 a.m.\n2. The seller ...", "etc. 10 days later ...",
// but "Jan. 5.", "5 p.m. 31 December" and "the U.S. 2018 elections" on one line.
const startsNextClause = (period) => {
  const { after, before, gap, next, word } = period;
  const isNewLine = gap.includes("\n");
  const isDate = DATE_ABBREVIATION_PATTERN.test(word) && !/^\d+\.\d/.test(next);

  if (TAKES_NUMBER_PATTERN.test(word) && !TAKES_NO_NUMBER_PATTERN.test(before + word)) {
    // "500 euros VAT incl. (b) The seller ...", "5 kg max. 4.2 The seller ...", not "incl. 8.1 % VAT"
    return (
      /^(?:approx|excl|incl|max|min)$/i.test(word) &&
      (startsWithMark(period) || (NUMBER_MARK_PATTERN.test(next) && /^[\d.)）、]+\s*\p{Lu}\p{Ll}/u.test(next + after)))
    );
  }

  // "Smith et al. 2013"
  if (word === "al" && /^(?:19|20)\d\d(?!\d)/.test(next)) {
    return false;
  }

  return (
    startsWithMark(period) ||
    ((isNewLine || !isDate) && NUMBER_MARK_PATTERN.test(next)) ||
    (!isDate && (isNewLine || !/^(?:\p{Lu}(?:\.\p{Lu})+|[ap]\.m)$/u.test(word)) && NUMBER_START_PATTERN.test(next))
  );
};

// "5 Main St. Payment is due" and "in column Gen. The ...", not "in St. Louis" or "Gen. Smith".
const isNoTitle = ({ before, next, word }) =>
  (/^(?:Col|Dr|Gen|Gov|Mt|Rep|Rev|Sen|St)$/.test(word) && STARTS_SENTENCE_PATTERN.test(next)) ||
  (/^(?:Dr|St)$/.test(word) && STREET_PATTERN.test(before));

const isInsideSentence = (period) => {
  const { after, before, next, rest, word } = period;

  return (
    (((NEVER_LAST_ABBREVIATION_PATTERN.test(word) && !isNoTitle(period)) || goesOn(period)) &&
      !startsNextClause(period)) ||
    // "Max. Weight: 5 kg", "Mon. – Fri."
    (/^(?:Approx|Avg|Dept|Est|Exp|Max|Min)$/.test(word) &&
      (SENTENCE_START_PATTERN.test(before) || /^\p{Lu}\S*[:：]$/u.test(next))) ||
    (/^[-–—]$/.test(next) && [word, after.replace(/[\s.,:]+/g, "")].every((day) => DATE_ABBREVIATION_PATTERN.test(day))) ||
    // "open 9 a.m. - 5 p.m.", "open from 8 a.m. Monday to Friday"
    (/^[ap]\.m$/i.test(word) &&
      /^\s*(?:[-–—]\s*\d{1,2}(?:[:.]\d\d)?\s?[ap]\.?m|(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)days?\s*(?:to|through|[-–—])\s)/i.test(rest)) ||
    (/^nos?$/i.test(word) && /^(?:(?:[A-Za-z]+[-/]?)?\d|of$)/.test(next)) ||
    // "p. 5", not "for 24 h. 10 ml of ..."
    (/^\p{Ll}$/u.test(word) && /^\d/.test(next) && !/\d\s*[dghlmst]$/.test(before + word)) ||
    ABBREVIATION_BEFORE_CAPITALS_PATTERN.test(`${word} ${next}`) ||
    opensSentence(period) ||
    isInitial(period)
  );
};

// Around every cut into sentences, of a claim and of the evidence alike: a cut
// inside "Acme Inc. signed" or "No E. coli was found" leaves two halves that
// are checked without each other, and one of them can be dropped. Only where
// the sentence surely goes on: "Acme Inc. The fee ..." can be two. A single
// capital is the other way round: a name unless something speaks against it.
export const protectAbbreviations = (value = "") => {
  let marked = -1;

  return String(value ?? "").replace(WORD_WITH_PERIOD_PATTERN, (match, word, gap, next, after = "", offset, text) => {
    const start = Math.max(0, offset - 40);
    // With the last period marked here as well: no sentence starts behind "Art." or "Mr.".
    const before =
      marked < start
        ? text.slice(start, offset)
        : `${text.slice(start, marked)}${PROTECTED_PERIOD}${text.slice(marked + 1, offset)}`;

    const rest = text.slice(offset + match.length, offset + match.length + 400);

    if (!isInsideSentence({ after, before, gap, next, rest, word })) {
      return match;
    }

    marked = offset + word.length;
    return `${word}${PROTECTED_PERIOD}`;
  });
};

// "in the U.S. [Source 1] The fee ...", "in the U.S. The fee ...": here it ends one.
const NEXT_SENTENCE_PATTERN = /^(?:\s*(?:\[(?:[Ss]ource|来源)\s*\d+\]\s*)+[A-Z]|\s+([A-Z][a-z]*)(?=[\s,]))/;
const startsNextSentence = (text) => {
  const [match, word] = NEXT_SENTENCE_PATTERN.exec(text) ?? [];

  return Boolean(match) && (!word || STARTS_SENTENCE_PATTERN.test(word));
};

// An answer writes "the U.S. Army" too, so there "U.S." ends a sentence only
// where the next one surely starts. The evidence is also cut where one may start
// (splitSupportSentences).
export const protectDottedAbbreviations = (value = "") =>
  protectAbbreviations(
    String(value ?? "").replace(DOTTED_ABBREVIATION_PATTERN, (match, offset, text) =>
      startsNextSentence(text.slice(offset + match.length, offset + match.length + 80))
        ? match
        : match.replaceAll(".", PROTECTED_PERIOD)
    )
  );

export const restoreProtectedPeriods = (value = "") =>
  String(value ?? "").replaceAll(PROTECTED_PERIOD, ".");

export const normalizeDottedAbbreviationsForTokens = (value = "") =>
  String(value ?? "").replace(DOTTED_ABBREVIATION_PATTERN, (match) =>
    match.replaceAll(".", "")
  );

export const normalizeReportiveWrappersForTokens = (value = "") =>
  String(value ?? "").replace(
    REPORTIVE_STATED_WRAPPER_PATTERN,
    "$1 to be"
  );

export const extractOrderedFactTerms = (value = "") =>
  memoizeInEvidenceContext(
    "extractOrderedFactTerms",
    value,
    () =>
      extractMeaningfulTokens(
        normalizeReportiveWrappersForTokens(
          normalizeDottedAbbreviationsForTokens(normalizeSemanticText(value))
        )
      ).map(canonicalizeFactTerm),
    copyArray
  );

export const extractFactTerms = (value = "") =>
  uniqueValues(extractOrderedFactTerms(value));

// Contracts state a number twice, in words and in digits: "twelve (12) months",
// "thirty (30) days", "5 (five) days", "十二（12）个月". Read naively that is two
// numbers, so no restatement of the fact -- "12 months", "twelve months" --
// could ever match it. When both forms have the same value they are one
// number; when they disagree ("twelve (13)") both are kept, and the claim
// fails as it should.
const DIGIT_NUMBER_SOURCE = "\\d+(?:,\\d{3})*(?:\\.\\d+)?";
const ENGLISH_NUMBER_WORDS_SOURCE = `(?:${ENGLISH_NUMBER_TOKEN_SOURCE})(?:(?:[ -]+and)?[ -]+(?:${ENGLISH_NUMBER_TOKEN_SOURCE}))*`;
const CHINESE_NUMBER_WORDS_SOURCE = "[零〇一二两三四五六七八九十百千万]{1,12}";
const NUMBER_FORM_SOURCE = `(?:${DIGIT_NUMBER_SOURCE}|${ENGLISH_NUMBER_WORDS_SOURCE}|${CHINESE_NUMBER_WORDS_SOURCE})`;
export const PARENTHESIZED_NUMBER_RESTATEMENT_PATTERN = new RegExp(
  `(?<![\\w.,])(${NUMBER_FORM_SOURCE})\\s*\\(\\s*(${NUMBER_FORM_SOURCE})\\s*\\)`,
  "gi"
);

const parseNumberForm = (value = "") => {
  if (/^\d/.test(value)) {
    return Number(value.replaceAll(",", ""));
  }

  return /^[零〇一二两三四五六七八九十百千万]+$/.test(value)
    ? parseChineseIntegerWords(value)
    : parseEnglishIntegerWords(value);
};

export const collapseParenthesizedNumberRestatements = (value = "") =>
  String(value ?? "").replace(
    PARENTHESIZED_NUMBER_RESTATEMENT_PATTERN,
    (match, outside, inside) => {
      const outsideValue = parseNumberForm(outside);

      if (!Number.isFinite(outsideValue) || outsideValue !== parseNumberForm(inside)) {
        return match;
      }

      // Keep the digits as written ("1,000", not "1000") for the extractor.
      return /^\d/.test(outside) ? outside : /^\d/.test(inside) ? inside : outside;
    }
  );

// Memoised by exact input only: the function is not idempotent, and callers
// that run it on its own output keep that second pass.
export const normalizeNumericSyntax = (value = "") =>
  memoizeInEvidenceContext("normalizeNumericSyntax", value, () =>
    computeNormalizeNumericSyntax(value)
  );

const computeNormalizeNumericSyntax = (value = "") => {
  const normalizedSigns = collapseParenthesizedNumberRestatements(
    normalizeSemanticText(value)
  )
    .replace(/(?:\*\*|__|~~|`)/g, "")
    .replace(/[()[\]{}]/g, " ")
    .replace(/[−﹣－]/g, "-")
    .replace(/[＋﹢]/g, "+")
    .replace(/([$€£¥])\s+(?=[+-]?\d)/g, "$1")
    .replace(/([$€£¥])\s*([+-])\s*(?=\d)/g, "$2$1")
    .replace(/([+-])\s*([$€£¥])\s*(?=\d)/g, "$1$2")
    .replace(/([+-])\s+(?=\d)/g, "$1");
  const normalizedWords = normalizeChineseNumberWords(
    normalizeEnglishNumberWords(normalizedSigns)
  );

  return normalizedWords
    .replace(/\b(?:minus|negative)\s+(?=[$€£¥]?\d)/gi, "-")
    .replace(/\b(?:plus|positive)\s+(?=[$€£¥]?\d)/gi, "+")
    .replace(/负\s*(?=[$€£¥]?\d)/g, "-")
    .replace(/正\s*(?=[$€£¥]?\d)/g, "+");
};

export const extractDateValues = (value = "") => {
  const text = normalizeNumericSyntax(value);
  DATE_PATTERN.lastIndex = 0;
  const dates = [...text.matchAll(DATE_PATTERN)].map((match) =>
    normalizeSearchText(match[0])
  );
  DATE_PATTERN.lastIndex = 0;

  return uniqueValues(dates);
};

// Removes the numbers a claim states (they are checked as anchors, not as
// terms). Only a number that stands on its own goes: a digit run inside a word
// ("BIBREF20", "seq2seq", "word2vec", "GPT2", "2nd", "5km", "5ème", "15일")
// is one token to the tokenizer the evidence side uses (text-utils.js: a run of
// non-Han letters, marks and digits), so it stays one term here too, where it
// used to be cut to "bibref" / "seq" and could never be found. A Han character
// is a token of its own, so "15天" still loses its number.
export const stripNumericValueSurfaces = (value = "") => {
  return normalizeNumericSyntax(value).replace(
    /(?<!(?!\p{Script=Han})[\p{L}\p{M}\p{N}])[+-]?[$€£¥]?\d+(?:,\d{3})*(?:\.\d+)?%?(?!(?!\p{Script=Han})[\p{L}\p{M}\p{N}])/gu,
    " "
  );
};

export const stripSourceLabels = (value = "") =>
  String(value ?? "").replace(SOURCE_LABEL_PATTERN, "").trim();

// For text that is read: without the space that the label leaves in "in two steps [Source 1]."
export const removeSourceLabels = (value = "") =>
  stripSourceLabels(value).replace(/(?<=\S)[^\S\n]+(?=[。，；：！？]|[.,;:!?]?(?:\s|$))/g, "");

export const stripClaimLeadLabel = (value = "") =>
  stripSourceLabels(value)
    .replace(/^[-*]\s+/, "")
    .replace(CLAIM_LEAD_LABEL_PATTERN, "")
    .trim();

export const extractSourceRanks = (value = "") =>
  uniqueValues(
    [...String(value ?? "").matchAll(SOURCE_LABEL_CAPTURE_PATTERN)].map(
      (match) => Number(match[1])
    )
  ).filter((rank) => Number.isInteger(rank) && rank > 0);

export const normalizeGroupedSourceLabels = (value = "") =>
  String(value ?? "")
    .replace(ROUND_SOURCE_LABEL_PATTERN, "[$1]")
    .replace(/\[[^[\]]*\]/g, (group) => group.replace(NAMED_SOURCE_LABEL_PATTERN, "$1"))
    .replace(GROUPED_SOURCE_LABEL_PATTERN, (group) =>
      // The pattern admits only source words, separators, and ranks, so every
      // number in the group is a rank, including the bare ones in [Sources 1, 3].
      [...group.matchAll(/\d+/g)]
        .map((match) => `[Source ${match[0]}]`)
        .join(" ")
    );

export const normalizeNumericAnchor = (value = "") => {
  const compact = normalizeNumericSyntax(value)
    .replace(/,/g, "")
    .replace(/^([+-]?)[$€£¥]/, "$1")
    .trim();
  const percentage = compact.endsWith("%");
  const numericValue = Number(percentage ? compact.slice(0, -1) : compact);

  return Number.isFinite(numericValue)
    ? `${numericValue}${percentage ? "%" : ""}`
    : compact.toLowerCase();
};

export const normalizeNumericConstraint = (value = "") => {
  const compact = normalizeNumericSyntax(value)
    .toLowerCase()
    .replace(/,/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const outsideRange =
    /^(?:except(?:ing)?|excluding|outside(?:\s+of)?)\s+/.test(compact);
  const rangeSurface = compact
    .replace(/^(?:except(?:ing)?|excluding|outside(?:\s+of)?)\s+/, "")
    .replace(/^(?:between|from)\s+/, "");
  const range = rangeSurface.match(
    /^([+-]?[$€£¥]?\d+(?:\.\d+)?%?)\s*(?:-|–|—|to|through|and)\s*([+-]?[$€£¥]?\d+(?:\.\d+)?%?)$/
  );

  if (range) {
    return `${outsideRange ? "outside_range" : "range"}:${normalizeNumericAnchor(
      range[1]
    )}:${normalizeNumericAnchor(range[2])}`;
  }

  const numbers = compact.match(/[+-]?[$€£¥]?\d+(?:\.\d+)?%?/g) ?? [];
  const normalizedNumbers = numbers.map(normalizeNumericAnchor);

  if (
    /^(?:at least|at or above|greater than or equal to|higher than or equal to|minimum(?: of)?|no fewer than)\s+(?:about|approx(?:imately)?(?: equal to)?|around|ca\.?|circa|close to|near|roughly)\b/.test(
      compact
    )
  ) {
    return `gte_approx:${normalizedNumbers[0] ?? ""}`;
  }
  if (
    /^(?:up to|at most|at or below|less than or equal to|lower than or equal to|maximum(?: of)?|no more than|limit of|limited to|capped at)\s+(?:about|approx(?:imately)?(?: equal to)?|around|ca\.?|circa|close to|near|roughly)\b/.test(
      compact
    )
  ) {
    return `lte_approx:${normalizedNumbers[0] ?? ""}`;
  }
  if (
    /^(?:more than|greater than|higher than|over|above|exceeding)\s+(?:about|approx(?:imately)?(?: equal to)?|around|ca\.?|circa|close to|near|roughly)\b/.test(
      compact
    ) ||
    /^(?:超过|高于)(?:允许|可以|为|是)?(?:约|大约|大概|近)/.test(compact)
  ) {
    return `gt_approx:${normalizedNumbers[0] ?? ""}`;
  }
  if (
    /^(?:less than|fewer than|lower than|under|below)\s+(?:about|approx(?:imately)?(?: equal to)?|around|ca\.?|circa|close to|near|roughly)\b/.test(
      compact
    ) ||
    /^(?:少于|低于)(?:允许|可以|为|是)?(?:约|大约|大概|近)/.test(compact)
  ) {
    return `lt_approx:${normalizedNumbers[0] ?? ""}`;
  }
  if (
    /^within\s+(?:about|approx(?:imately)?(?: equal to)?|around|ca\.?|circa|close to|near|roughly)\b/.test(
      compact
    )
  ) {
    return `within_approx:${normalizedNumbers[0] ?? ""}`;
  }
  if (
    /^(?:至少|不少于)(?:允许|可以|为|是)?(?:约|大约|大概|近)/.test(
      compact
    )
  ) {
    return `gte_approx:${normalizedNumbers[0] ?? ""}`;
  }
  if (
    /^(?:最多|至多|不超过)(?:允许|可以|为|是)?(?:约|大约|大概|近)/.test(
      compact
    )
  ) {
    return `lte_approx:${normalizedNumbers[0] ?? ""}`;
  }

  if (/^(?:nearly|almost)\b/.test(compact)) {
    return `approx_below:${normalizedNumbers[0] ?? ""}`;
  }
  if (
    /^(?:about|approx(?:imately)?(?:\s+equal\s+to)?|around|ca\.?|circa|close\s+to|near|roughly|[~≈])\s*/.test(
      compact
    ) ||
    /^(?:约|大约|大概|近)(?:为|是)?/.test(compact) ||
    /\b(?:about|approx(?:imately)?|around|circa|roughly)$/.test(compact)
  ) {
    return `approx:${normalizedNumbers[0] ?? ""}`;
  }

  if (
    /^(?:at least|at or above|greater than or equal to|higher than or equal to|minimum(?: of)?|no fewer than)\b/.test(
      compact
    ) ||
    /^(?:至少|不少于)/.test(compact) ||
    /\b(?:at least|no fewer than)$/.test(compact) ||
    /(?:以上|起)$/.test(compact)
  ) {
    return `gte:${normalizedNumbers[0] ?? ""}`;
  }
  if (
    /^(?:up to|at most|at or below|less than or equal to|lower than or equal to|maximum(?: of)?|no more than|limit of|limited to|capped at)\b/.test(
      compact
    ) ||
    /\b(?:or|and)\s+(?:below|fewer|less|lower)$/.test(compact) ||
    /^(?:<=|≤|≦)/.test(compact) ||
    /^(?:最多|至多|不超过)/.test(compact) ||
    /\b(?:max(?:imum)?|tops?|at most|no more than)$/.test(compact) ||
    /(?:以下|以内|内)$/.test(compact)
  ) {
    return `lte:${normalizedNumbers[0] ?? ""}`;
  }
  if (/^within\b/.test(compact)) {
    return `within:${normalizedNumbers[0] ?? ""}`;
  }
  if (
    /^(?:only|just|exactly|equal to)\b/.test(compact) ||
    /\b(?:only|just)$/.test(compact) ||
    compact.startsWith("=") ||
    /^(?:恰好|仅)/.test(compact)
  ) {
    return `eq:${normalizedNumbers[0] ?? ""}`;
  }
  if (/左右$/.test(compact)) {
    return `approx:${normalizedNumbers[0] ?? ""}`;
  }
  if (
    compact.startsWith(">=") ||
    compact.startsWith("≥") ||
    compact.startsWith("≧") ||
    compact.endsWith("+") ||
    /\b(?:or|and)\s+(?:above|greater|higher|longer|more|over)$/.test(compact) ||
    /\b(?:minimum|min)$/.test(compact)
  ) {
    return `gte:${normalizedNumbers[0] ?? ""}`;
  }
  if (
    compact.startsWith(">") ||
    /^(?:more than|greater than|higher than|over|above|exceeding)\b/.test(compact) ||
    /^(?:超过|高于)/.test(compact)
  ) {
    return `gt:${normalizedNumbers[0] ?? ""}`;
  }
  if (
    compact.startsWith("<") ||
    /^(?:less than|fewer than|lower than|under|below)\b/.test(compact) ||
    /^(?:少于|低于)/.test(compact)
  ) {
    return `lt:${normalizedNumbers[0] ?? ""}`;
  }
  if (compact.startsWith("±")) {
    return `plusminus:${normalizedNumbers[0] ?? ""}`;
  }
  if (normalizedNumbers.length === 2) {
    return `range:${normalizedNumbers.join(":")}`;
  }

  return compact;
};

const extractNumericConstraintOccurrences = (value = "") =>
  memoizeInEvidenceContext(
    "extractNumericConstraintOccurrences",
    value,
    () => computeNumericConstraintOccurrences(value),
    copyObjectArray
  );

const computeNumericConstraintOccurrences = (value = "") => {
  const normalizedText = normalizeNumericSyntax(value);
  DATE_PATTERN.lastIndex = 0;
  const dateSpans = [...normalizedText.matchAll(DATE_PATTERN)].map((match) => ({
    end: (match.index ?? 0) + match[0].length,
    index: match.index ?? 0,
  }));
  DATE_PATTERN.lastIndex = 0;
  const overlapsDate = ({ end, index }) =>
    dateSpans.some((date) => index < date.end && end > date.index);
  const candidates = NUMERIC_CONSTRAINT_PATTERNS.flatMap((pattern) => {
    pattern.lastIndex = 0;
    const matches = [...normalizedText.matchAll(pattern)]
      .map((match) => ({
        end: (match.index ?? 0) + match[0].length,
        index: match.index ?? 0,
        normalized: normalizeNumericConstraint(match[0]),
        text: match[0],
      }))
      .filter((candidate) => !overlapsDate(candidate));
    pattern.lastIndex = 0;
    return matches;
  }).sort(
    (left, right) =>
      left.index - right.index ||
      right.end - right.index - (left.end - left.index)
  );
  const selected = [];
  let selectedEnd = -1;

  for (const candidate of candidates) {
    if (candidate.index < selectedEnd) {
      continue;
    }

    selected.push(candidate);
    selectedEnd = candidate.end;
  }

  return selected
    .map((candidate) => {
      const prefixText = normalizedText.slice(
        Math.max(0, candidate.index - 48),
        candidate.index
      );
      const suffixText = normalizedText.slice(
        candidate.end,
        Math.min(normalizedText.length, candidate.end + 48)
      );
      const unconsumedQualifier =
        UNPARSED_NUMERIC_PREFIX_HINT_PATTERN.test(prefixText) ||
        UNPARSED_NUMERIC_SUFFIX_HINT_PATTERN.test(suffixText);

      return unconsumedQualifier
        ? {
            ...candidate,
            normalized: `unknown:${candidate.normalized}`,
          }
        : candidate;
    })
    .sort((left, right) => left.index - right.index);
};

const UNPARSED_NUMERIC_PREFIX_HINT_PATTERN =
  /(?:\b(?:above|almost|approx(?:imately)?|around|at\s+least|at\s+most|at\s+or\s+(?:above|below)|below|cap(?:ped)?\s+at|circa|close\s+to|equal\s+to|except(?:ing)?|exceeding|excluding|fewer\s+than|greater\s+than|higher\s+than|less\s+than|lower\s+than|maximum(?:\s+of)?|minimum(?:\s+of)?|more\s+than|near|nearly|no\s+(?:fewer|more)\s+than|only|outside(?:\s+of)?|over|roughly|under|up\s+to|within)\s*|[~≈]\s*|(?:最多|至多|不超过|至少|不少于|少于|低于|超过|高于|恰好|仅|约|大约|大概|近)(?:允许|可以|为|是)?\s*)$/i;
const UNPARSED_NUMERIC_SUFFIX_HINT_PATTERN =
  /^\s*(?:(?:[a-z]+\s+){0,3}(?:(?:or|and)\s+(?:above|below|fewer|greater|higher|less|longer|lower|more|over)|at\s+least|at\s+most|no\s+(?:fewer|more)\s+than|about|approx(?:imately)?|around|circa|max(?:imum)?|min(?:imum)?|only|roughly|tops?)\b|(?:个?工作日|天|日|周|月|年|小时|分钟|个|人|次|项|元|席|页)?\s*(?:及|或)?(?:以上|以下|以内|左右|内|起))/i;

const copyNumericOccurrences = (occurrences) =>
  occurrences.map((occurrence) => ({
    ...occurrence,
    values: [...occurrence.values],
  }));

export const extractNumericOccurrences = (value = "") =>
  memoizeInEvidenceContext(
    "extractNumericOccurrences",
    value,
    () => computeNumericOccurrences(value),
    copyNumericOccurrences
  );

const computeNumericOccurrences = (value = "") => {
  const normalizedText = normalizeNumericSyntax(value);
  const constraints = extractNumericConstraintOccurrences(normalizedText);
  DATE_PATTERN.lastIndex = 0;
  const dateSpans = [...normalizedText.matchAll(DATE_PATTERN)].map((match) => ({
    end: (match.index ?? 0) + match[0].length,
    index: match.index ?? 0,
  }));
  DATE_PATTERN.lastIndex = 0;
  NUMBER_PATTERN.lastIndex = 0;
  const bareNumbers = [...normalizedText.matchAll(NUMBER_PATTERN)]
    .filter((match) => {
      const index = match.index ?? 0;
      const end = index + match[0].length;

      return !constraints.some(
        (constraint) => index >= constraint.index && end <= constraint.end
      ) && !dateSpans.some((date) => index < date.end && end > date.index);
    })
    .map((match) => {
      const index = match.index ?? 0;
      const end = index + match[0].length;
      const prefixText = normalizedText.slice(Math.max(0, index - 48), index);
      const suffixText = normalizedText.slice(
        end,
        Math.min(normalizedText.length, end + 48)
      );
      const unknownQualifier =
        UNPARSED_NUMERIC_PREFIX_HINT_PATTERN.test(prefixText) ||
        UNPARSED_NUMERIC_SUFFIX_HINT_PATTERN.test(suffixText);
      const normalizedValue = normalizeNumericAnchor(match[0]);

      return {
        end,
        index,
        normalized: unknownQualifier
          ? `unknown:${normalizedValue}`
          : normalizedValue,
        operator: unknownQualifier ? "unknown" : "bare",
        text: match[0],
        type: unknownQualifier ? "numeric_constraint" : "number",
        values: [normalizedValue],
      };
    });
  NUMBER_PATTERN.lastIndex = 0;

  return [
    ...constraints.map((constraint) => ({
      ...constraint,
      operator: constraint.normalized.split(":", 1)[0],
      type: "numeric_constraint",
      values: constraint.normalized.split(":").slice(1),
    })),
    ...bareNumbers,
  ].sort((left, right) => left.index - right.index);
};

export const extractNumericConstraintTexts = (value = "") =>
  uniqueValues(
    extractNumericConstraintOccurrences(value).map(
      (occurrence) => occurrence.text
    )
  );

// normalizeSearchText by exact input in the active evidence context: a claim
// check normalises the same claim, alias, label and evidence sentence strings
// once per citation and per claim.
export const normalizeSearchTextInContext = (value) =>
  typeof value === "string"
    ? memoizeInEvidenceContext("normalizeSearchText", value, () =>
        normalizeSearchText(value)
      )
    : normalizeSearchText(value);

export const includesNormalizedPhrase = (text = "", phrase = "") =>
  (() => {
    const normalizedText = normalizeSearchTextInContext(text);
    const normalizedPhrase = normalizeSearchTextInContext(phrase);

    if (!normalizedPhrase) {
      return false;
    }

    if (/[一-鿿]/.test(normalizedPhrase)) {
      return normalizedText
        .replace(/\s+/g, "")
        .includes(normalizedPhrase.replace(/\s+/g, ""));
    }

    return ` ${normalizedText} `.includes(` ${normalizedPhrase} `);
  })();

export const getChineseModalitySurfaceTerms = (value = "") => {
  CHINESE_MODALITY_SURFACE_PATTERN.lastIndex = 0;
  const matches = String(value ?? "").match(CHINESE_MODALITY_SURFACE_PATTERN) ?? [];
  CHINESE_MODALITY_SURFACE_PATTERN.lastIndex = 0;

  return new Set(matches.flatMap((match) => extractMeaningfulTokens(match)));
};

export const hasNegativePolarity = (value = "") =>
  NEGATIVE_POLARITY_PATTERN.test(normalizeSemanticText(value).replace(NO_NEGATION_PATTERN, " "));

export const getTokenOverlap = ({ claimTerms, supportTerms }) => {
  if (claimTerms.length === 0) {
    return 1;
  }

  const matchedTerms = claimTerms.filter((term) => supportTerms.has(term));

  return Number((matchedTerms.length / claimTerms.length).toFixed(4));
};

export const haveSameValues = (leftValues = [], rightValues = []) => {
  const left = new Set(leftValues);
  const right = new Set(rightValues);

  return (
    left.size === right.size && [...left].every((value) => right.has(value))
  );
};

export const normalizeStructuralClaimLabel = (value = "") =>
  stripSourceLabels(value)
    .replace(/^#{1,6}\s+/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/^\*\*([\s\S]*?)\*\*$/, "$1")
    .replace(/^__([\s\S]*?)__$/, "$1")
    .replace(/\s*(?:[:：]|[-–—]+)\s*$/, "")
    .trim();

export const isAnchorSupported = ({ anchor, rawSupportText = "" } = {}) => {
  if (anchor.type === "numeric_constraint") {
    if (String(anchor.normalized).startsWith("unknown:")) {
      return false;
    }

    return extractNumericConstraintTexts(rawSupportText).some(
      (candidate) =>
        normalizeNumericConstraint(candidate) === anchor.normalized
    );
  }

  if (anchor.type === "number") {
    return (rawSupportText.match(NUMBER_PATTERN) ?? []).some(
      (candidate) =>
        normalizeNumericAnchor(candidate) === normalizeNumericAnchor(anchor.text)
    );
  }

  return includesNormalizedPhrase(rawSupportText, anchor.normalized);
};

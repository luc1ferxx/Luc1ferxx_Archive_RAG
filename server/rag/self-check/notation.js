import { memoizeInEvidenceContext } from "./evidence-context.js";
import { CHECKABLE_CITATION_FIELDS, PROTECTED_PERIOD as PERIOD } from "./patterns.js";
import {
  collapseParenthesizedNumberRestatements,
  normalizeChineseNumberWords,
  normalizeEnglishNumberWords,
  normalizeSemanticText,
  parseChineseIntegerWords,
  protectAbbreviations,
  restoreProtectedPeriods,
} from "./text.js";

// Lists of [pattern, how it is written]. A gap is a space and never a line break: "Fee: 5" and "Million-dollar homes"
// are two lines of a table. PERIOD is one inside a sentence (protectAbbreviations): the one that ends "by 5 Jan."
// or "at 5 p.m." stays, or two sentences would be read as one.
const applyAll = (text, rules) => rules.reduce((current, [pattern, written]) => current.replace(pattern, written), text);
const NUMBER = "\\d+(?:\\.\\d+)?";

const HAN_DIGITS = "零〇一二两三四五六七八九十百";
const FORMAL_HAN_DIGITS = new Map([..."壹贰叁肆伍陆柒捌玖拾佰仟萬圆"].map((digit, index) => [digit, "一二三四五六七八九十百千万元"[index]]));
// "两三" is two or three, "五六" five or six.
const readHanNumber = (value) => (/(?:^|[十百千万])[一二两三四五六七八九]{2}(?:$|[十百千万])/.test(value) ? null : parseChineseIntegerWords(value));

const FIGURES = [
  [/\*\*|`/g, ""],
  // The "one" of it is no figure: "No. 1 is closed".
  [/\bno one\b/gi, "nobody"],
  // "$2.2\%$" in the text of a paper, not "$5 $10" in a table
  [/\$(\d+(?:[.,]\d+)*)(?: ?\\?(%))?\$(?!\d)|\\(?=%)/g, "$1$2"],
  [/(?<![\w.,])\d{1,3}(?:(?:,\d{3})+(?![\d,])|(?: \d{3})* 000(?!\d))/g, (match) => match.replace(/[ ,]/g, "")],
  [/(?<![\w.,])\.(?=\d)/g, "0."],
  [/[壹贰叁肆伍陆柒捌玖拾佰仟萬圆]+/g, (match) => [...match].map((digit) => FORMAL_HAN_DIGITS.get(digit)).join("")],
  [new RegExp(`百分之(?:([${HAN_DIGITS}]+)(?:点([零〇一二三四五六七八九]+))?|(${NUMBER}))`, "g"), (match, whole, decimals, digits) => {
    const value = digits ?? readHanNumber(whole);

    return value === null ? match : `${value}${decimals ? `.${[...decimals].map(parseChineseIntegerWords).join("")}` : ""}%`;
  }],
  [new RegExp(`(?<![\\d几数上${HAN_DIGITS}千万亿] ?)(?:[${HAN_DIGITS}][${HAN_DIGITS}千万]*(?=元)|[${HAN_DIGITS}][${HAN_DIGITS}千]*(?=亿))`, "g"), (match) => readHanNumber(match) ?? match],
];

const MONTHS = "January February March April May June July August September October November December".split(" ");
const WEEKDAYS = "Monday Tuesday Wednesday Thursday Friday Saturday Sunday".split(" ");
const getFullName = (names, name) => names.find((full) => full.slice(0, 3).toLowerCase() === name.slice(0, 3).toLowerCase());
const MONTH =
  `(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)(?!\\p{Script=Latin})${PERIOD}?`;
const DAY = "(\\d{1,2})(?:st|nd|rd|th)?(?![\\d.,]*\\d)";
const DAY_BEFORE_MONTH = `(?<![\\d.,–-])${DAY}(?: of)? ${MONTH}`;
const YEAR = ",? ((?:1[6-9]|2[01])\\d\\d)(?!\\d)";
const WEEKDAY = "(Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?:r?s?|(?:s|nes|rs|ur)?days?)(?!\\p{Script=Latin})";
const writeDate = (year, month, day) => `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
const writeNamedDate = (year, name, day) => writeDate(year, MONTHS.indexOf(getFullName(MONTHS, name)) + 1, day);
// "The tenant may 5 days later ..." and "THE TENANT MAY 5 DAYS LATER ..." name no month.
const isMonth = (name, year) => !/^(?:may|MAY)$/.test(name) || (Boolean(year) && name === "MAY");
// Not "2024年3月5日前" (before): nothing else says that a "2024-03-05" lacks it.
const DATES = [
  [/([零〇一二三四五六七八九]{4})年([一二三四五六七八九十]{1,3})月([一二三四五六七八九十]{1,3})[日号](?! ?[之以]?[前后])/g,
    (_match, ...date) => writeDate(...date.slice(0, 3).map(parseChineseIntegerWords))],
  // "13/01/2024", "01/13/2024", "01.02.2024" (the day is first before periods), but not "01/02/2024"
  [/(?<![\d./-])(\d{1,2})([./-])(\d{1,2})\2((?:19|20)\d\d)(?!\d|[./-]\d)/g, (match, one, mark, two, year) => {
    const [day, month] = Number(two) > 12 ? [two, one] : [one, two];

    return Number(day) <= 31 && Number(month) <= 12 && (mark === "." || Number(day) > 12 || day === month) ? writeDate(year, month, day) : match;
  }],
  [/(?<!\d)(\d{4})(?: ?年 ?(\d{1,2}) ?月 ?(\d{1,2}) ?[日号]|([-/.])(\d{1,2})\4(\d{1,2})(?!\d|\.\d))(?! ?[之以]?[前后])/gu,
    (_match, year, month, day, _mark, otherMonth, otherDay) => writeDate(year, month ?? otherMonth, day ?? otherDay)],
  [new RegExp(`(?<!\\p{Script=Latin})${MONTH} ${DAY}${YEAR}`, "giu"), (match, name, day, year) => (isMonth(name, year) ? writeNamedDate(year, name, day) : match)],
  [new RegExp(`${DAY_BEFORE_MONTH}${YEAR}`, "giu"), (match, day, name, year) => (isMonth(name, year) ? writeNamedDate(year, name, day) : match)],
  [new RegExp(`(?<!\\p{Script=Latin})${MONTH} ${DAY}`, "giu"), (match, name, day) => (isMonth(name) ? `${getFullName(MONTHS, name)} ${day}` : match)],
  [new RegExp(DAY_BEFORE_MONTH, "giu"), (match, day, name) => (isMonth(name) ? `${getFullName(MONTHS, name)} ${day}` : match)],
  [new RegExp(`(?<!\\p{Script=Latin})${MONTH}${YEAR}`, "giu"), (match, name, year) => (isMonth(name) ? `${getFullName(MONTHS, name)} ${year}` : match)],
  // In one word: "Monday and Friday" is not "Monday to Friday".
  [new RegExp(`(?<!\\p{Script=Latin})${WEEKDAY}${PERIOD}? ?(?:[-–—]|to|through|until) ?${WEEKDAY}${PERIOD}?`, "giu"),
    (_match, from, to) => `${getFullName(WEEKDAYS, from)}to${getFullName(WEEKDAYS, to)}`],
  [/(?<![\w.,/-])((?:1[89]|20)\d\d)[-–—](?=(?:1[89]|20)\d\d(?![\w/-]|[.,]\d))/g, "$1 to "],
];

const SCALES = new Map([
  ["k", 1e3], ["thousand", 1e3], ["m", 1e6], ["mn", 1e6], ["million", 1e6], ["b", 1e9], ["bn", 1e9], ["billion", 1e9], ["trillion", 1e12],
  ["千", 1e3], ["万", 1e4], ["亿", 1e8],
]);
const writeScale = (_match, sign, number, scale) => `${sign}${Number((number * SCALES.get(scale.toLowerCase())).toPrecision(15))}`;
// "20 thousand", "$5m", "20k", "50万". Not "5 to 7 thousand", where the first figure has the scale as well, "HK$5 million",
// "1万2千" and "3亿5000万", nor "3M masks", "a 10K report" and "5 m", which are no amounts.
const AMOUNTS = [
  [new RegExp(`(?<![\\w.,-]|\\d ?(?:[-–—~至到]|to|and|or) ?|(?:[A-RT-Z]|(?<!U)S)\\$ ?)()(${NUMBER})[ -]?(thousand|million|billion|trillion|bn)(?!\\p{L})`, "giu"), writeScale],
  [new RegExp(`(?<![A-RT-Z]|(?<!U)S)([$€£¥] ?)(${NUMBER})(k|m|b| ?mn| ?bn)(?![\\p{L}\\p{N}])`, "giu"), (match, sign, number, scale) => writeScale(match, sign, number, scale.trim())],
  [new RegExp(`(?<![\\w.,-])()(${NUMBER})(k)(?![\\p{L}\\p{N}])`, "gu"), writeScale],
  [new RegExp(`(?<![\\w.,-]|[万亿] ?|\\d ?[~至到] ?)()(${NUMBER}) ?([万亿]|千(?=元))(?![\\d${HAN_DIGITS}千万亿])`, "gu"), writeScale],
];

// "5 percent", "500 euros", "EUR 500". "$500" can be Canadian dollars and "20 pounds" a weight.
const CURRENCIES = [
  ["US$", "USD", `USD|(?:US|U\\.S[.${PERIOD}]) dollars?|美元`], ["$", "", "dollars?"], ["€", "EUR", "EUR|euros?|欧元|€"], ["£", "GBP", "GBP|pounds? sterling|英镑"],
].flatMap(([sign, before, behind]) => [
  ...(before ? [[new RegExp(`(?<!\\w)${before} ?(?=\\d)`, "gu"), () => sign]] : []),
  // Not "500 USD vendors", which counts vendors.
  [new RegExp(`(?<![\\w$€£¥.,-])(${NUMBER})[ -]?(?:${behind})(?!\\p{Script=Latin}| (?!plus|less|unless|gross|this|across)\\p{L}{3,}s(?!\\p{L})|\\d)`, "giu"), (_match, number) => sign + number],
]);
const YUAN = [
  [new RegExp(`(?:人民币|(?<!\\w)(?:RMB|CNY)) ?¥? ?(${NUMBER})(?: ?元)?`, "gu"), "$1元"],
  [new RegExp(`(?<![\\w$€£¥.,-])(${NUMBER}) ?(?:RMB|CNY|yuan|renminbi)(?!\\p{Script=Latin})`, "giu"), "$1元"],
  [/元整/g, "元"],
];
// Next to Chinese text "¥" is the yuan.
const writeYuan = (text) => (/\p{Script=Han}/u.test(text) && !/日元|円|[ぁ-ヿ]/.test(text) ? text.replace(new RegExp(`¥ ?(${NUMBER})(?: ?元)?`, "g"), "$1元") : text);

// "5 p.m." is written "17:00": in "5:00 p.m." there is a "5:00" as well.
const writeTime = (hour, minutes = "00") => (hour > 12 ? `${hour}:${minutes}` : `${hour || 12}:${minutes} ${hour === 12 ? "p" : "a"}.m.`);
const TIMES = [
  // "8 AM", not "50 pM" or "74 pm" (picometres)
  [new RegExp(`(?<![\\d:.])(0?[1-9]|1[0-2])(?:[:.]([0-5]\\d))? ?(?:([ap])\\.? ?m|([AP])\\.? ?M)(?![\\p{L}\\p{N}])${PERIOD}?`, "gu"),
    (_match, hour, minutes, lower, upper) => writeTime((hour % 12) + (/p/i.test(lower ?? upper) ? 12 : 0), minutes)],
  [/(?:(上午|早上)|下午|晚上(?= ?(?:[6-9]|1[01])(?!\d))) ?(\d{1,2})(?::([0-5]\d)|点钟?(?:(半)|(\d{1,2})分)?整?)(?![\d:])/gu,
    (match, morning, hour, minutes, half, otherMinutes) =>
      hour < 12 ? writeTime(Number(hour) + (morning ? 0 : 12), half ? "30" : (minutes ?? otherMinutes?.padStart(2, "0"))) : match],
];
// "17:30" says that a "9:00" next to it is in the morning, but not in "02:00 to 05:00 PM and 17:30".
const is24HourClock = (text) => /(?<![\d:.])(?:1[3-9]|2[0-3]):[0-5]\d(?![\d:])/.test(text) && !/\d ?[ap]\.? ?m(?!\p{L})/iu.test(text);
const BARE_TIME = [/(?<![\d:.])([01]?\d|2[0-3]):([0-5]\d)(?![\d:]| [ap]\.m)/g, (_match, hour, minutes) => writeTime(Number(hour), minutes)];
const writeTimes = (text) =>
  applyAll(text, [...TIMES, ...(is24HourClock(text) ? [BARE_TIME] : []), [/(?<=:\d\d(?: [ap]\.m\.)?) ?[-–—] ?(?=\d)/g, " to "]]);

const UNITS = [
  ["kg", "kgs?|kilos?|kilograms?|公斤|千克"], ["mg", "mg|milligrams?|毫克"], ["g", "grams?"], ["km", "kms?|kilomet(?:er|re)s?|公里|千米"],
  ["cm", "cm|centimet(?:er|re)s?|厘米"], ["mm", "mm|millimet(?:er|re)s?|毫米"], ["m2", `m2|sq[.${PERIOD}]? ?m|square met(?:er|re)s?|平方米|平米`],
  ["GB", "GB|gigabytes?"], ["MB", "MB|megabytes?"], ["TB", "TB|terabytes?"], ["hours", "hrs?|hours?"], ["minutes", "mins?|minutes?"],
  ["seconds", "secs?|seconds?"], ["ms", "ms|milliseconds?"],
].map(([unit, names]) => [new RegExp(`(?<=\\d)[ -]?(?:${names})(?!\\p{Script=Latin}|\\d)${PERIOD}?`, "giu"), ` ${unit}`]);

// "five percent (5%)" says it twice, "five percent (4%)" does not.
const SAID_TWICE = [new RegExp(`(?<![\\w.])((?:US)?[$€£¥]?${NUMBER}[%元]?)((?: \\p{L}+)?) ?\\(\\1(?:\\2)?\\)`, "gu"), "$1$2"];
const BEFORE_NUMBER = `(?= ?(?:US)?[$€£¥]?\\d)`;
const QUANTITIES = [
  [/(?<=\d)\.0+(?= ?[%元])|(?<=[$€£¥]\d+)\.00(?!\d)/g, ""],
  [/(?<=\d)[ -]?(?:%|(?:percent|per cent|pct)(?!\p{L}))/giu, "%"],
  SAID_TWICE,
  // "80% to 85%", "80 to 85%", "80-85%", and "5-7天"
  [/(?<=\d)% ?(?:to|[-–—至到]) ?(?=\d[\d.]*%)/g, "% to "],
  [/(?<![\w.,-])(\d[\d.]*)(?: to |[-–—至到])(?=\d[\d.]*%)/g, "$1% to "],
  [/(?<![\w.,-])(\d[\d.]*)[-–—~到](?=\d[\d.]* ?\p{Script=Han})/gu, "$1至"],
  [new RegExp(`\\b(?:(?:no|not) (?:less|fewer) than|a minimum of|(?<!\\d ?)min(?:imum|[.${PERIOD}])?)${BEFORE_NUMBER}`, "gi"), "at least"],
  [new RegExp(`\\b(?:(?:no|not) more than|not (?:to exceed|exceeding)|a maximum of|max(?:imum|[.${PERIOD}])?)${BEFORE_NUMBER}`, "gi"), "at most"],
  [new RegExp(`\\bapprox[.${PERIOD}]?${BEFORE_NUMBER}`, "gi"), "approximately"],
  [new RegExp(`不得?(?:少于|低于|小于)${BEFORE_NUMBER}`, "g"), "至少"],
  [new RegExp(`(?:不得?(?:超过|多于|高于|大于)|至多)${BEFORE_NUMBER}`, "g"), "最多"],
  [/(?:为 ?)?(?<![\w.,第])(\d[\d.]* ?(?:%|\p{Script=Han}{1,2}))以上/gu, "至少$1"],
  // Within so many days, not until a day of the month
  [/(?<=(?<!月 ?)(?<!\d)\d+) ?日(?=[以之]?内)/g, "天"],
];

const WORDS = [
  // "5 euros a month", but not "5 euros a month after the delivery"
  [/(?<=(?:[$€£¥]\d[\d.]*|\d[%元]|\d (?:hours|days|times)|\b(?:once|twice)) ?)(?:\/ ?|(?<= )(?:an?|each|every) )(?=(?:hour|day|week|month|quarter|year)\b(?! (?:after|before|later|ago|earlier|off|from|apart|in advance)\b))/gi, " per "],
  [new RegExp(`(?<=\\d%) ?(?:per annum\\b|p\\.a\\b${PERIOD}?)`, "gi"), " per year"],
  [/\bwon't\b/gi, "will not"],
  [/\bcan(?:'t| not(?! only))\b/gi, "cannot"],
  [/(?<=\p{L})n't\b/giu, " not"],
  [/\b(?:shall not|(?:is|are) (?:not (?:allowed|permitted)|forbidden|prohibited) to)\b/gi, "must not"],
  [/\b(?:need not|(?:do|does) not (?:have|need) to|(?:is|are) not required to)\b/gi, "is not required to"],
  [/\b(?:is|are) (?:allowed|permitted) to\b/gi, "may"],
  // "Nobody has to pay" is not "nobody must pay".
  [/(?<!\b(?:no|not|nobody|none|never|neither|nor|nothing|without)\b[^.!?\n]{0,200})\b(?:has|have) to\b/gi, "must"],
  [/\bsuch as\b/gi, "like"],
  [/(?<=\p{L}) & (?=\p{L})/gu, " and "],
  [/(?<=[方人员工户商者])应(?![当该收付届])|(?<=[方人员工户商者])必须/g, "应当"],
  [/(?<=[方人员工户商者])可(?![以能用靠见观行])/g, "可以"],
  [/每个(?=月)/g, "每"],
  [/(?<=周[一二三四五六日])(?:到|[-–—~])(?=周)/g, "至"],
];
// The same word in British and American English, and with and without its hyphen.
const SPELLINGS = [
  [/(?<=\p{L}{3})our(?=(?:s|ed|ing|able|ite|ites|ful|hood|ly|al)?\b)/giu, "or"],
  [/(?<=\p{L}{3}i|\p{L}aly)s(?=(?:e[ds]?|ers?|ing|ations?)\b)/giu, "z"],
  [/(?<=cent|met|lit|theat|fib)re(?=s?\b)/gi, "er"],
  [/(?<=\b(?:lic|def|off))ence(?=s?\b)/gi, "ense"],
  [/(?<=(?:label|model|travel|cancel|signal|channel|level|total))l(?=(?:ed|ing|ers?)\b)/gi, ""],
  [/(?<=\b(?:cata|dia)log)ue(?=s?\b)|(?<=\bprogram)me(?=s?\b)/gi, ""],
  [/\bgrey(?=s?\b)/gi, "gray"],
  [/\b(pre|bi|multi|hyper|semi|sub|fine)-(?=\p{Ll}{4})/giu, "$1"],
  [/\bdata set(?=s?\b)/gi, "dataset"],
];

/**
 * One way to write what can be written in several: "5 percent" and "5%", "$5 million" and "5,000,000 dollars",
 * "5 March 2024" and "2024-03-05", "8 AM" and "8:00 a.m.". Claim and source are read like this to compare
 * them; no text is shown this way.
 */
export const writeOneWay = (value = "") =>
  memoizeInEvidenceContext("writeOneWay", value, () => {
    const text = protectAbbreviations(collapseParenthesizedNumberRestatements(normalizeSemanticText(value)).replace(/[^\S\n]+/g, " "));
    // The dates before the number words: "five June 2024 deliveries" are not of June 5. The amounts before them for
    // "$5 million", and behind them for "two billion".
    const digits = normalizeChineseNumberWords(normalizeEnglishNumberWords(applyAll(text, [...FIGURES, ...DATES, ...AMOUNTS])));
    const amounts = writeYuan(applyAll(digits, [SAID_TWICE, ...AMOUNTS, ...CURRENCIES, ...YUAN]));

    return restoreProtectedPeriods(applyAll(writeTimes(amounts), [...QUANTITIES, ...UNITS, ...WORDS, ...SPELLINGS]));
  });

// What an answer puts before a statement without saying anything: no cause ("Therefore,"), no order ("Finally,"),
// no sum ("Overall,"), and no document by its kind ("According to the contract,"), which can be the wrong one.
const OPENING_PATTERN = new RegExp(
  `^(\\s*(?:[-*•]\\s+)?)(?:(?:specifically|in particular|additionally|in addition|furthermore|moreover|also|(?:according to|based on) (?:the |this )?(?:(?:provided|given|retrieved|cited|available) )?(?:evidence|documents?|texts?|sources?|passages?|excerpts?|context|information)(?: provided)?),\\s*|(?:具体来说|具体而言|此外|另外|(?:根据|按照)(?:所)?(?:提供的)?(?:文档|文件|资料|来源|材料|文本|原文|证据)(?:的?内容)?)[，,]\\s*)+`,
  "i"
);
const writeClaim = (text) => writeOneWay(text.replace(OPENING_PATTERN, "$1"));

// "The authors use ..." says of a paper what it says itself with "we", if it does not speak of other authors, nor quotes.
const readAsAuthors = (text) =>
  /\bauthors?\b/i.test(text)
    ? text
    : text.split(/(["“][^"“”\n]*["”])/).map((part, index) => (index % 2 ? part : applyAll(part, [[/\bwe\b/gi, "the authors"], [/\bour\b/gi, "their"]]))).join("");
const writeCitation = (citation, isOfAuthors) => ({
  ...citation,
  ...Object.fromEntries(
    CHECKABLE_CITATION_FIELDS.filter((field) => citation?.[field]).map((field) => {
      const text = writeOneWay(citation[field]);

      return [field, isOfAuthors ? readAsAuthors(text) : text];
    })
  ),
});

/** What evaluateClaimAgainstCitations reads, with claim and sources in one notation. */
export const writeClaimInputOneWay = ({ claimText, wholeSentence = claimText, citations, documentLabelCitations, ...input }) => {
  // Not "They asked the authors to rate it".
  const isOfAuthors = /(?:^\W*|, )the authors\b/i.test(claimText);
  const write = (citation) => writeCitation(citation, isOfAuthors);

  return { ...input, claimText: writeClaim(claimText), wholeSentence: writeClaim(wholeSentence), citations: citations.map(write), documentLabelCitations: documentLabelCitations.map(write) };
};

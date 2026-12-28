import { memoizeInEvidenceContext } from "./evidence-context.js";
import { normalizeEnglishNumberWords, normalizeSemanticText, parseChineseIntegerWords } from "./text.js";

const NUMBER = "\\d+(?:,\\d{3})*(?:\\.\\d+)?";
const readHanNumber = (value) => parseChineseIntegerWords(value) ?? value;

// "20 thousand", "$5m", "20k", "7B", "50万", but not "5 m" or "5m", which can be metres.
const SCALES = new Map([
  ["k", 1e3], ["thousand", 1e3], ["m", 1e6], ["mn", 1e6], ["mio", 1e6], ["million", 1e6],
  ["b", 1e9], ["bn", 1e9], ["billion", 1e9], ["trillion", 1e12], ["千", 1e3], ["万", 1e4], ["亿", 1e8],
]);
const SCALED_NUMBER_PATTERNS = [
  new RegExp(`(?<![\\w.,])()(${NUMBER})[\\s-]?(thousand|million|billion|trillion|mio|mn|bn)(?!\\p{L})`, "giu"),
  new RegExp(`([$€£¥]\\s?)(${NUMBER})\\s?(k|m|bn?)(?![\\p{L}\\p{N}])`, "giu"),
  new RegExp(`(?<![\\w.,])()(${NUMBER})([kKMB])(?![\\p{L}\\p{N}])`, "gu"),
  new RegExp(`(?<![\\w.,])()(${NUMBER})\\s?([千万亿])`, "gu"),
];
const writeScalesOut = (text) =>
  SCALED_NUMBER_PATTERNS.reduce(
    (current, pattern) =>
      current.replace(pattern, (_match, sign, number, scale) =>
        `${sign}${Number((Number(number.replaceAll(",", "")) * SCALES.get(scale.toLowerCase())).toPrecision(15))}`),
    text
  );

const CURRENCIES = [
  ["$", "US\\$|USD", "USD|(?:US|U\\.S\\.)\\s?dollars?|dollars?|美元"],
  ["€", "EUR", "EUR|euros?|欧元|€(?!\\s?\\d)"],
  ["£", "GBP", "GBP|pounds?(?:\\s+sterling)?|英镑"],
  ["¥", "RMB|CNY|人民币", "RMB|CNY|yuan|renminbi|元整?"],
].flatMap(([sign, before, behind]) => [
  [new RegExp(`(?<![\\w$€£¥])(?:${before})\\s?[${sign}]?\\s?(?=\\d)`, "giu"), () => sign],
  // Not "500 USD vendors", which counts vendors.
  [new RegExp(`(?<![\\w$€£¥.,])[${sign}]?(${NUMBER})\\s?(?:${behind})(?!\\p{Script=Latin}|\\s\\p{L}{3,}s(?!\\p{L}))`, "giu"), (_match, number) => sign + number],
]);

const MONTHS = "January February March April May June July August September October November December".split(" ");
const MONTH =
  "(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)(?!\\p{L})\\.?";
const DAY = "(\\d{1,2})(?:st|nd|rd|th)?(?![\\d.,]*\\d)";
const DAY_BEFORE_MONTH = `(?<![\\d.,–-])${DAY}(?:\\s+day)?(?:\\s+of)?\\s+${MONTH}`;
const YEAR = ",?\\s+((?:1[6-9]|2[01])\\d\\d)(?!\\d)";
const getMonthNumber = (name) => MONTHS.findIndex((month) => month.slice(0, 3) === `${name[0].toUpperCase()}${name.slice(1, 3).toLowerCase()}`) + 1;
const writeDate = (year, month, day) => `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
// "The tenant may 5 days later ..." and "THE TENANT MAY 5 DAYS LATER ..." name no month.
const isMonth = (name, year) => !/^(?:may|MAY)$/.test(name) || (Boolean(year) && name === "MAY");
const DATES = [
  [/(?<!\d)(\d{4})(?:\s?年\s?(\d{1,2})\s?月\s?(\d{1,2})\s?[日号]|([-/.])(\d{1,2})\4(\d{1,2})(?![\d.]))/gu,
    (_match, year, month, day, _mark, otherMonth, otherDay) => writeDate(year, month ?? otherMonth, day ?? otherDay)],
  [/(?<!\d)(?:(\d{4})\s?年\s?)?(1[0-2]|[1-9])\s?月(?:\s?(\d{1,2})\s?[日号])?/gu,
    (match, year, month, day) => (year || day ? `${MONTHS[month - 1]} ${day ?? year}` : match)],
  [new RegExp(`(?<!\\p{L})${MONTH}\\s+${DAY}${YEAR}`, "giu"),
    (match, name, day, year) => (isMonth(name, year) ? writeDate(year, getMonthNumber(name), day) : match)],
  [new RegExp(`${DAY_BEFORE_MONTH}${YEAR}`, "giu"),
    (match, day, name, year) => (isMonth(name, year) ? writeDate(year, getMonthNumber(name), day) : match)],
  [new RegExp(`(?<!\\p{L})${MONTH}\\s+${DAY}`, "giu"),
    (match, name, day) => (isMonth(name) ? `${MONTHS[getMonthNumber(name) - 1]} ${day}` : match)],
  [new RegExp(DAY_BEFORE_MONTH, "giu"),
    (match, day, name) => (isMonth(name) ? `${MONTHS[getMonthNumber(name) - 1]} ${day}` : match)],
  [new RegExp(`(?<!\\p{L})${MONTH}${YEAR}`, "giu"),
    (match, name, year) => (isMonth(name) ? `${MONTHS[getMonthNumber(name) - 1]} ${year}` : match)],
];

const writeTime = (hour, minutes, half) => `${hour % 12 || 12}${Number(minutes ?? 0) ? `:${minutes}` : ""} ${half}.m.`;
// "17:30" says that a "9:00" next to it is in the morning.
const CLOCK_OF_24_HOURS_PATTERN = /(?<![\d:.])(?:1[3-9]|2[0-3]|0\d):[0-5]\d(?![\d:])/;
const TIMES = [
  [/(?<![\d:.])(\d{1,2})(?:[:.](\d\d))?\s?([ap])\.?\s?m(?![\p{L}\p{N}])\.?/giu,
    (_match, hour, minutes, half) => writeTime(hour, minutes, half.toLowerCase())],
  [/(?<![\d:.])(\d{1,2})(?:\s?点钟?(?:(半)|(\d{1,2})分)?整?|\s?o'clock)(?!\p{Script=Latin}|\p{N})/giu,
    (_match, hour, half, minutes) => `${hour}:${half ? "30" : String(minutes ?? 0).padStart(2, "0")}`],
  [/(?:(上午|早上|凌晨)|下午|晚上)\s?(\d{1,2}):(\d\d)(?![\d:])/gu,
    (match, morning, hour, minutes) => (Number(hour) < 12 ? writeTime(hour, minutes, morning ? "a" : "p") : match)],
];
const write24HourTimes = (text) =>
  CLOCK_OF_24_HOURS_PATTERN.test(text)
    ? text.replace(/(?<![\d:.])([01]?\d|2[0-3]):([0-5]\d)(?![\d:]|\s?[ap]\.?m)/g, (_match, hour, minutes) =>
        writeTime(hour, minutes, hour < 12 ? "a" : "p"))
    : text;

const UNITS = [
  ["kg", "kg|kgs|kilos?|kilograms?|公斤|千克"], ["g", "grams?"], ["mg", "mg|milligrams?|毫克"],
  ["km", "km|kms|kilomet(?:er|re)s?|公里|千米"], ["cm", "cm|centimet(?:er|re)s?|厘米"], ["mm", "mm|millimet(?:er|re)s?|毫米"],
  ["m2", "m2|sqm|sq\\.?\\s?m|square\\s+met(?:er|re)s?|平方米|平米"],
  ["gb", "gb|gigabytes?"], ["mb", "mb|megabytes?"], ["tb", "tb|terabytes?"],
  ["hours", "hrs?|hours?"], ["minutes", "mins?|minutes?"], ["seconds", "secs?|seconds?"], ["ms", "ms|msecs?|milliseconds?"],
].map(([unit, names]) => [new RegExp(`(?<=\\d)[\\s-]?(?:${names})(?!\\p{Script=Latin}|\\d)`, "giu"), ` ${unit}`]);

const ORDINALS = "first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth".split(" ");
const FORMAL_HAN_DIGITS = new Map([..."壹贰叁肆伍陆柒捌玖拾佰仟"].map((digit, index) => [digit, "一二三四五六七八九十百千"[index]]));

const NUMBERS = [
  // "$2.2\%$" in the text of a paper
  [/\$(\d+(?:[.,]\d+)*)(?:\s?\\?(%))?\$|\\(?=%)/g, "$1$2"],
  // "20 000", "20, 000"
  [/(?<![\d.,])\d{1,3}(?:,? \d{3})*,? 000(?!\d)/g, (match) => match.replace(/[, ]/g, "")],
  [/(?<![\d.,])\d{1,3}(?:,\d{3})+(?!\d|,\d)/g, (match) => match.replaceAll(",", "")],
  [/(?<![\w.,])\.(?=\d)/g, "0."],
  [/[壹贰叁肆伍陆柒捌玖拾佰仟]+/g, (match) => [...match].map((digit) => FORMAL_HAN_DIGITS.get(digit)).join("")],
  [/(?<![一二三四五六七八九十百])([一二三四五六七八九十百]+|\d+)分之([零〇一二两三四五六七八九十百]+|\d+(?:\.\d+)?)/g,
    (_match, whole, part) => `${readHanNumber(part)}${whole === "百" ? "%" : `/${readHanNumber(whole)}`}`],
];
const SHARES = [
  [/(\d)[\s-]*(?:%|(?:percent|per\s+cent|pct)(?!\p{L}))/giu, "$1%"],
  [/(?<![\w./])(?:a|(\d))[\s-](?:(third|fourth|fifth|tenth)|quarter)s?(?=\s+of\b)/gi,
    (_match, count, part) => `${count ?? 1}/${part ? ORDINALS.indexOf(part.toLowerCase()) + 1 : 4}`],
];
const ORDINAL = [/(?<![\w.])(1st|2nd|3rd|[4-9]th|1[0-2]th)(?!\w)/g, (match) => ORDINALS[Number.parseInt(match, 10) - 1]];

export const CONTRACT_PARTY =
  "buyer|seller|purchaser|vendor|tenant|landlord|lessee|lessor|licensee|licensor|borrower|lender|employee|employer|contractor|supplier|customer|client|provider|part(?:y|ie)|agent";
const PARTY = `${CONTRACT_PARTY}|member|user|student|guest|visitor|passenger|participant|applicant`;
// The same duty, ban or right. "May not" is a ban for a party; "this may not hold" means "perhaps not".
const MODALS = [
  [/\bwon't\b/gi, "will not"],
  [/\b(?:can't|can not)\b/gi, "cannot"],
  [/(?<=\b(?:do|does|did|is|are|was|were|has|have|had|would|should|could|must|need))n't\b/gi, " not"],
  [/\b(?:do|does|did) not (?:have|need) to\b|\b(?:is|are) not (?:required|obliged|obligated) to\b/gi, "need not"],
  [new RegExp(`(?<=\\b(?:${PARTY})s?\\s+)may not(?!\\s+(?:be|have|know|need|want)\\b)`, "gi"), "must not"],
  [/\b(?:shall not|(?:is|are) (?:not (?:allowed|permitted)|forbidden|prohibited) to)\b/gi, "must not"],
  [/\b(?:shall|has to|have to|needs? to|(?:is|are) (?:required|obliged|obligated) to)\b/gi, "must"],
  [/\b(?:(?:is|are) (?:allowed|permitted|entitled) to|(?:has|have) the right to)(?=\s+[a-z])/gi, "may"],
  [/\b(is|are|was|were|be|remains?) non-?(?!etheless|sense)(?=[a-z]{5})/gi, "$1 not "],
  [/\b(?:no|not) (?:fewer|less) than\b/gi, "at least"],
  [/\b(?:no|not) more than\b/gi, "at most"],
  [/(\()such as\b|,?\s+(?:such as|like)\b/gi, (_match, bracket) => (bracket ? "(like" : " like")],
  [/不需要|不必|无须|不用(?!于)/g, "无需"],
  [/不可以|不能(?!够)|不允许|不准|禁止|严禁/g, "不得"],
  [/应当|应该|必须|务必|(?<!不)需要/g, "应"],
  [/可以|(?<!所)有权/g, "可"],
];

// "About 5", "at least 5", "5 euros per month", "5-7 days"
const QUANTITIES = [
  [/(?:\b(?:approximately|approx\.?|around|roughly|circa)\s+|[~≈]\s?)(?=[$€£¥]?\d)/gi, "about "],
  [/\ba minimum of\b/gi, "at least"],
  [/\b(?:a maximum of|up to|not exceeding)(?=\s+[$€£¥]?\d)/gi, "at most"],
  [/(?:\s?\/\s?|\b(?:each|every|an?)\s+)(?=(?:second|minute|hour|day|week|month|quarter|year)\b)/gi, " per "],
  [/(?<=\d%?|[ap]\.m\.)(?:\s+to\s+|\s?[–—~至到]\s?|-)(?=[$€£¥]?\d+(?!\d*-\d))(?<!\d-\d+-)/g, " to "],
  [/不少于|不低于/g, "至少"], [/不超过|不多于|不高于|最多/g, "至多"], [/大约|大概/g, "约"], [/每个(?=月|星期|小时|季度)/g, "每"],
];

const applyAll = (text, rules) => rules.reduce((current, [pattern, written]) => current.replace(pattern, written), text);

/**
 * One way to write what can be written in several: "5 percent" and "5%", "$5 million" and "5,000,000 dollars",
 * "5 March 2024" and "2024-03-05", "8 AM" and "8:00 a.m.", "shall" and "must". Claim and source are read
 * like this to compare them; no text is shown this way.
 */
export const writeOneWay = (value = "") =>
  memoizeInEvidenceContext("writeOneWay", value, () => {
    const digits = writeScalesOut(applyAll(normalizeSemanticText(value).replace(/\s+/g, " "), NUMBERS));
    // Also the 一 of 一般: it is the same in both texts. The scales again for "two billion" and "伍拾万".
    const numbers = writeScalesOut(normalizeEnglishNumberWords(digits).replace(/(?<![\d.])[零〇一二两三四五六七八九十百千万]+/g, readHanNumber));

    return applyAll(
      write24HourTimes(applyAll(numbers, [...SHARES, ...CURRENCIES, ...DATES, ...TIMES])),
      [ORDINAL, ...UNITS, ...MODALS, ...QUANTITIES]
    )
      // "三万元整（¥30,000）", "5% (five percent)"
      .replace(/(?<![\d,.])([$€£¥]?)(\d[\d,]*)(%?)\s?\(\1([\d,]+)(?:\.00)?\3\)/g, (match, sign, number, percent, again) =>
        number.replaceAll(",", "") === again.replaceAll(",", "") ? sign + number + percent : match);
  });

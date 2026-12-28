import { joinWrappedLines } from "./attribution.js";
import { memoizeInEvidenceContext } from "./evidence-context.js";
import { CHECKABLE_CITATION_FIELDS, PROTECTED_PERIOD as PERIOD } from "./patterns.js";
import { escapeRegExp } from "./reportive-claims.js";
import {
  CHINESE_NUMBER_WITH_UNIT_PATTERN,
  collapseParenthesizedNumberRestatements,
  ENGLISH_NUMBER_WORDS_PATTERN,
  normalizeEnglishNumberWords,
  normalizeSemanticText,
  PARENTHESIZED_NUMBER_RESTATEMENT_PATTERN,
  parseChineseIntegerWords,
  protectAbbreviations,
  restoreProtectedPeriods,
} from "./text.js";

// Lists of [pattern, how it is written]. A gap is a space and never a line break: "Fee: 5" and "Million-dollar homes"
// are two lines of a table. PERIOD is one inside a sentence (protectAbbreviations): the one that ends "by 5 Jan."
// or "at 5 p.m." stays, or two sentences would be read as one.
const applyAll = (rewritten, rules) =>
  rules.reduce((current, [pattern, write]) => {
    const { starts, ends, text } = current;
    const next = { ...current, ends: [], starts: [], text: "" };
    let at = 0;
    const keepUntil = (place) => {
      next.text += text.slice(at, place);
      for (; at < place; at += 1) {
        next.starts.push(starts[at]);
        next.ends.push(ends[at]);
      }
    };

    for (const match of text.matchAll(pattern)) {
      const written = typeof write === "string" ? write.replace(/\$(\d)/g, (_match, group) => match[group] ?? "") : String(write(...match));

      if (written !== match[0]) {
        keepUntil(match.index);
        at += match[0].length;
        next.text += written;
        for (let index = 0; index < written.length; index += 1) {
          next.starts.push(starts[match.index]);
          next.ends.push(ends[at - 1]);
        }
      }
    }
    if (at === 0) {
      return current;
    }
    keepUntil(text.length);
    return next;
  }, rewritten);
const NUMBER = "\\d+(?:\\.\\d+)?";

const HAN_DIGITS = "零〇一二两三四五六七八九十百";
const FORMAL_HAN_DIGITS = new Map([..."壹贰叁肆伍陆柒捌玖拾佰仟萬圆"].map((digit, index) => [digit, "一二三四五六七八九十百千万元"[index]]));
// "两三" is two or three, "五六" five or six, and "二十千" of "二十千米" no number.
const readHanNumber = (value) =>
  /(?:^|[十百千万])[一二两三四五六七八九]{2}(?:$|[十百千万])|十[^万]*[百千]|百[^万]*千/.test(value) ? null : parseChineseIntegerWords(value);

// "1亿5000万", "三万五千". Not "三万五", which is 35,000.
const readMixedHanNumber = (value) => {
  const parts = [...value.matchAll(new RegExp(`(${NUMBER}|[${HAN_DIGITS}千]+)([亿万])|(${NUMBER})千|(\\d{3,4}|[${HAN_DIGITS}千]{2,})$`, "g"))];
  const numbers = parts.map(([, scaled, scale, thousands, rest]) => {
    const figure = scaled ?? thousands ?? rest;

    return (/\d/.test(figure) ? Number(figure) : readHanNumber(figure) ?? NaN) * (scale === "亿" ? 1e8 : scale ? 1e4 : thousands ? 1e3 : 1);
  });

  return parts.map(([part]) => part).join("") === value && !numbers.some(Number.isNaN) ? numbers.reduce((sum, number) => sum + number) : null;
};

const FIGURES = [
  [/\*\*|`/g, ""],
  // The "one" of it is no figure: "No. 1 is closed".
  [/\bno one\b/gi, "nobody"],
  [/\bhalf a (?=(?:thousand|million|billion)\b)/gi, "0.5 "],
  [/\ba (?=(?:hundred|thousand|million|billion)\b)/gi, "one "],
  [/\bhalf an hour\b/gi, "30 minutes"],
  [/\bhalf a year\b/gi, "6 months"],
  [/半个?小时/g, "30分钟"],
  [/(?<![上下前后])半年(?![度报])/g, "6个月"],
  // "$2.2\%$" in the text of a paper, not "$5 $10" in a table
  [/\$(\d+(?:[.,]\d+)*)(?: ?\\?(%))?\$(?!\d)|\\(?=%)/g, "$1$2"],
  [/(?<![\w.,])\d{1,3}(?:(?:,\d{3})+(?![\d,])|(?: \d{3})* 000(?!\d))/g, (match) => match.replace(/[ ,]/g, "")],
  [/(?<![\w.,])\.(?=\d)/g, "0."],
  [/[壹贰叁肆伍陆柒捌玖拾佰仟萬圆]+/g, (match) => [...match].map((digit) => FORMAL_HAN_DIGITS.get(digit)).join("")],
  [new RegExp(`百分之(?:([${HAN_DIGITS}]+)(?:点([零〇一二三四五六七八九]+))?|(${NUMBER}))`, "g"), (match, whole, decimals, digits) => {
    const value = digits ?? readHanNumber(whole);

    return value === null ? match : `${value}${decimals ? `.${[...decimals].map(parseChineseIntegerWords).join("")}` : ""}%`;
  }],
  [new RegExp(`(?<![\\w.,几数上${HAN_DIGITS}千万亿] ?)(?:${NUMBER}|[${HAN_DIGITS}千]+)[万亿][\\d${HAN_DIGITS}千万]+(?![\\d.,${HAN_DIGITS}千万亿])`, "g"), (match) => readMixedHanNumber(match) ?? match],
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
  // "5-7 March 2024" and "March 5-7, 2024" say the month once.
  [new RegExp(`(?<![\\d.,–-])(\\d{1,2}) ?(?:[-–—]|to) ?(?=${DAY} ${MONTH}(?:${YEAR})?)`, "giu"),
    (match, first, _day, name, year) => (isMonth(name, year) ? `${first} ${name}${year ? ` ${year}` : ""} to ` : match)],
  [new RegExp(`(?<!\\p{Script=Latin})${MONTH} (\\d{1,2}) ?(?:[-–—]|to) ?(?=${DAY}(?:${YEAR})?)`, "giu"),
    (match, name, first, _day, year) => (isMonth(name, year) ? `${name} ${first}${year ? ` ${year}` : ""} to ${name} ` : match)],
  [/(?<!\d)0([1-9])(?= ?月)|(?<=月 ?)0([1-9])(?= ?[日号])/g, "$1$2"],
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
  [new RegExp(`(?<!\\p{Script=Latin})${MONTH} ${DAY}`, "giu"), (match, name, day) => (isMonth(name) ? `${getFullName(MONTHS, name)} ${Number(day)}` : match)],
  [new RegExp(DAY_BEFORE_MONTH, "giu"), (match, day, name) => (isMonth(name) ? `${getFullName(MONTHS, name)} ${Number(day)}` : match)],
  [new RegExp(`(?<!\\p{Script=Latin})${MONTH}${YEAR}`, "giu"), (match, name, year) => (isMonth(name) ? `${getFullName(MONTHS, name)} ${year}` : match)],
  [/(?<=\d{4}-\d\d-\d\d) ?(?:[-–—~至到]|to) ?(?=\d{4}-\d\d-\d\d)/g, " to "],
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
// "20 thousand", "$5m", "20k", "50万". Not "$5 or 7 million", where the first figure can have the scale as well, not
// "HK$5 million", nor "3M masks", "a 10K report", "4K monitors" and "5 m", which are no amounts.
const AMOUNTS = [
  // "2 to 3 million" and "20至30万" say the scale once. In one piece: "2 to 3,000,000" is something else, and so is "900 to 2 million".
  [new RegExp(`(?<![\\w.,])(${NUMBER})( ?(?:[-–—~至到]|to|(?<=\\bbetween ${NUMBER} )and) ?)(${NUMBER})[ -]?(thousand|million|billion|trillion|万|亿)(?!\\p{Script=Latin}|[\\d${HAN_DIGITS}千万亿])`, "giu"),
    (match, first, gap, second, scale) => (Number(first) < Number(second) ? `${writeScale(match, "", first, scale)}${gap}${writeScale(match, "", second, scale)}` : match)],
  [new RegExp(`(?<![\\w.,-]|\\d ?(?:[-–—~至到]|to|and|or) ?|(?:[A-RT-Z]|(?<!U)S)\\$ ?)()(${NUMBER})[ -]?(thousand|million|billion|trillion|bn)(?!\\p{Script=Latin})`, "giu"), writeScale],
  [new RegExp(`(?<![A-RT-Z]|(?<!U)S)([$€£¥] ?)(${NUMBER})(k|m|b| ?mn| ?bn)(?![\\p{Script=Latin}\\p{N}])`, "giu"), (match, sign, number, scale) => writeScale(match, sign, number, scale.trim())],
  [new RegExp(`(?<![\\w.,-])()(${NUMBER})(k)(?![\\p{Script=Latin}\\p{N}])`, "gu"), writeScale],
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
const getYuanSign = (text) => (/\p{Script=Han}/u.test(text) && !/日元|円|[ぁ-ヿ]/.test(text) ? [[new RegExp(`¥ ?(${NUMBER})(?: ?元)?`, "g"), "$1元"]] : []);

// "5 p.m." is written "17:00": in "5:00 p.m." there is a "5:00" as well.
const writeTime = (hour, minutes = "00") => (hour > 12 ? `${hour}:${minutes}` : `${hour || 12}:${minutes} ${hour === 12 ? "p" : "a"}${PERIOD}m${PERIOD}`);
const TIMES = [
  // "from 5 to 8 p.m."
  [new RegExp(`(?<![\\d:.])(\\d{1,2}(?:[:.][0-5]\\d)?)( ?(?:[-–—~]|to|until) ?)(?=(\\d{1,2})(?:[:.][0-5]\\d)? ?([ap])[.${PERIOD}]? ?m(?![\\p{L}\\p{N}]))`, "giu"),
    (match, first, gap, hour, half) => (Number.parseInt(first, 10) < hour && hour < 12 ? `${first} ${half.toLowerCase()}m${gap}` : match)],
  // "8 AM", not "50 pM" or "74 pm" (picometres)
  [new RegExp(`(?<![\\d:.])(0?[1-9]|1[0-2])(?:[:.]([0-5]\\d))? ?(?:([ap])[.${PERIOD}]? ?m|([AP])[.${PERIOD}]? ?M)(?![\\p{L}\\p{N}])${PERIOD}?`, "gu"),
    (_match, hour, minutes, lower, upper) => writeTime((hour % 12) + (/p/i.test(lower ?? upper) ? 12 : 0), minutes)],
  // "下午3点半", "15时30分". "9点" can be in the evening.
  [/(?:(上午|早上)|(下午|晚上(?= ?(?:[6-9]|1[01])(?!\d))))? ?(?<![\d:.])(\d{1,2})(?::([0-5]\d)|[点时]钟?(?:(半)|(\d{1,2})分)?整?)(?![\d:])/gu,
    (match, morning, afternoon, hour, colonMinutes, half, wordMinutes) => {
      const minutes = half ? "30" : (colonMinutes ?? (wordMinutes ?? "00").padStart(2, "0"));

      return hour > 23 || (!morning && !afternoon && colonMinutes) ? match
        : (morning || afternoon) && hour < 12 ? writeTime(Number(hour) + (afternoon ? 12 : 0), minutes)
          : `${match.startsWith(" ") ? " " : ""}${hour}:${minutes}`;
    }],
];
// "17:30" says that a "9:00" next to it is in the morning, but not in "02:00 to 05:00 PM and 17:30".
const is24HourClock = (text) => /(?<![\d:.])(?:1[3-9]|2[0-3]):[0-5]\d(?![\d:])/.test(text) && !/\d ?[ap]\.? ?m(?!\p{L})/iu.test(text);
const BARE_TIME = [new RegExp(`(?<![\\d:.])([01]?\\d|2[0-3]):([0-5]\\d)(?![\\d:]| [ap]${PERIOD}m)`, "g"), (_match, hour, minutes) => writeTime(Number(hour), minutes)];
const UNTIL_TIME = [new RegExp(`(?<=:\\d\\d(?: [ap]${PERIOD}m${PERIOD})?) ?[-–—~至到] ?(?=\\d)`, "g"), " to "];
const getTimes = (text) => [...TIMES, ...(is24HourClock(text) ? [BARE_TIME] : []), UNTIL_TIME];

const UNITS = [
  ["kg", "kgs?|kilos?|kilograms?|公斤|千克"], ["mg", "mg|milligrams?|毫克"], ["g", "grams?"], ["km", "kms?|kilomet(?:er|re)s?|公里|千米"],
  ["cm", "cm|centimet(?:er|re)s?|厘米"], ["mm", "mm|millimet(?:er|re)s?|毫米"], ["m2", `m2|sq[.${PERIOD}]? ?m|square met(?:er|re)s?|平方米|平米`],
  ["m", "met(?:er|re)s?"], ["GB", "GB|gigabytes?"], ["MB", "MB|megabytes?"], ["TB", "TB|terabytes?"], ["hours", "hrs?|hours?"],
  ["minutes", "mins?|minutes?"], ["seconds", "secs?|seconds?"], ["ms", "ms|milliseconds?"], ["°C", "°C|degrees Celsius|摄氏度"],
  // One letter in lower case only: "3M" is a company, "5H" a plug.
  ["m", "m", "gu"], ["hours", "h", "gu"], ["seconds", "s", "gu"],
].map(([unit, names, flags = "giu"]) => [new RegExp(`(?<=\\d|\\bper)[ -]?(?:${names})(?!\\p{Script=Latin}|\\d)${PERIOD}?`, flags), ` ${unit}`]);

// "five percent (5%)" says it twice, "five percent (4%)" does not.
const SAID_TWICE = [new RegExp(`(?<![\\w.])((?:US)?[$€£¥]?${NUMBER}[%元]?)((?: \\p{L}+)?) ?\\(\\1(?:\\2)?\\)`, "gu"), "$1$2"];
const BEFORE_NUMBER = `(?= ?(?:US)?[$€£¥]?\\d)`;
const QUANTITIES = [
  [/(?<=\d)[ -]?(?:%|(?:percent|per cent|pct)(?!\p{L}))/giu, "%"],
  [/(\d)\.0+(?= ?[%元])|(?<=[$€£¥]\d{0,20})(\d)\.00(?!\d)/g, "$1$2"],
  SAID_TWICE,
  // "80% to 85%", "80 to 85%", "80-85%", and "5-7天"
  [/\bbetween (\d[\d.]*)%? and (?=\d[\d.]*%)/g, "$1% to "],
  [/(?<=\d)% ?(?:to|[-–—至到]) ?(?=\d[\d.]*%)/g, "% to "],
  [/(?<![\w.,-])(\d[\d.]*)(?: to |[-–—至到])(?=\d[\d.]*%)/g, "$1% to "],
  // "100元至200元"
  [/(\d) ?(\p{Script=Han}{1,2}) ?(?=[-–—~至到] ?\d[\d.]* ?\2)/gu, "$1"],
  [/(?<![\w.,-])(\d[\d.]*)[-–—~到](?=\d[\d.]* ?\p{Script=Han})/gu, "$1至"],
  [/(?<![\w.,/-])(\d[\d.]*) ?[-–—~] ?(?=\d[\d.]* \p{Ll})/gu, "$1 to "],
  [new RegExp(`\\b(?:(?:no|not) (?:less|fewer) than|a minimum of|(?<!\\d ?)min(?:imum|[.${PERIOD}])?)${BEFORE_NUMBER}`, "gi"), "at least"],
  [new RegExp(`\\b(?:(?:no|not) more than|not (?:to exceed|exceeding)|up to|a maximum of|max(?:imum|[.${PERIOD}])?)${BEFORE_NUMBER}`, "gi"), "at most"],
  [new RegExp(`\\b(?:about|roughly|approx[.${PERIOD}]?)${BEFORE_NUMBER}`, "gi"), "approximately"],
  [/~ ?(?=(?:US)?[$€£¥]?\d)/g, "approximately "],
  [new RegExp(`不得?(?:少于|低于|小于)${BEFORE_NUMBER}`, "g"), "至少"],
  [new RegExp(`(?:不得?(?:超过|多于|高于|大于)|至多)${BEFORE_NUMBER}`, "g"), "最多"],
  [/(?:为 ?)?(?<![\w.,第]|至少 ?)(\d[\d.]* ?(?:%|\p{Script=Han}{1,2}))以上/gu, "至少$1"],
  [/(至少|最多)为 ?(?=\d)/g, "$1"],
  // Within so many days, not until a day of the month
  [/(?<=(?<!月 ?)(?<!\d)\d{1,9}) ?日(?=[以之]?内)/g, "天"],
  // "3 条" and "第 3 条"
  [/(?<=\d) (?=\p{Script=Han})|(?<=\p{Script=Han}) (?=\d)/gu, ""],
];

const WORDS = [
  // "5 euros a month", but not "5 euros a month after the delivery"
  [/(?<=(?:[$€£¥]\d[\d.]{0,20}|\d[%元]|\d (?:hours|days|times)|\b(?:once|twice)))(?: ?\/ ?| (?:an?|each|every) )(hour|day|week|month|quarter|year)\b(?! (?:after|before|later|ago|earlier|off|from|apart|in advance)\b)/gi, " per $1"],
  [new RegExp(`(?<=\\d%) ?(?:per annum\\b|p\\.a\\b${PERIOD}?)`, "gi"), " per year"],
  // "within a month"
  [/\ban hour\b/gi, "1 hours"],
  [/\ba (?=(?:day|week|month|year)\b)/gi, "1 "],
  [new RegExp(`\\be[.${PERIOD}]g\\b[.${PERIOD}]?`, "gi"), "for example"],
  [new RegExp(`\\bi[.${PERIOD}]e\\b[.${PERIOD}]?`, "gi"), "that is"],
  [/\bwon't\b/gi, "will not"],
  [/\bcan(?:'t| not(?! only))\b/gi, "cannot"],
  [/(?<=\p{L})n't\b/giu, " not"],
  [/\b(?:shall not|(?:is|are) (?:not (?:allowed|permitted)|forbidden|prohibited) to)\b/gi, "must not"],
  [/\b(?:need not|(?:do|does) not (?:have|need) to|(?:is|are) not required to)\b/gi, "is not required to"],
  [/\b(?:is|are) (?:allowed|permitted) to\b/gi, "may"],
  // "Nobody has to pay" is not "nobody must pay".
  [/(?<!\b(?:no|not|nobody|none|never|neither|nor|nothing|without)\b[^.!?\n]{0,200})\b(?:shall|(?:has|have|(?:is|are) required) to)\b/gi, "must"],
  [/\bsuch as\b/gi, "like"],
  [/(?<=\p{L}) & (?=\p{L})/gu, " and "],
  [/(?<=[方人员工户商者])应(?![当该收付届])|(?<=[方人员工户商者])(?:必须|须(?!知))/g, "应当"],
  [/(?<=[方人员工户商者])不可(?:以|(?![抗避能或分]))/g, "不得"],
  [/(?<=^|[，,。；;：:\n] ?)(?:如果|假如|倘若|若(?!干))/g, "如"],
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
  [/(?<=(?:labe|mode|trave|cance|signa|channe|leve|tota))ll(?=(?:ed|ing|ers?)\b)/gi, "l"],
  [/(?<=\b(?:cata|dia)lo)gue(?=s?\b)/gi, "g"],
  [/(?<=\bprogra)mme(?=s?\b)/gi, "m"],
  [/\bgrey(?=s?\b)/gi, "gray"],
  [/(?<=\b(?:insta|enro|fulfi|wi|ski))l(?=ments?\b|s?\b|ful(?:ly)?\b)/gi, "ll"],
  [/(?<=\b(?:judg|acknowledg))ement/gi, "ment"],
  [/(?<=\blearn)t\b/gi, "ed"],
  [/(?<=\bna)ï(?=ve)/gi, "i"],
  [/\b(pre|bi|multi|hyper|semi|sub|fine|feed)-(?=\p{Ll}{4})/giu, "$1"],
  [/\bdata set(?=s?\b)/gi, "dataset"],
  [/\bweb site(?=s?\b)/gi, "website"],
];

// "3 years" and "36 months". "2 to 3 years" is one piece, "2 or 36 months" is not "2 or 3 years".
const convert = (factor, unit) => (_match, first, gap, second) => `${first ? Number((first * factor).toPrecision(15)) + gap : ""}${Number((second * factor).toPrecision(15))}${unit}`;
const NOT_BEHIND_NUMBER = "(?<![\\w.,第-]|\\d ?(?:[-–—~至到或和、,]|to|and|or) ?)";
const CONVERSIONS = [
  ...[["years?", 12, " months"], ["weeks?", 7, " days"], ["hours", 60, " minutes"]].map(([from, factor, to]) => [
    new RegExp(`${NOT_BEHIND_NUMBER}(?:(${NUMBER})( to ))?(${NUMBER})[ -]${from}(?!\\p{Script=Latin})`, "giu"), convert(factor, to),
  ]),
  [/(?<=\d)[ -](month|day)s?(?!\p{Script=Latin})/giu, " $1s"],
  ...[["年(?![\\d月底初末级半度代])", 12, "个月"], ["(?:周(?![年岁末])|个?星期)", 7, "天"], ["个?小时", 60, "分钟"]].map(([from, factor, to]) => [
    new RegExp(`${NOT_BEHIND_NUMBER}(?:(${NUMBER})(至))?(\\d{1,3}(?:\\.\\d+)?) ?${from}`, "gu"), convert(factor, to),
  ]),
];

const RESTATED = [PARENTHESIZED_NUMBER_RESTATEMENT_PATTERN, (match) => collapseParenthesizedNumberRestatements(match)];
const NUMBER_WORDS = [
  [ENGLISH_NUMBER_WORDS_PATTERN, (match) => normalizeEnglishNumberWords(match)],
  [CHINESE_NUMBER_WITH_UNIT_PATTERN, (match) => String(parseChineseIntegerWords(match) ?? match)],
  // "五把钥匙", "第三条"
  [new RegExp(`(?<![几数上${HAN_DIGITS}千万亿] ?)(?:[${HAN_DIGITS}万]|千(?![克米]))+(?= ?(?:[把间台辆套件份名位条款节块张家栋层吨米倍种类批笔期箱瓶]|公斤|千克|公里|千米|平方米|平米|工作日))`, "g"),
    (match) => readHanNumber(match) ?? match],
];
// `was` is the text before, `starts` and `ends` say for each character of `text` which part of `was` it stands for.
const rewrite = (value) =>
  memoizeInEvidenceContext("writeOneWay", value, () => {
    const was = normalizeSemanticText(value).replace(/[^\S\n]+/g, " ");
    const starts = Array.from({ length: was.length }, (_character, place) => place);
    // The dates before the number words: "five June 2024 deliveries" are not of June 5. The amounts before them for
    // "$5 million", and behind them for "two billion".
    const amounts = applyAll({ ends: starts.map((place) => place + 1), starts, text: protectAbbreviations(was), was }, [
      RESTATED, ...FIGURES, ...DATES, ...AMOUNTS, ...NUMBER_WORDS, SAID_TWICE, ...AMOUNTS, ...CURRENCIES, ...YUAN,
    ]);
    const yuan = applyAll(amounts, getYuanSign(amounts.text));

    return applyAll(yuan, [...getTimes(yuan.text), ...QUANTITIES, ...UNITS, ...WORDS, ...SPELLINGS]);
  });

/**
 * One way to write what can be written in several: "5 percent" and "5%", "$5 million" and "5,000,000 dollars",
 * "5 March 2024" and "2024-03-05", "8 AM" and "8:00 a.m.". Only to compare: no text is shown this way.
 */
export const writeOneWay = (value = "") => restoreProtectedPeriods(rewrite(value).text);

// What an answer puts before a statement without saying anything: no cause ("Therefore,"), no order ("Finally,"),
// no sum ("Overall,"), and no document by its kind ("According to the contract,"), which can be the wrong one.
const OPENING_PATTERN = new RegExp(
  `^(\\s*(?:[-*•]\\s+)?)(?:(?:specifically|in particular|additionally|in addition|furthermore|moreover|also|(?:according to|based on) (?:the |this )?(?:(?:provided|given|retrieved|cited|available) )?(?:evidence|documents?|texts?|sources?|passages?|excerpts?|context|information)(?: provided)?),\\s*|(?:具体来说|具体而言|此外|另外|(?:根据|按照)(?:所)?(?:提供的)?(?:文档|文件|资料|来源|材料|文本|原文|证据)(?:的?内容)?)[，,]\\s*)+`,
  "i"
);

// "The authors use ..." says of a paper what it says itself with "we", if it does not speak of other authors, nor quotes.
const AS_AUTHORS = [[/["“][^"“”\n]*["”]|\b(we|our)\b/gi, (match, word) => (word ? (/we/i.test(word) ? "the authors" : "their") : match)]];

const NUMBER_BEFORE = /(?:[+-]?(?:US)?[$€£¥]?\d+(?:[.,:-]\d+)*%? ?|[\p{Script=Latin}\d$€£¥+-]+)$/u;
const NUMBER_BEHIND = /^(?: ?(?:US)?[$€£¥]?\d+(?:[.,:-]\d+)*%?|[\p{Script=Latin}\d-]+)/u;
const WORD_BEHIND = /^[\p{Script=Latin}\d-]+/u;
// What is written differently now, with the number beside it ("at least 30", "5 kg") and the rest of its word ("color").
const getPhrases = ({ ends, starts, text, was }) => {
  const phrases = [];

  for (let place = 0; place < text.length; place += 1) {
    const start = place;

    while (
      place < text.length &&
      (ends[place] - starts[place] !== 1 || starts[place] === starts[place - 1] || starts[place] === starts[place + 1] ||
        (text[place] !== was[starts[place]] && text[place] !== PERIOD))
    ) {
      place += 1;
    }
    if (place > start) {
      const written = `${NUMBER_BEFORE.exec(text.slice(Math.max(0, start - 24), start)) ?? ""}${text.slice(start, place)}`;
      const isWhole = /\d/.test(written) && !written.endsWith(" ");

      phrases.push(`${written}${(isWhole ? WORD_BEHIND : NUMBER_BEHIND).exec(text.slice(place, place + 24)) ?? ""}`.trim().toLowerCase());
    }
  }

  return phrases.filter(Boolean);
};

// Where a phrase stands in a rewritten text: as a whole, not "5%" in "2.5%", and not in the middle of what was rewritten.
const findPhrase = (phrase, { ends, starts, text }) =>
  text.toLowerCase().includes(phrase)
    ? [...text.matchAll(new RegExp(`(?<![\\p{Script=Latin}\\d$€£¥+-]|\\d[.,:])${escapeRegExp(phrase)}(?![\\p{Script=Latin}\\d]|(?<=\\d)[.,:-]\\d)`, "giu"))]
      .map(({ 0: { length }, index }) => [index, index + length])
      .filter(([from, to]) => (from === 0 || ends[from - 1] <= starts[from]) && (to === text.length || ends[to - 1] <= starts[to]))
    : [];

const getWords = (text) => new Set(text.toLowerCase().match(/\p{Script=Han}|[\p{L}\p{N}]{3,}/gu));
const splitSentences = ({ ends, starts, text, was }) =>
  [...text.matchAll(/(?:[^.!?。！？\n]|[.!?](?!\s))+/g)].map(({ 0: sentence, index }) => ({
    ends: ends.slice(index, index + sentence.length),
    starts: starts.slice(index, index + sentence.length),
    text: sentence,
    was,
    words: getWords(sentence),
  }));

const rewriteClaim = (claimText, sources) =>
  applyAll(rewrite(
    claimText.replace(OPENING_PATTERN, (opening, bullet) => (sources.some(({ was }) => was.toLowerCase().includes(opening.trim().toLowerCase())) ? opening : bullet))
  ), CONVERSIONS);
const rewriteSource = (text, wholeSentence) => {
  const source = applyAll(rewrite(text), CONVERSIONS);

  // Not "They asked the authors to rate it".
  return /(?:^\W*|, )the authors\b/i.test(wholeSentence) && !/\bauthors?\b/i.test(source.text) ? applyAll(source, AS_AUTHORS) : source;
};
const getSources = (citations, wholeSentence, read = (text) => text) =>
  citations.flatMap((citation) => CHECKABLE_CITATION_FIELDS.map((field) => citation?.[field]).filter(Boolean)).map((text) => rewriteSource(read(text), wholeSentence));

/** The claim as its sources would write it: "five euros" becomes "€5" where the sentence it is about has "€5". */
const writeLike = (claimText, wholeSentence, sentences) => {
  const claim = rewriteClaim(claimText, sentences);
  const phrases = [...new Set([claim, ...sentences].flatMap(getPhrases))]
    .sort((left, right) => right.length - left.length)
    .map((phrase) => [phrase, findPhrase(phrase, claim)])
    .filter(([, places]) => places.length > 0);
  // The sentence most like the claim comes first. A part of a sentence ("and must pay") is about what the whole is about.
  const phraseWords = getWords(phrases.map(([phrase]) => phrase).join(" "));
  const [words, wholeWords] = [claim.text, wholeSentence].map((text) => [...getWords(text)].filter((word) => !phraseWords.has(word)));
  const getLikeness = (sentence) => [words, wholeWords].reduce((sum, list) => sum * 1000 + list.filter((word) => sentence.words.has(word)).length, 0);
  const mostAlikeFirst = sentences.map((sentence) => [getLikeness(sentence), sentence]).sort(([left], [right]) => right - left).map(([, sentence]) => sentence);
  const parts = [];

  for (const [phrase, found] of phrases) {
    const places = found.filter(([from, to]) => !parts.some((part) => from < part.to && part.from < to));
    const source = places.length > 0 && mostAlikeFirst.find((sentence) => findPhrase(phrase, sentence).length > 0);

    if (source) {
      const like = findPhrase(phrase, source);

      places.forEach(([from, to], index) => {
        const [start, end] = like[Math.min(index, like.length - 1)];

        parts.push({ from, to, written: source.was.slice(source.starts[start], source.ends[end - 1]) });
      });
    }
  }

  let place = 0;
  const written = parts
    .sort((left, right) => left.from - right.from)
    .map(({ from, to, written: [initial, ...rest] }) => {
      const before = claim.was.slice(place, claim.starts[from]);
      const first = claim.was[claim.starts[from]];

      place = claim.ends[to - 1];
      // "We use" at the start of a sentence of the source, "In this paper, the authors use" in the claim.
      return before + (/\p{Lu}/u.test(first) ? initial.toUpperCase() : /\p{Ll}/u.test(first) ? initial.toLowerCase() : initial) + rest.join("");
    })
    .join("");

  return written + claim.was.slice(place);
};

/** What evaluateClaimAgainstCitations reads, with the claim in the notation of its sources. The sources stay as they are. */
export const writeClaimLikeSources = ({ claimText, wholeSentence = claimText, citations, ...input }) => {
  const sentences = getSources(citations, wholeSentence, joinWrappedLines).flatMap(splitSentences);

  return { ...input, citations, claimText: writeLike(claimText, wholeSentence, sentences), wholeSentence: writeLike(wholeSentence, wholeSentence, sentences) };
};

/** The same with the claim and its sources in one notation: that check sees the figures in "叁万元", and that "has to" is "must". */
export const writeInOneNotation = ({ claimText, wholeSentence = claimText, citations, ...input }) => {
  const sources = getSources(citations, wholeSentence);
  // "8:00" is two figures to the check, "8h00" is one, like the "8" of "8 a.m.".
  const read = ({ text }) => restoreProtectedPeriods(text.replace(/(?<=\d):(?=\d\d(?!\d))/g, "h"));
  const write = (citation) =>
    Object.fromEntries(CHECKABLE_CITATION_FIELDS.filter((field) => citation?.[field]).map((field) => [field, read(rewriteSource(citation[field], wholeSentence))]));

  return {
    ...input,
    citations: citations.map((citation) => ({ ...citation, ...write(citation) })),
    claimText: read(rewriteClaim(claimText, sources)),
    wholeSentence: read(rewriteClaim(wholeSentence, sources)),
  };
};

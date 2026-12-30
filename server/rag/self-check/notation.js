import { joinWrappedLines } from "./attribution.js";
import { memoizeInEvidenceContext } from "./evidence-context.js";
import { CHECKABLE_CITATION_FIELDS, PROTECTED_PERIOD as PERIOD } from "./patterns.js";
import { escapeRegExp } from "./reportive-claims.js";
import {
  collapseParenthesizedNumberRestatements,
  ENGLISH_NUMBER_WORDS_PATTERN,
  ENGLISH_SIMPLE_NUMBER_SOURCE,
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
// Not behind the rest of a number ("几十", "3千", "三十多万"), nor in "上百家", "统一条款" and "唯一种类".
const NOT_IN_NUMBER = `(?<![\\d几数统唯${HAN_DIGITS}千万亿] ?|(?<!以)上 ?|[\\d${HAN_DIGITS}千万亿][多余来] ?)`;
// "两三" is two or three, "五六" five or six, "两千五" is 2,500, and "二十千" of "二十千米" no number.
const readHanNumber = (value) =>
  /(?:^|[十百千万])[一二两三四五六七八九]{2}(?:$|[十百千万])|[百千万][一二两三四五六七八九]$|十[^万]*[百千]|百[^万]*千/.test(value) ? null : parseChineseIntegerWords(value);
// 0.1 * 3 is 0.30000000000000004.
const round = (number) => Number(number.toPrecision(15));

// "1亿5000万", "三万五千". Not "三万五", which is 35,000.
const readMixedHanNumber = (value) => {
  const parts = [...value.matchAll(new RegExp(`(${NUMBER}|[${HAN_DIGITS}千]+)([亿万])|(${NUMBER})千|(\\d{3,4}|[${HAN_DIGITS}千]{2,})$`, "g"))];
  const numbers = parts.map(([, scaled, scale, thousands, rest]) => {
    const figure = scaled ?? thousands ?? rest;

    return (/\d/.test(figure) ? Number(figure) : readHanNumber(figure) ?? NaN) * (scale === "亿" ? 1e8 : scale ? 1e4 : thousands ? 1e3 : 1);
  });

  return parts.map(([part]) => part).join("") === value && !numbers.some(Number.isNaN) ? numbers.reduce((sum, number) => sum + number) : null;
};

const SCALES = new Map([
  ["hundred", 100], ["k", 1e3], ["thousand", 1e3], ["m", 1e6], ["mn", 1e6], ["million", 1e6], ["b", 1e9], ["bn", 1e9], ["billion", 1e9], ["trillion", 1e12],
  ["百", 100], ["千", 1e3], ["万", 1e4], ["亿", 1e8],
]);
const scaleUp = (number, scale) => round(number * (SCALES.get(scale.toLowerCase()) ?? [...scale].reduce((product, part) => product * SCALES.get(part), 1)));
// "20至30万" and "two to three million" say the scale once. "900 to 2 million" is something else.
const scaleRange = (match, first, gap, second, scale, read) => {
  const [from, to] = [first, second].map((number) => (/\d/.test(number) ? Number(number) : Number(read(number) ?? NaN)));

  return from < to ? `${scaleUp(from, scale)}${gap}${scaleUp(to, scale)}` : match;
};
const CURRENCY_CODES = [["US$", "USD"], ["€", "EUR"], ["£", "GBP"]].map(([sign, code]) => [new RegExp(`(?<!\\w)${code} ?(?=\\d)`, "g"), sign]);
// Markdown, the space of "3 条", the missing one of "RMB5.2 billion"; and "EUR 5 to EUR 7 million" is read like "€5 to €7 million".
const LAYOUT = [[/\*\*|`/g, ""], [/(\d) (?=\p{Script=Han})/gu, "$1"], [/(?<!\w)(RMB|CNY)(?=\d)/g, "$1 "], ...CURRENCY_CODES];
const FIGURES = [
  // "人民币(大写)伍万元整(小写:¥50,000.00)"
  [/([币\d元整]) ?\([大小]写\) ?/g, "$1"],
  [/(\() ?[大小]写[:：] ?/g, "$1"],
  // The "one" of it is no figure: "No. 1 is closed".
  [/\bno one\b/gi, "nobody"],
  [/\bhalf a (?=(?:thousand|million|billion)\b)/gi, "0.5 "],
  // Not "a hundred and a thousand": "one hundred and one thousand" is 101,000.
  [/(?<!\band )\ba (?=(?:hundred|thousand|million|billion)\b)/gi, "one "],
  [/\bhalf an hour\b/gi, "30 minutes"],
  [/\bhalf a year\b/gi, "6 months"],
  [new RegExp(`(\\d+|[${HAN_DIGITS}]+)个半小时`, "g"), (match, hours) => (/\d/.test(hours) || readHanNumber(hours) !== null ? `${/\d/.test(hours) ? hours : readHanNumber(hours)}.5小时` : match)],
  [/半个?小时/g, "30分钟"],
  [/(?<![上下前后])半年(?![度报])/g, "6个月"],
  // "$2.2\%$" in the text of a paper, not "$5 $10" in a table
  [/\$(\d+(?:[.,]\d+)*)(?: ?\\?(%))?\$(?!\d)|\\(?=%)/g, "$1$2"],
  [/(?<![\w.,]|\d{4}-\d\d-)\d{1,3}(?:(?:,\d{3})+(?!,?\d)|(?: \d{3})* 000(?!\d))/g, (match) => match.replace(/[ ,]/g, "")],
  [/(?<![\w.,])\.(?=\d)/g, "0."],
  // Not "队伍", "大陆份额" and "收拾"
  [/[壹贰叁肆伍陆柒捌玖拾佰仟萬圆]{2,}|[壹贰叁柒捌玖佰仟萬]|(?<![队大])[肆伍陆拾](?=[万亿元份])|(?<=[\d万亿] ?)圆(?![桌形心柱圈])/g, (match) => [...match].map((digit) => FORMAL_HAN_DIGITS.get(digit)).join("")],
  [/元整/g, "元"],
  [new RegExp(`${NOT_IN_NUMBER}([${HAN_DIGITS}]+)点([零〇一二三四五六七八九]+)(?=[万亿])`, "g"),
    (_match, whole, decimals) => `${readHanNumber(whole)}.${[...decimals].map(parseChineseIntegerWords).join("")}`],
  // "三至五万元", "三百至五百万", "三到五百万", but not "3至5千米", "一至三百号" and "周一至五"
  [new RegExp(`${NOT_IN_NUMBER}(?<![\\w.,周期-]|第 ?)(${NUMBER}|[一二两三四五六七八九十]+)([百千]?)( ?[-–—~至到] ?(?:(?:¥|人民币|RMB|CNY) ?)?)(${NUMBER}|[一二两三四五六七八九十]+)([百千]?(?:万亿|[万亿])|[百千](?![克米瓦卡帕伏焦赫安牛分]))(?![\\d${HAN_DIGITS}千万亿]| ?[号楼层室栋页条])`, "g"),
    (match, first, own, gap, second, scale) => (scale.startsWith(own) ? scaleRange(match, first, gap, second, scale, readHanNumber) : match)],
  // "五十至二百万元", "三百至五千万"
  [new RegExp(`${NOT_IN_NUMBER}(?<![周期]|第 ?)([${HAN_DIGITS}千]+)( ?[-–—~至到] ?)([${HAN_DIGITS}千]+)(万亿|[万亿])(?![\\d${HAN_DIGITS}千万亿]| ?[号楼层室栋页条])`, "g"),
    (match, first, gap, second, scale) => scaleRange(match, first, gap, second, scale, readHanNumber)],
  // "3千万元" and "5百人", but not "5千克" or "5千瓦"
  [new RegExp(`(?<![\\w.,百千])(${NUMBER})([百千])(?![克米瓦卡帕伏焦赫安牛分\\d${HAN_DIGITS}])`, "g"), (_match, number, scale) => scaleUp(number, scale)],
  [new RegExp(`(?<![${HAN_DIGITS}千万亿\\d])([百千万])分之(?:([${HAN_DIGITS}]+)(?:点([零〇一二三四五六七八九]+))?|(${NUMBER}))`, "g"), (match, base, whole, decimals, digits) => {
    const value = digits ?? readHanNumber(whole);
    const figure = `${value}${decimals ? `.${[...decimals].map(parseChineseIntegerWords).join("")}` : ""}`;

    return value === null ? match : `${base === "百" ? figure : round(figure / (base === "千" ? 10 : 100))}%`;
  }],
  [new RegExp(`(${NUMBER}) ?‰`, "g"), (_match, number) => `${round(number / 10)}%`],
  [new RegExp(`${NOT_IN_NUMBER}(?:${NUMBER}|[${HAN_DIGITS}千]+)[万亿][\\d${HAN_DIGITS}千万]+`, "g"), (match) => readMixedHanNumber(match) ?? match],
  [new RegExp(`${NOT_IN_NUMBER}[${HAN_DIGITS}][${HAN_DIGITS}千万]*(?=[元亿])`, "g"), (match) => readHanNumber(match) ?? match],
];

const MONTHS = "January February March April May June July August September October November December".split(" ");
const WEEKDAYS = "Monday Tuesday Wednesday Thursday Friday Saturday Sunday".split(" ");
const getFullName = (names, name) => names.find((full) => full.slice(0, 3).toLowerCase() === name.slice(0, 3).toLowerCase());
const MONTH =
  `(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)(?!\\p{Script=Latin})${PERIOD}?`;
const MONTH_NAME = MONTH.replace("(", "(?:");
// Not the hour of "March 5 – 8 p.m."
const DAY = `(\\d{1,2})(?:st|nd|rd|th)?(?![\\d.,]*\\d|(?::\\d\\d)? ?[ap][.${PERIOD}]? ?m(?!\\p{L}))`;
// "5-March-2024", but not the "5-April" of "March 5-April 7"
const DAY_BEFORE_MONTH = `(?<![\\d.,]|\\d ?[–-])${DAY}(?:(?: of)? |-(?=\\p{L}+[ -]\\d{4}))${MONTH}`;
const YEAR = "(?:,? |-)((?:1[6-9]|2[01])\\d\\d)(?!\\d)";
const WEEKDAY = "(Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?:r?s?|(?:s|nes|rs|ur)?days?)(?!\\p{Script=Latin})";
const writeDate = (year, month, day) => `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
const writeNamedDate = (year, name, day) => writeDate(year, MONTHS.indexOf(getFullName(MONTHS, name)) + 1, day);
// "The tenant may 5 days later ..." and "THE TENANT MAY 5 DAYS LATER ..." name no month.
const isMonth = (name, year) => !/^(?:may|MAY)$/.test(name) || (Boolean(year) && name === "MAY");
// Not "2024年3月5日前" (before): nothing else says that a "2024-03-05" lacks it.
const DATES = [
  // "3 March 200 000 people" is written "March 3 200 000" below, and that is 3,200,000.
  [new RegExp(`(?<=(?:${MONTH_NAME}|\\d(?:st|nd|rd|th)) )\\d{1,3}(?: \\d{3})* 000(?!\\d)`, "giu"), (match) => match.replaceAll(" ", "")],
  // "5-7 March 2024" and "March 5-7, 2024" say the month once, "May 5 to 7 June" says two.
  [new RegExp(`(?<![\\d.,–-]|${MONTH_NAME} )(\\d{1,2}) ?(?:[-–—]|to) ?(?=${DAY} ${MONTH}(?:${YEAR})?)`, "giu"),
    (match, first, _day, name, year) => (isMonth(name, year) ? `${first} ${name}${year ? ` ${year}` : ""} to ` : match)],
  [new RegExp(`(?<!\\p{Script=Latin}|\\b\\d{1,2} )${MONTH} (\\d{1,2}) ?(?:[-–—]|to) ?(?=${DAY}(?! ${MONTH_NAME})(?:${YEAR})?)`, "giu"),
    (match, name, first, _day, year) => (isMonth(name, year) ? `${name} ${first}${year ? ` ${year}` : ""} to ${name} ` : match)],
  [/(?<!\d)0([1-9])(?= ?[月日号])/g, "$1"],
  [/([零〇一二三四五六七八九]{4})年([一二三四五六七八九十]{1,3})月([一二三四五六七八九十]{1,3})[日号](?! ?[之以]?[前后])/g,
    (_match, ...date) => writeDate(...date.slice(0, 3).map(parseChineseIntegerWords))],
  // "13/01/2024", "01/13/2024", "01.02.2024" (the day is first before periods), but not "01/02/2024"
  [/(?<![\d./-])(\d{1,2})([./-])(\d{1,2})\2((?:19|20)\d\d)(?!\d|[./-]\d)/g, (match, one, mark, two, year) => {
    const [day, month] = Number(two) > 12 ? [two, one] : [one, two];

    return Number(day) <= 31 && Number(month) <= 12 && (mark === "." || Number(day) > 12 || day === month) ? writeDate(year, month, day) : match;
  }],
  [/(?<!\d)((?:1[6-9]|2[01])\d\d)(?: ?年 ?(\d{1,2}) ?月 ?(\d{1,2}) ?[日号]|([-/.])(0?[1-9]|1[0-2])\4(0?[1-9]|[12]\d|3[01])(?!\d|\.\d))(?! ?[之以]?[前后])/gu,
    (_match, year, month, day, _mark, otherMonth, otherDay) => writeDate(year, month ?? otherMonth, day ?? otherDay)],
  // "2024年3月5日17时"
  [/(\d{4}-\d\d-\d\d)(?=\d{1,2} ?[:点时]|[上中下]午|[早晚]|凌晨)/g, "$1 "],
  [new RegExp(`(?<!\\p{Script=Latin})${MONTH} ${DAY}${YEAR}`, "giu"), (match, name, day, year) => (isMonth(name, year) ? writeNamedDate(year, name, day) : match)],
  [new RegExp(`${DAY_BEFORE_MONTH}${YEAR}`, "giu"), (match, day, name, year) => (isMonth(name, year) ? writeNamedDate(year, name, day) : match)],
  [new RegExp(`(?<!\\p{Script=Latin})${MONTH} ${DAY}`, "giu"), (match, name, day) => (isMonth(name) ? `${getFullName(MONTHS, name)} ${Number(day)}` : match)],
  [new RegExp(DAY_BEFORE_MONTH, "giu"), (match, day, name) => (isMonth(name) ? `${getFullName(MONTHS, name)} ${Number(day)}` : match)],
  [new RegExp(`(?<!\\p{Script=Latin})${MONTH}${YEAR}`, "giu"), (match, name, year) => (isMonth(name) ? `${getFullName(MONTHS, name)} ${year}` : match)],
  [/(?<=\d{4}-\d\d-\d\d) ?(?:[-–—~至到]|to) ?(?=\d{4}-\d\d-\d\d)/g, " to "],
  [new RegExp(`((?:${MONTHS.join("|")}) \\d{1,2}) ?[-–—~] ?((?:${MONTHS.join("|")}) \\d)`, "g"), "$1 to $2"],
  // In one word: "Monday and Friday" is not "Monday to Friday".
  [new RegExp(`(?<!\\p{Script=Latin})${WEEKDAY}[.${PERIOD}]? ?(?:[-–—]|to|through|until) ?${WEEKDAY}${PERIOD}?`, "giu"),
    (_match, from, to) => `${getFullName(WEEKDAYS, from)}to${getFullName(WEEKDAYS, to)}`],
  [/(?<![\w.,/-])((?:1[89]|20)\d\d)[-–—](?=(?:1[89]|20)\d\d(?![\w/-]|[.,]\d))/g, "$1 to "],
];

// "20 thousand", "$5m", "20k", "50万". Not "HK$5 million", nor "3M masks", "a 10K report", "4K monitors" and "5 m", which are
// no amounts, nor "2k leaves, where k is the depth".
const COUNT = `${NUMBER}|(?:${ENGLISH_SIMPLE_NUMBER_SOURCE})(?:-(?:${ENGLISH_SIMPLE_NUMBER_SOURCE}))?`;
const COUNT_IN_WORDS = `(?:${COUNT})(?: hundred)?(?:(?: and)? (?:${ENGLISH_SIMPLE_NUMBER_SOURCE})(?:-(?:${ENGLISH_SIMPLE_NUMBER_SOURCE}))?)?`;
// The last figure of "$5 or $7 million", "€5, €7 and €9 million" and "fell from $12 to $9 million": the others can have the scale as well.
const AMOUNT_BEFORE = "[$€£¥] ?\\d{1,3}(?:\\.\\d+)? ?(?:[-–—~/]|to|and|or|,(?: and| or)?|versus) ?(?:US)?";
const LAST_OF_LIST = `(?:(?<![\\d.])\\d{1,3}(?:\\.\\d+)? ?(?:[-–—~至到]|to|and|or) ?|${AMOUNT_BEFORE}(?:[$€£¥] ?)?)`;
const writeScale = (_match, sign, number, scale) => `${sign}${scaleUp(number, scale)}`;
const AMOUNTS = [
  [new RegExp(`(?<![\\w.,-])(${COUNT})( ?(?:[-–—~]|to|(?<=\\bbetween (?:US)?[$€£¥]?(?:${COUNT}) )and) ?(?:US)?[$€£¥]?)(${COUNT})[ -]?(hundred|thousand|million|billion|trillion)(?!\\p{Script=Latin})`, "giu"),
    (match, first, gap, second, scale) => scaleRange(match, first, gap, second, scale, normalizeEnglishNumberWords)],
  // "between fifty and one hundred thousand"
  [new RegExp(`(?<![\\w.,-])(${COUNT_IN_WORDS})( (?:to|(?<=\\bbetween (?:${COUNT_IN_WORDS}) )and) )(${COUNT_IN_WORDS}) (thousand|million|billion)(?!\\p{Script=Latin})`, "giu"),
    (match, first, gap, second, scale) => scaleRange(match, first, gap, second, scale, normalizeEnglishNumberWords)],
  // "€40-50k", "$30k-40k"
  [new RegExp(`(?<=(?<![A-RT-Z]|(?<!U)S)[$€£¥] ?)(${NUMBER})(k|m|b|mn|bn)?( ?(?:[-–—~]|to|(?<=\\bbetween (?:US)?[$€£¥] ?${NUMBER}(?:k|m|b|mn|bn)? )and) ?(?:US)?[$€£¥]?)(${NUMBER})(k|m|b| ?mn| ?bn)(?![\\p{Script=Latin}\\p{N}])`, "giu"),
    (match, first, own, gap, second, scale) =>
      own && own.toLowerCase() !== scale.trim().toLowerCase() ? match : scaleRange(match, first, gap, second, scale.trim())],
  [new RegExp(`(?<![\\w.,-]|${LAST_OF_LIST}|(?:[A-RT-Z]|(?<!U)S)\\$ ?)()(${NUMBER})[ -]?(thousand|million|billion|trillion|bn)(?!\\p{Script=Latin})`, "giu"), writeScale],
  [new RegExp(`(?<![A-RT-Z]|(?<!U)S|${AMOUNT_BEFORE})([$€£¥] ?)(${NUMBER})(k|m|b| ?mn| ?bn)(?![\\p{Script=Latin}\\p{N}])`, "giu"), (match, sign, number, scale) => writeScale(match, sign, number, scale.trim())],
  // "100k-200k" and "3万-5万" have it twice.
  [new RegExp(`(?<![\\w.,]|(?<!\\dk)-|${LAST_OF_LIST})()(${NUMBER})(k)(?![\\p{Script=Latin}\\p{N}]|[^.!?\\n]{0,200}\\bk\\b)`, "gu"), writeScale],
  // "5000至1万"
  [new RegExp(`(?<![\\w.,-])(\\d{4}[~至到])()(${NUMBER.replace("+", "{1,2}")})(万)(?![\\d${HAN_DIGITS}千万亿])`, "gu"), (_match, first, ...rest) => first + writeScale(_match, ...rest)],
  [new RegExp(`(?<![\\w.,]|(?<![万亿])-|[万亿] ?|\\d ?(?:[~、/和或与及]|(?:下降|上升|减少|增加|提高|[降减增升涨跌])?[至到]) ?)()(${NUMBER}) ?(万亿|[万亿])(?![\\d${HAN_DIGITS}千万亿])`, "gu"), writeScale],
];

// "5 percent", "500 euros", "EUR 500". "$500" can be Canadian dollars and "20 pounds" a weight.
const CURRENCIES = [
  [/([$€£¥]) (?=\d)/g, "$1"],
  ...CURRENCY_CODES,
  ...[
    ["US$", `USD|(?:US|U\\.S[.${PERIOD}]) dollars?|美元`], ["$", "dollars?"], ["€", "EUR|euros?|欧元|€"], ["£", "GBP|pounds? sterling|英镑"],
  ].map(([sign, names]) =>
    // Not "500 USD vendors", which counts vendors, but "500 euros applies"
    [new RegExp(`(?<![\\w$€£¥.,])(${NUMBER})[ -]?(?:${names})(?!\\p{Script=Latin}|(?<!\\b(?:dollars|euros|sterling)) (?!plus|less|unless|gross|this|across)\\p{L}{3,}s(?!\\p{L})|\\d)`, "giu"), (_match, number) => sign + number]
  ),
  // "5 to 7 euros" (now "5 to €7") and "€5-7", but not "€5 - 7 days"
  [new RegExp(`(?<![\\w$€£¥.,-]|\\bin )(${NUMBER}) ?(?:to|[-–—~]) ?((?:US)?[$€£])(?=\\d)`, "g"), "$2$1 to $2"],
  [new RegExp(`\\bbetween ((?:US)?[$€£])?(${NUMBER}) and ((?:US)?[$€£])(?=\\d)`, "g"), (match, sign, number, other) => (sign && sign !== other ? match : `${other}${number} to ${other}`)],
  [new RegExp(`((?:US)?[$€£])(${NUMBER}) ?(?:to|[-–—~]) ?(?:\\1)?(${NUMBER})(?= ?(?:$|[;:!?)/\\n${PERIOD}]|[.,](?!\\d)|(?:per|an?|each|every|and|or|for|in|on|if|when|depending|plus)\\b))`, "g"), "$1$2 to $1$3"],
];
const YUAN = [
  [new RegExp(`(${NUMBER}) ?元 ?人民币`, "g"), "$1元"],
  [new RegExp(`(?:人民币|(?<!\\w)(?:RMB|CNY)) ?¥? ?(${NUMBER})(?: ?元)?`, "gu"), "$1元"],
  [new RegExp(`(?<![\\w$€£¥.,-])(${NUMBER}) ?(?:RMB|CNY|yuan|renminbi)(?!\\p{Script=Latin})`, "giu"), "$1元"],
];
// Where a document names another currency too, "人民币" and "¥" (which is the yen as well) say something.
const OTHER_CURRENCY = /日本|东京|大阪|香港|台湾|台北|澳门|新加坡|港[币幣元]|台[币幣]|日[元币圆]|円|美[元金]|欧元|英镑|[澳加新韩坡大亚]元|HK\$|[$€£]|\b(?:HKD|TWD|NT|JPY|USD|EUR|GBP|yen|dollars?|euros?|pounds?)\b/i;
// Next to Chinese text "¥" is the yuan.
const getYuanSign = (text) => (/\p{Script=Han}/u.test(text) && !/[ぁ-ヿ]/.test(text) ? [[new RegExp(`¥ ?(${NUMBER})(?: ?元)?`, "g"), "$1元"]] : []);

// "5 p.m." is written "17:00": in "5:00 p.m." there is a "5:00" as well.
const writeTime = (hour, minutes = "00") => (hour > 12 ? `${hour}:${minutes}` : `${hour || 12}:${minutes} ${hour === 12 ? "p" : "a"}${PERIOD}m${PERIOD}`);
const TIMES = [
  [/(?<![\d:.,-])0(\d)(?=:[0-5]\d|[点时])/g, "$1"],
  // "17:00 hours"
  [/(\d:[0-5]\d) ?(?:hrs?|hours?|h)(?!\p{Script=Latin})/giu, "$1"],
  // "下午三时", "晚9点", but not "最晚9点" and "晚一点"
  [new RegExp(`(?<=(?:[上中下]午|[早晚]上?|凌晨) ?)(?!(?<=[早晚])一点)([${HAN_DIGITS}]{1,3})(?= ?[点时])`, "g"), (match) => readHanNumber(match) ?? match],
  // "九时三十分", "三点一刻"
  [new RegExp(`(?<=\\d ?[点时] ?)([${HAN_DIGITS}]{1,3})(?=分(?!钟))`, "g"), (match) => readHanNumber(match) ?? match],
  [/(?<=\d ?[点时] ?)([一三])刻钟?/g, (_match, quarters) => (quarters === "一" ? "15分" : "45分")],
  [/(?<![最不更较提太过])([早晚])(?= ?\d{1,2}(?::\d\d|[点时]))/g, "$1上"],
  // "9-17点", but not "第3-5点"
  [/(?<![\d:.,第-]|第 )(\d{1,2})( ?[-–—~至到] ?)(?=(\d{1,2}) ?[点时](?![间段]))/g,
    (match, first, gap, second) => (Number(first) < Number(second) && second <= 24 ? `${first}点${gap}` : match)],
  // "下午2:00至5:00"
  [/([上下]午|[早晚]上)( ?(\d{1,2})(?::[0-5]\d|[点时](?: ?半| ?\d{1,2}分)?整?) ?[-–—~至到] ?)(?=(\d{1,2})(?::[0-5]\d|[点时]))/g,
    (match, half, first, from, to) => (Number(from) < Number(to) && Number(to) < 12 ? `${match}${half}` : match)],
  // "from 5 to 8 p.m.", not "March 5 – 8 p.m."
  [new RegExp(`(?<![\\d:.-]|(?:${MONTHS.join("|")}) )(\\d{1,2}(?:[:.][0-5]\\d)?)( ?(?:[-–—~]|to|until|(?<=\\bbetween \\d{1,2}(?:[:.][0-5]\\d)? )and) ?)(?=(\\d{1,2})(?:[:.][0-5]\\d)? ?([ap])[.${PERIOD}]? ?m(?![\\p{L}\\p{N}]))`, "giu"),
    (match, first, gap, hour, half) => (Number.parseInt(first, 10) < hour && hour < 12 ? `${first} ${half.toLowerCase()}m${gap}` : match)],
  // "8 AM", not "50 pM" or "74 pm" (picometres)
  [new RegExp(`(?<![\\d:.])(0?[1-9]|1[0-2])(?:[:.]([0-5]\\d))? ?(?:([ap])[.${PERIOD}]? ?m|([AP])[.${PERIOD}]? ?M)(?![\\p{L}\\p{N}])(?:${PERIOD}|\\.(?=[-–—~]))?`, "gu"),
    (_match, hour, minutes, lower, upper) => writeTime((hour % 12) + (/p/i.test(lower ?? upper) ? 12 : 0), minutes)],
  // "下午3点半", "15时30分". "9点" can be in the evening.
  [/(?:(?:(上午|早上)|(下午|晚上(?= ?(?:[6-9]|1[01])))) ?)?(?<![\d:.])(\d{1,2})(?::([0-5]\d)|[点时]钟?(?: ?(半)| ?(\d{1,2})分)?整?)(?![\d:])/gu,
    (match, morning, afternoon, hour, colonMinutes, half, wordMinutes) => {
      const minutes = half ? "30" : (colonMinutes ?? (wordMinutes ?? "00").padStart(2, "0"));

      return hour > 23 || (morning && hour > 11) || (!morning && !afternoon && colonMinutes) ? match
        : morning || afternoon ? writeTime(Number(hour) + (afternoon && hour < 12 ? 12 : 0), minutes)
          : `${hour}:${minutes}`;
    }],
];
// "17:30" and "17时" (not "库存低于20时") say that a "9:00" next to it is in the morning, but not in "02:00 to 05:00 PM and 17:30", nor where a time of the
// day is named: "The dinner on Friday evening starts at 8:00".
const is24HourClock = (text) =>
  /(?<![\d:.]|[低高少多大小]于 ?|不足 ?|满 ?|达到? ?|超过 ?|[升降涨跌增减加扣]了? ?|[第积得] ?)(?:1[3-9]|2[0-3])(?::[0-5]\d(?![\d:])|时|点(?=[\d半整至到前后起]| ?[-–—~]|[，。、；]|$))/.test(text) &&
  !/\d ?[ap]\.? ?m(?!\p{L})|[下中]午|午后|凌晨|[晚夜]|\b(?:noon|afternoon|evenings?|night|tonight|midnight)\b/iu.test(text);
const BARE_TIME = [new RegExp(`(?<![\\d:.])([01]?\\d|2[0-3]):([0-5]\\d)(?![\\d:]| [ap]${PERIOD}m)`, "g"), (_match, hour, minutes) => writeTime(Number(hour), minutes)];
const UNTIL_TIME = [new RegExp(`(?<=:\\d\\d(?: [ap]${PERIOD}m${PERIOD})?) ?[-–—~至到] ?(?=\\d)`, "g"), " to "];
const getTimes = (text) => [...TIMES, ...(is24HourClock(text) ? [BARE_TIME] : []), UNTIL_TIME];

const UNIT_NAMES = [
  ["kg", "kgs?|kilos?|kilograms?|公斤|千克"], ["mg", "mg|milligrams?|毫克"], ["mcg", "μg|mcg|micrograms?|微克"], ["g", "grams?|克"], ["km", "kms?|kilomet(?:er|re)s?|公里|千米"],
  ["cm", "cm|centimet(?:er|re)s?|厘米"], ["mm", "mm|millimet(?:er|re)s?|毫米"], ["m2", `m2|sq[.${PERIOD}]? ?m|square met(?:er|re)s?|平方米|平米`],
  ["m", "met(?:er|re)s?|米"], ["ml", "ml|millilit(?:er|re)s?|毫升"], ["L", "lit(?:er|re)s?|升(?![至到高级为])"], ["GB", "GB|gigabytes?"], ["MB", "MB|megabytes?"], ["TB", "TB|terabytes?"],
  ["hours", "hrs?|hours?"], ["minutes", "mins?|minutes?"], ["seconds", "secs?|seconds?"], ["ms", "ms|milliseconds?"], ["°C", "°C|degrees Celsius|摄氏度"],
  ["kWh", "kWh|kilowatt[ -]hours?|千瓦时"], ["kW", "kW|kilowatts?|千瓦"], ["GHz", "GHz|gigahertz"], ["mAh", "mAh"], ["V", "volts?"], ["W", "watts?"],
  // One letter in its own case only: "3M" is a company, "5H" a plug, "5G" a network.
  ["m", "m", "gu"], ["L", "[lL]", "gu"], ["g", "g", "gu"], ["hours", "h", "gu"], ["seconds", "s", "gu"], ["V", "V", "gu"], ["W", "W", "gu"],
];
const UNITS = UNIT_NAMES.map(([unit, names, flags = "giu"]) => [
  new RegExp(`(?:(?<=(?:\\d|\\bper) )|(?<=\\d)(-?))(?:${names})(?!\\p{Script=Latin}|\\d)${PERIOD}?`, flags), (_match, glued) => (glued === undefined ? unit : ` ${unit}`),
]);
const UNIT = `(?:${UNIT_NAMES.map(([unit]) => unit).join("|")})(?!\\p{Script=Latin}|\\d)`;
// "5 kg to 10 kg", "5-10 kg", "5至10 kg", behind the units
const RANGES = [
  [new RegExp(`(\\d) (${UNIT}) ?(?=(?:to|[-–—~至到]) ?\\d[\\d.]* \\2)`, "gu"), "$1 "],
  [new RegExp(`(?<![\\w.,/-])(\\d[\\d.]*) ?(?:to|[-–—~至到]) ?(?=\\d[\\d.]* ${UNIT})`, "gu"), "$1 to "],
];

// "five percent (5%)" says it twice, "five percent (4%)" does not.
const SAID_TWICE = [new RegExp(`(?<![\\w.])((?:US)?[$€£¥]?${NUMBER}[%元]?)((?: \\p{L}+)?) ?\\(\\1(?:\\2)?\\)`, "gu"), "$1$2"];
const BEFORE_NUMBER = `(?= ?(?:US)?[$€£¥]?\\d)`;
const QUANTITIES = [
  [/(?<=\d)[ -]?(?:%|(?:percent|per cent|pct)(?!\p{L}))/giu, "%"],
  [/(\d)\.0+(?= ?[%元])|(?<=[$€£¥]\d{0,20})(\d)\.00(?!\d)/g, "$1$2"],
  SAID_TWICE,
  // "80% to 85%", "80 to 85%", "80-85%", and "5-7天"
  [/\bbetween (\d[\d.]*)%? and (?=\d[\d.]*%)/g, "$1% to "],
  [/% ?(?:to|[-–—~至到]) ?(?=\d[\d.]*%)/g, "% to "],
  [/(?<![\w.,-])(\d[\d.]*)(?: to |[-–—~至到])(?=\d[\d.]*%)/g, "$1% to "],
  // "10月1-7日", "3月5日-4月7日", and "3月5日至7日" says the month once
  [/(月 ?\d{1,2}) ?[-–—~至到] ?(?=\d{1,2} ?[日号])/g, "$1日至"],
  [/(?<=日) ?[-–—~到] ?(?=(?:\d{4} ?年 ?)?(?:\d{1,2} ?月 ?)?\d{1,2} ?[日号])/g, "至"],
  [/(\d{1,2} ?月 ?)(\d{1,2} ?[日号])至(?=\d{1,2} ?[日号])/g, "$1$2至$1"],
  // "100元至200元"
  [/(\d) ?(\p{Script=Han}{1,2}) ?(?=[-–—~至到] ?\d[\d.]* ?\2)/gu, "$1"],
  // A range rises: not "3-2获胜". "3-502室", "图3-5" and "Part 10-12" are numbers of one thing.
  [/(?<![\w.,-]|[图表] ?)(\d[\d.]*)[-–—~到](?=(\d[\d.]*) ?(?![号室房])\p{Script=Han})/gu, (match, first, second) => (Number(first) < Number(second) ? `${first}至` : match)],
  [new RegExp(`(?<![\\w.,/-]|\\b(?:Part|Form|Model|Type|Room|Item|Order|Case|Table|Fig(?:ure|${PERIOD})?|No${PERIOD}?) )(\\d[\\d.]*) ?[-–—~] ?(?=(\\d[\\d.]*) \\p{Ll})`, "gu"),
    (match, first, second) => (Number(first) < Number(second) ? `${first} to ` : match)],
  [new RegExp(`\\b(?:(?:no|not) (?:less|fewer) than|a minimum of|(?<!\\d ?)min(?:imum|${PERIOD})?)${BEFORE_NUMBER}`, "gi"), "at least"],
  [new RegExp(`\\b(?:(?:no|not) more than|not (?:to exceed|exceeding)|up to|a maximum of|max(?:imum|${PERIOD})?)${BEFORE_NUMBER}`, "gi"), "at most"],
  [/(\d[\d.]*%?) or (?:more\b(?! than)|(less|fewer)\b(?! than))/gi, (_match, number, less) => `at ${less ? "most" : "least"} ${number}`],
  [new RegExp(`\\b(?:about|roughly|approx${PERIOD}?)${BEFORE_NUMBER}`, "gi"), "approximately"],
  // Not the ranges "5%~10%" and "2 °C ~ 8 °C", but "Phase 2 has ~500"
  [/(?<!\d ?(?:%|°?\p{L}{0,3})? ?)~ ?(?=(?:US)?[$€£¥]?\d)|(?<=\p{L} )~(?=(?:US)?[$€£¥]?\d)/gu, "approximately "],
  [new RegExp(`不得?(?:少于|低于|小于)${BEFORE_NUMBER}`, "g"), "至少"],
  [new RegExp(`(?:不得?(?:超过|多于|高于|大于)|至多)${BEFORE_NUMBER}`, "g"), "最多"],
  [/(?:为 ?)?(?<![\w.,第]|至少 ?)(\d[\d.]* ?(?:%|(?![层楼])\p{Script=Han}{1,2}))以上/gu, "至少$1"],
  [/(至少|最多)为 ?(?=\d)/g, "$1"],
  // Within so many days, not until a day of the month: "每月工资发放不得超过15日"
  [/(?<=(?<!月的? ?(?:\d{1,2} ?日? ?[-–—~至到] ?)?)(?<!\d)\d{1,9}) ?日(?=[以之]?内)|(?<=(?<!(?:[每当次]月|日期|最迟(?!应?提前))[^,，。;；\n]{0,20})(?:提前|逾期|超过|之日起|最多|至少) ?\d{1,3}) ?日|(?<=3[2-9]|[4-9]\d|\d{3}) ?日/g, "天"],
  [/(?<=\d ?(?:km|公里|千米)) ?\/ ?小时/g, " per hours"],
  [/(?<=\d ?(?:升|毫升|m?[lL])) ?\/ ?分钟?/g, " per minutes"],
  // "€5/kg", "50 km/h" and "100 requests/minute". A word follows: "5/12" is no rate.
  [/ ?\/(?<=\d[\d.]{0,20}(?:[ /]?[\p{L}%°]{1,14}\d?){0,2} ?\/) ?(?=(?:hours?|hrs?|h|minutes?|min|seconds?|s|days?|nights?|weeks?|months?|quarters?|years?|persons?|users?|units?|pieces?|kg|kilograms?|g|ml|[lL]|lit(?:er|re)s?|m2|km|kWh)(?!\p{L}))/gu, " per "],
  // "5 euros a month", but not "5 euros a month after the delivery"
  [/(?<=(?:[$€£¥]\d[\d.]{0,20}|\d[%元]|\d ?(?:hours?|hrs?|h|(?:vacation |working )?days?|times|mg|g|kg|GB|MB|km)(?: of \p{L}{1,14})?|\b(?:once|twice)))(?: for (?:each|every)| an?| each| every) (hour|day|night|week|month|quarter|year|person)(?!\p{L}| (?:after|before|later?|ago|earl(?:y|ier)|ahead|beforehand|following|into|off|from|apart|in advance)\b)/giu, " per $1"],
];

// Not the "no" of "clause no. 5"
const NO = `\\b(?:no(?!${PERIOD})|not|nobody|none|nowhere|never|neither|nor|nothing|hardly|scarcely|barely|rarely|seldom|without)\\b`;
// Any character of a sentence: the periods of "3.5", "bldg. 5" and "the U.S. Embassy" do not end it, nor does a line break
// before a small letter. Each character fits one of the four only: with two ways to read "B.A., B.S., M.A." the time doubles with every period.
const INSIDE = "(?:[^.!?\\n]|\\n(?=\\p{Ll})|[.!?](?!\\s(?!\\d))|(?<=\\b\\p{L}|& Co)\\.(?=\\s(?!\\d)))";
// Where a word for a duty or a permission states none: "whether" or "if the tenant has to pay", "it is a myth that he has to",
// "he may have to", and a question, if the answer is not yes. "If it rains, he has to pay" states it.
const UNSTATED = `(?:(?<=\\b(?:[Ww]hether|[Ii]f|[Uu]nless(?! otherwise)|[Ii]n case(?! of)|myths?|misconceptions?|rumou?rs?|wrongly|mistakenly|falsely|(?:false|untrue|incorrect|den(?:y|ies|ied)|doubts?|claim(?:s|ed)?|propos(?:als?|ed)) that)\\b(?:(?![,;])${INSIDE}){0,200}|\\b(?:may|might|could|would|[Ss]hould|used to)(?: \\p{L}+)?\\s[Mm]ust)|(?=${INSIDE}{0,400}\\?(?!\\s+(?:A\\S{0,6}\\s+)?(?:[Yy]es|YES)\\b)))`;
// A line of a Chinese PDF breaks anywhere in a sentence.
const INSIDE_HAN = "(?:[^,，。;；!?！？\\n]|(?<=\\p{Script=Han})\\n(?=\\p{Script=Han}))";
const UNSTATED_HAN = `(?:(?<=(?:是否|如(?![下何实期约此])|若(?!干)|假如|倘若|除非|误[以认]为|误传|谣传|声称|主张|诉称|辩称|可能)${INSIDE_HAN}{0,60})|(?=${INSIDE_HAN}{0,60}(?:与否|吗|的(?:[,，]|说法|传言|谣言|误解|主张)))|(?=(?:${INSIDE_HAN}|[,，]){0,100}[?？](?!\\s*(?:答[:：]\\s*)?(?:是(?!否)|对[,，。]))))`;
const PARTY_WORD = "(?:[方人员工户商者客师]|(?<![发产])生|公司|企业|单位|机构|部门|业主|房东|股东|董事|学校|医院|银行)";
const PARTY = `(?<=${PARTY_WORD}(?:每[日天周月年])?)`;
const WORDS = [
  [new RegExp(`(?<=\\d%) ?(?:per annum\\b|p\\.a\\b${PERIOD}?)`, "gi"), " per year"],
  // "within a month"
  [/\ban hour\b/gi, "1 hours"],
  [/\ba (?=(?:day|week|month|year)\b)/gi, "1 "],
  [new RegExp(`\\be[.${PERIOD}]g\\b[.${PERIOD}]?`, "gi"), "for example"],
  [new RegExp(`\\bi[.${PERIOD}]e\\b[.${PERIOD}]?`, "gi"), "that is"],
  [/\bwon't\b/gi, "will not"],
  [/\bcan(?:'t| not(?! only))\b/gi, "cannot"],
  [/n't\b/gi, " not"],
  [/\b(?:shall not|(?:is|are) (?:not (?:allowed|permitted)|forbidden|prohibited) to)\b/gi, "must not"],
  [/\b(?:need not|(?:do|does) not (?:have|need) to|(?:is|are) not (?:required|obliged|obligated) to)\b/gi, "is not required to"],
  [/\b(?:is|are) (?:allowed|permitted) to\b/gi, "may"],
  // "Nobody has to pay" is not "nobody must pay", but "4.2 If the rent is not paid, the tenant has to pay" is "must pay".
  // Nor is "the time the buyer has to cancel" and "what the hotel has to offer" a duty.
  [new RegExp(`\\b(?:shall|(?:is|are) (?:required|obliged|obligated) to|(?<!\\b(?:rights?|time|period|chance|opportunity|options?|(?:long|days) do(?:es)?)(?: that| which)?(?: \\p{L}+){1,3} )(?:has|have) to(?! (?:offer|say)\\b))\\b(?:(?<!${NO}${INSIDE}{0,400})|(?<=(?:^|[.!?;\\n] ?)(?:(?:[-*•]|\\(?[\\d.]{1,8}\\)?|\\(?[a-z]\\)) )?(?:if|where|when|unless|once|in (?:the event|case)|(?:no|not) later than)\\b(?:(?!,)${INSIDE}){0,200},(?:(?!${NO})${INSIDE}){0,200}))`, "giu"), "must"],
  [/\bnot later than\b/gi, "no later than"],
  [/\bsuch as\b/gi, "like"],
  [/不应当?(?![当该收付届用急变聘诉得激力邀运征允有])/g, "不得"],
  // Not "应收账款", "应用系统", "相应", "应税行为", "应否" and "为应对疫情", but "应付清" and "公司应对员工进行培训"
  [new RegExp(`(?<![相反供适对响感效答回顺呼因报照接])应(?:(?=付清|付给|收取|收回)|(?![当该收付届用急变聘诉得激力邀运征允有税对俱试否]|[纳缴退还](?:税[款额所项]|款项|金额|费用|本[金息])|发工资|发数|计利息))|${PARTY}应(?=对[^，。；,;]{1,20}(?:进行|予以|给予|加以|[作做]出|承担|负责|实[行施]|开展|提供|支付|履行|保密))`, "g"), "应当"],
  // "公司必须", "员工均必须" and "公司对于投诉必须", but not "公司的发票必须"
  [new RegExp(`(?<=${PARTY_WORD}(?:[均都也亦还仍则]|每[日天周月年次]|(?:对于?|在|于|自|就|按照?|因|如)[^，。；：,;:.!?\\n的]{1,20})?)必?须(?![知否])`, "g"), "应当"],
  // Not "无须", "须知" and "胡须". The check knows 必须 as a duty.
  [/(?<![必无毋勿免不只何胡触根])须(?![知否要臾弥根发眉])/g, "必须"],
  [new RegExp(`${PARTY}不可(?:以|(?![抗避能或分见靠]))`, "g"), "不得"],
  [/(?<=^|[，,。；;：:\n] ?)(?:如果|假如|倘若|若(?!干))/g, "如"],
  [new RegExp(`${PARTY}可(?![以否能用靠见观行持变支乐疑燃供辨信]|回收[物垃]|转换?[债股])`, "g"), "可以"],
  // Words that the check does not know as a duty or a permission, in the claim and its sources alike
  [new RegExp(`\\b(?:[Mm]ust(?: not)?|may|May(?= \\p{Ll})|is not required to)\\b${UNSTATED}`, "gu"), (match) => ({ must: "has to", "must not": "has to not", may: "gets to" })[match.toLowerCase()] ?? "has not to"],
  [new RegExp(`(?:应当|必须|不得|(?<!不)可以)${UNSTATED_HAN}`, "gu"), (match) => ({ 不得: "不要", 可以: "能" })[match] ?? "要"],
  [/每个(?=月)/g, "每"],
  [/每日/g, "每天"],
  [/星期(?=[一二三四五六日天])/g, "周"],
  [/(?<=周)天(?![\d天数气])|(?<=周[一二三四五六日天])(?:到|[-–—~])(?=周)/g, (match) => (match === "天" ? "日" : "至")],
];
// The same word in British and American English, and with and without its hyphen.
const SPELLINGS = [
  [/(?<=\p{L}{3})our(?=(?:s|ed|ing|able|ite|ites|ful|hood|ly|al)?\b)/giu, "or"],
  [/(?<=\p{L}{3}i|\p{L}aly)s(?=(?:e[ds]?|ers?|ing|ations?)\b)/giu, "z"],
  [/(?<=cent|met|lit|theat|fib)re(d?)/gi, (_match, past) => (past ? "ered" : "er")],
  [/(?<=\b(?:lic|def|off))ence/gi, "ense"],
  [/(?<=(?:labe|mode|trave|cance|signa|channe|leve|tota))ll(?=(?:ed|ing|ers?)\b)/gi, "l"],
  [/(?<=\b(?:cata|dia)lo)gue/gi, "g"],
  [/(?<=\bprogra)mme(?=s?\b)/gi, "m"],
  // Not the name
  [/\bgrey(?=s?\b)/g, "gray"],
  [/(?<=\b(?:insta|enro|fulfi|wi|ski))l(?=ments?\b|s?\b|ful(?:ly)?\b)/gi, "ll"],
  [/(?<=\b(?:judg|acknowledg))ement/gi, "ment"],
  [/(?<=\blearn)t\b/gi, "ed"],
  [/ï/gi, "i"],
  [/\b(pre|bi|multi|hyper|semi|sub|non|fine|feed)-(?=\p{L}{3})/giu, "$1"],
  [/\b(e)-(?=mails?\b)|\b(co)-(?=operat|ordinat|worker)/gi, "$1$2"],
  [/\b(?:tyre|aluminium|analogue|artefact|cheque)(?=s?\b)/gi, (word) => ({ aluminium: "aluminum", analogue: "analog", artefact: "artifact", cheque: "check", tyre: "tire" })[word.toLowerCase()]],
  [/\bdata set(?=s?\b)/gi, "dataset"],
  [/\bweb site(?=s?\b)/gi, "website"],
];

// "3 years" and "36 months". "2 to 3 years" is one piece, "2 or 36 months" is not "2 or 3 years".
const convert = (factor, unit) => (_match, first, gap, second) => `${first ? round(first * factor) + gap : ""}${round(second * factor)}${unit}`;
const NOT_BEHIND_NUMBER = "(?<![\\w.,:第-]|\\d ?(?:[-–—~至到或和、,]|to|and|or) ?)";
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
const HAN_UNIT =
  "[%个人元天周年日月次章席项页把间台辆套件份名位条款节块张家栋层楼吨米倍种类批笔期箱瓶岁本季]|小时|分钟|公斤|千克|公里|千米|平方米|平米|工作日";
const NUMBER_WORDS = [
  // Not the "million" of "HK$5 million" and "5 or 7 million", which no rule for amounts has read
  [new RegExp(`(?<!\\d[ -]?(?=hundred|thousand|million))(?:${ENGLISH_NUMBER_WORDS_PATTERN.source})`, "gi"), (match) => normalizeEnglishNumberWords(match)],
  // "五把钥匙", "第三条", "三至五名" and "三十多家". "二层" is the second floor and not "两层".
  [new RegExp(`${NOT_IN_NUMBER}(?!(?<!第 ?)二 ?[层期批栋套])(?:[${HAN_DIGITS}万]|千(?![克米]))+(?=(?: ?[-–—~至到] ?[\\d${HAN_DIGITS}千万]+)? ?[多余]?[万亿]? ?(?:${HAN_UNIT}))`, "g"),
    (match) => readHanNumber(match) ?? match],
];
// `was` is the text before, `starts` and `ends` say for each character of `text` which part of `was` it stands for.
const rewrite = (value, namesOtherCurrency = false) =>
  memoizeInEvidenceContext(`writeOneWay ${namesOtherCurrency}`, value, () => {
    const was = normalizeSemanticText(value).replace(/[^\S\n]+/g, " ");
    const starts = Array.from({ length: was.length }, (_character, place) => place);
    // The dates before the figures: the "2,000" of "On March 5, 2,000 people came" is no year. And before the number words:
    // "five June 2024 deliveries" are not of June 5. The amounts before them for "$5 million", and behind them for "two billion".
    const amounts = applyAll({ ends: starts.map((place) => place + 1), starts, text: protectAbbreviations(was), was }, [
      RESTATED, ...LAYOUT, ...DATES, ...FIGURES, ...AMOUNTS, ...NUMBER_WORDS, SAID_TWICE, ...AMOUNTS, ...CURRENCIES,
    ]);
    const yuan = namesOtherCurrency ? amounts : applyAll(amounts, [...YUAN, ...getYuanSign(amounts.text)]);

    return applyAll(yuan, [...getTimes(yuan.text), ...QUANTITIES, ...UNITS, ...RANGES, ...WORDS, ...SPELLINGS]);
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

// "The authors use ..." says of a paper what it says itself with "we", if it does not speak of other authors: not "the
// authors of BERT" nor "In GloVe, the authors", and not the "we" of someone quoted ("P7: We never read the terms").
const SPEAKS_OF_AUTHORS =
  /(?:^\W*[Tt]he|^(?!In (?!(?:Section|Table|Figure|Appendix)\b)[^,]*\p{Lu}).*, the) authors\b(?! (?:of (?!(?:this|the) (?:paper|study|work|article)\b)|(?:from|at|behind)\b))/u;
const QUOTED = "[\"“„«][^\"“”„«»]*[\"“”»]";
// What stands before a colon at the start of a line in a paper. Any other label ("Nurse 2:", "Maria:") says who speaks from there on.
const HEADING =
  "(?:Abstract|Summary|Introduction|Background|Motivation|Overview|Objectives?|Goals?|Aims?|Approach|Methods?|Methodology|Model|Architecture|Data|Datasets?|Corpus|Setup|Settings?|Implementation|Training|Evaluation|Experiments?|Baselines?|Metrics|Results|Findings|Analysis|Discussion|Limitations|Conclusions?|Contributions?|Table|Figure|Fig|Section|Step|Phase|Stage|Study|Task|RQ|Q|H|Note|We|Our|The|This|These|There|Here|As|In|For|To|It)";
const SAYS = "(?:said|says?|told|tells|explain(?:s|ed)|describe[sd]|recall(?:s|ed)|add(?:s|ed)|comment(?:s|ed)|report(?:s|ed)|stated?|answer(?:s|ed)|repl(?:ies|ied)|wrote|writes|put it)";
const OF_OTHERS = new RegExp(
  [
    QUOTED,
    `(?<=(?:^|\\n)(?:[-•*] ?)?)(?!${HEADING}\\d*\\b)\\p{Lu}[\\p{L}\\d.'’-]*(?: [\\p{L}\\d.'’#-]+){0,2}(?: \\([^()\\n]{0,40}\\)|, [^:.!?\\n]{0,40})?:\\s[^]*`,
    `\\bQ[.:${PERIOD}]\\s[^\\n]*\\?\\s+A[.:${PERIOD}]\\s[^]*`,
    `(?<=\\b${SAYS}\\b[^.!?:\\n]{0,80}):\\s(?:${QUOTED}|[^\\n"“„«])*`,
    `(?<!\\b${HEADING}|\\b(?!Tab|Fig)${HEADING} ?\\d[\\d.]*):\\s(?:['‘][^\\n]*|[^.!?\\n"“„«]*)`,
  ].join("|"),
  "gu"
);
// "(P7)", and behind a sentence "(patient 7)", "[Nurse A]" or "— Anna, 34" name who has said it. "(P1–P12)", "P100 GPUs" and "(see Table 2)" do not.
const SPEAKER_BEHIND =
  /[([](?:P|ID|Participant|Interviewee|Respondent|Informant|Patient|Nurse) ?#?\d{1,2}[)\]]|[.!?…]['’]?\s?(?:[([](?!(?:see|cf|Table|Fig|Figure|Section|Sec|Eq|Appendix|App)\b|[ivx]+[)\]])(?=[^()[\]\n]*(?:\p{L}{2}|\p{L}\d))(?![^()[\]\n]*\d{4})[^()[\]\n.]{1,40}[)\]]|[—–] ?\p{L}[^.\n]{0,30}(?=\n|$))/iu;
// A text with the "we" of someone else, or with a quote that is cut off, is left as it is.
const isWrittenByAuthors = (text) =>
  !/["“”„«»]/.test(text.replace(new RegExp(QUOTED, "g"), "")) &&
  !SPEAKER_BEHIND.test(text) &&
  !text.match(OF_OTHERS)?.some((part) => /\b(?:we|our)\b/i.test(part));
// A sentence keeps its capital letter: in small letters it would go on with the one before.
const AS_AUTHORS = [[/\b(W|w)e\b/g, (_match, letter) => `${letter === "W" ? "T" : "t"}he authors`]];

// "5%,10天" and "12:00,14:00" are two numbers each, "1,000" is one.
const NUMBER_BEFORE = /(?:[+-]?(?:US)?[$€£¥]?\d+(?:[.:-]\d+|,\d{3}(?!\d))*%? ?|[\p{Script=Latin}\d$€£¥+-]+)$/u;
const NUMBER_BEHIND = /^(?: ?(?:US)?[$€£¥]?\d+(?:[.:-]\d+|,\d{3}(?!\d))*%?|[\p{Script=Latin}\d-]+)/u;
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
    ? [...text.matchAll(new RegExp(`(?<![\\p{Script=Latin}\\d$€£¥+-]|\\d[.:]|\\d,(?=\\d{3}(?!\\d)))${escapeRegExp(phrase)}(?![\\p{Script=Latin}\\d]|(?<=\\d)(?:[.:-]\\d|,\\d{3}(?!\\d)))`, "giu"))]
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

/** How to rewrite this claim and its sources (`read` changes the text of a source before). */
const getRewriting = (wholeSentence, citations, read = (text) => text) => {
  const listFields = (citation) => CHECKABLE_CITATION_FIELDS.filter((field) => citation?.[field]).map((field) => [field, citation[field]]);
  const namesOtherCurrency = [wholeSentence, ...citations.flatMap(listFields).map(([, text]) => text)].some((text) => OTHER_CURRENCY.test(text));
  // The checkable fields of each citation, rewritten: [field, text].
  const sources = citations.map((citation) => {
    const fields = listFields(citation).map(([field, text]) => [field, applyAll(rewrite(read(text), namesOtherCurrency), CONVERSIONS)]);
    // Not "They asked the authors to rate it". Every field has a say: an excerpt has no line breaks, which show who speaks.
    const isByAuthors = SPEAKS_OF_AUTHORS.test(wholeSentence) && fields.every(([, { text }]) => !/\bauthors?\b/i.test(text) && isWrittenByAuthors(text));

    return isByAuthors ? fields.map(([field, source]) => [field, applyAll(source, AS_AUTHORS)]) : fields;
  });
  const isInSources = (opening) => sources.flat().some(([, { was }]) => was.toLowerCase().includes(opening.trim().toLowerCase()));

  return {
    rewriteClaim: (text) =>
      applyAll(rewrite(text.replace(OPENING_PATTERN, (opening, bullet) => (isInSources(opening) ? opening : bullet)), namesOtherCurrency), CONVERSIONS),
    sources,
  };
};

/** The claim as its sources would write it: "five euros" becomes "€5" where the sentence it is about has "€5". */
const writeLike = (claim, wholeSentence, sentences) => {
  const find = (phrases) => phrases.map((phrase) => [phrase, findPhrase(phrase, claim)]).filter(([, places]) => places.length > 0);
  const single = find([...new Set([claim, ...sentences].flatMap(getPhrases))]);
  // "5 to 10" and "10 kg" share a figure: "5 to 10 kg" is one phrase as well.
  const joined = single.flatMap(([, places]) => places).sort(([left], [right]) => left - right).reduce((places, [from, to]) => {
    const [start, end] = places.at(-1) ?? [0, 0];

    return from < end ? [...places.slice(0, -1), [start, Math.max(end, to)]] : [...places, [from, to]];
  }, []);
  const phrases = find([...new Set([...single.map(([phrase]) => phrase), ...joined.map(([from, to]) => claim.text.slice(from, to).toLowerCase())])])
    .sort(([left], [right]) => right.length - left.length);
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
    // "10 GB" stays as it is where the source has "10 Gb".
    .filter(({ from, to, written: text }) => claim.was.slice(claim.starts[from], claim.ends[to - 1]).toLowerCase() !== text.toLowerCase())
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
  const { rewriteClaim, sources } = getRewriting(wholeSentence, citations, joinWrappedLines);
  const sentences = sources.flat().flatMap(([, source]) => splitSentences(source));
  const write = (text) => writeLike(rewriteClaim(text), wholeSentence, sentences);

  return { ...input, citations, claimText: write(claimText), wholeSentence: write(wholeSentence) };
};

/** The same with the claim and its sources in one notation: that check sees the figures in "叁万元", and that "has to" is "must". */
export const writeInOneNotation = ({ claimText, wholeSentence = claimText, citations, ...input }) => {
  const { rewriteClaim, sources } = getRewriting(wholeSentence, citations);
  // "8:00" is two figures to the check, "8h00" is one, like the "8" of "8 a.m.".
  const read = ({ text }) => restoreProtectedPeriods(text.replace(/(?<=\d):(?=\d\d(?!\d))/g, "h"));

  return {
    ...input,
    citations: citations.map((citation, index) => ({ ...citation, ...Object.fromEntries(sources[index].map(([field, source]) => [field, read(source)])) })),
    claimText: read(rewriteClaim(claimText)),
    wholeSentence: read(rewriteClaim(wholeSentence)),
  };
};

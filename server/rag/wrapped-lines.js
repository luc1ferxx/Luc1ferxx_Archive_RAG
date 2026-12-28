// The one rule for whether a line break inside a paragraph is a soft wrap:
// the previous line has no sentence-final punctuation and the next one
// continues in lowercase. joinWrappedLines (self-check/attribution.js) and the
// pdf.js paragraph detection (pdf-paragraphs.js) both use it, so evidence
// matching and ingest read a wrapped sentence the same way. Headings ("Remote
// Work Policy" / "Employees may ..."), list items and labelled values
// ("Fee: 100" / "Term: 12 months") start in uppercase or follow a colon and
// are never joined; Chinese has no case (findHanWraps below).
// joinWrappedLines also joins "Acme Inc." / "shall pay"; ingest leaves these two lines.
export const isWrappedLineContinuation = (previous = "", line = "") =>
  !/[.!?。！？:：;；]$/.test(previous) && /^[a-z]/.test(line);

const WIDE = "[\\p{Script=Han}\\u3000-\\u303f\\uff00-\\uffef]";
const WIDE_CHARACTER = new RegExp(WIDE, "gu");
// The cells of a table row and "第一条 租金", but not "使用 BERT 模型"
const GAP = new RegExp(`${WIDE}\\s+\\p{Script=Han}|\\d\\s+\\d`, "u");
const STARTS_ITEM =
  /^(?:第[零〇一二两三四五六七八九十百\d]+[编章节条款项部]|[(（]?(?:[一二三四五六七八九十]{1,3}|\d{1,3}|[a-z])(?:[)）、．]|\.(?!\d))|[①-⑳•●○■□▪◆◇※·*–—-]|[^，。；,;]{1,14}[:：])/iu;
// What cannot be cut at the end of a line: a word, a number, a character with the mark behind it.
const FIRST_PIECE = new RegExp(`^(?:${WIDE}|(?:(?!${WIDE})\\S)+)[，。、；：！？）》」』”’]*`, "u");
const NEARBY = 3; // lines
const MIN_WIDTH = 16; // characters
const INDENT = 2; // characters: the first line of a paragraph
const countNarrow = (text) => text.replace(WIDE_CHARACTER, "").length;
const getWidth = (text) => text.length - countNarrow(text) / 2;

/**
 * After which lines a Chinese sentence goes on (one entry a line). What shows it is the layout: the line ends in a comma,
 * or the next word would not have fitted on it, as wide as the widest line nearby is; no gap cuts it; and the lines it goes
 * on in reach a "。". Two rows of a table, two parties and the points of a slide stay apart.
 * shortcut: for the claim check and its quotes only, and few lines of a text full of English are found; when ingest
 * joins Chinese lines, which knows the geometry of the page (pdf-paragraphs.js), this can go.
 */
export const findHanWraps = (lines = []) => {
  const goesOn = [];

  lines.forEach((line, index) => {
    const next = lines[index + 1] ?? "";
    const widest = lines
      .slice(Math.max(0, index - NEARBY), index + NEARBY + 1)
      .reduce((wide, other) => (getWidth(other) > getWidth(wide) ? other : wide));
    // The width of letters and digits is a guess: half a Chinese character, give or take a fifth.
    const room = getWidth(widest) - getWidth(line) - (countNarrow(widest) + countNarrow(line)) / 5;

    goesOn.push(
      getWidth(line) >= MIN_WIDTH &&
        (/[，、]$/.test(line) || room < getWidth(FIRST_PIECE.exec(next)?.[0] ?? "") + (goesOn[index - 1] ? 1 : 1 + INDENT)) &&
        /\p{Script=Han}/u.test(line) &&
        !/[.!?。！？:：;；]$/.test(line) &&
        !GAP.test(line) &&
        !GAP.test(next) &&
        !STARTS_ITEM.test(next.normalize("NFKC")) &&
        !(/\d$/.test(line) && /^\d/.test(next))
    );
  });
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    goesOn[index] &&= /[。！？；]/.test(lines[index + 1] ?? "") || Boolean(goesOn[index + 1]);
  }

  return goesOn;
};

/** Nothing between two halves of a Chinese word, a space between two words. */
export const getHanWrapGap = (line, next) => (new RegExp(`${WIDE}$`, "u").test(line) || new RegExp(`^${WIDE}`, "u").test(next) ? "" : " ");

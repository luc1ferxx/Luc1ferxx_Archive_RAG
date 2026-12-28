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
  /^(?:第[零〇一二两三四五六七八九十百\d]+[编章节条款项部](?!规定|[的所第、和或及至与])|[(（]?(?:[一二三四五六七八九十]{1,3}|\d{1,3}|[a-z])(?:[)）、．]|\.(?!\d))|[①-⑳•●○■□▪◆◇※·*–—-]|(?:[图表] ?)?(?:\d{1,3}(?:[-–.]\d{1,3})*|[a-z]) +(?!个?(?:工作日|小时)|个月|万(?!能)|[日天年月秒分时点元](?=$|[^\p{Script=Han}]|[内后前起以之的至到及和或间钟整左右]))(?=\p{Script=Han})|附[件录]|[^，。；,;]{1,14}[:：])/iu;
// What cannot be cut at the end of a line: a word, a number, a character with the mark behind it.
const FIRST_PIECE = new RegExp(`^(?:${WIDE}|(?:(?!${WIDE})\\S)+)[，。、；：！？）》」』”’]*`, "u");
const STARTS_WITH_PARTY =
  /^(?:[甲乙丙丁买卖供需双]方|[原被]告|被?(?:出租|承租|委托|受托|代理|保险|投保|受益|借款|贷款|出借|保证|担保|抵押|发包|承包|转让|受让|出卖|买受|定作|承揽|托运|承运|许可|申请|上诉|招标|投标|采购|供应|服务)[方人]|(?:(?![式向对按由和与及给为在将把被从的并或])\p{Script=Han}){1,4}[方人](?=[应须需不可有负承提支保移向对按在]))/u;
const HAS_MARK = /[，、。；：（）“”,;:()]/;
// "关于…的管理规定": a heading without a number
const TITLE = /^关于|(?:规定|通知|办法|细则|条例|方案|意见|决定|报告|公告|说明|制度|范围|标准|要求|指南|计划|措施|情况|问题)$/u;
const NEARBY = 3; // lines
const MIN_WIDTH = 25; // characters
const INDENT = 2; // characters: a first line is that much shorter than the lines below it
const countNarrow = (text) => text.replace(WIDE_CHARACTER, "").length;
const getWidth = (text) => text.length - countNarrow(text) / 2;

const endsAlike = (line, next) => [...line.slice(-4)].filter((character, index) => character === next.slice(-4)[index]).length > 1;
/** "采购部门负责..." and "财务部门负责...", "甲方负责..." and "乙方负责...", "...由信息中心负责维修" and "...由物业公司负责维修": two points of a list. */
const areAlike = (line, next, startsParagraph) =>
  (startsParagraph && STARTS_WITH_PARTY.test(line) && STARTS_WITH_PARTY.test(next)) ||
  [...line.slice(0, 8)].filter((character, index) => character === next[index]).length > 1 ||
  endsAlike(line.replace(/[，、；。]$/, ""), next.replace(/[，、；。]$/, ""));

/** Whether the next word would not have fitted on the line. The lines nearby and the widest Chinese line of the text show how much fits. */
const isFull = (lines, index, startsParagraph, widestOfText) => {
  const line = lines[index];
  const others = [...lines.slice(Math.max(0, index - NEARBY), index), ...lines.slice(index + 1, index + NEARBY + 1), widestOfText === line ? "" : widestOfText];
  const word = getWidth(FIRST_PIECE.exec(lines[index + 1] ?? "")?.[0] ?? "");

  // Word sets a mark at the end of a line outside the margin: as wide as it stands, or without that mark.
  return [/$^/, /[，、。；：！？]$/u].some((hanging) => {
    const widest = others.map((other) => other.replace(hanging, "")).reduce((wide, other) => (getWidth(other) > getWidth(wide) ? other : wide), "");
    const room = getWidth(widest) - getWidth(line);
    // The width of letters and digits is a guess: half a Chinese character, give or take a fifth.
    const error = Math.min(INDENT, (countNarrow(widest) + countNarrow(line)) / 5);

    return (
      room + error >= (startsParagraph ? -INDENT : -INDENT - 1) &&
      (room - error < word || (startsParagraph && room + error > INDENT - 1 && room - error < word + INDENT))
    );
  });
};

/**
 * After which lines a Chinese sentence goes on (one entry a line). What shows it is the layout: the line is full or ends
 * in a comma, no gap cuts it, and the lines it goes on in reach a "。". The last line but one has a mark inside, and so
 * has the first one if it could be a heading: prose has marks, headings and the points of a list seldom do. Blank lines
 * show nothing: a chunk has one behind every line. Two rows of a table, two parties and a footnote stay apart.
 * shortcut: for the claim check and its quotes only. Two points of a list that are about as wide as the page are joined,
 * and so is a heading as wide as the lines below that has no number and none of the words of TITLE; lines of narrow
 * columns, and most lines full of English, stay apart. When ingest joins Chinese lines, which knows the geometry of the page
 * (pdf-paragraphs.js), this can go.
 */
export const findHanWraps = (lines = []) => {
  const goesOn = [];
  const widestOfText = lines.reduce((wide, line) => (countNarrow(line) < line.length / 5 && getWidth(line) > getWidth(wide) ? line : wide), "");

  lines.forEach((line, index) => {
    const next = lines[index + 1] ?? "";
    const content = line.replace(STARTS_ITEM, "").trimStart();

    goesOn.push(
      /\p{Script=Han}/u.test(line) &&
        !/[ぁ-ヿ]/.test(line + next) &&
        !/[.!?。！？:：;；]$/.test(line) &&
        getWidth(line) >= MIN_WIDTH &&
        (/[，、]$/.test(line) || (!areAlike(line, next, !goesOn[index - 1]) && isFull(lines, index, !goesOn[index - 1], widestOfText))) &&
        !GAP.test(content) &&
        !GAP.test(next) &&
        (goesOn[index - 1] || HAS_MARK.test(content) || (content === line && !TITLE.test(line))) &&
        !STARTS_ITEM.test(next.normalize("NFKC")) &&
        !(/\d$/.test(line) && /^\d/.test(next))
    );
  });
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    goesOn[index] &&=
      Boolean(goesOn[index + 1]) || (HAS_MARK.test(lines[index]) && /[。！？；]/.test(lines[index + 1] ?? ""));
  }

  return goesOn;
};

/** Nothing between two halves of a Chinese word, a space between two words. */
export const getHanWrapGap = (line, next) => (new RegExp(`${WIDE}$`, "u").test(line) || new RegExp(`^${WIDE}`, "u").test(next) ? "" : " ");

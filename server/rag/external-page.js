// A web page or a text file as a Word document. What is stored is then a file the archive can parse again (reindex,
// restore from the trash, export) like every other document, and its headings become the sections the answers cite.

const SKIPPED_TAGS = new Set(["button", "footer", "nav", "noscript", "script", "select", "style", "svg", "template"]);
const BLOCK_TAGS = new Set([
  "address", "article", "aside", "blockquote", "body", "br", "caption", "center", "dd", "details", "div", "dl", "dt",
  "fieldset", "figcaption", "figure", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "legend", "li", "main",
  "ol", "p", "pre", "section", "summary", "table", "tbody", "tfoot", "thead", "tr", "ul",
]);
// The characters U+00A0 to U+00FF in their order, then the others that texts use.
const ENTITIES = Object.freeze({
  ...Object.fromEntries(
    (
      "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro " +
      "para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil " +
      "Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave " +
      "Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml " +
      "igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute " +
      "thorn yuml"
    )
      .split(" ")
      .map((name, index) => [name, String.fromCodePoint(0xa0 + index)])
  ),
  // An invisible break inside a word: a search would not find the word.
  shy: "",
  AMP: "&", GT: ">", LT: "<", OElig: "Œ", QUOT: '"', Scaron: "Š", amp: "&", apos: "'", asymp: "≈", bdquo: "„", bull: "•",
  emsp: " ", ensp: " ", euro: "€", ge: "≥", gt: ">", hellip: "…", infin: "∞", larr: "←", ldquo: "“", le: "≤", lsquo: "‘",
  lt: "<", mdash: "—", minus: "−", ndash: "–", ne: "≠", oelig: "œ", permil: "‰", quot: '"', rarr: "→", rdquo: "”",
  rsquo: "’", sbquo: "‚", scaron: "š", thinsp: " ", trade: "™",
});

const decodeEntities = (text) =>
  text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z][a-z0-9]{1,7}));/gi, (entity, hex, decimal, name) => {
    if (name) {
      return Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : entity;
    }

    const codePoint = hex ? Number.parseInt(hex, 16) : Number(decimal);

    // "&#146;" is an apostrophe: browsers read these 32 as Windows-1252.
    if (codePoint >= 0x80 && codePoint < 0xa0) {
      return new TextDecoder("windows-1252").decode(Uint8Array.of(codePoint));
    }

    return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : entity;
  });

const toLine = (text) => decodeEntities(text).replace(/\s+/g, " ").trim();

// The index after the ">" of a tag; one inside a quoted attribute does not end it.
const findTagEnd = (html, from) => {
  const stop = />|=\s*(["'])/g;
  stop.lastIndex = from;

  for (let hit = stop.exec(html); hit; hit = stop.exec(html)) {
    if (!hit[1]) {
      return stop.lastIndex;
    }

    const closing = html.indexOf(hit[1], stop.lastIndex);

    if (closing >= 0) {
      stop.lastIndex = closing + 1;
    }
  }

  return html.length;
};

/**
 * What a page says: { title, blocks: [{ level: 1-6 for a heading, else 0, text }] }. Past `maxBlocks` it stops: the
 * caller refuses so long a page.
 *
 * One pass that never searches the same text twice, so no page can hold the server up.
 * shortcut: menus outside <nav> and <footer> stay in the text, add a main-content reader when they get in the way.
 */
export const readHtml = (html, { maxBlocks = Infinity } = {}) => {
  const markup = /<(?:!--|[!?]|(\/?)([a-z][a-z0-9-]*))/gi;
  const blocks = [];
  const neverClosed = new Set();
  let at = 0;
  // In a table row: how many cells it has so far, and whether the last one says something and ended a line.
  let cells = 0;
  let cellHasText = false;
  let cellBreaks = false;
  let inPre = false;
  let level = 0;
  let line = [];
  let title = "";

  const flush = () => {
    const text = toLine(line.join(""));

    if (text) {
      blocks.push({ level, text });
    }

    line = [];
  };
  const add = (text) => {
    if (text.trim()) {
      if (cellBreaks) {
        flush();
      }

      cellBreaks = false;
      cellHasText = true;
    }

    if (line.length > 0 || text.trim()) {
      line.push(text);
    }
  };
  const addText = (text) => {
    const [first, ...rest] = inPre ? text.split("\n") : [text];

    add(first);
    rest.forEach((entry) => {
      flush();
      add(entry);
    });
  };
  const findClosingTag = (name, from) => {
    if (neverClosed.has(name)) {
      return -1;
    }

    const closing = new RegExp(`</${name}(?=[\\s/>])`, "gi");
    closing.lastIndex = from;
    const index = closing.exec(html)?.index ?? -1;

    if (index < 0) {
      neverClosed.add(name);
    }

    return index;
  };

  while (at < html.length && blocks.length <= maxBlocks) {
    markup.lastIndex = at;
    const tag = markup.exec(html);

    addText(html.slice(at, tag?.index ?? html.length));

    if (!tag) {
      break;
    }

    if (tag[0] === "<!--") {
      // "<!-->" is a whole comment.
      const end = html.indexOf("-->", markup.lastIndex - 2);
      at = end < 0 ? html.length : end + 3;
      continue;
    }

    at = findTagEnd(html, markup.lastIndex);
    const name = tag[2]?.toLowerCase();
    const opens = tag[1] === "";

    if (opens && SKIPPED_TAGS.has(name) && html[at - 2] === "/") {
      // "<svg/>" holds nothing.
      continue;
    }

    // The question of an accordion is a button in a heading; other buttons say "Copy".
    if (opens && (name === "title" || (SKIPPED_TAGS.has(name) && !(name === "button" && level > 0)))) {
      const end = findClosingTag(name, at);

      if (name === "title") {
        title ||= toLine(html.slice(at, end < 0 ? at : end));
      }

      at = end < 0 ? at : end;
    } else if (cells > 0 && /^(?:br|div|p)$/.test(name)) {
      // A line within a cell: "<td><p>3</p></td>" stays in its row, a second paragraph begins its own line.
      cellBreaks = cellHasText;
    } else if (BLOCK_TAGS.has(name)) {
      flush();
      cells = 0;
      cellBreaks = false;
      level = opens && /^h[1-6]$/.test(name) ? Number(name[1]) : name[0] === "h" ? 0 : level;
      inPre = name === "pre" ? opens : inPre;
    } else if (opens && (name === "td" || name === "th")) {
      if (cells > 0) {
        line.push(" | ");
      }

      cells += 1;
      cellHasText = false;
      cellBreaks = false;
    } else if (opens && name === "sup" && /\d\s*$/.test(line.at(-1) ?? "") && /[\d−-]/.test(html[at] ?? "")) {
      // "10<sup>6</sup>" is not 106.
      line.push("^");
    }
  }

  flush();
  return { blocks, title };
};

/** The lines of a text file; in Markdown a "#" line outside a code block is a heading. */
export const readText = (text, { markdown = false, maxBlocks = Infinity } = {}) => {
  const blocks = [];
  let inCode = false;

  for (const line of text.split(/\r\n?|\n/)) {
    if (blocks.length > maxBlocks) {
      break;
    }

    if (markdown && /^\s*(?:```|~~~)/.test(line)) {
      inCode = !inCode;
      continue;
    }

    const heading = markdown && !inCode ? line.match(/^(#{1,6})\s+(\S.*)$/) : null;
    const content = (heading?.[2] ?? line).trim();

    if (content) {
      blocks.push({ level: heading?.[1].length ?? 0, text: content });
    }
  }

  return { blocks, title: blocks.find((block) => block.level > 0)?.text ?? "" };
};

const toXmlText = (text) =>
  text
    .replace(/[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/gu, "")
    .replace(/[<>&]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[character]);

const toParagraph = ({ level, text }) =>
  `<w:p>${level ? `<w:pPr><w:pStyle w:val="Heading${level}"/></w:pPr>` : ""}<w:r><w:t xml:space="preserve">${toXmlText(text)}</w:t></w:r></w:p>`;

/** The .docx of `blocks`: the same blocks give the same bytes, so that a page imported twice is one document. */
export const buildDocx = async (blocks) => {
  const { buildWorkbookZip: buildZip } = await import("./office/xlsx-loader.js");
  const declaration = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const packageUrl = "http://schemas.openxmlformats.org/package/2006";
  const wordType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";

  return buildZip(
    [
      [
        "[Content_Types].xml",
        `<Types xmlns="${packageUrl}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="${wordType}"/></Types>`,
      ],
      [
        "_rels/.rels",
        `<Relationships xmlns="${packageUrl}/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
      ],
      [
        "word/document.xml",
        `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${blocks.map(toParagraph).join("")}</w:body></w:document>`,
      ],
    ].map(([name, xml]) => [name, Buffer.from(declaration + xml, "utf8")])
  );
};

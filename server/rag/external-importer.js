import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { DOCUMENT_FORMATS, getDocumentFormats, getOfficeMaxXmlBytes } from "./config.js";
import { DOCUMENT_EXTENSIONS, DOCUMENT_MIME_TYPES, detectDocumentFormat } from "./document-formats.js";
import { buildDocx, readHtml, readText } from "./external-page.js";
import { refreshDocumentsIngestedElsewhere } from "./ingest-worker.js";
import { startsWithZipLocalHeader } from "./office/zip-guard.js";
import { fetchSafeExternalResource, validateExternalUrl } from "./safe-url-fetch.js";
import { writeWorkingFile } from "./working-files.js";

// A link the user approved, as a document of their workspace: a PDF or Office file as it is, a web page or a text file
// as a Word document of its text (external-page.js).

const HTML_TYPES = new Set(["application/xhtml+xml", "text/html"]);
const TEXT_TYPES = new Set(["text/markdown", "text/plain", "text/x-markdown"]);
const DOCUMENT_TYPES = new Set(Object.values(DOCUMENT_MIME_TYPES));
// Of a page or a text file: reading one takes some 40 times its size in memory.
const MAX_PAGE_BYTES = 10 * 1024 * 1024;
// Around the text of a paragraph in a Word file.
const PARAGRAPH_BYTES = 100;

const attempt = (read) => {
  try {
    return read();
  } catch {
    return undefined;
  }
};

const createImportError = (message, status, code) => Object.assign(new Error(message), { code, expose: true, status });

// A PDF may have other bytes before its header, a page or a text may be about PDFs.
const isDocumentFile = (mimeType, bytes) =>
  DOCUMENT_TYPES.has(mimeType) ||
  bytes.subarray(0, HTML_TYPES.has(mimeType) || TEXT_TYPES.has(mimeType) ? 5 : 1024).includes("%PDF-") ||
  startsWithZipLocalHeader(bytes);

// The encoding of a text that names none, or UTF-8, which many servers say of every page: UTF-8, unless most of its
// special characters are broken in it. Then it is the older Chinese one, whose characters take two bytes each, or the
// Western one.
// shortcut: Big5, Shift_JIS and EUC-KR without a name are read as the Chinese one, tell them apart when such files come.
const guessEncoding = (bytes) => {
  const sample = bytes.subarray(0, 100_000);
  const special = new TextDecoder().decode(sample, { stream: true }).match(/[^\0-\x7f]/g) ?? [];

  if (special.filter((character) => character === "\uFFFD").length * 2 <= special.length) {
    return "utf-8";
  }

  const runs = sample.toString("latin1").match(/[\x80-\xff]+/g);

  return runs.filter((run) => run.length > 1).length * 2 > runs.length ? "gb18030" : "windows-1252";
};

const decodeText = (bytes, contentType) => {
  const named =
    (bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : null) ??
    contentType.match(/charset\s*=\s*["']?([\w:.-]+)/i)?.[1] ??
    bytes.subarray(0, 2048).toString("latin1").match(/<meta\s[^>]*charset\s*=\s*["']?([\w:.-]+)/i)?.[1];
  const label = named && !/^utf-?8$/i.test(named) ? named : guessEncoding(bytes);

  return (attempt(() => new TextDecoder(label)) ?? new TextDecoder(guessEncoding(bytes))).decode(bytes);
};

const createTooLargeError = () =>
  createImportError("The page has more text than one document may hold.", 413, "EXTERNAL_IMPORT_TOO_LARGE");

const readPage = ({ bytes, contentType, finalUrl, mimeType }) => {
  if (bytes.length > MAX_PAGE_BYTES) {
    throw createTooLargeError();
  }

  const isText = !mimeType || HTML_TYPES.has(mimeType) || TEXT_TYPES.has(mimeType);
  const text = isText ? decodeText(bytes, contentType) : "";

  // A picture sent as text has null characters, a text has none.
  if (!isText || text.includes("\0")) {
    throw createImportError(
      `The address returned "${isText ? "an unknown type" : mimeType}". Supported are PDF, Office files (.docx, .pptx, .xlsx), web pages, Markdown and plain text.`,
      415,
      "EXTERNAL_IMPORT_UNSUPPORTED_TYPE"
    );
  }

  const maxBytes = getOfficeMaxXmlBytes();
  const maxBlocks = maxBytes / PARAGRAPH_BYTES;
  const isHtml = HTML_TYPES.has(mimeType) || (!mimeType && /^\s*(?:<!doctype\s+html|<html\b)/i.test(text));
  const { blocks, title } = isHtml
    ? readHtml(text, { maxBlocks })
    : readText(text, { maxBlocks, markdown: /markdown/.test(mimeType) || /\.(?:md|markdown)$/i.test(new URL(finalUrl).pathname) });

  if (blocks.length === 0) {
    throw createImportError(
      "The page holds no text to import. A page that builds its text in the browser cannot be read.",
      422,
      "EXTERNAL_IMPORT_EMPTY_TEXT"
    );
  }

  // The Word reader refuses more than this, so it is not built first.
  if (blocks.reduce((size, block) => size + PARAGRAPH_BYTES + block.text.length, 0) > maxBytes) {
    throw createTooLargeError();
  }

  return { blocks: [{ level: 0, text: [title, finalUrl].filter(Boolean).join(" – ") }, ...blocks], title };
};

const readHeaderFileName = (header) => {
  const encoded = header.match(/filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i)?.[1];
  const plain = header.match(/filename\s*=\s*"?([^";]+)/i)?.[1] ?? "";

  return (encoded && attempt(() => decodeURIComponent(encoded.trim()))) || (attempt(() => decodeURIComponent(plain)) ?? plain);
};

// Whole characters only: the header of a download cannot carry half an emoji.
const toFileStem = (value) =>
  [
    ...String(value ?? "")
      .toWellFormed()
      .replace(/[\\/:*?"<>|\uFFFD\p{Cc}\p{Cf}]+/gu, " ")
      .replace(/\s+/g, " ")
      .replace(/^[ .-]+/, ""),
  ]
    .slice(0, 80)
    .join("")
    .trim();

/** The name a link's file is stored under; its extension is the one of the format its bytes have. */
export const nameExternalFile = ({ contentDisposition = "", extension, finalUrl, title = "" }) => {
  const url = new URL(finalUrl);
  // Known endings only: "2005.11401" is a whole name.
  const stripExtension = (name) => name.replace(/\.(?:aspx?|docx?|html?|jsp|markdown|md|pdf|php|pptx?|txt|xhtml|xlsx?)$/i, "");
  const candidates = [
    stripExtension(path.posix.basename(readHeaderFileName(contentDisposition))),
    title,
    // A path that is not valid UTF-8 names nothing.
    attempt(() => stripExtension(decodeURIComponent(path.posix.basename(url.pathname)))),
    url.hostname,
    "document",
  ];

  return `${candidates.map(toFileStem).find(Boolean)}${extension}`;
};

export const createExternalImportService = ({
  fetchResource = fetchSafeExternalResource,
  ragService,
  tempDirectory = path.join(os.tmpdir(), "external-imports"),
} = {}) => ({
  importExternal: async ({ accessScope = {}, idempotencyKey = "", request = {} } = {}) => {
    const requestedUrl = validateExternalUrl(request.sourceUrl).toString();
    const { buffer, contentDisposition, contentType, finalUrl } = await fetchResource(requestedUrl);

    if (buffer.length === 0) {
      throw createImportError("The address returned an empty file.", 422, "EXTERNAL_IMPORT_EMPTY");
    }

    const mimeType = contentType.split(";")[0].trim().toLowerCase();
    const page = isDocumentFile(mimeType, buffer) ? null : readPage({ bytes: buffer, contentType, finalUrl, mimeType });
    const formats = page ? DOCUMENT_FORMATS : getDocumentFormats();
    const format = page ? "docx" : (await detectDocumentFormat(buffer, { formats })).format;
    const fileName = nameExternalFile({
      contentDisposition,
      extension: DOCUMENT_EXTENSIONS[format],
      finalUrl,
      title: page?.title,
    });
    const filePath = path.join(tempDirectory, `${randomUUID()}${DOCUMENT_EXTENSIONS[format]}`);

    await refreshDocumentsIngestedElsewhere(ragService, accessScope);
    await mkdir(tempDirectory, { recursive: true });

    try {
      await writeWorkingFile(filePath, page ? await buildDocx(page.blocks) : buffer);
      const document = await ragService.ingestDocument({
        deduplicate: true,
        docId: randomUUID(),
        fileName,
        filePath,
        formats,
        ownerUserId: accessScope.userId,
        source: {
          contentType: mimeType,
          importedByUserConfirmation: true,
          requestedUrl,
          sourceType: "external_url",
          sourceUrl: finalUrl,
          ...(idempotencyKey ? { idempotencyKey } : {}),
        },
        workspaceId: accessScope.workspaceId,
      });

      return {
        docId: document.docId,
        duplicate: Boolean(document.duplicate),
        fileName: document.fileName ?? fileName,
        finalUrl,
      };
    } finally {
      await rm(filePath, { force: true });
    }
  },
});

import { createHash, randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { getDocumentFormats } from "./config.js";
import {
  DOCUMENT_EXTENSIONS,
  DOCUMENT_MIME_TYPES,
  detectDocumentFormat,
} from "./document-formats.js";
import { refreshDocumentsIngestedElsewhere } from "./ingest-worker.js";
import {
  DEFAULT_EXTERNAL_FETCH_MAX_BYTES,
  DEFAULT_EXTERNAL_FETCH_TIMEOUT_MS,
  fetchSafeExternalResource,
  validateExternalUrl,
} from "./safe-url-fetch.js";
import { writeWorkingFile } from "./working-files.js";
import { normalizeTrimmedText as normalizeText } from "../lib/normalize-text.js";

const DEFAULT_PAGE_CHARS = 4000;
const BINARY_MIME_TYPES = new Set(Object.values(DOCUMENT_MIME_TYPES));
const TEXT_MIME_TYPES = new Set([
  "application/xhtml+xml",
  "text/html",
  "text/markdown",
  "text/plain",
  "text/x-markdown",
]);
const HTML_NAMED_ENTITIES = Object.freeze({
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: " ",
  quot: '"',
});

const createImportError = (message, status = 400, code = "EXTERNAL_IMPORT_ERROR") => {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.expose = true;
  return error;
};

const getBaseMimeType = (contentType) =>
  normalizeText(contentType).split(";")[0].trim().toLowerCase();

const decodeHtmlEntities = (text) =>
  String(text ?? "").replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (match, entity) => {
    const lower = entity.toLowerCase();

    if (lower in HTML_NAMED_ENTITIES) {
      return HTML_NAMED_ENTITIES[lower];
    }

    if (lower.startsWith("#x")) {
      const codePoint = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : match;
    }

    if (lower.startsWith("#")) {
      const codePoint = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : match;
    }

    return match;
  });

export const extractHtmlTitleAndText = (html) => {
  const source = String(html ?? "");
  const titleMatch = source.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch
    ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, " ").trim()
    : "";
  const cleaned = source
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/?(?:p|div|section|article|main|header|footer|aside|li|ul|ol|h[1-6]|tr|blockquote|pre|hr|br)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  const text = decodeHtmlEntities(cleaned)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v]+/g, " ").trim())
    .filter(Boolean)
    .join("\n\n");

  return { text, title };
};

export const splitTextIntoPages = (text, maxChars = DEFAULT_PAGE_CHARS) => {
  const normalized = String(text ?? "").replace(/\r\n?/g, "\n").trim();
  if (!normalized) {
    return [];
  }

  const paragraphs = normalized.split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
  const pages = [];
  let current = "";

  for (const paragraph of paragraphs) {
    if (paragraph.length > maxChars) {
      if (current) {
        pages.push(current);
        current = "";
      }

      for (let offset = 0; offset < paragraph.length; offset += maxChars) {
        pages.push(paragraph.slice(offset, offset + maxChars).trim());
      }
      continue;
    }

    const candidate = current ? `${current}\n\n${paragraph}` : paragraph;
    if (candidate.length > maxChars) {
      pages.push(current);
      current = paragraph;
    } else {
      current = candidate;
    }
  }

  if (current) {
    pages.push(current);
  }

  return pages.map((pageContent, index) => ({
    pageContent,
    metadata: {
      pageNumber: index + 1,
    },
  }));
};

const sanitizeFileNamePart = (value, fallback) =>
  normalizeText(value)
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 80) || fallback;

const parseContentDispositionFileName = (header) => {
  const starMatch = header.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  if (starMatch) {
    try {
      return decodeURIComponent(starMatch[1].trim().replace(/^"|"$/g, ""));
    } catch {
      return "";
    }
  }

  const plainMatch = header.match(/filename\s*=\s*(?:"([^"]+)"|([^;]+))/i);
  return normalizeText(plainMatch?.[1] ?? plainMatch?.[2] ?? "");
};

export const deriveExternalFileName = ({
  contentDisposition = "",
  extension = ".txt",
  finalUrl = "",
  title = "",
} = {}) => {
  const fromHeader = parseContentDispositionFileName(contentDisposition);
  if (fromHeader) {
    const parsed = path.posix.parse(fromHeader);
    const stem = sanitizeFileNamePart(parsed.name, "external-document");
    return `${stem}${parsed.ext || extension}`;
  }

  const fromTitle = sanitizeFileNamePart(title, "");
  if (fromTitle && !/^https?-/i.test(fromTitle)) {
    return fromTitle.toLowerCase().endsWith(extension) ? fromTitle : `${fromTitle}${extension}`;
  }

  try {
    const url = new URL(finalUrl);
    const lastSegment = url.pathname.split("/").filter(Boolean).pop() ?? "";
    const parsed = path.posix.parse(lastSegment);
    const stem = sanitizeFileNamePart(parsed.name || url.hostname, "external-document");
    return `${stem}${extension}`;
  } catch {
    return `external-document${extension}`;
  }
};

const looksLikeBinaryDocument = (baseMimeType, buffer) =>
  BINARY_MIME_TYPES.has(baseMimeType) ||
  buffer.subarray(0, 1024).includes(Buffer.from("%PDF")) ||
  (buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    buffer[2] === 0x03 &&
    buffer[3] === 0x04);

const normalizeIngestOutcome = ({
  contentType,
  fallbackFileName,
  finalUrl,
  ingestResult,
  requestedUrl,
  title = "",
} = {}) => {
  const queued = Boolean(
    ingestResult?.queued === true ||
      ingestResult?.status === "queued" ||
      (ingestResult?.jobId && !ingestResult?.docId)
  );

  return {
    contentType,
    docId: ingestResult?.docId ?? null,
    duplicate: Boolean(ingestResult?.duplicate),
    fileName: ingestResult?.fileName ?? fallbackFileName,
    finalUrl,
    ingestJobId: ingestResult?.jobId ?? null,
    queued,
    requestedUrl,
    status: queued ? "queued" : "imported",
    title: title || ingestResult?.fileName || fallbackFileName,
  };
};

export const importExternalResource = async ({
  accessScope = {},
  fetchImpl = fetchSafeExternalResource,
  idempotencyKey = "",
  maxBytes = DEFAULT_EXTERNAL_FETCH_MAX_BYTES,
  ragService,
  request = {},
  signal,
  tempDirectory = path.join(os.tmpdir(), "luc1ferxx-external-imports"),
  timeoutMs = DEFAULT_EXTERNAL_FETCH_TIMEOUT_MS,
} = {}) => {
  const requestedUrl = normalizeText(request.sourceUrl);
  const validatedUrl = validateExternalUrl(requestedUrl);

  if (!ragService?.ingestDocument) {
    throw createImportError("Document ingestion service is not configured.", 503, "EXTERNAL_IMPORT_UNAVAILABLE");
  }

  const fetched = await fetchImpl(validatedUrl.toString(), {
    maxBytes,
    signal,
    timeoutMs,
  });
  const baseMimeType = getBaseMimeType(fetched.contentType);
  const buffer = Buffer.isBuffer(fetched.buffer) ? fetched.buffer : Buffer.from(fetched.buffer ?? []);

  if (buffer.length === 0) {
    throw createImportError("The external URL returned an empty response.", 422, "EXTERNAL_IMPORT_EMPTY");
  }

  await refreshDocumentsIngestedElsewhere(ragService, accessScope);
  const contentSha256 = createHash("sha256").update(buffer).digest("hex");
  const sourceBase = {
    contentType: baseMimeType || fetched.contentType || "application/octet-stream",
    importedByUserConfirmation: true,
    requestedUrl: validatedUrl.toString(),
    sourceType: "external_url",
    sourceUrl: fetched.finalUrl,
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };

  if (looksLikeBinaryDocument(baseMimeType, buffer)) {
    const formats = getDocumentFormats();
    const detected = await detectDocumentFormat(buffer, { formats });
    const extension = DOCUMENT_EXTENSIONS[detected.format] ?? ".pdf";
    const fileName = deriveExternalFileName({
      contentDisposition: fetched.contentDisposition,
      extension,
      finalUrl: fetched.finalUrl,
      title: request.title,
    });
    await mkdir(tempDirectory, { recursive: true });
    const tempPath = path.join(tempDirectory, `${randomUUID()}-${fileName}`);

    try {
      await writeWorkingFile(tempPath, buffer, signal ? { signal } : undefined);
      const ingestResult = await ragService.ingestDocument({
        contentSha256,
        deduplicate: true,
        docId: randomUUID(),
        fileName,
        filePath: tempPath,
        formats,
        ownerUserId: accessScope.userId,
        source: sourceBase,
        workspaceId: accessScope.workspaceId,
      });

      return normalizeIngestOutcome({
        contentType: detected.mimeType,
        fallbackFileName: fileName,
        finalUrl: fetched.finalUrl,
        ingestResult,
        requestedUrl: validatedUrl.toString(),
        title: request.title,
      });
    } finally {
      await rm(tempPath, { force: true });
    }
  }

  const isText =
    TEXT_MIME_TYPES.has(baseMimeType) ||
    (!baseMimeType && !buffer.includes(0));

  if (!isText) {
    throw createImportError(
      `Unsupported external content type "${baseMimeType || "unknown"}". Supported types: PDF, Office (.docx/.pptx/.xlsx), HTML, Markdown, and plain text.`,
      415,
      "EXTERNAL_IMPORT_UNSUPPORTED_TYPE"
    );
  }

  if (typeof ragService.ingestDocumentPages !== "function") {
    throw createImportError(
      "Text and HTML external import is unavailable because page ingestion is not configured.",
      503,
      "EXTERNAL_IMPORT_UNAVAILABLE"
    );
  }

  const decoded = buffer.toString("utf8");
  const isHtml =
    baseMimeType === "text/html" ||
    baseMimeType === "application/xhtml+xml" ||
    (!baseMimeType && /^\s*(?:<!doctype\s+html|<html\b)/i.test(decoded));
  const extracted = isHtml
    ? extractHtmlTitleAndText(decoded)
    : { text: decoded.trim(), title: "" };

  if (!extracted.text) {
    throw createImportError(
      "The external page did not contain any extractable text.",
      422,
      "EXTERNAL_IMPORT_EMPTY_TEXT"
    );
  }

  const isMarkdown = baseMimeType === "text/markdown" || baseMimeType === "text/x-markdown";
  const fileName = deriveExternalFileName({
    contentDisposition: fetched.contentDisposition,
    extension: isMarkdown ? ".md" : ".txt",
    finalUrl: fetched.finalUrl,
    title: extracted.title || request.title,
  });
  const pages = splitTextIntoPages(
    `Source: ${fetched.finalUrl}\n${extracted.title ? `Title: ${extracted.title}\n` : ""}\n${extracted.text}`
  );
  const ingestResult = await ragService.ingestDocumentPages({
    contentSha256,
    deduplicate: true,
    docId: randomUUID(),
    fileBuffer: Buffer.from(extracted.text, "utf8"),
    fileName,
    ownerUserId: accessScope.userId,
    pages,
    source: {
      ...sourceBase,
      ...(extracted.title ? { pageTitle: extracted.title } : {}),
    },
    workspaceId: accessScope.workspaceId,
  });

  return normalizeIngestOutcome({
    contentType: baseMimeType || (isHtml ? "text/html" : "text/plain"),
    fallbackFileName: fileName,
    finalUrl: fetched.finalUrl,
    ingestResult,
    requestedUrl: validatedUrl.toString(),
    title: extracted.title || request.title,
  });
};

export const createExternalImportService = ({
  fetchImpl,
  maxBytes,
  ragService,
  tempDirectory,
  timeoutMs,
} = {}) => ({
  importExternal: (options = {}) =>
    importExternalResource({
      fetchImpl,
      maxBytes,
      ragService,
      tempDirectory,
      timeoutMs,
      ...options,
    }),
});

import {
  chunkProfilesCutAlike,
  describeChunkProfile,
  describePdfParseSettings,
  readStoredChunkProfile,
  readStoredDocumentParse,
} from "./chunk-profile.js";
import { getRagIngestStageOutputMaxBytes, isRagIngestEmbedBatchingEnabled } from "./config.js";
import { loadDocumentPages, resolveQueuedDocumentFormats } from "./document-loader.js";
import { getDefaultEmbeddingBatcher } from "./ingest-embedding-batcher.js";
import { INGEST_JOB_KINDS, INGEST_STAGE_OUTPUTS, INGEST_STAGES } from "./ingest-stages.js";
import {
  chunkDocumentPages,
  commitDocument,
  embedDocumentChunks,
  findDuplicateDocument,
} from "./index.js";
import { embedDocumentTextsForIndex } from "./vector-store.js";

// The staged form of an ingest, run by rag/ingest-worker.js for an async job:
//
//   parse  the job's file -> `pages` (the file itself becomes `document_file`;
//                           what parsed it rides along: a PDF's settings, or
//                           a Word, PowerPoint or Excel document's parse
//                           metadata, rag/document-loader.js)
//   chunk  `pages`       -> `chunks` (chunk documents, page count, profile,
//                           and the chunk profile they were cut with; an
//                           Office document's MIME type too)
//   embed  `chunks`      -> `embeddings` (per embedding space, through the
//                           process's cross-document batcher, or one request
//                           per job and space with RAG_INGEST_EMBED_BATCHING=false)
//   index  `chunks` + `embeddings` + `document_file` -> the committed document
//
// Each stage is a function of the previous stages' outputs, which the worker
// reads from and writes to the job store (migration 017); none of them touches
// the queue. The same functions of rag/index.js back the synchronous upload, so
// a staged job indexes exactly what a synchronous upload of the same bytes
// would. Outputs are serialized here, and a stage whose output is larger than
// RAG_INGEST_STAGE_OUTPUT_MAX_BYTES fails with a 413 instead of being stored.

const STAGE_OUTPUT_FORMAT_VERSION = 1;
const HEADER_LENGTH_BYTES = 4;

export const STAGE_INPUTS = Object.freeze({
  chunk: Object.freeze([INGEST_STAGE_OUTPUTS.pages]),
  embed: Object.freeze([INGEST_STAGE_OUTPUTS.chunks]),
  index: Object.freeze([INGEST_STAGE_OUTPUTS.chunks, INGEST_STAGE_OUTPUTS.embeddings]),
  parse: Object.freeze([]),
});

export const STAGE_OUTPUT_OF = Object.freeze({
  chunk: INGEST_STAGE_OUTPUTS.chunks,
  embed: INGEST_STAGE_OUTPUTS.embeddings,
  index: null,
  parse: INGEST_STAGE_OUTPUTS.pages,
});

const resolveLimit = (value) => {
  const limit = Math.floor(Number(typeof value === "function" ? value() : value));

  return Number.isFinite(limit) && limit > 0 ? limit : 0;
};

// Pages and chunks are functions of the upload alone: too large is final.
// Embeddings also depend on the configured models' widths, so that error does
// not say `retryable: false`: at the embed stage the worker keeps the job's
// bytes and dead-letters it once its retries are spent (ingest-worker.js).
const createOutputTooLargeError = (name, size, limit, { final = true } = {}) =>
  Object.assign(
    new Error(
      `The document is too large to ingest: its ${name} would take ${size} bytes, above the ${limit}-byte limit (RAG_INGEST_STAGE_OUTPUT_MAX_BYTES).`
    ),
    { expose: true, status: 413, ...(final ? { retryable: false } : {}) }
  );

const createCorruptOutputError = (name, reason) =>
  Object.assign(new Error(`The stored ${name} output of this ingest job is unreadable: ${reason}.`), {
    code: "INGEST_STAGE_OUTPUT_CORRUPT",
  });

const assertWithinLimit = (name, buffer, maxBytes) => {
  const limit = resolveLimit(maxBytes);

  if (limit > 0 && buffer.byteLength > limit) {
    throw createOutputTooLargeError(name, buffer.byteLength, limit);
  }

  return buffer;
};

// `meta` is stored beside the value in the same envelope: a reader that does
// not know it (an older worker during a rolling deploy) reads `value` alone.
export const encodeJsonOutput = (name, value, { maxBytes = getRagIngestStageOutputMaxBytes, meta = null } = {}) =>
  assertWithinLimit(
    name,
    Buffer.from(JSON.stringify({ format: STAGE_OUTPUT_FORMAT_VERSION, ...(meta ? { meta } : {}), value })),
    maxBytes
  );

/** { value, meta } of a JSON output; meta null when it was stored without. */
export const decodeJsonOutputEnvelope = (name, buffer) => {
  if (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) {
    throw createCorruptOutputError(name, "it is missing");
  }

  let parsed;

  try {
    parsed = JSON.parse(Buffer.from(buffer).toString("utf8"));
  } catch {
    throw createCorruptOutputError(name, "it is not JSON");
  }

  if (parsed?.format !== STAGE_OUTPUT_FORMAT_VERSION) {
    throw createCorruptOutputError(name, `format ${parsed?.format} is not ${STAGE_OUTPUT_FORMAT_VERSION}`);
  }

  return {
    meta: parsed.meta && typeof parsed.meta === "object" && !Array.isArray(parsed.meta) ? parsed.meta : null,
    value: parsed.value,
  };
};

export const decodeJsonOutput = (name, buffer) => decodeJsonOutputEnvelope(name, buffer).value;

const describeSpace = (space) => ({
  dimensions: space.dimensions,
  documentPrefix: space.documentPrefix ?? "",
  identity: space.identity ?? "",
  key: space.key,
  model: space.model ?? "",
  queryPrefix: space.queryPrefix ?? "",
});

// Preflight fixed-width spaces and check actual vectors with the same limit.
// A width unknown before embedding is checked only once the vectors arrive.
const assertEmbeddingSizes = (layout, maxBytes) => {
  const limit = resolveLimit(maxBytes);
  if (!limit) return;

  let largest = 0;
  for (const { count, width } of layout) {
    if (Number.isSafeInteger(width) && width > 0) {
      largest = Math.max(largest, count * width * Float32Array.BYTES_PER_ELEMENT);
    }
  }
  if (largest > limit) {
    throw createOutputTooLargeError(INGEST_STAGE_OUTPUTS.embeddings, largest, limit, { final: false });
  }
};

/**
 * Embeddings as a 4-byte header length, a JSON header (spaces, widths, count)
 * and the vectors as little-endian float32 -- a quarter of their JSON size.
 * pgvector stores float4 anyway, so nothing a search could tell apart is lost.
 *
 * The size limit applies to each space's vectors, not to their sum: while an
 * index version is built under a second model every upload carries a second
 * set, and a document that fits without the build must fit during it.
 */
export const encodeEmbeddingsOutput = (
  { spaces = [], vectorsBySpace = {} } = {},
  { maxBytes = getRagIngestStageOutputMaxBytes } = {}
) => {
  const layout = spaces.map((space) => {
    const vectors = vectorsBySpace[space.key] ?? [];
    const width = Array.isArray(vectors[0]) ? vectors[0].length : 0;

    if (vectors.some((vector) => !Array.isArray(vector) || vector.length !== width)) {
      throw new Error(`Embeddings in space ${space.key} do not share one width.`);
    }

    return { count: vectors.length, space: describeSpace(space), vectors, width };
  });
  assertEmbeddingSizes(layout, maxBytes);
  const header = Buffer.from(
    JSON.stringify({
      format: STAGE_OUTPUT_FORMAT_VERSION,
      spaces: layout.map(({ count, space, width }) => ({ ...space, count, width })),
    })
  );
  const valueCount = layout.reduce((total, entry) => total + entry.count * entry.width, 0);
  const size = HEADER_LENGTH_BYTES + header.byteLength + valueCount * 4;

  const buffer = Buffer.alloc(size);
  let offset = 0;

  buffer.writeUInt32LE(header.byteLength, offset);
  offset += HEADER_LENGTH_BYTES;
  header.copy(buffer, offset);
  offset += header.byteLength;

  for (const entry of layout) {
    for (const vector of entry.vectors) {
      for (const value of vector) {
        buffer.writeFloatLE(Number(value) || 0, offset);
        offset += 4;
      }
    }
  }

  return buffer;
};

export const decodeEmbeddingsOutput = (buffer) => {
  const name = INGEST_STAGE_OUTPUTS.embeddings;

  if ((!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) || buffer.byteLength < HEADER_LENGTH_BYTES) {
    throw createCorruptOutputError(name, "it is missing or truncated");
  }

  const bytes = Buffer.from(buffer);
  const headerLength = bytes.readUInt32LE(0);
  let header;

  try {
    header = JSON.parse(bytes.subarray(HEADER_LENGTH_BYTES, HEADER_LENGTH_BYTES + headerLength).toString("utf8"));
  } catch {
    throw createCorruptOutputError(name, "its header is not JSON");
  }

  if (header?.format !== STAGE_OUTPUT_FORMAT_VERSION || !Array.isArray(header.spaces)) {
    throw createCorruptOutputError(name, "its header has another format");
  }

  let offset = HEADER_LENGTH_BYTES + headerLength;
  const expected =
    offset + header.spaces.reduce((total, space) => total + space.count * space.width * 4, 0);

  if (expected !== bytes.byteLength) {
    throw createCorruptOutputError(name, `it holds ${bytes.byteLength} bytes where its header says ${expected}`);
  }

  const spaces = [];
  const vectorsBySpace = {};

  for (const { count, width, ...space } of header.spaces) {
    const vectors = [];

    for (let row = 0; row < count; row += 1) {
      const vector = new Array(width);

      for (let column = 0; column < width; column += 1) {
        vector[column] = bytes.readFloatLE(offset);
        offset += 4;
      }

      vectors.push(vector);
    }

    spaces.push(space);
    vectorsBySpace[space.key] = vectors;
  }

  return { spaces, vectorsBySpace };
};

// A queued job's file, read as any supported format (rag/document-loader.js:
// a PDF goes to loadPdfPages exactly as before). RAG_DOCUMENT_FORMATS gates
// what an enqueue accepts, never a job already queued, except that a PDF-only
// server reads every file its PDF check passes as a PDF
// (resolveQueuedDocumentFormats).
export const loadQueuedDocument = async (filePath) =>
  loadDocumentPages(filePath, { formats: await resolveQueuedDocumentFormats(filePath) });

/**
 * The stages, over injectable parts (tests swap the parser, the batcher or
 * the commit). Every stage takes the job and the inputs STAGE_INPUTS names as
 * Buffers and returns { output } (a Buffer for the stage's STAGE_OUTPUT_OF
 * name) or, for index, the commit outcome.
 *
 * The embed stage goes through `batcher` when one is given; otherwise through
 * the process's default batcher while `batchingEnabled()` holds
 * (RAG_INGEST_EMBED_BATCHING), else straight through `embedUnbatched`, one
 * request per job and embedding space.
 *
 * The parse stage reads the job's file with `loadDocument` (rag/
 * document-loader.js: { pages, parse }). A job is parsed whatever format it
 * is and whatever RAG_DOCUMENT_FORMATS says now: its enqueue checked the
 * bytes against the setting of its time, and a job queued before the setting
 * changed is still the tenant's upload. The one exception: a PDF-only server
 * reads every file its PDF check passes as a PDF, a ZIP or OLE2 file with
 * '%PDF' in its first kilobyte included, as it queued it
 * (resolveQueuedDocumentFormats). `loadPages` (filePath -> pages) is the
 * older seam, a PDF parser whose settings `describeParse` names.
 */
export const createIngestPipeline = ({
  batcher = null,
  batchingEnabled = isRagIngestEmbedBatchingEnabled,
  chunkPages = chunkDocumentPages,
  commit = commitDocument,
  describeParse = describePdfParseSettings,
  describeProfile = describeChunkProfile,
  embedChunks = embedDocumentChunks,
  embedUnbatched = embedDocumentTextsForIndex,
  findDuplicate = findDuplicateDocument,
  loadDocument = loadQueuedDocument,
  loadPages = null,
  maxOutputBytes = getRagIngestStageOutputMaxBytes,
} = {}) => {
  // The pages and what parsed them.
  const readJobFile = async (filePath) => {
    if (!loadPages) {
      const { pages, parse } = await loadDocument(filePath);

      return { pages, parse };
    }

    // The settings loadPages parses with, read before it parses.
    let parse = null;

    try {
      parse = describeParse();
    } catch {
      // An invalid PDF_PARSER fails loadPages below.
    }

    return { pages: await loadPages(filePath), parse };
  };

  const resolveEmbedInSpace = () => {
    if (batcher) {
      return (texts, space) => batcher.embed(texts, space);
    }

    const enabled = typeof batchingEnabled === "function" ? batchingEnabled() : batchingEnabled;

    return enabled === false
      ? (texts, space) => embedUnbatched(texts, space)
      : (texts, space) => getDefaultEmbeddingBatcher().embed(texts, space);
  };

  return {
    stages: INGEST_STAGES,

    /**
     * A document this job's tenant already stored with these bytes, before
     * any stage runs: { docId, documentVersion } or null. Only for a create
     * job that asked for deduplication; the index stage checks again under
     * the tenant's content lock.
     */
    async findDuplicate({ job }) {
      if (job.kind !== INGEST_JOB_KINDS.create || !job.deduplicate || !job.contentSha256) {
        return null;
      }

      const document = await findDuplicate({
        contentSha256: job.contentSha256,
        docId: job.docId,
        ownerUserId: job.ownerUserId,
        workspaceId: job.workspaceId,
      });

      return document ? { docId: document.docId, documentVersion: document.version ?? null } : null;
    },

    /**
     * Whether re-chunking the stored pages here would cut the stored
     * `chunks` differently (rag/chunk-profile.js chunkProfilesCutAlike: the
     * chunker or its settings changed): the worker then runs the job from the
     * chunk stage again instead of embedding or indexing them. Only the
     * fields a re-chunk can change count; a PDF setting of this process that
     * differs from the parse's would cut the same pages into the same chunks.
     * Reused as they are: a chunk output without a profile (stored before
     * profiles were recorded, or by a chunker that records none), one this
     * process cannot compare with because its own chunking setting is invalid
     * (the chunk stage, and the health report's chunking entry, report that),
     * and one the chunk stage cut again after such a move back (`rechunked`):
     * a job moves back once, so workers with different settings on one queue
     * cannot keep sending it back and its stages' attempt budgets still end
     * in dead letter.
     */
    chunksAreStale({ inputs }) {
      const { chunkProfile, rechunked } = decodeJsonOutput(
        INGEST_STAGE_OUTPUTS.chunks,
        inputs[INGEST_STAGE_OUTPUTS.chunks]
      );
      const stored = readStoredChunkProfile(chunkProfile);

      if (stored === null || rechunked === true) {
        return false;
      }

      let current;

      try {
        current = describeProfile();
      } catch {
        return false;
      }

      return !chunkProfilesCutAlike(stored, current);
    },

    async parse({ filePath }) {
      // What parsed the pages (a PDF's settings, an Office document's parse
      // metadata), stored beside them so the chunk stage, in whichever
      // process, records the parse that made them.
      const { pages, parse } = await readJobFile(filePath);

      return {
        output: encodeJsonOutput(
          INGEST_STAGE_OUTPUTS.pages,
          (Array.isArray(pages) ? pages : []).map((page) => ({ ...page })),
          { maxBytes: maxOutputBytes, meta: parse ? { parse } : null }
        ),
      };
    },

    // `rechunk`: the worker moved the job back here because its chunks were
    // cut under another profile (chunksAreStale); the new chunks say so.
    async chunk({ inputs, job, rechunk = false }) {
      const { meta, value: pages } = decodeJsonOutputEnvelope(
        INGEST_STAGE_OUTPUTS.pages,
        inputs[INGEST_STAGE_OUTPUTS.pages]
      );
      const chunked = chunkPages({
        docId: job.docId,
        fileName: job.fileName,
        pages,
        // A PDF's settings exactly as before Office formats, or an Office
        // document's parse metadata (its chunk profile and MIME type).
        parse: readStoredDocumentParse(meta?.parse),
        source: null,
      });

      return {
        output: encodeJsonOutput(INGEST_STAGE_OUTPUTS.chunks, rechunk ? { ...chunked, rechunked: true } : chunked, {
          maxBytes: maxOutputBytes,
        }),
      };
    },

    async embed({ inputs }) {
      const { documents } = decodeJsonOutput(INGEST_STAGE_OUTPUTS.chunks, inputs[INGEST_STAGE_OUTPUTS.chunks]);
      const maxBytes = resolveLimit(maxOutputBytes);
      const embedded = await embedChunks({
        documents,
        embedInSpace: resolveEmbedInSpace(),
        validateSpaces: (spaces) => assertEmbeddingSizes(
          spaces.map((space) => ({ count: documents.length, width: space.dimensions })),
          maxBytes
        ),
      });

      return { output: encodeEmbeddingsOutput(embedded, { maxBytes }) };
    },

    /**
     * Commits the document (rag/index.js commitDocument) from the stored
     * outputs; `documentFilePath` holds the job's file. `onCommit` runs inside
     * the write transaction where there is one. A Word, PowerPoint or Excel
     * document is registered with the MIME type its chunk output names; a
     * PDF's commit is the one it always was.
     */
    async index({ documentFilePath, inputs, job, onCommit = null }) {
      const { documents, mimeType, pageCount, profile } = decodeJsonOutput(
        INGEST_STAGE_OUTPUTS.chunks,
        inputs[INGEST_STAGE_OUTPUTS.chunks]
      );
      const { vectorsBySpace } = decodeEmbeddingsOutput(inputs[INGEST_STAGE_OUTPUTS.embeddings]);

      return commit({
        contentSha256: job.contentSha256,
        deduplicate: job.kind === INGEST_JOB_KINDS.create && Boolean(job.deduplicate),
        docId: job.docId,
        documents,
        fileName: job.fileName,
        filePath: documentFilePath,
        mode: job.kind === INGEST_JOB_KINDS.replace ? "replace" : "create",
        onCommit,
        ownerUserId: job.ownerUserId,
        pageCount,
        profile,
        // When the upload or replacement was requested: an older replacement
        // finishing after a newer one does not overwrite it.
        requestedAt: job.createdAt,
        vectorsBySpace,
        workspaceId: job.workspaceId,
        ...(typeof mimeType === "string" && mimeType ? { mimeType } : {}),
      });
    },
  };
};

let defaultPipeline = null;

export const getDefaultIngestPipeline = () => {
  defaultPipeline ??= createIngestPipeline();
  return defaultPipeline;
};

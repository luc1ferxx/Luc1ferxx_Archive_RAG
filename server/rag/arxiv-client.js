import { XMLParser } from "fast-xml-parser";
import { normalizeText } from "../lib/normalize-text.js";
import { completeRewrite, sanitizeRewriteQueryText } from "./memory.js";
import { screenUntrustedText } from "./prompt-injection-screen.js";

export const DEFAULT_ARXIV_API_URL = "https://export.arxiv.org/api/query";
export const DEFAULT_ARXIV_MAX_RESULTS = 3;
export const MAX_ARXIV_RESULTS = 10;

const ARXIV_RAW_QUERY_PATTERN = /\b(?:all|ti|au|abs|co|jr|cat|rn|id):/i;
const ARXIV_URL_ID_PATTERN = /arxiv\.org\/(?:abs|pdf)\/((?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})(?:v\d+)?)(?:\.pdf)?/gi;
const ARXIV_MODERN_ID_PATTERN = /\b(\d{4}\.\d{4,5}(?:v\d+)?)\b/g;
const ARXIV_LEGACY_ID_PATTERN = /\b([a-z-]+(?:\.[a-z]{2})?\/\d{7}(?:v\d+)?)\b/gi;
const CJK_PATTERN = /[\u3400-\u9fff]/;

export const extractArxivIds = (text) => {
  const input = normalizeText(text);
  if (!input) {
    return [];
  }

  const ids = [];
  const seen = new Set();
  const addId = (rawId) => {
    const id = normalizeText(rawId).replace(/\.pdf$/i, "");
    const key = id.toLowerCase();
    if (id && !seen.has(key)) {
      seen.add(key);
      ids.push(id);
    }
  };

  for (const match of input.matchAll(ARXIV_URL_ID_PATTERN)) {
    addId(match[1]);
  }

  const withoutUrls = input.replace(ARXIV_URL_ID_PATTERN, " ");

  for (const match of withoutUrls.matchAll(ARXIV_MODERN_ID_PATTERN)) {
    addId(match[1]);
  }

  for (const match of withoutUrls.matchAll(ARXIV_LEGACY_ID_PATTERN)) {
    addId(match[1]);
  }

  return ids;
};

export const extractSearchableArxivTerms = (topic) =>
  normalizeText(topic)
    .split(/[^A-Za-z0-9._-]+/)
    .map((term) => term.trim())
    .filter(Boolean)
    .slice(0, 8);

export const hasSearchableArxivTopic = (topic) => {
  const normalizedTopic = normalizeText(topic);
  if (!normalizedTopic) {
    return false;
  }

  return (
    extractArxivIds(normalizedTopic).length > 0 ||
    ARXIV_RAW_QUERY_PATTERN.test(normalizedTopic) ||
    // "RAG 幻觉检测" would be searched as "RAG" alone.
    (!CJK_PATTERN.test(normalizedTopic) && extractSearchableArxivTerms(normalizedTopic).length > 0)
  );
};

export const translateArxivTopicToEnglish = async ({
  completeTextImpl,
  topic,
} = {}) => {
  const normalizedTopic = normalizeText(topic);
  if (!normalizedTopic) {
    return null;
  }

  const prompt = [
    "Translate the following academic research topic into a short English arXiv search phrase (2 to 6 keywords).",
    "Return only the English keywords with no quotes, punctuation, or explanation.",
    "",
    `Topic: ${screenUntrustedText(normalizedTopic).text}`,
  ].join("\n");

  try {
    const raw = completeTextImpl
      ? await completeTextImpl(prompt)
      : await completeRewrite(prompt);
    const cleaned = sanitizeRewriteQueryText(raw)
      .replace(/^["'`]+|["'`]+$/g, "")
      .trim();
    const terms = extractSearchableArxivTerms(cleaned);

    return terms.length > 0 ? terms.join(" ") : null;
  } catch {
    return null;
  }
};

const parser = new XMLParser({
  attributeNamePrefix: "",
  ignoreAttributes: false,
  removeNSPrefix: true,
  trimValues: true,
});

const asArray = (value) => {
  if (value === undefined || value === null) {
    return [];
  }

  return Array.isArray(value) ? value : [value];
};

export const normalizeArxivMaxResults = (
  value,
  fallbackValue = DEFAULT_ARXIV_MAX_RESULTS
) => {
  const parsedValue = Number.parseInt(value ?? fallbackValue, 10);

  if (!Number.isInteger(parsedValue) || parsedValue <= 0) {
    return fallbackValue;
  }

  return Math.min(parsedValue, MAX_ARXIV_RESULTS);
};

// A topic it cannot search is the caller's error (400): a route answer and an
// approved import's run record keep the reason (lib/error-text.js).
const buildSearchQuery = (topic) => {
  const normalizedTopic = normalizeText(topic);

  if (!normalizedTopic) {
    throw Object.assign(new Error("An arXiv topic is required."), { status: 400 });
  }

  if (ARXIV_RAW_QUERY_PATTERN.test(normalizedTopic)) {
    return normalizedTopic;
  }

  const terms = extractSearchableArxivTerms(normalizedTopic);

  if (terms.length === 0) {
    const message = CJK_PATTERN.test(normalizedTopic)
      ? "arXiv 搜索仅支持英文关键词或论文编号（如 2005.11401），请提供英文主题或 arXiv 编号。"
      : "An arXiv topic must contain at least one searchable term.";
    throw Object.assign(new Error(message), {
      expose: true,
      status: 400,
    });
  }

  return terms.map((term) => `all:${term}`).join(" AND ");
};

const isIdOnlyTopic = (topic, arxivIds) => {
  if (arxivIds.length === 0) {
    return false;
  }

  let remainder = normalizeText(topic).replace(ARXIV_URL_ID_PATTERN, " ");
  for (const id of arxivIds) {
    remainder = remainder.replaceAll(id, " ");
  }

  return extractSearchableArxivTerms(remainder).length === 0;
};

export const buildArxivSearchUrl = ({
  apiUrl = DEFAULT_ARXIV_API_URL,
  arxivIds = [],
  maxResults = DEFAULT_ARXIV_MAX_RESULTS,
  sortBy = "submittedDate",
  sortOrder = "descending",
  start = 0,
  topic,
} = {}) => {
  const url = new URL(apiUrl);
  const explicitIds = Array.isArray(arxivIds) && arxivIds.length > 0 ? arxivIds : [];
  const detectedIds = explicitIds.length > 0 ? explicitIds : extractArxivIds(topic);

  if (explicitIds.length > 0 || isIdOnlyTopic(topic, detectedIds)) {
    url.searchParams.set("id_list", detectedIds.slice(0, MAX_ARXIV_RESULTS).join(","));
    return url;
  }

  url.searchParams.set("search_query", buildSearchQuery(topic));
  url.searchParams.set("start", String(Math.max(0, Number.parseInt(start, 10) || 0)));
  url.searchParams.set("max_results", String(normalizeArxivMaxResults(maxResults)));
  url.searchParams.set("sortBy", sortBy);
  url.searchParams.set("sortOrder", sortOrder);

  return url;
};

const getLinkUrl = (entry, predicate) => {
  const link = asArray(entry.link).find(predicate);

  return normalizeText(link?.href);
};

const extractArxivId = (entry = {}) => {
  const id = normalizeText(entry.id);
  const match = id.match(/arxiv\.org\/abs\/([^?#]+)/i);

  return normalizeText(match?.[1] ?? id.replace(/^.*\//, ""));
};

const normalizeAuthors = (entry = {}) =>
  asArray(entry.author)
    .map((author) => normalizeText(author?.name ?? author))
    .filter(Boolean);

const normalizeCategories = (entry = {}) =>
  [
    entry.primary_category?.term,
    ...asArray(entry.category).map((category) => category?.term),
  ]
    .map(normalizeText)
    .filter(Boolean)
    .filter((term, index, values) => values.indexOf(term) === index);

export const parseArxivFeed = (xml) => {
  const payload = parser.parse(xml);
  const entries = asArray(payload?.feed?.entry);

  return entries.map((entry) => {
    const absUrl =
      getLinkUrl(
        entry,
        (link) => link?.rel === "alternate" || link?.type === "text/html"
      ) || normalizeText(entry.id);
    const pdfUrl = getLinkUrl(
      entry,
      (link) => link?.title === "pdf" || link?.type === "application/pdf"
    );
    const arxivId = extractArxivId(entry);

    return {
      arxivId,
      title: normalizeText(entry.title),
      summary: normalizeText(entry.summary),
      authors: normalizeAuthors(entry),
      published: normalizeText(entry.published),
      updated: normalizeText(entry.updated),
      absUrl,
      pdfUrl: pdfUrl || (arxivId ? `https://arxiv.org/pdf/${arxivId}` : ""),
      primaryCategory: normalizeText(entry.primary_category?.term),
      categories: normalizeCategories(entry),
    };
  });
};

export const createArxivService = ({
  apiUrl = DEFAULT_ARXIV_API_URL,
  fetchImpl = fetch,
  requestTimeoutMs = 30_000,
  userAgent = "Luc1ferxx-Archive-RAG arXiv importer (local research)",
} = {}) => {
  const wrapTimeoutError = (error, operation) => {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      const wrapped = new Error(
        `arXiv ${operation} timed out after ${requestTimeoutMs}ms.`
      );
      wrapped.status = 504;
      return wrapped;
    }

    return error;
  };

  const search = async ({
    maxResults = DEFAULT_ARXIV_MAX_RESULTS,
    sortBy = "submittedDate",
    sortOrder = "descending",
    start = 0,
    topic,
  } = {}) => {
    const url = buildArxivSearchUrl({
      apiUrl,
      maxResults,
      sortBy,
      sortOrder,
      start,
      topic,
    });

    let response;

    try {
      response = await fetchImpl(url, {
        headers: {
          "accept": "application/atom+xml,application/xml,text/xml,*/*;q=0.8",
          "user-agent": userAgent,
        },
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
    } catch (error) {
      throw wrapTimeoutError(error, "search");
    }

    if (!response.ok) {
      const error = new Error(`arXiv search failed with HTTP ${response.status}.`);
      error.status = 502;
      throw error;
    }

    return parseArxivFeed(await response.text());
  };

  const downloadPdf = async (paper = {}) => {
    const pdfUrl = normalizeText(paper.pdfUrl);

    if (!pdfUrl) {
      throw new Error(`Missing arXiv PDF URL for ${paper.arxivId ?? "paper"}.`);
    }

    let response;

    try {
      response = await fetchImpl(pdfUrl, {
        headers: {
          "accept": "application/pdf,*/*;q=0.8",
          "user-agent": userAgent,
        },
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
    } catch (error) {
      throw wrapTimeoutError(error, "downloadPdf");
    }

    if (!response.ok) {
      const error = new Error(
        `Failed to download arXiv PDF ${paper.arxivId ?? pdfUrl}: HTTP ${response.status}.`
      );
      error.status = 502;
      throw error;
    }

    const buffer = Buffer.from(await response.arrayBuffer());

    if (!buffer.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
      throw new Error(
        `Downloaded content for arXiv paper ${paper.arxivId ?? pdfUrl} is not a PDF.`
      );
    }

    return buffer;
  };

  return {
    downloadPdf,
    search,
  };
};

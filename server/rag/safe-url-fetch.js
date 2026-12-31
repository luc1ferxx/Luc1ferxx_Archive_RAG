import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";

import { normalizeTrimmedText as normalizeText } from "../lib/normalize-text.js";

export const DEFAULT_EXTERNAL_FETCH_MAX_BYTES = 25 * 1024 * 1024;
export const DEFAULT_EXTERNAL_FETCH_MAX_REDIRECTS = 5;
export const DEFAULT_EXTERNAL_FETCH_TIMEOUT_MS = 30_000;

const BLOCKED_HOSTNAMES = new Set(["localhost", "localhost.localdomain"]);
const BLOCKED_HOSTNAME_SUFFIXES = [".localhost", ".local", ".internal"];
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

const createUrlError = (message, status = 400, code = "EXTERNAL_URL_INVALID") => {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.expose = true;
  return error;
};

const parseIpv4Octets = (ip) => {
  const parts = ip.split(".");
  if (parts.length !== 4) {
    return null;
  }

  const octets = parts.map((part) => Number.parseInt(part, 10));
  return octets.every((octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255)
    ? octets
    : null;
};

const isDisallowedIpv4 = (ip) => {
  const octets = parseIpv4Octets(ip);
  if (!octets) {
    return true;
  }

  const [a, b, c] = octets;

  if (a === 0 || a === 10 || a === 127) {
    return true;
  }

  if (a === 100 && b >= 64 && b <= 127) {
    return true;
  }

  if (a === 169 && b === 254) {
    return true;
  }

  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }

  if (a === 192 && b === 0 && (c === 0 || c === 2)) {
    return true;
  }

  if (a === 192 && b === 168) {
    return true;
  }

  if (a === 198 && (b === 18 || b === 19)) {
    return true;
  }

  if (a === 198 && b === 51 && c === 100) {
    return true;
  }

  if (a === 203 && b === 0 && c === 113) {
    return true;
  }

  return a >= 224;
};

const expandIpv6Groups = (ip) => {
  const cleaned = ip.toLowerCase().split("%")[0];
  const mappedDottedMatch = cleaned.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  let normalized = cleaned;

  if (mappedDottedMatch) {
    const octets = parseIpv4Octets(mappedDottedMatch[2]);
    if (!octets) {
      return null;
    }

    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${mappedDottedMatch[1]}${high}:${low}`;
  }

  const halves = normalized.split("::");
  if (halves.length > 2) {
    return null;
  }

  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;

  if (missing < 0 || (halves.length === 1 && left.length !== 8)) {
    return null;
  }

  const groups = [...left, ...Array(missing).fill("0"), ...right].map((group) =>
    Number.parseInt(group, 16)
  );

  return groups.length === 8 && groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff)
    ? groups
    : null;
};

const groupsToIpv4 = (high, low) =>
  `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;

export const isDisallowedIpAddress = (rawIp) => {
  const ip = normalizeText(rawIp).replace(/^\[|\]$/g, "");
  const family = isIP(ip);

  if (family === 4) {
    return isDisallowedIpv4(ip);
  }

  if (family !== 6) {
    return true;
  }

  const groups = expandIpv6Groups(ip);
  if (!groups) {
    return true;
  }

  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  const allZeroPrefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;

  // Unspecified (::), loopback (::1), IPv4-compatible (::a.b.c.d)
  if (allZeroPrefix && g5 === 0) {
    return true;
  }

  // IPv4-mapped IPv6 (::ffff:a.b.c.d)
  if (allZeroPrefix && g5 === 0xffff) {
    return isDisallowedIpv4(groupsToIpv4(g6, g7));
  }

  // NAT64 well-known prefix (64:ff9b::/96)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isDisallowedIpv4(groupsToIpv4(g6, g7));
  }

  // Unique local (fc00::/7), link-local (fe80::/10), multicast (ff00::/8)
  if ((g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80 || (g0 & 0xff00) === 0xff00) {
    return true;
  }

  // Documentation (2001:db8::/32)
  if (g0 === 0x2001 && g1 === 0x0db8) {
    return true;
  }

  return false;
};

export const validateExternalUrl = (rawUrl) => {
  const value = normalizeText(rawUrl);

  if (!value) {
    throw createUrlError("A valid http or https URL is required.", 400, "EXTERNAL_URL_REQUIRED");
  }

  let parsed;

  try {
    parsed = new URL(value);
  } catch {
    throw createUrlError("The provided URL is invalid.", 400, "EXTERNAL_URL_INVALID");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw createUrlError(
      "Only http and https URLs are allowed for external import.",
      400,
      "EXTERNAL_URL_PROTOCOL_BLOCKED"
    );
  }

  if (parsed.username || parsed.password) {
    throw createUrlError(
      "URLs with embedded credentials are not allowed.",
      400,
      "EXTERNAL_URL_CREDENTIALS_BLOCKED"
    );
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
  const unbracketedHost = hostname.replace(/^\[|\]$/g, "");

  if (!unbracketedHost) {
    throw createUrlError("The provided URL is missing a hostname.", 400, "EXTERNAL_URL_INVALID");
  }

  if (
    BLOCKED_HOSTNAMES.has(unbracketedHost) ||
    BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => unbracketedHost.endsWith(suffix))
  ) {
    throw createUrlError(
      "Local or private network hosts are not allowed for external import.",
      400,
      "EXTERNAL_URL_HOST_BLOCKED"
    );
  }

  if (isIP(unbracketedHost) !== 0 && isDisallowedIpAddress(unbracketedHost)) {
    throw createUrlError(
      "Private, loopback, or reserved IP addresses are not allowed for external import.",
      400,
      "EXTERNAL_URL_IP_BLOCKED"
    );
  }

  return parsed;
};

export const resolveSafeTarget = async (rawUrl, { lookup = dns.lookup } = {}) => {
  const url = validateExternalUrl(rawUrl);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const literalFamily = isIP(hostname);

  if (literalFamily !== 0) {
    if (isDisallowedIpAddress(hostname)) {
      throw createUrlError(
        "Private, loopback, or reserved IP addresses are not allowed for external import.",
        400,
        "EXTERNAL_URL_IP_BLOCKED"
      );
    }

    return {
      address: hostname,
      family: literalFamily,
      url,
    };
  }

  let addresses;

  try {
    addresses = await lookup(hostname, { all: true, verbatim: true });
  } catch (error) {
    throw createUrlError(
      `Could not resolve host "${hostname}".`,
      502,
      error?.code || "EXTERNAL_URL_DNS_FAILED"
    );
  }

  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw createUrlError(`Host "${hostname}" did not resolve to any address.`, 502, "EXTERNAL_URL_DNS_EMPTY");
  }

  for (const entry of addresses) {
    if (isDisallowedIpAddress(entry?.address)) {
      throw createUrlError(
        "The target URL resolves to a private, loopback, or reserved IP address.",
        400,
        "EXTERNAL_URL_IP_BLOCKED"
      );
    }
  }

  return {
    address: addresses[0].address,
    family: addresses[0].family === 6 ? 6 : 4,
    url,
  };
};

const createPinnedLookup = ({ address, family }) => (_hostname, options, callback) => {
  if (typeof options === "function") {
    options(null, address, family);
    return;
  }

  if (options?.all) {
    callback(null, [{ address, family }]);
    return;
  }

  callback(null, address, family);
};

const defaultRequestImpl = ({ address, family, headers, signal, timeoutMs, url }) =>
  new Promise((resolve, reject) => {
    const transport = url.protocol === "https:" ? https : http;
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const request = transport.request(
      {
        headers,
        hostname,
        lookup: createPinnedLookup({ address, family }),
        method: "GET",
        path: `${url.pathname}${url.search}`,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        servername: url.protocol === "https:" && isIP(hostname) === 0 ? hostname : undefined,
        signal,
        timeout: timeoutMs,
      },
      resolve
    );

    request.on("timeout", () => {
      request.destroy(
        createUrlError(
          `External request timed out after ${timeoutMs}ms.`,
          504,
          "EXTERNAL_URL_TIMEOUT"
        )
      );
    });
    request.on("error", reject);
    request.end();
  });

const readResponseBuffer = (response, { maxBytes, signal }) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (error) => {
      if (settled) {
        return;
      }

      settled = true;
      response.destroy();
      reject(error);
    };

    const contentLengthHeader = response.headers?.["content-length"];
    const declaredLength = contentLengthHeader ? Number.parseInt(String(contentLengthHeader), 10) : Number.NaN;

    if (Number.isInteger(declaredLength) && declaredLength > maxBytes) {
      fail(
        createUrlError(
          `External document exceeds the maximum allowed size (${maxBytes} bytes).`,
          413,
          "EXTERNAL_URL_TOO_LARGE"
        )
      );
      return;
    }

    const onAbort = () => {
      fail(
        signal?.reason instanceof Error
          ? signal.reason
          : createUrlError("External import request was canceled.", 499, "EXTERNAL_URL_ABORTED")
      );
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }

      signal.addEventListener("abort", onAbort, { once: true });
    }

    response.on("data", (chunk) => {
      if (settled) {
        return;
      }

      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buffer.length;

      if (totalBytes > maxBytes) {
        fail(
          createUrlError(
            `External document exceeds the maximum allowed size (${maxBytes} bytes).`,
            413,
            "EXTERNAL_URL_TOO_LARGE"
          )
        );
        return;
      }

      chunks.push(buffer);
    });

    response.on("end", () => {
      if (settled) {
        return;
      }

      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve(Buffer.concat(chunks));
    });

    response.on("error", (error) => {
      signal?.removeEventListener("abort", onAbort);
      fail(error);
    });
  });

export const fetchSafeExternalResource = async (
  rawUrl,
  {
    lookup = dns.lookup,
    maxBytes = DEFAULT_EXTERNAL_FETCH_MAX_BYTES,
    maxRedirects = DEFAULT_EXTERNAL_FETCH_MAX_REDIRECTS,
    requestImpl = defaultRequestImpl,
    signal,
    timeoutMs = DEFAULT_EXTERNAL_FETCH_TIMEOUT_MS,
    userAgent = "Luc1ferxx-Archive-RAG external importer",
  } = {}
) => {
  let currentUrl = rawUrl;
  const deadlineAt = Date.now() + timeoutMs;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : createUrlError("External import request was canceled.", 499, "EXTERNAL_URL_ABORTED");
    }

    const remainingMs = Math.max(1, deadlineAt - Date.now());
    const target = await resolveSafeTarget(currentUrl, { lookup });
    const response = await requestImpl({
      address: target.address,
      family: target.family,
      headers: {
        accept:
          "application/pdf,application/vnd.openxmlformats-officedocument.*,text/html,text/plain,text/markdown,*/*;q=0.5",
        "user-agent": userAgent,
      },
      signal,
      timeoutMs: remainingMs,
      url: target.url,
    });
    const status = Number(response.statusCode ?? 0);

    if (REDIRECT_STATUS_CODES.has(status)) {
      const location = normalizeText(response.headers?.location);
      response.resume?.();

      if (!location) {
        throw createUrlError(
          `External server responded with redirect HTTP ${status} without a Location header.`,
          502,
          "EXTERNAL_URL_REDIRECT_INVALID"
        );
      }

      if (hop >= maxRedirects) {
        throw createUrlError(
          `External URL exceeded the maximum redirect limit (${maxRedirects}).`,
          502,
          "EXTERNAL_URL_TOO_MANY_REDIRECTS"
        );
      }

      currentUrl = new URL(location, target.url).toString();
      continue;
    }

    if (status < 200 || status >= 300) {
      response.resume?.();
      throw createUrlError(
        `Failed to fetch external URL: HTTP ${status}.`,
        502,
        "EXTERNAL_URL_HTTP_ERROR"
      );
    }

    const buffer = await readResponseBuffer(response, { maxBytes, signal });

    return {
      buffer,
      contentDisposition: normalizeText(response.headers?.["content-disposition"]),
      contentType: normalizeText(response.headers?.["content-type"]).toLowerCase(),
      finalUrl: target.url.toString(),
      status,
    };
  }

  throw createUrlError(
    `External URL exceeded the maximum redirect limit (${maxRedirects}).`,
    502,
    "EXTERNAL_URL_TOO_MANY_REDIRECTS"
  );
};

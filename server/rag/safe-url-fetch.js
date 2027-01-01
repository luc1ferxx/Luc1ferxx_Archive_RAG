import { isUtf8 } from "node:buffer";
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { pipeline } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

import { normalizeTrimmedText as normalizeText } from "../lib/normalize-text.js";

// Downloads an address a user gave, from the public internet only: never from this machine, its network or a cloud's
// metadata service, whatever the address, its DNS records or its redirects say.

const MAX_BYTES = 25 * 1024 * 1024;
const MAX_REDIRECTS = 5;
// One limit for the whole download, redirects and body included.
const TIMEOUT_MS = 60_000;

const BLOCKED_HOSTNAMES = /^(?:localhost|localhost\.localdomain|.*\.(?:localhost|local|internal))$/;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

const createUrlError = (message, status, code) => Object.assign(new Error(message), { code, expose: true, status });

const blockedAddresses = new BlockList();

for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8],
  ["168.63.129.16", 32], // Azure's platform services
  ["169.254.0.0", 16], // link-local, the clouds' metadata services
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24], // documentation, as 198.51.100.0 and 203.0.113.0
  ["192.88.99.0", 24], // 6to4 relays
  ["192.168.0.0", 16],
  ["198.18.0.0", 15], // benchmarks
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3], // multicast, reserved, broadcast
]) {
  // BlockList reads "::ffff:10.0.0.1" with the IPv4 rules; the same host through NAT64 needs its own.
  blockedAddresses.addSubnet(network, prefix, "ipv4");
  blockedAddresses.addSubnet(`64:ff9b::${network}`, 96 + prefix, "ipv6");
}

for (const [network, prefix] of [
  ["::", 96], // unspecified, loopback, IPv4-compatible
  ["::ffff:0:0:0", 96], // IPv4-translated
  ["64:ff9b:1::", 48], // NAT64 for local use
  ["100::", 64], // discard
  ["2001::", 23], // protocol assignments, Teredo among them
  ["2001:db8::", 32], // documentation, as 3fff::
  ["2002::", 16], // 6to4
  ["3fff::", 20],
  ["5f00::", 16], // segment routing
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local
  ["ff00::", 8], // multicast
]) {
  blockedAddresses.addSubnet(network, prefix, "ipv6");
}

export const isDisallowedIpAddress = (rawIp) => {
  const ip = normalizeText(rawIp).replace(/^\[|\]$/g, "").split("%")[0];
  const family = isIP(ip);

  return family === 0 || blockedAddresses.check(ip, family === 6 ? "ipv6" : "ipv4");
};

const createBlockedAddressError = (message) => createUrlError(message, 400, "EXTERNAL_URL_IP_BLOCKED");

/** The URL of an address a user gave, refused (400) unless it is a public http(s) one. */
export const validateExternalUrl = (rawUrl) => {
  const value = normalizeText(rawUrl);
  let url;

  try {
    url = new URL(value);
  } catch {
    throw createUrlError(
      value ? "The provided URL is invalid." : "A valid http or https URL is required.",
      400,
      "EXTERNAL_URL_INVALID"
    );
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw createUrlError("Only http and https URLs can be imported.", 400, "EXTERNAL_URL_PROTOCOL_BLOCKED");
  }

  if (url.username || url.password) {
    throw createUrlError("URLs with embedded credentials are not allowed.", 400, "EXTERNAL_URL_CREDENTIALS_BLOCKED");
  }

  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$|\.$/g, "");

  if (BLOCKED_HOSTNAMES.test(hostname)) {
    throw createUrlError("Local and private network hosts cannot be imported from.", 400, "EXTERNAL_URL_HOST_BLOCKED");
  }

  if (isIP(hostname) !== 0 && isDisallowedIpAddress(hostname)) {
    throw createBlockedAddressError("Private, loopback, and reserved IP addresses cannot be imported from.");
  }

  return url;
};

/** Where to connect for `rawUrl`: { address, family, url }, refused when any of the host's addresses is not public. */
export const resolveSafeTarget = async (rawUrl, { lookup = dns.lookup } = {}) => {
  const url = validateExternalUrl(rawUrl);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");

  if (isIP(hostname) !== 0) {
    return { address: hostname, family: isIP(hostname), url };
  }

  const addresses = await lookup(hostname, { all: true, verbatim: true }).catch(() => []);

  if (addresses.length === 0) {
    throw createUrlError(`The host "${hostname}" was not found.`, 502, "EXTERNAL_URL_DNS_FAILED");
  }

  if (addresses.some(({ address }) => isDisallowedIpAddress(address))) {
    throw createBlockedAddressError("The URL leads to a private, loopback, or reserved IP address.");
  }

  return { ...addresses[0], url };
};

// Connects to the address that was checked: a second DNS answer could be another one, and a proxy named in the
// environment (NODE_USE_ENV_PROXY) would ask for its own, hence an agent of its own.
const requestTarget = ({ address, family, headers, signal, url }) =>
  new Promise((resolve, reject) => {
    (url.protocol === "https:" ? https : http)
      .get(
        url,
        {
          agent: false,
          headers,
          lookup: (_hostname, options, callback) =>
            options.all ? callback(null, [{ address, family }]) : callback(null, address, family),
          signal,
        },
        resolve
      )
      .on("error", reject)
      // An answer that is none ("101 Switching Protocols") only closes the request.
      .on("close", () => reject(Object.assign(new Error("The connection was closed."), { code: "ECONNRESET" })));
  });

// Node reads header bytes as Latin-1; servers write UTF-8 there ("Location: /合同.html").
const readHeader = (value = "") => {
  const bytes = Buffer.from(value, "latin1");

  return normalizeText(isUtf8(bytes) ? bytes.toString() : value);
};

// Some servers compress although the request asks them not to.
const DECOMPRESSORS = { br: createBrotliDecompress, deflate: createInflate, gzip: createGunzip, "x-gzip": createGunzip };

const openBody = (response) => {
  const encoding = normalizeText(response.headers["content-encoding"]).toLowerCase();

  if (!encoding || encoding === "identity") {
    return response;
  }

  if (!Object.hasOwn(DECOMPRESSORS, encoding)) {
    throw createUrlError(`The address sends the file compressed in a way that cannot be read ("${encoding}").`, 502, "EXTERNAL_URL_ENCODING_UNSUPPORTED");
  }

  // The reader of the body sees its errors.
  return pipeline(response, DECOMPRESSORS[encoding](), () => {});
};

const readBody = async (response, { maxBytes, signal }) => {
  const chunks = [];
  let size = Number(response.headers["content-length"]) || 0;
  const assertSize = () => {
    if (size > maxBytes) {
      throw createUrlError(
        `The file is larger than the ${Math.floor(maxBytes / 1024 / 1024)} MB an import may have.`,
        413,
        "EXTERNAL_URL_TOO_LARGE"
      );
    }
  };

  assertSize();
  size = 0;

  for await (const chunk of openBody(response)) {
    chunks.push(chunk);
    size += chunk.length;
    assertSize();
  }

  // The time limit ends a body without a length like its last byte does: half a page is not the page.
  signal.throwIfAborted();
  return Buffer.concat(chunks);
};

/** The file at `rawUrl`: { buffer, contentDisposition, contentType, finalUrl }. */
export const fetchSafeExternalResource = async (
  rawUrl,
  { lookup, maxBytes = MAX_BYTES, request = requestTarget, timeoutMs = TIMEOUT_MS } = {}
) => {
  const signal = AbortSignal.timeout(timeoutMs);
  let response = null;
  let url = rawUrl;

  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const target = await resolveSafeTarget(url, { lookup });

      signal.throwIfAborted();
      response = await request({
        ...target,
        headers: { accept: "*/*", "accept-encoding": "identity", "user-agent": "document-importer/1.0" },
        signal,
      });

      const { headers, statusCode } = response;

      if (REDIRECT_STATUS_CODES.has(statusCode) && headers.location) {
        response.destroy();
        url = URL.parse(readHeader(headers.location), target.url)?.toString();
        continue;
      }

      if (statusCode < 200 || statusCode >= 300) {
        throw createUrlError(`The address answered with HTTP ${statusCode}.`, 502, "EXTERNAL_URL_HTTP_ERROR");
      }

      return {
        buffer: await readBody(response, { maxBytes, signal }),
        contentDisposition: readHeader(headers["content-disposition"]),
        contentType: normalizeText(headers["content-type"]),
        finalUrl: target.url.toString(),
      };
    }

    throw createUrlError(`The address redirects more than ${MAX_REDIRECTS} times.`, 502, "EXTERNAL_URL_TOO_MANY_REDIRECTS");
  } catch (error) {
    if (signal.aborted) {
      throw createUrlError(`The download took longer than ${timeoutMs / 1000} seconds.`, 504, "EXTERNAL_URL_TIMEOUT");
    }

    // A refusal above names its reason; anything else is the connection's own error ("ECONNREFUSED").
    throw error.expose
      ? error
      : createUrlError(`The address could not be reached (${error.code ?? "connection failed"}).`, 502, "EXTERNAL_URL_UNREACHABLE");
  } finally {
    response?.destroy();
  }
};

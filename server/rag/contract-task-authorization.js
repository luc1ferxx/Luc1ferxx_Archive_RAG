import { createHash } from "node:crypto";
import { CAPABILITY_IDS } from "./capabilities/shared.js";
import { throwIfRequestCancelled } from "./request-deadline.js";

// A digest of the ordered pair travels only in the hash-bound private
// execution input. No page text, registry metadata or version tag needs to
// travel on a public approval gate, task, trace or step.
export const buildContractAuthorization = (documents) => {
  if (!Array.isArray(documents) || documents.length !== 2 ||
      !documents.every(doc => typeof doc?.docId === "string" && doc.docId.trim()) ||
      documents[0].docId === documents[1].docId) return null;

  const identities = documents.map((doc) => {
    const { version, updatedAt, contentSha256, contentHash, fileHash, pages } = doc;
    // The built-in registry exposes version, updatedAt and contentSha256.
    // An in-memory source may instead supply the complete document pages.
    const fingerprints = [contentSha256, contentHash, fileHash];
    if (!(Number.isSafeInteger(version) && version > 0) &&
        ![updatedAt, ...fingerprints].some(value => typeof value === "string" && value.trim()) &&
        !(Array.isArray(pages) && pages.length)) return null;
    return [doc.docId, doc.fileName, version, updatedAt, ...fingerprints, pages];
  });
  if (identities.includes(null)) return null;
  return createHash("sha256").update(JSON.stringify(identities)).digest("hex");
};

const unavailable = () => Object.assign(
  new Error("The selected contracts are unavailable or have changed. Compare them again."),
  { code: "CONTRACT_SOURCE_CHANGED", status: 409 }
);

export const assertContractTaskAuthorization = async ({
  accessScope, capabilityId, input, ragService, run,
}) => {
  if (capabilityId !== CAPABILITY_IDS.taskCreate) return;
  const expected = input?.contractAuthorization;
  const plan = run?.result?.agentTaskPlan;
  if (!plan && !Object.hasOwn(input ?? {}, "contractAuthorization")) return;

  const docIds = run?.input?.docIds;
  if (!expected || !plan || !Array.isArray(docIds) || docIds.length !== 2 ||
      typeof ragService?.getDocument !== "function") throw unavailable();

  throwIfRequestCancelled();
  let documents;
  try {
    // A different agent instance can have an older registry. Refresh the
    // named rows before the scoped lookup and never use stale data on error.
    if (ragService.isDocumentRegistryShared?.()) {
      if (ragService.loadDocumentsFromStore) await ragService.loadDocumentsFromStore(docIds);
      else await ragService.refreshDocumentRegistry(accessScope);
    }
    documents = docIds.map(id => ragService.getDocument(id, accessScope));
  } catch {
    throwIfRequestCancelled();
    throw Object.assign(new Error("Unable to verify the selected contracts."), {
      code: "CONTRACT_SOURCE_UNAVAILABLE", status: 503,
    });
  }
  throwIfRequestCancelled();
  if (documents.some((doc, i) => !doc || doc.docId !== docIds[i]) ||
      buildContractAuthorization(documents) !== expected) throw unavailable();
};

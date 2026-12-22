// Secondary index for the registry's exact, owner-only and workspace-only
// buckets. The caller still applies documentMatchesAccessScope to candidates.
const scopeKey = (owner, workspace) => JSON.stringify([owner, workspace]);
const documentKey = (doc) => scopeKey(
  String(doc.ownerUserId ?? "").trim(), String(doc.workspaceId ?? "").trim()
);

export class DocumentIndex {
  #entries = new Map();
  #buckets = new Map();
  #revision = 0;
  #onDelete;

  constructor(onDelete) {
    this.#onDelete = onDelete;
  }

  get revision() {
    return this.#revision;
  }

  changedSince(id, revision) {
    return this.#entries.get(id)?.revision > revision;
  }

  get(id) {
    return this.#entries.get(id)?.document;
  }

  has(id) {
    return this.#entries.has(id);
  }

  #removeFromBucket(key, id) {
    const ids = this.#buckets.get(key);
    ids.delete(id);
    if (!ids.size) this.#buckets.delete(key);
  }

  set(id, document) {
    const previous = this.#entries.get(id);
    const key = documentKey(document);
    if (key !== previous?.key) {
      if (previous) this.#removeFromBucket(previous.key, id);
      if (!this.#buckets.has(key)) this.#buckets.set(key, new Set());
      this.#buckets.get(key).add(id);
    }
    const revision = ++this.#revision;
    this.#entries.set(id, { document, key, revision, order: previous?.order ?? revision });
  }

  delete(id) {
    const previous = this.#entries.get(id);
    if (!previous) return;
    this.#removeFromBucket(previous.key, id);
    this.#entries.delete(id);
    // No tombstones. Only reads in flight need to remember this deletion.
    this.#onDelete(id);
  }

  *values() {
    for (const entry of this.#entries.values()) yield entry.document;
  }

  candidates({ userId, workspaceId }) {
    if (!userId && !workspaceId) return [...this.values()];
    const keys = [scopeKey(userId, workspaceId)];
    if (userId && workspaceId) keys.push(scopeKey(userId, ""), scopeKey("", workspaceId));

    const entries = [];
    for (const key of keys) {
      for (const id of this.#buckets.get(key) ?? []) entries.push(this.#entries.get(id));
    }
    // Match Map insertion order for equal upload times and change notifications.
    return entries.sort((a, b) => a.order - b.order).map(({ document }) => document);
  }
}

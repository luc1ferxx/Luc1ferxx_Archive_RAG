const createStableId = (prefix) =>
  (typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : null) ??
  `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

export const createSessionId = () => createStableId("session");

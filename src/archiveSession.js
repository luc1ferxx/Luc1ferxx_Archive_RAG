const createStableId = (prefix) =>
  (typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : null) ??
  `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

export const createSessionId = () => createStableId("session");

// The chat of this tab outlives a reload in sessionStorage, which no other tab
// reads. The owner is the workspace and the signed-in user: nobody else who
// signs in here is shown it. Storage may be blocked; the chat then ends with
// the page, as it always did.
const CHAT_KEY_PREFIX = "archive-rag.chat:";

const withStorage = (work) => {
  try {
    return work(globalThis.sessionStorage);
  } catch {
    return undefined;
  }
};

/** `{ conversation, sessionId }` as the page last showed it, or null. */
export const readStoredChat = (owner) =>
  withStorage((storage) => {
    const chat = JSON.parse(storage.getItem(`${CHAT_KEY_PREFIX}${owner}`));

    return chat?.sessionId && chat.conversation?.every?.((turn) => turn?.answer) ? chat : null;
  }) ?? null;

/** A chat too large for the storage (about 5 MB) loses its oldest turns. */
export const writeStoredChat = (owner, { conversation, sessionId }) => {
  const key = `${CHAT_KEY_PREFIX}${owner}`;
  let turns = conversation;

  while (
    turns.length > 0 &&
    !withStorage((storage) => {
      storage.setItem(key, JSON.stringify({ conversation: turns, sessionId }));
      return true;
    })
  ) {
    turns = turns.slice(Math.ceil(turns.length / 2));
  }

  if (turns.length === 0) {
    withStorage((storage) => storage.removeItem(key));
  }
};

/** Signing out leaves no chat behind in this tab. */
export const clearStoredChats = () =>
  withStorage((storage) =>
    Object.keys(storage)
      .filter((key) => key.startsWith(CHAT_KEY_PREFIX))
      .forEach((key) => storage.removeItem(key))
  );

import { act, renderHook } from "@testing-library/react";
import { requestSessionClear } from "../archiveApi";
import { readStoredSessionId } from "../archiveSession";
import { useChatSession } from "./useChatSession";

vi.mock("../archiveApi", () => ({ requestSessionClear: vi.fn() }));

test("session changes immediately and a delayed clear cannot overwrite a newer session", async () => {
  const cleanup = Promise.withResolvers();
  requestSessionClear.mockReturnValueOnce(cleanup.promise);
  const { result } = renderHook(() => useChatSession());
  const firstId = result.current.sessionId;
  const stream = new AbortController();
  result.current.chatRequestRef.current = stream;
  const oldLoading = result.current.setIsLoading;
  act(() => oldLoading(true));
  let pending;
  act(() => {
    pending = result.current.rotateSession();
    expect(stream.signal.aborted).toBe(true);
  });
  expect(result.current.isLoading).toBe(false);
  expect(requestSessionClear).toHaveBeenCalledWith(firstId);
  expect(result.current.sessionId).not.toBe(firstId);
  const secondId = result.current.sessionId;
  await act(() => result.current.rotateSession());
  const latestId = result.current.sessionId;
  expect(latestId).not.toBe(secondId);
  act(() => result.current.setIsLoading(true));
  await act(async () => {
    cleanup.resolve();
    await pending;
    oldLoading(false);
  });
  expect(result.current.isLoading).toBe(true);
  expect(result.current.sessionId).toBe(latestId);
  expect(readStoredSessionId()).toBe(latestId);
});

test("the request ends with the app: a question box leaves it running when it unmounts", () => {
  const { result, unmount } = renderHook(() => useChatSession());
  const stream = new AbortController();
  result.current.chatRequestRef.current = stream;

  // A workspace switch unmounts the app.
  unmount();
  expect(stream.signal.aborted).toBe(true);
});

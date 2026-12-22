import { act, renderHook } from "@testing-library/react";
import { message } from "antd";
import { fetchDocuments } from "../archiveApi";
import { useWorkspaceDocuments } from "./useWorkspaceDocuments";

vi.mock("antd", () => ({ message: { success: vi.fn(), error: vi.fn() } }));
vi.mock("../archiveApi", () => ({
  fetchDocuments: vi.fn(),
  requestDocumentClear: vi.fn(),
  requestDocumentDelete: vi.fn(),
}));

const original = { docId: "original" };
const uploaded = { docId: "uploaded" };

describe("useWorkspaceDocuments", () => {
  beforeEach(() => {
    fetchDocuments.mockReset();
    message.error.mockClear();
  });

  it("keeps the newest refresh when the initial fetch and another refresh finish late", async () => {
    const initial = Promise.withResolvers();
    const slow = Promise.withResolvers();
    fetchDocuments.mockReturnValueOnce(initial.promise).mockReturnValueOnce(slow.promise)
      .mockResolvedValueOnce([uploaded]);
    const { result } = renderHook(() => useWorkspaceDocuments());
    const pending = result.current.refreshDocuments();
    await act(() => result.current.refreshDocuments());
    await act(async () => {
      slow.resolve([original]);
      initial.reject(new Error("Obsolete request"));
      await pending;
    });
    expect(result.current.docIds).toEqual(["uploaded"]);
    expect(message.error).not.toHaveBeenCalled();
  });

  it("reconciles an upload during initial load without losing older documents", async () => {
    const initial = Promise.withResolvers();
    fetchDocuments.mockReturnValueOnce(initial.promise).mockResolvedValueOnce([original, uploaded]);
    const { result } = renderHook(() => useWorkspaceDocuments());
    await act(async () => result.current.handleUploadSuccess(uploaded));
    await act(async () => initial.resolve([original]));
    expect(result.current.docIds).toEqual(["original", "uploaded"]);
  });

  it.each(["remove", "clear"])("keeps a stale refresh from undoing %s", async (operation) => {
    const slow = Promise.withResolvers();
    fetchDocuments.mockResolvedValueOnce([original]).mockReturnValueOnce(slow.promise)
      .mockResolvedValueOnce([]);
    const { result } = renderHook(() => useWorkspaceDocuments());
    await act(async () => {});
    const pending = result.current.refreshDocuments();
    await act(() => operation === "clear"
      ? result.current.clearDocuments()
      : result.current.removeDocument("original"));
    await act(async () => {
      slow.resolve([original]);
      await pending;
    });
    expect(result.current.docIds).toEqual([]);
  });
});

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { message } from "antd";
import {
  fetchDocuments,
  requestDocumentClear,
  requestDocumentDelete,
} from "../archiveApi";
import { createTranslator } from "../archiveI18n";
import { getTotalPages } from "../archiveWorkspace";

// English unless the app hands in its translator.
const defaultT = createTranslator("en");

const getBackendMessage = (error, fallbackMessage) =>
  error.response?.data?.error ?? fallbackMessage;

export const useWorkspaceDocuments = ({ t = defaultT } = {}) => {
  const [activeDocuments, setActiveDocuments] = useState([]);
  const pendingRead = useRef(null);
  const tRef = useRef(t);
  tRef.current = t;

  const refreshDocuments = useCallback(async () => {
    const request = {};
    pendingRead.current = request;
    try {
      const documents = await fetchDocuments();
      if (pendingRead.current !== request) return;
      setActiveDocuments(documents);
      return documents;
    } catch (error) {
      if (pendingRead.current !== request) return;
      if (error.code === "ERR_NETWORK") {
        console.warn("Persisted documents are unavailable:", error.message);
      } else {
        message.error(getBackendMessage(error, tRef.current("app.loadDocumentsFailed")));
      }
    } finally {
      if (pendingRead.current === request) pendingRead.current = null;
    }
  }, []);

  useEffect(() => {
    void refreshDocuments();
    return () => {
      pendingRead.current = null;
    };
  }, [refreshDocuments]);

  // A read started before this write can undo it. Replace that read so an
  // interrupted initial load still returns the rest of the workspace.
  const reconcilePendingRead = useCallback(() => {
    if (pendingRead.current) void refreshDocuments();
  }, [refreshDocuments]);

  const handleUploadSuccess = useCallback((document) => {
    setActiveDocuments((prev) => {
      if (
        prev.some(
          (existingDocument) => existingDocument.docId === document.docId
        )
      ) {
        return prev;
      }

      return [...prev, document];
    });
    reconcilePendingRead();
  }, [reconcilePendingRead]);

  const removeDocument = useCallback(async (docId, { afterSuccess } = {}) => {
    try {
      await requestDocumentDelete(docId);
      setActiveDocuments((prev) =>
        prev.filter((document) => document.docId !== docId)
      );
      reconcilePendingRead();
      await afterSuccess?.();
      message.success(t("app.documentRemoved"));
    } catch (error) {
      message.error(getBackendMessage(error, t("app.removeDocumentFailed")));
    }
  }, [reconcilePendingRead, t]);

  const clearDocuments = useCallback(async ({ afterSuccess } = {}) => {
    try {
      await requestDocumentClear();
      setActiveDocuments([]);
      reconcilePendingRead();
      await afterSuccess?.();
      message.success(t("app.documentsCleared"));
    } catch (error) {
      message.error(getBackendMessage(error, t("app.clearDocumentsFailed")));
    }
  }, [reconcilePendingRead, t]);

  const docIds = useMemo(
    () => activeDocuments.map((document) => document.docId),
    [activeDocuments]
  );
  const totalPages = useMemo(
    () => getTotalPages(activeDocuments),
    [activeDocuments]
  );

  return {
    activeDocuments,
    clearDocuments,
    docIds,
    handleUploadSuccess,
    refreshDocuments,
    removeDocument,
    totalPages,
  };
};

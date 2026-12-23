import React, { useEffect, useMemo, useState } from "react";
import { Button, Input } from "antd";
import {
  BookOutlined,
  DownloadOutlined,
  ExpandOutlined,
  SearchOutlined,
} from "@ant-design/icons";
import { createTranslator } from "../archiveI18n";
import { formatDocumentLocation } from "../documentLocation";
import {
  useAuthenticatedDocumentDownload,
  useAuthenticatedDocumentPreview,
} from "../hooks/useAuthenticatedDocumentPreview";
import { buildSourceEvidenceObject } from "./evidenceSpine";

// English unless the app hands in its translator, so the preview reads as it
// always did wherever no locale is wired.
const defaultT = createTranslator("en");

const formatTabLabel = (singular, plural, count) =>
  count > 1 ? `${plural} ${count}` : singular;

// The cited text itself, never the preview's fallback description: the
// evidence panel of a file without an inline preview shows only what the
// answer cited.
const getCitedText = (source = {}) =>
  String(source.excerpt ?? source.text ?? source.pageContent ?? "").trim();

const getPreviewTabs = (evidence, t) => [
  {
    id: "preview",
    label: t(evidence.hasInlinePreview ? "preview.pageTab" : "preview.fileTab"),
  },
  {
    id: "chunks",
    label: formatTabLabel(t("preview.chunk"), t("preview.chunks"), evidence.chunks.length),
  },
  { id: "metadata", label: t("preview.metadataTab") },
  {
    id: "citations",
    label: formatTabLabel(
      t("preview.citation"),
      t("common.citations"),
      evidence.citations.length
    ),
  },
];

const getObjectTags = (evidence, t) =>
  [
    Number.isFinite(evidence.rank) ? t("preview.tagRank", { rank: evidence.rank }) : null,
    Number.isFinite(evidence.chunkIndex)
      ? t("preview.tagChunk", { number: evidence.chunkIndex })
      : null,
    evidence.score ? t("preview.tagScore", { score: evidence.score }) : null,
  ].filter(Boolean);

const getChunkLabel = (chunk, index, t) => {
  if (typeof chunk === "string") {
    return t("common.chunkNumber", { number: index + 1 });
  }

  return (
    chunk.label ??
    t("common.chunkNumber", {
      number: Number.isFinite(chunk.chunkIndex) ? chunk.chunkIndex : index + 1,
    })
  );
};

const getChunkExcerpt = (chunk) =>
  typeof chunk === "string"
    ? chunk
    : chunk.excerpt ?? chunk.text ?? chunk.pageContent ?? "";

const getCitationTitle = (citation, index, fallbackFileName, t) =>
  citation.fileName ??
  citation.title ??
  fallbackFileName ??
  t("preview.citationNumber", { number: index + 1 });

const getCitationMeta = (citation, t) =>
  [
    formatDocumentLocation(citation, t) || null,
    Number.isFinite(citation.rank) ? t("common.rankNumber", { rank: citation.rank }) : null,
    Number.isFinite(citation.chunkIndex)
      ? t("common.chunkNumber", { number: citation.chunkIndex })
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

const PdfPreview = ({ source, t = defaultT }) => {
  const [activeTab, setActiveTab] = useState("preview");
  const [displayPage, setDisplayPage] = useState(source?.pageNumber ?? 1);
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");

  const evidence = useMemo(
    () => (source ? buildSourceEvidenceObject(source, { t }) : null),
    [source, t]
  );
  const previewTabs = useMemo(
    () => (evidence ? getPreviewTabs(evidence, t) : []),
    [evidence, t]
  );
  // Only a PDF (or a source of unknown type, as before the Office formats)
  // is fetched for the inline viewer. A Word, PowerPoint or Excel file is
  // fetched only when the user asks to download it.
  const hasInlinePreview = evidence?.hasInlinePreview ?? true;
  const hasProtectedFile = Boolean(evidence?.filePath);
  const hasProtectedPdf = hasInlinePreview && hasProtectedFile;
  const hasDocumentId = Boolean(String(source?.docId ?? "").trim());
  const canLoadProtectedPdf = Boolean(hasProtectedPdf && hasDocumentId);
  const canDownloadFile = Boolean(
    !hasInlinePreview && hasProtectedFile && hasDocumentId
  );
  // The path of a replaced document's citation ends in ?version=N.
  const version = source?.filePath?.match(/\?version=(\d+)$/)?.[1];
  const authenticatedPreview = useAuthenticatedDocumentPreview({
    docId: source?.docId,
    enabled: canLoadProtectedPdf,
    version,
  });
  const documentDownload = useAuthenticatedDocumentDownload({
    docId: canDownloadFile ? source?.docId : "",
    fileName: source?.fileName,
    version,
  });

  useEffect(() => {
    setActiveTab("preview");
    setDisplayPage(source?.pageNumber ?? 1);
    setIsSearchOpen(false);
    setIsExpanded(false);
    setSearchQuery("");
  }, [source?.docId, source?.chunkIndex, source?.pageNumber]);

  if (!source || !evidence) {
    return (
      <div className="archive-preview-empty">
        <div className="archive-preview-empty-mark">{t("preview.emptyTitle")}</div>
        <div>{t("preview.emptyHint")}</div>
      </div>
    );
  }

  const pageNumber = displayPage;
  const pageLabel = formatDocumentLocation({ pageNumber }, t);
  const previewUrl = authenticatedPreview.objectUrl
    ? `${authenticatedPreview.objectUrl}#page=${pageNumber}&view=FitH`
    : null;
  const isDownloading = documentDownload.status === "downloading";

  const updatePage = (delta) => {
    setDisplayPage((currentPage) => Math.max(1, currentPage + delta));
  };

  const renderEvidenceObject = () => {
    const tags = getObjectTags(evidence, t);

    return (
      <div className="archive-preview-evidence-object">
        <div className="archive-pdf-badge">{evidence.fileType}</div>
        <div className="archive-preview-object-main">
          <span>{t("preview.evidenceObject")}</span>
          <strong>{evidence.fileName}</strong>
          <p>{evidence.previewDescription}</p>
          {tags.length > 0 ? (
            <div className="archive-preview-tags">
              {tags.map((tag) => (
                <span key={tag}>{tag}</span>
              ))}
            </div>
          ) : null}
        </div>
        <div className="archive-preview-object-facts">
          {evidence.metadataRows.slice(1, 5).map((row) => (
            <div key={row.label}>
              <span>{row.label}</span>
              <strong>{row.value}</strong>
            </div>
          ))}
        </div>
      </div>
    );
  };

  // A Word, PowerPoint or Excel file: the browser has no viewer for it, so
  // the panel names the file and where the citation points, offers the
  // authenticated download, and shows the cited text when there is one.
  const renderDownloadPanel = () => {
    const citedText = getCitedText(source);

    return (
      <div className="archive-preview-summary-page archive-preview-download-page">
        <div className="archive-preview-summary-mark">{evidence.fileType}</div>
        <strong>{evidence.fileName}</strong>
        {evidence.locationText ? (
          <span className="archive-preview-location">{evidence.locationText}</span>
        ) : null}
        <p>{t("preview.noInlinePreview")}</p>
        {canDownloadFile ? (
          <Button
            className="archive-secondary-button archive-preview-download-button"
            icon={<DownloadOutlined aria-hidden="true" />}
            loading={isDownloading}
            onClick={() => void documentDownload.download()}
          >
            {isDownloading ? t("preview.downloading") : t("preview.download")}
          </Button>
        ) : null}
        {hasProtectedFile && !hasDocumentId ? (
          <p className="archive-preview-download-error" role="alert">
            {t("preview.downloadMissingDocument")}
          </p>
        ) : null}
        {canDownloadFile && documentDownload.status === "error" ? (
          <p className="archive-preview-download-error" role="alert">
            {documentDownload.errorMessage || t("preview.downloadFailed")}
          </p>
        ) : null}
        {citedText ? (
          <figure className="archive-preview-cited-evidence">
            <figcaption>{t("preview.citedEvidence")}</figcaption>
            <blockquote>{citedText}</blockquote>
          </figure>
        ) : null}
      </div>
    );
  };

  const renderPagePanel = () => {
    if (!hasInlinePreview) {
      return renderDownloadPanel();
    }

    if (hasProtectedPdf && !hasDocumentId) {
      return (
        <div className="archive-preview-summary-page" role="alert">
          <div className="archive-preview-summary-mark">{evidence.fileType}</div>
          <strong>{t("preview.unavailable")}</strong>
          <p>{t("preview.missingDocument")}</p>
        </div>
      );
    }

    if (
      canLoadProtectedPdf &&
      (authenticatedPreview.status === "idle" ||
        authenticatedPreview.status === "loading")
    ) {
      return (
        <div className="archive-preview-summary-page" aria-live="polite">
          <div className="archive-preview-summary-mark">{evidence.fileType}</div>
          <strong>{t("preview.loading")}</strong>
          <p>{t("preview.loadingHint")}</p>
        </div>
      );
    }

    if (canLoadProtectedPdf && ["error", "replaced"].includes(authenticatedPreview.status)) {
      return (
        <div className="archive-preview-summary-page" role="alert">
          <div className="archive-preview-summary-mark">{evidence.fileType}</div>
          <strong>{t("preview.unavailable")}</strong>
          <p>{t(authenticatedPreview.status === "replaced" ? "preview.replaced" : "preview.loadFailed")}</p>
        </div>
      );
    }

    if (previewUrl) {
      return (
        <iframe
          className="archive-preview-frame"
          src={previewUrl}
          title={t("preview.frameTitle", { fileName: evidence.fileName })}
          referrerPolicy="no-referrer"
        />
      );
    }

    return (
      <div className="archive-preview-summary-page">
        <div className="archive-preview-summary-mark">{evidence.fileType}</div>
        <strong>{evidence.fileName}</strong>
        <span>{pageLabel}</span>
        <p>{evidence.excerpt || evidence.previewDescription}</p>
      </div>
    );
  };

  const renderMetadataPanel = () => (
    <div className="archive-preview-info-card">
      {evidence.metadataRows.map((row) => (
        <div key={row.label}>
          <span>{row.label}</span>
          <strong>{row.value}</strong>
        </div>
      ))}
      <p>{evidence.previewDescription}</p>
    </div>
  );

  const renderChunkPanel = () => (
    <div className="archive-preview-tab-panel">
      {evidence.chunks.map((chunk, index) => (
        <div key={chunk.id ?? `chunk-${index}`} className="archive-preview-chunk">
          <span>{getChunkLabel(chunk, index, t)}</span>
          <p>{getChunkExcerpt(chunk)}</p>
        </div>
      ))}
    </div>
  );

  const renderCitationPanel = () => (
    <div className="archive-preview-tab-panel">
      {evidence.citations.map((citation, index) => (
        <div
          key={`${citation.docId ?? evidence.fileName}-${citation.chunkIndex ?? index}`}
          className="archive-preview-citation"
        >
          <span>
            {index === 0
              ? t("preview.selectedCitation")
              : t("preview.citationNumber", { number: index + 1 })}
          </span>
          <strong>{getCitationTitle(citation, index, evidence.fileName, t)}</strong>
          {getCitationMeta(citation, t) ? <p>{getCitationMeta(citation, t)}</p> : null}
          {citation.excerpt || citation.text ? (
            <p>{citation.excerpt ?? citation.text}</p>
          ) : null}
        </div>
      ))}
    </div>
  );

  const renderActiveTab = () => {
    if (activeTab === "metadata") {
      return renderMetadataPanel();
    }

    if (activeTab === "chunks") {
      return renderChunkPanel();
    }

    if (activeTab === "citations") {
      return renderCitationPanel();
    }

    return (
      <>
        {isSearchOpen ? (
          <div className="archive-preview-search-panel">
            <Input
              autoFocus
              placeholder={t("preview.searchPlaceholder")}
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
            />
            <span>
              {searchQuery
                ? t("preview.searchMatch", { query: searchQuery })
                : t("preview.searchHint")}
            </span>
          </div>
        ) : null}
        {renderPagePanel()}
      </>
    );
  };

  return (
    <div className={`archive-preview-wrap ${isExpanded ? "is-expanded" : ""}`}>
      <div className="archive-preview-document-head">
        <div>
          <div className="archive-preview-file">{evidence.fileName}</div>
          <div className="archive-preview-page">
            {[t("preview.source"), hasInlinePreview ? pageLabel : evidence.locationText]
              .filter(Boolean)
              .join(" · ")}
          </div>
        </div>
        <span className="archive-status-dot" />
      </div>

      {renderEvidenceObject()}

      <div className="archive-preview-tabs" aria-label={t("preview.tabs")}>
        {previewTabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            className={activeTab === tab.id ? "is-active" : ""}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <div className="archive-preview-toolbar" aria-label={t("preview.controls")}>
        <Button
          aria-label={t("preview.showChunks")}
          className="archive-icon-button"
          icon={<BookOutlined />}
          onClick={() => setActiveTab("chunks")}
        />
        <Button
          aria-label={t("preview.searchInSource")}
          className={`archive-icon-button ${isSearchOpen ? "is-active" : ""}`}
          icon={<SearchOutlined />}
          onClick={() => {
            setActiveTab("preview");
            setIsSearchOpen((isOpen) => !isOpen);
          }}
        />
        {hasInlinePreview ? (
          <span className="archive-page-stepper">
            <button
              type="button"
              aria-label={t("preview.previousPage")}
              onClick={() => updatePage(-1)}
            >
              ‹
            </button>
            {pageLabel}
            <button
              type="button"
              aria-label={t("preview.nextPage")}
              onClick={() => updatePage(1)}
            >
              ›
            </button>
          </span>
        ) : null}
        {previewUrl ? (
          <Button
            className="archive-secondary-button archive-preview-open-button"
            href={previewUrl}
            target="_blank"
            rel="noopener noreferrer"
            icon={<DownloadOutlined aria-hidden="true" />}
          >
            {t("preview.open")}
          </Button>
        ) : null}
        <Button
          aria-label={t(isExpanded ? "preview.collapse" : "preview.expand")}
          className={`archive-icon-button ${isExpanded ? "is-active" : ""}`}
          icon={<ExpandOutlined />}
          onClick={() => setIsExpanded((expanded) => !expanded)}
        />
      </div>

      <div className="archive-preview-active-panel">{renderActiveTab()}</div>
    </div>
  );
};

export default React.memo(PdfPreview);

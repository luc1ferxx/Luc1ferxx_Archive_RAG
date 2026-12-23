import { useEffect, useState } from "react";
import { fetchAgentRun, fetchAgentRuns } from "../archiveApi";
import { formatStatusLabel } from "./workbenchFormatters";
import AgentExecutionReplay from "./AgentExecutionReplay";

const formatTime = (value, locale) => {
  const timestamp = Date.parse(value);

  return Number.isNaN(timestamp) ? "" : new Date(timestamp).toLocaleString(locale === "zh" ? "zh-CN" : "en-US");
};

// The list holds a summary of each run. Only the selected run is loaded whole,
// and it stays in memory only while it is visible.
const SelectedRun = ({ runId, t }) => {
  const [run, setRun] = useState(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    fetchAgentRun(runId, signal).then(
      (snapshot) => {
        if (signal.aborted) return;
        if (snapshot?.runId === runId) setRun(snapshot);
        else setFailed(true);
      },
      () => {
        if (!signal.aborted) setFailed(true);
      }
    );
    return () => controller.abort();
  }, [runId]);

  if (failed) return <span role="alert">{t("replay.loadFailed")}</span>;
  if (!run) return <span role="status">{t("replay.loading")}</span>;
  return <AgentExecutionReplay run={run} t={t} />;
};

const HistoryReader = ({ locale, t }) => {
  const [runs, setRuns] = useState(null);
  const [selectedId, setSelectedId] = useState("");
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    fetchAgentRuns(signal).then(
      (data) => {
        if (signal.aborted) return;
        if (!Array.isArray(data?.runs)) setFailed(true);
        else setRuns(data.runs.filter((run) => run?.runId));
      },
      () => {
        if (!signal.aborted) setFailed(true);
      }
    );
    return () => controller.abort();
  }, [revision]);

  const selected = runs?.find((run) => run.runId === selectedId) ?? runs?.[0];

  return (
    <div className="archive-history-reader">
      <div className="archive-replay-toolbar">
        {failed ? (
          <span role="alert">{t("replay.loadFailed")}</span>
        ) : selected ? (
          <select
            aria-label={t("replay.choose")}
            onChange={(event) => setSelectedId(event.target.value)}
            value={selected.runId}
          >
            {runs.map((run) => (
              <option key={run.runId} value={run.runId}>
                {[
                  formatStatusLabel(run.status, t),
                  formatTime(run.updatedAt, locale),
                  run.runId.slice(-8),
                  run.goal,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </option>
            ))}
          </select>
        ) : (
          <span role="status">{t(runs ? "replay.empty" : "replay.loading")}</span>
        )}
        {failed || runs ? (
          <button
            type="button"
            onClick={() => {
              setFailed(false);
              setRuns(null);
              setRevision((value) => value + 1);
            }}
          >
            {t(failed ? "common.retry" : "replay.refresh")}
          </button>
        ) : null}
      </div>
      {selected && <SelectedRun key={selected.runId} runId={selected.runId} t={t} />}
    </div>
  );
};

export default function AgentRunHistory({ locale, t }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="archive-replay" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{t("replay.history")}</summary>
      {open && <HistoryReader locale={locale} t={t} />}
    </details>
  );
}

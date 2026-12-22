import { useState } from "react";
import { formatDocumentLocation } from "../documentLocation";
import { getReplayModel, list } from "./agentReplayModel";
import { formatStatusLabel, translateCode } from "./workbenchFormatters";

const isCount = (value) => Number.isFinite(value) && value >= 0;
const quantity = (value, unit, t) =>
  ["days", "months"].includes(unit) ? t(`replay.${unit}`, { count: value }) : value;

const Usage = ({ budget, t }) => {
  const { limits, used } = budget ?? {};
  const metrics = [
    ["duration", used?.durationMs, limits?.maxDurationMs, " ms"],
    ["tokens", used?.tokens, limits?.maxTokens, ""],
  ];
  return (
    <dl className="archive-replay-usage" aria-label={t("replay.usage")}>
      {metrics.map(([key, value, limit, suffix]) => (
        <div key={key}>
          <dt>{t(`replay.${key}`)}</dt>
          <dd>
            {isCount(value) ? `${value}${suffix}` : t("replay.unrecorded")}
            {isCount(limit) && limit > 0 ? ` / ${limit}${suffix}` : null}
          </dd>
          {isCount(limit) && limit > 0 && isCount(value) ? (
            <meter aria-label={t(`replay.${key}`)} max={limit} value={Math.min(value, limit)} />
          ) : null}
        </div>
      ))}
    </dl>
  );
};

// A column of equal-height buttons leaves a narrow gutter for the arrows.
// Adjacent and spanning dependencies take separate lanes. The selected node
// also names every dependency in text, including references absent in a snapshot.
const Dependencies = ({ edges, count, index }) => (
  <svg aria-hidden="true" viewBox={`0 0 42 ${count * 60}`} preserveAspectRatio="none">
    {edges.map(({ from, to }) => {
      const start = from * 60 + 37;
      const end = to * 60 + 23;
      const x = Math.max(2, 30 - Math.abs(from - to) * 7);
      const dy = (end > start ? 1 : -1) * 7;
      return (
        <path
          key={`${from}-${to}`}
          className={to === index || from === index ? "is-active" : ""}
          d={`M42 ${start} H${x + 7} q-7 0 -7 ${dy} V${end - dy} q0 ${dy} 7 ${dy} H40 m-5 -5 5 5 -5 5`}
        />
      );
    })}
  </svg>
);

const NodeBrowser = ({ model, t }) => {
  const { nodes, indexById, edges } = model;
  const [selected, setSelected] = useState(null);
  const index = indexById.get(selected) ?? 0;
  const node = nodes[index];
  if (!node) return null;
  const dependencies = list(node.dependsOn).map((id) => nodes[indexById.get(id)]?.label ?? id);
  return (
    <section aria-label={t(edges.length ? "replay.graph" : "replay.steps")}>
      <div className="archive-replay-toolbar">
        <strong>{t(edges.length ? "replay.graph" : "replay.steps")}</strong>
        <button
          type="button"
          disabled={!index}
          aria-label={t("replay.previous")}
          onClick={() => setSelected(nodes[index - 1].id)}
        >
          ←
        </button>
        <span>
          {index + 1} / {nodes.length}
        </span>
        <button
          type="button"
          disabled={index + 1 === nodes.length}
          aria-label={t("replay.next")}
          onClick={() => setSelected(nodes[index + 1].id)}
        >
          →
        </button>
      </div>
      <div className="archive-replay-graph">
        {edges.length > 0 && <Dependencies edges={edges} count={nodes.length} index={index} />}
        <div className="archive-replay-nodes">
          {nodes.map((item, i) => (
            <button
              type="button"
              key={item.id}
              aria-pressed={index === i}
              onClick={() => setSelected(item.id)}
            >
              <span>{i + 1}</span>
              <strong title={item.label}>{item.label}</strong>
              <span data-state={item.status}>{formatStatusLabel(item.status ?? "unknown", t)}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="archive-replay-detail" aria-live="polite" aria-atomic="true">
        <strong>
          {node.label} · {formatStatusLabel(node.status ?? "unknown", t)}
        </strong>
        {dependencies.length > 0 && (
          <span>{t("replay.requires", { names: dependencies.join(", ") })}</span>
        )}
        {node.summary && <span className="archive-replay-summary">{node.summary}</span>}
        {isCount(node.citationCount) && (
          <span>
            {t("common.citations")} · {node.citationCount}
          </span>
        )}
        {list(node.successCriteria).map((criterion) => (
          <span key={criterion}>
            {t("replay.criterion")} · {criterion}
          </span>
        ))}
      </div>
    </section>
  );
};

const EvidenceMatrix = ({ matrix, onSelectSource, sources, t }) => {
  if (!matrix?.rows.length) return null;
  const columns = [...matrix.fields];
  return (
    <section>
      <div
        className="archive-replay-scroll"
        tabIndex={0}
        role="region"
        aria-label={t("replay.matrix")}
      >
        <table>
          <caption>{t("replay.matrix")}</caption>
          <thead>
            <tr>
              <th scope="col">{t("replay.document")}</th>
              {columns.map(([id, label]) => (
                <th key={id} scope="col">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {matrix.rows.map(({ docId, name, cells }) => (
              <tr key={docId}>
                <th scope="row">{name}</th>
                {columns.map(([id, field]) => {
                  const cell = cells.get(id);
                  const verified = cell?.status === "verified";
                  const recorded = verified && isCount(cell.pageNumber) && cell.pageNumber > 0;
                  const source =
                    recorded &&
                    list(sources).find(
                      (item) =>
                        item.docId === docId &&
                        item.pageNumber === cell.pageNumber &&
                        (cell.sourceRank == null || cell.sourceRank === item.rank)
                    );
                  const page = recorded && formatDocumentLocation(source || cell, t);
                  return (
                    <td key={id} data-state={cell?.status}>
                      {verified && Number.isFinite(cell.value) && (
                        <strong>{quantity(cell.value, cell.unit, t)}</strong>
                      )}
                      <span>
                        {cell ? formatStatusLabel(cell.status, t) : t("replay.unrecorded")}
                      </span>
                      {source && onSelectSource ? (
                        <button
                          type="button"
                          aria-label={`${name} · ${field} · ${page}`}
                          onClick={() => onSelectSource(source)}
                        >
                          {page}
                        </button>
                      ) : (
                        page
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {matrix.termMatches && <small>{t("replay.termsOnly")}</small>}
    </section>
  );
};

// This observation describes a planning boundary, before any replacement
// work ran. A valid patch says nothing about the evidence eventually found.
const PlanDecision = ({ change, t }) => {
  const { observation, decision, reasonCode, trigger } = change;
  const { missingDocIds, pendingNodeIds, remainingCustomSkillCalls } = observation;
  const counts = [
    ["missingDocuments", Array.isArray(missingDocIds) && missingDocIds.length],
    ["pendingNodes", Array.isArray(pendingNodeIds) && pendingNodeIds.length],
    ["callsLeft", remainingCustomSkillCalls],
  ]
    .filter(([, count]) => Number.isInteger(count) && count >= 0)
    .map(([key, count]) => t(`replay.${key}`, { count }));
  const outcome =
    decision === "applied"
      ? t("replay.patchApplied")
      : decision === "abstain"
        ? t("replay.patchDeclined")
        : t("replay.unrecorded");
  const reason = translateCode("status", reasonCode, t);
  const before = list(change.beforeNodeIds).length;
  const after = list(change.nodeIds).length;
  return (
    <div className="archive-replay-detail">
      <strong>
        {[t("replay.beforeDownstream"), translateCode("status", trigger, t)]
          .filter(Boolean)
          .join(" · ")}
      </strong>
      {counts.length > 0 && <span>{counts.join(" · ")}</span>}
      <strong>{[outcome, reason].filter(Boolean).join(" · ")}</strong>
      {decision === "applied" && (
        <small>
          {before && after ? t("replay.nodeChange", { before, after }) + " · " : ""}
          {t("replay.verifySeparately")}
        </small>
      )}
    </div>
  );
};

const Replans = ({ model, t }) => {
  const { replans, matrix } = model;
  if (!replans.length) return null;
  return (
    <section>
      <strong>{t("replay.replans")}</strong>
      {replans.map((change, index) => {
        if (change.observation) return <PlanDecision key={index} change={change} t={t} />;
        const documents = list(change.docIds).map(
          (id) => matrix?.rows.find((row) => row.docId === id)?.name ?? id
        );
        const field = matrix?.fields.get(change.field) ?? change.field;
        const reasons = [change.trigger, change.goalId ? change.reason : change.reasonCode].filter(
          Boolean
        );
        return (
          <div className="archive-replay-detail" key={index}>
            <strong>
              {[...documents, field, ...reasons.map((code) => formatStatusLabel(code, t))]
                .filter(Boolean)
                .join(" · ")}
            </strong>
            {change.strategy && <span>{formatStatusLabel(change.strategy, t)}</span>}
            {isCount(change.before) && isCount(change.after) && (
              <span>
                {t("replay.gaps")} · {t("replay.before")} {change.before} → {t("replay.after")}{" "}
                {change.after}
              </span>
            )}
            {list(change.beforeNodeIds).length > 0 && (
              <span>
                {t("replay.before")} · {change.beforeNodeIds.join(", ")}
              </span>
            )}
            {list(change.nodeIds).length > 0 && (
              <span>
                {t("replay.after")} · {change.nodeIds.join(", ")}
              </span>
            )}
            <span data-state={change.status}>
              {formatStatusLabel(change.status ?? change.decision, t)}
            </span>
          </div>
        );
      })}
    </section>
  );
};

const ApprovalHistory = ({ model, t }) => {
  const { condition, gates, recovery, status } = model;
  if (!condition && !gates.length && !recovery) return null;
  return (
    <section>
      <strong>{t("replay.approval")}</strong>
      {condition && (
        <div>
          {translateCode("field", condition.field, t) ?? condition.field} · {t("replay.delta")}{" "}
          {isCount(condition.actual)
            ? quantity(condition.actual, "days", t)
            : t("replay.unrecorded")}{" "}
          · {t("replay.rule")}
          {condition.operator === "gt" && isCount(condition.threshold)
            ? ` > ${quantity(condition.threshold, "days", t)}`
            : condition.operator === "ne" && " ≠ 0"}
          {" · "}
          {t(
            condition.met == null
              ? "replay.undetermined"
              : condition.met
                ? "replay.met"
                : "replay.unmet"
          )}
        </div>
      )}
      {gates.map((gate, i) => (
        <div key={gate.id ?? i}>
          {gate.label ?? t("run.capability")} ·{" "}
          {status === "canceled" && gate.status === "pending"
            ? t("replay.undecided")
            : formatStatusLabel(gate.status, t)}
          {gate.calls.map((call, index) => (
            <span key={index}>
              {" "}
              → {t("replay.execution")} · {formatStatusLabel(call ?? "unknown", t)}
            </span>
          ))}
        </div>
      ))}
      {recovery?.reason && <div>{formatStatusLabel(recovery.reason, t)}</div>}
      <strong>
        {t("run.status")} · {formatStatusLabel(status ?? "unknown", t)}
      </strong>
    </section>
  );
};

export default function AgentExecutionReplay({ answer, run, onSelectSource, t }) {
  const model = getReplayModel({ answer, run, t });
  return (
    <div className="archive-replay-body">
      {run && <strong>{run.goal}</strong>}
      <Usage budget={model.budget} t={t} />
      <NodeBrowser model={model} t={t} />
      <EvidenceMatrix
        matrix={model.matrix}
        sources={answer?.ragSources}
        onSelectSource={onSelectSource}
        t={t}
      />
      <Replans model={model} t={t} />
      <ApprovalHistory model={model} t={t} />
      <small>{t("replay.readOnly")}</small>
    </div>
  );
}

export function ChatReplay({ answer, t, onSelectSource }) {
  const [open, setOpen] = useState(false);
  if (
    !answer.agentRunId &&
    !answer.agentTaskPlan &&
    !answer.agentObservability?.taskPlan &&
    !answer.agentObservability?.executionGraph &&
    !answer.ragEvidenceSummary?.requirementCoverage?.length
  )
    return null;
  return (
    <details
      className="archive-replay"
      onClick={(event) => event.stopPropagation()}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{t("replay.title")}</summary>
      {open && <AgentExecutionReplay answer={answer} t={t} onSelectSource={onSelectSource} />}
    </details>
  );
}

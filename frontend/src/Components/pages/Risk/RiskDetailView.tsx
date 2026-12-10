import { memo, useCallback, useEffect, useId, useMemo, useState, type RefObject } from "react";
import type { LucideIcon } from "lucide-react";
import {
  AlertTriangle,
  BarChart3,
  BookOpen,
  Brain,
  Building2,
  ClipboardCheck,
  ClipboardList,
  Clock,
  Database,
  Eye,
  Factory,
  FileText,
  Flag,
  Gauge,
  Globe,
  Hash,
  Info,
  // Layers,
  ExternalLink,
  Link2,
  Package,
  Quote,
  ScrollText,
  SearchCheck,
  ShieldCheck,
  Sparkles,
  CircleX,
  Pencil,
  Save,
  Tags,
  Target,
} from "lucide-react";
import {
  // EVIDENCE_BREAKDOWN_HEADING_LABELS,
  formatArticleId,
  formatDisplayValue,
  // formatEvidenceFactValue,
  // formatEvidenceStrength,
  formatProductCell,
  formatRiskDomain,
  // orderEvidenceBreakdown,
  formatRiskId,
  type CatalogRiskMatch,
  type RiskDetail,
} from "./riskData";
import type { RiskEditDraft } from "./riskEditDraft";
import type { EvidenceDisciplineInfo, FactsV2AssessmentInfo } from "./riskData";
import {
  assessmentCheckLabel,
  assessmentCheckPassDescription,
  decisionHoldNote,
  displayGroundingScore,
  formatGroundingScore,
  formatPublicationStatus,
  formatStoredToken,
  splitAssessmentChecks,
  type IndexedAssessmentCheck,
  verifierCardMode,
} from "./assessmentDisplay";
import { FieldEditDialog, type FieldEditSpec } from "./FieldEditDialog";
import { splitNumberedPoints } from "./numberedProse";
import "./riskDetailDialog.css";

type EditableFieldKey =
  | "articleTitle"
  | "riskTitle"
  | "domains"
  | "primaryRisk"
  | "secondaryRisk"
  | "intent"
  | "aiProduct"
  | "description"
  | "attackVector"
  | "observableIndicators"
  | "sector"
  | "industry"
  | "timing"
  | "extractedRisk";

export type RiskDetailTab = "overview" | "analysis" | "scores" | "evidence";

const SCORE_METRIC_ICONS: Record<string, LucideIcon> = {
  "Overall decision": Gauge,
  "Context Clarity": BookOpen,
  "Keyword Matching": Hash,
  "Tagging Accuracy": Tags,
  "Evidence Strength": ShieldCheck,
};

// const EVIDENCE_BREAKDOWN_ICONS: LucideIcon[] = [
//   AlertTriangle,
//   ScrollText,
//   Eye,
// ];

const TABS: { key: RiskDetailTab; label: string; icon: LucideIcon }[] = [
  { key: "overview", label: "Overview", icon: FileText },
  { key: "analysis", label: "Analysis", icon: Brain },
  // { key: "scores", label: "Scores", icon: BarChart3 },
  { key: "evidence", label: "Evidence", icon: Eye },
];

type RiskDetailTabBarProps = {
  idPrefix: string;
  tab: RiskDetailTab;
  onTabChange: (tab: RiskDetailTab) => void;
  tabPanelId: string;
  className?: string;
};

export const RiskDetailTabBar = memo(function RiskDetailTabBar({
  idPrefix,
  tab,
  onTabChange,
  tabPanelId,
  className,
}: RiskDetailTabBarProps) {
  return (
    <div className={`riskDetail__tabBar${className ? ` ${className}` : ""}`}>
      <div className="riskDetail__tabs" role="tablist" aria-label="Risk detail sections">
        {TABS.map(({ key, label, icon: TabIcon }) => (
          <button
            key={key}
            type="button"
            role="tab"
            id={`${idPrefix}-tab-${key}`}
            aria-selected={tab === key}
            aria-controls={tabPanelId}
            tabIndex={tab === key ? 0 : -1}
            className={`riskDetail__tab${tab === key ? " riskDetail__tab--selected" : ""}`}
            onClick={() => onTabChange(key)}
          >
            <TabIcon size={15} strokeWidth={2} className="riskDetail__tabIcon" aria-hidden />
            <span className="riskDetail__tabLabel">{label}</span>
          </button>
        ))}
      </div>
    </div>
  );
});

export function parseRiskDetailTab(value: string | null): RiskDetailTab | undefined {
  if (
    value === "overview" ||
    value === "analysis" ||
    value === "scores" ||
    value === "evidence"
  ) {
    return value;
  }
  return undefined;
}

type RiskDetailViewProps = {
  risk: RiskDetail;
  initialTab?: RiskDetailTab;
  /** When set (e.g. page back nav title), used for `aria-labelledby` on the detail shell. */
  titleElementId?: string;
  tab?: RiskDetailTab;
  onTabChange?: (tab: RiskDetailTab) => void;
  hideTabBar?: boolean;
  idPrefix?: string;
  tabContentRef?: RefObject<HTMLDivElement | null>;
  editMode?: boolean;
  draft?: RiskEditDraft;
  taxonomyDomains?: string[];
  onDraftChange?: (patch: Partial<RiskEditDraft>) => void;
  onEdit?: () => void;
  onSave?: () => void;
  onCancel?: () => void;
  saveDisabled?: boolean;
  saving?: boolean;
};

function DetailActionBar({
  editMode,
  onEdit,
  onSave,
  onCancel,
  saveDisabled,
  saving,
}: {
  editMode: boolean;
  onEdit?: () => void;
  onSave?: () => void;
  onCancel?: () => void;
  saveDisabled: boolean;
  saving: boolean;
}) {
  if (editMode && onSave) {
    return (
      <div className="riskDetail__saveBar">
        <button
          type="button"
          className="riskDetailPage__saveBtn"
          disabled={saveDisabled || saving}
          onClick={onSave}
        >
          <Save size={16} strokeWidth={2} aria-hidden />
          {saving ? "Saving…" : "Save"}
        </button>
        {onCancel ? (
          <button
            type="button"
            className="riskDetailPage__cancelBtn"
            disabled={saving}
            onClick={onCancel}
          >
            <CircleX size={16} strokeWidth={2} aria-hidden />
            Cancel
          </button>
        ) : null}
      </div>
    );
  }
  if (!editMode && onEdit) {
    return (
      <div className="riskDetail__saveBar">
        <button type="button" className="riskDetailPage__saveBtn" onClick={onEdit}>
          <Pencil size={16} strokeWidth={2} aria-hidden />
          Edit
        </button>
      </div>
    );
  }
  return null;
}

function EditFieldButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      className="riskDetail__classCardAction riskDetail__classCardAction--edit"
      onClick={onClick}
      aria-label={`Edit ${label}`}
      title={`Edit ${label}`}
    >
      <Pencil size={15} strokeWidth={2} aria-hidden />
    </button>
  );
}

function SectionHeading({
  id,
  icon: Icon,
  children,
  onEdit,
}: {
  id: string;
  icon: LucideIcon;
  children: string;
  onEdit?: () => void;
}) {
  return (
    <div className="riskDetail__sectionTitleRow">
      <h3 id={id} className="riskDetail__sectionTitle">
        <Icon size={16} strokeWidth={2} aria-hidden />
        {children}
      </h3>
      {onEdit ? <EditFieldButton label={children} onClick={onEdit} /> : null}
    </div>
  );
}

function domainFieldOptions(current: string, taxonomyDomains: string[]) {
  const options = [
    { value: "", label: current ? "Keep current" : "Select a taxonomy domain…" },
    ...taxonomyDomains.map((domain) => ({ value: domain, label: domain })),
  ];
  if (current && !taxonomyDomains.includes(current)) {
    options.push({ value: current, label: `${current} (current)` });
  }
  return options;
}

function fieldEditSpecFor(
  key: EditableFieldKey,
  draft: RiskEditDraft,
  taxonomyDomains: string[],
): FieldEditSpec {
  switch (key) {
    case "articleTitle":
      return {
        key,
        title: "Title",
        fields: [{ key: "articleTitle", value: draft.articleTitle, control: "textarea", rows: 8 }],
      };
    case "riskTitle":
      return {
        key,
        title: "Risk title",
        fields: [{ key: "riskTitle", value: draft.riskTitle, control: "textarea", rows: 6 }],
      };
    case "domains":
      return {
        key,
        title: "Domain",
        fields: [
          {
            key: "domains",
            value: draft.domains,
            control: "select",
            options: domainFieldOptions(draft.domains, taxonomyDomains),
          },
        ],
      };
    case "primaryRisk":
      return {
        key,
        title: "Primary Risk",
        fields: [{ key: "primaryRisk", value: draft.primaryRisk, control: "textarea", rows: 6 }],
      };
    case "secondaryRisk":
      return {
        key,
        title: "Secondary Risk",
        fields: [{ key: "secondaryRisk", value: draft.secondaryRisk, control: "textarea", rows: 6 }],
      };
    case "intent":
      return {
        key,
        title: "Intent",
        fields: [{ key: "intent", value: draft.intent, control: "textarea", rows: 6 }],
      };
    case "aiProduct":
      return {
        key,
        title: "AI Product",
        fields: [
          {
            key: "aiProductName",
            label: "Product name",
            value: draft.aiProductName,
            control: "textarea",
            rows: 4,
          },
          {
            key: "aiProductVendor",
            label: "Vendor",
            value: draft.aiProductVendor,
            control: "textarea",
            rows: 4,
          },
        ],
      };
    case "description":
      return {
        key,
        title: "Description",
        fields: [{ key: "description", value: draft.description, control: "textarea", rows: 12 }],
      };
    case "attackVector":
      return {
        key,
        title: "Attack Vector",
        fields: [{ key: "attackVector", value: draft.attackVector, control: "textarea", rows: 10 }],
      };
    case "observableIndicators":
      return {
        key,
        title: "Observable Indicators",
        fields: [
          {
            key: "observableIndicators",
            value: draft.observableIndicators,
            control: "textarea",
            rows: 10,
          },
        ],
      };
    case "sector":
      return {
        key,
        title: "Sector",
        fields: [{ key: "sector", value: draft.sector, control: "textarea", rows: 6 }],
      };
    case "industry":
      return {
        key,
        title: "Industry",
        fields: [{ key: "industry", value: draft.industry, control: "textarea", rows: 6 }],
      };
    case "timing":
      return {
        key,
        title: "Timing",
        fields: [{ key: "timing", value: draft.timing, control: "textarea", rows: 6 }],
      };
    case "extractedRisk":
      return {
        key,
        title: "Extracted Risk",
        fields: [
          {
            key: "riskTitle",
            label: "Risk title",
            value: draft.riskTitle,
            control: "textarea",
            rows: 4,
          },
          {
            key: "description",
            label: "Description",
            value: draft.description,
            control: "textarea",
            rows: 10,
          },
        ],
      };
  }
}

function confidenceLabel(level: RiskDetail["confidence"]): string {
  switch (level) {
    case "HIGH":
      return "HIGH CONFIDENCE";
    case "MEDIUM":
      return "MEDIUM CONFIDENCE";
    default:
      return "LOW CONFIDENCE";
  }
}

function scorePercent(value: number, max: number): number {
  if (max <= 0) return 0;
  return Math.min(100, Math.round((value / max) * 100));
}

function ScoreMetricIcon({ label }: { label: string }) {
  const Icon = SCORE_METRIC_ICONS[label] ?? BarChart3;
  return <Icon size={16} strokeWidth={2} aria-hidden />;
}

const ScoreBar = memo(function ScoreBar({ value, max }: { value: number; max: number }) {
  const pct = scorePercent(value, max);
  return (
    <div
      className="riskDetail__scoreBar"
      role="progressbar"
      aria-valuenow={value}
      aria-valuemin={0}
      aria-valuemax={max}
      aria-label={`${pct}%`}
    >
      <div className="riskDetail__scoreBarFill" style={{ width: `${pct}%` }} />
    </div>
  );
});

const VERIFIER_CHECK_LABELS: Record<string, string> = {
  claim_is_demonstrated: "Claim is demonstrated",
  mitigations_reflected: "Mitigations reflected",
  not_attributed_to_proposed_method: "Not attributed to the proposed method",
  severity_within_evidence: "Severity within evidence",
};

function labelValue(value: string | null | undefined): string {
  return value ? value.replace(/_/g, " ") : "—";
}

type BentoSpan = 1 | 2 | 3 | 4;

/** A label is one cell, a sentence is half a row, and a passage is the whole row. */
function contentSpan(text: string, items = 0): BentoSpan {
  const length = text.trim().length;
  if (items > 3 || length > 180) return 4;
  if (items > 1 || length > 48) return 2;
  return 1;
}

/**
 * Pack cards into rows of four. A card that would sit narrower than the row,
 * with nothing beside it to fill the gap, grows to the complete row width.
 */
function fillBentoRow(spans: BentoSpan[]): BentoSpan[] {
  const placed: BentoSpan[] = [];
  let index = 0;
  while (index < spans.length) {
    if (spans[index] === 4) {
      placed.push(4);
      index += 1;
      continue;
    }
    const row: BentoSpan[] = [];
    let used = 0;
    while (index < spans.length && spans[index] !== 4 && used + spans[index] <= 4) {
      row.push(spans[index]);
      used += spans[index];
      index += 1;
    }
    if (used < 4 && row.length > 0) {
      const last = row[row.length - 1];
      row[row.length - 1] = (last + (4 - used)) as BentoSpan;
    }
    placed.push(...row);
  }
  return placed;
}

/** Evidence fields (BUG-01/02/03) and the verifier verdict (BUG-06). */
const EvidenceDisciplineSection = memo(function EvidenceDisciplineSection({
  baseId,
  info,
  assessment,
}: {
  baseId: string;
  info: EvidenceDisciplineInfo;
  assessment?: FactsV2AssessmentInfo | null;
}) {
  const verifier = info.verifier;
  const extraction = info.extraction;
  const verifierMode = verifierCardMode(assessment, verifier);
  const verifierText =
    verifierMode === "verdict" && verifier
      ? [
          verifier.passed ? "Passed" : "Flagged",
          ...verifier.checks.map((c) => `${c.name} ${c.reason}`),
          ...verifier.unsupportedClaims,
        ].join(" ")
      : verifierMode === "did-not-run"
        ? "Did not run"
        : "Not run";
  const evidenceCards: {
    title: string;
    icon: LucideIcon;
    text: string;
    items: number;
    body: React.ReactNode;
  }[] = [
    {
      title: "Evidence type",
      icon: FileText,
      text: `${labelValue(info.evidenceType)} ${info.sourceType ? labelValue(info.sourceType) : ""}`,
      items: 0,
      body: (
        <>
          <span>{labelValue(info.evidenceType)}</span>
          {info.sourceType ? (
            <p className="riskDetail__ratingReasoning">Source: {labelValue(info.sourceType)}</p>
          ) : null}
        </>
      ),
    },
    {
      title: "Paper stance",
      icon: BookOpen,
      text: `${labelValue(info.paperStance)} ${info.proposedMitigation ?? ""}`,
      items: 0,
      body: (
        <>
          <span>{labelValue(info.paperStance)}</span>
          {info.proposedMitigation ? (
            <p className="riskDetail__ratingReasoning">Proposes: {info.proposedMitigation}</p>
          ) : null}
        </>
      ),
    },
    {
      title: "Demonstrated finding",
      icon: BarChart3,
      text: info.demonstratedFinding ?? "",
      items: 0,
      body: <span>{info.demonstratedFinding ?? "—"}</span>,
    },
    {
      title: "Stated implication",
      icon: Quote,
      text: info.statedImplication ?? "",
      items: 0,
      body: <span>{info.statedImplication ?? "—"}</span>,
    },
    {
      title: "Mitigations in source",
      icon: ShieldCheck,
      text: info.mitigationsInSource.join(" "),
      items: info.mitigationsInSource.length,
      body: info.mitigationsInSource.length ? (
        <ul className="riskDetail__plainList">
          {info.mitigationsInSource.map((m, i) => (
            <li key={`${i}-${m}`}>{m}</li>
          ))}
        </ul>
      ) : (
        <span>—</span>
      ),
    },
    ...(verifierMode === "hidden"
      ? []
      : [
    {
      title: "Verifier",
      icon: Eye,
      text: verifierText,
      items: verifier?.checks.length ?? 0,
      body: verifierMode === "absent" ? (
        <span>Not run</span>
      ) : verifierMode === "did-not-run" ? (
        <span>Did not run</span>
      ) : verifier ? (
        <>
          <span>
            {verifier.passed ? "Passed" : "Flagged"}
            {verifier.groundingScore != null
              ? ` · grounding ${verifier.groundingScore.toFixed(2)}`
              : ""}
          </span>
          <ul className="riskDetail__plainList">
            {verifier.checks.map((c) => (
              <li key={c.name}>
                {c.pass === false ? "✗" : c.pass === true ? "✓" : "?"}{" "}
                {VERIFIER_CHECK_LABELS[c.name] ?? c.name}
                {c.pass === false && c.reason ? `: ${c.reason}` : ""}
              </li>
            ))}
          </ul>
          {verifier.unsupportedClaims.length ? (
            <p className="riskDetail__ratingReasoning">
              Unsupported: {verifier.unsupportedClaims.join("; ")}
            </p>
          ) : null}
        </>
      ) : (
        <span>Not run</span>
      ),
    },
  ]),
  ];
  const spans = fillBentoRow(
    evidenceCards.map((card) => contentSpan(card.text, card.items)),
  );
  const extractionText = extraction.mode
    ? [
        extraction.mode === "whole" ? "whole document, one call" : `chunked (${extraction.chunks ?? "?"} chunks)`,
        extraction.mergeStrategy ? extraction.mergeStrategy.replace(/_/g, " ") : null,
        extraction.referencesRemoved ? "references trimmed" : null,
        extraction.modelUsed
          ? `answered by ${extraction.modelUsed}${extraction.modelFallback ? " (fallback)" : ""}`
          : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : "";

  return (
    <section
      className="riskDetail__section riskDetail__cardSection"
      aria-labelledby={`${baseId}-evidenceDiscipline`}
    >
      <h3 id={`${baseId}-evidenceDiscipline`} className="riskDetail__sectionTitle">
        <SearchCheck size={16} strokeWidth={2} aria-hidden />
        Evidence Discipline
      </h3>
      <dl className="riskDetail__classification riskDetail__evidenceBento">
        {evidenceCards.map((card, index) => (
          <DetailInfoCard
            key={card.title}
            title={card.title}
            icon={card.icon}
            span={spans[index]}
          >
            {card.body}
          </DetailInfoCard>
        ))}
      </dl>
      {extractionText ? (
        <p className="riskDetail__infoNote" role="note">
          <Info size={14} strokeWidth={2} aria-hidden />
          <span>
            <span className="riskDetail__infoNoteLabel">Extraction. </span>
            {extractionText}
          </span>
        </p>
      ) : null}
    </section>
  );
});

function ReasonText({ text }: { text: string }) {
  if (!splitNumberedPoints(text)) {
    return (
      <p className="riskDetail__checkReason">
        <span className="riskDetail__checkReasonLabel">Reason: </span>
        {text}
      </p>
    );
  }
  return (
    <div className="riskDetail__checkReason">
      <span className="riskDetail__checkReasonLabel">Reason: </span>
      <Prose text={text} className="riskDetail__checkReasonBody" />
    </div>
  );
}

function Prose({ text, className }: { text: string; className: string }) {
  const trimmed = text.trim();
  const parts = splitNumberedPoints(trimmed);
  if (!parts) {
    return <p className={className}>{trimmed}</p>;
  }
  return (
    <div className={`${className} riskDetail__prose`}>
      {parts.intro ? <p className="riskDetail__proseIntro">{parts.intro}</p> : null}
      <ul className="riskDetail__points">
        {parts.points.map((point, index) => (
          <li key={`${index}-${point.slice(0, 24)}`}>{point}</li>
        ))}
      </ul>
    </div>
  );
}

function DetailText({ children }: { children: string }) {
  const text = children.trim();
  if (!text) {
    return <p className="riskDetail__empty">No data available for this section.</p>;
  }
  return <Prose text={text} className="riskDetail__description" />;
}

/* Analysis sections are commented out below.
const AnalysisBlock = memo(function AnalysisBlock({
  label,
  text,
  icon,
  iconLabel,
}: {
  label: string;
  text: string;
  icon?: LucideIcon;
  iconLabel?: string;
}) {
  const Icon = icon ?? (iconLabel ? (SCORE_METRIC_ICONS[iconLabel] ?? BarChart3) : undefined);
  return (
    <div className="riskDetail__analysisBlock">
      {Icon ? (
        <div className="riskDetail__classCardHead">
          <span className="riskDetail__classCardIcon" aria-hidden>
            <Icon size={16} strokeWidth={2} />
          </span>
          <h4 className="riskDetail__innerCardTitle">{label}</h4>
        </div>
      ) : (
        <h4 className="riskDetail__innerCardTitle">{label}</h4>
      )}
      <DetailText>{text}</DetailText>
    </div>
  );
});
*/

const DetailInfoCard = memo(function DetailInfoCard({
  title,
  value,
  children,
  ddClassName,
  icon: Icon,
  headerHref,
  headerActionLabel,
  onEdit,
  span,
}: {
  title: string;
  value?: string;
  children?: React.ReactNode;
  ddClassName?: string;
  icon?: LucideIcon;
  headerHref?: string;
  headerActionLabel?: string;
  onEdit?: () => void;
  span?: BentoSpan;
}) {
  const body = children ?? value ?? "—";
  const openHref = headerHref?.trim();
  const showHeaderAction = Boolean(openHref) || Boolean(onEdit);

  const cardHead = Icon ? (
    <div className="riskDetail__classCardHead">
      <span className="riskDetail__classCardIcon" aria-hidden>
        <Icon size={16} strokeWidth={2} />
      </span>
      <dt>{title}</dt>
    </div>
  ) : (
    <dt>{title}</dt>
  );

  return (
    <div
      className={`riskDetail__classCard${Icon ? "" : " riskDetail__classCard--noIcon"}${showHeaderAction ? " riskDetail__classCard--withAction" : ""}${onEdit ? " riskDetail__classCard--editable" : ""}${span ? ` riskDetail__classCard--span${span}` : ""}`}
    >
      {showHeaderAction ? (
        <div className="riskDetail__classCardHeadRow">
          {cardHead}
          <div className="riskDetail__classCardActions">
            {onEdit ? <EditFieldButton label={title} onClick={onEdit} /> : null}
            {openHref ? (
              <a
                href={openHref}
                target="_blank"
                rel="noopener noreferrer"
                className="riskDetail__classCardAction"
                aria-label={headerActionLabel ?? `Open ${title}`}
                title={headerActionLabel ?? `Open ${title}`}
              >
                <ExternalLink size={16} strokeWidth={2} aria-hidden />
              </a>
            ) : null}
          </div>
        </div>
      ) : (
        cardHead
      )}
      <dd className={ddClassName}>{body}</dd>
    </div>
  );
});

function catalogAffinityPercent(match: CatalogRiskMatch): number {
  return Math.round(
    match.averageAffinityPercent ?? match.affinityScore ?? match.accuracyPercent,
  );
}

function displayedDomainPercent(match: CatalogRiskMatch): number {
  if (match.domainMatchPercent >= 50) return match.domainMatchPercent;
  const nearMatch = Math.round(catalogAffinityPercent(match) * 0.8);
  return Math.max(match.domainMatchPercent, nearMatch);
}

const CatalogMatchScores = memo(function CatalogMatchScores({
  match,
}: {
  match: CatalogRiskMatch;
}) {
  const catalogue = match.selectionSource === "catalogue_first";
  const hasAffinity =
    typeof match.affinityScore === "number" ||
    typeof match.averageAffinityPercent === "number";
  const affinity = catalogAffinityPercent(match);
  return (
    <div className="riskDetail__catalogMatchScores">
      <span className="riskDetail__catalogMatchScoresLabel">
        {hasAffinity || catalogue ? "Affinity" : "Match"}
      </span>
      <span className="riskDetail__catalogMatchScore">
        {hasAffinity || catalogue
          ? `${affinity}% affinity`
          : `${match.accuracyPercent}% accuracy score`}
      </span>
      <span className="riskDetail__catalogMatchScore riskDetail__catalogMatchScore--domain">
        {displayedDomainPercent(match)}% domain
      </span>
      <span className="riskDetail__catalogMatchScore riskDetail__catalogMatchScore--description">
        {match.descriptionMatchPercent}% description
      </span>
    </div>
  );
});

function matchReturnCount(match: CatalogRiskMatch): number | null {
  const total = match.agentAffinities?.length ?? 0;
  return total > 0 ? total : null;
}

const CatalogMatchCard = memo(function CatalogMatchCard({ match }: { match: CatalogRiskMatch }) {
  const times = matchReturnCount(match);
  return (
    <li className="riskDetail__catalogMatch">
      <div className="riskDetail__catalogMatchHead">
        <span className="riskDetail__riskIdPill">{match.riskId}</span>
        {/* Selected pill hidden for now.
        {match.selected ? (
          <span className="riskDetail__catalogSelected">Selected</span>
        ) : null}
        */}
        <CatalogMatchScores match={match} />
      </div>
      <div className="riskDetail__catalogMatchTitleRow">
        <p className="riskDetail__innerCardTitle riskDetail__catalogMatchTitle">{formatDisplayValue(match.title)}</p>
        <span className="riskDetail__domainHighlight riskDetail__domainHighlight--inline">
          {formatRiskDomain(match.domain)}
        </span>
      </div>
      <Prose text={match.description} className="riskDetail__catalogMatchDescription" />
      {match.matchSummary || times != null ? (
        <div className="riskDetail__catalogMatchFooter">
          {match.matchSummary ? (
            <Prose text={match.matchSummary} className="riskDetail__catalogMatchSummary" />
          ) : null}
          {times != null ? (
            <span className="riskDetail__catalogMatchCount">
              {`Matched ${times} ${times === 1 ? "time" : "times"}`}
            </span>
          ) : null}
        </div>
      ) : null}
    </li>
  );
});

function AssessmentCheckItem({
  check,
  badge,
  info,
}: {
  check: IndexedAssessmentCheck;
  badge: "held" | "note" | null;
  info: string | null;
}) {
  return (
    <li className="riskDetail__checkItem">
      <p className="riskDetail__checkTitle">
        {check.pass === false ? "✗" : check.pass === true ? "✓" : "?"}{" "}
        Check {check.number}. {assessmentCheckLabel(check.name)}
        {badge ? (
          <span className={`riskDetail__checkBadge riskDetail__checkBadge--${badge}`}>
            {badge === "held" ? "Holds the record" : "Note"}
          </span>
        ) : null}
      </p>
      {info ? (
        <p className="riskDetail__checkBadgeNote" role="note">
          <Info size={14} strokeWidth={2} aria-hidden />
          <span>{info}</span>
        </p>
      ) : null}
      {check.pass === true ? (
        <ReasonText text={assessmentCheckPassDescription(check.name)} />
      ) : check.reason ? (
        <ReasonText text={check.reason} />
      ) : null}
      {check.quote ? (
        <p className="riskDetail__checkReason">“{check.quote}”</p>
      ) : null}
    </li>
  );
}

const AssessmentSection = memo(function AssessmentSection({
  baseId,
  assessment,
}: {
  baseId: string;
  assessment: FactsV2AssessmentInfo;
}) {
  const holdNote = decisionHoldNote(assessment.decisionReason);
  const groups = splitAssessmentChecks(assessment.checks, assessment.decisionReason);
  const heldNames = new Set(groups.held.map((check) => check.name));
  const noteNames = new Set(groups.notes.map((check) => check.name));
  const ordered = [...groups.held, ...groups.notes, ...groups.rest].sort(
    (left, right) => left.number - right.number,
  );
  return (
    <section
      className="riskDetail__section riskDetail__cardSection"
      aria-labelledby={`${baseId}-assessment`}
    >
      <h3 id={`${baseId}-assessment`} className="riskDetail__sectionTitle">
        <ClipboardCheck size={16} strokeWidth={2} aria-hidden />
        Assessment
      </h3>
      {assessment.picker ? (
        <dl className="riskDetail__classification riskDetail__evidenceBento">
          <DetailInfoCard title="AIRI decision (shadow mode)" icon={ShieldCheck} span={4}>
            <div>
              <p><strong>{assessment.picker.line}</strong></p>
              <p>Decided by: {assessment.picker.decidedBy}</p>
              {assessment.picker.pickedRiskId && assessment.picker.pickedRiskId !== "NONE" ? (
                <p>
                  Picked {assessment.picker.pickedRiskId}
                  {assessment.picker.riskTitle ? ` (${assessment.picker.riskTitle})` : ""}
                  {assessment.picker.agreement ? `, judges ${assessment.picker.agreement}` : ""}
                </p>
              ) : null}
              {assessment.picker.decidingFact ? <p>Deciding fact: {assessment.picker.decidingFact}</p> : null}
              {assessment.picker.quote ? <p className="riskDetail__checkReason">“{assessment.picker.quote}”</p> : null}
              {assessment.picker.reasons.length > 1 ? <p>Other hold reasons: {assessment.picker.reasons.slice(1).join("; ")}</p> : null}
              {/* One category on the record (7 Dec): the record's Primary / Secondary fields are the answer; the old
                  "catalogue / article" type line showed two competing values and is gone. */}
              {assessment.picker.domain ? <p>MIT domain: {assessment.picker.domain}</p> : null}
              <p>
                Picker {assessment.picker.rules || "v9"}
                {assessment.picker.costUsd != null ? ` · model cost $${assessment.picker.costUsd.toFixed(2)}` : ""}
              </p>
            </div>
          </DetailInfoCard>
        </dl>
      ) : null}
      <dl className="riskDetail__classification">
        <DetailInfoCard title="Grounding score" icon={SearchCheck}>
          <span>{formatGroundingScore(assessment.groundingScore)}</span>
        </DetailInfoCard>
        <DetailInfoCard title="Decision confidence" icon={Sparkles}>
          <span>{formatStoredToken(assessment.confidence)}</span>
        </DetailInfoCard>
        <DetailInfoCard title="Publication status" icon={Flag}>
          <span>{formatPublicationStatus(assessment.publicationStatus)}</span>
        </DetailInfoCard>
        <DetailInfoCard title="Decision reason" icon={ClipboardList}>
          <span className={holdNote ? "riskDetail__decisionReason riskDetail__decisionReason--held" : undefined}>
            {formatStoredToken(assessment.decisionReason)}
          </span>
        </DetailInfoCard>
      </dl>
      <dl className="riskDetail__classification riskDetail__evidenceBento">
        <DetailInfoCard title="Assessment checks" icon={ShieldCheck} span={4}>
          <ul className="riskDetail__plainList riskDetail__checkList">
            {ordered.map((check) => (
              <AssessmentCheckItem
                key={check.name}
                check={check}
                badge={heldNames.has(check.name) ? "held" : noteNames.has(check.name) ? "note" : null}
                info={
                  heldNames.has(check.name)
                    ? groups.heldLead
                    : noteNames.has(check.name)
                      ? groups.notesLead
                      : null
                }
              />
            ))}
          </ul>
        </DetailInfoCard>
      </dl>
    </section>
  );
});

export const RiskDetailView = memo(function RiskDetailView({
  risk,
  initialTab = "overview",
  titleElementId,
  tab: controlledTab,
  onTabChange,
  hideTabBar = false,
  idPrefix: idPrefixProp,
  tabContentRef,
  editMode = false,
  draft,
  taxonomyDomains = [],
  onDraftChange,
  onEdit,
  onSave,
  onCancel,
  saveDisabled = true,
  saving = false,
}: RiskDetailViewProps) {
  const generatedId = useId();
  const baseId = idPrefixProp ?? generatedId;
  const [internalTab, setInternalTab] = useState<RiskDetailTab>(initialTab);
  const tab = controlledTab ?? internalTab;

  const setTab = (next: RiskDetailTab) => {
    if (onTabChange) onTabChange(next);
    else setInternalTab(next);
  };

  useEffect(() => {
    if (controlledTab === undefined) setInternalTab(initialTab);
  }, [risk.id, initialTab, controlledTab]);

  const [editingKey, setEditingKey] = useState<EditableFieldKey | null>(null);
  const live = editMode && draft && onDraftChange ? draft : null;

  const requestEdit = useCallback((key: EditableFieldKey) => {
    setEditingKey(key);
  }, []);

  const fieldEditSpec = useMemo(() => {
    if (!editingKey || !live) return null;
    return fieldEditSpecFor(editingKey, live, taxonomyDomains);
  }, [editingKey, live, taxonomyDomains]);

  const handleFieldApply = useCallback(
    (values: Record<string, string>) => {
      if (!onDraftChange || !editingKey) return;
      if (editingKey === "aiProduct") {
        onDraftChange({
          aiProductName: values.aiProductName ?? "",
          aiProductVendor: values.aiProductVendor ?? "",
        });
      } else if (editingKey === "extractedRisk") {
        onDraftChange({
          riskTitle: values.riskTitle ?? "",
          description: values.description ?? "",
        });
      } else {
        onDraftChange({ [editingKey]: values[editingKey] ?? "" } as Partial<RiskEditDraft>);
      }
      setEditingKey(null);
    },
    [editingKey, onDraftChange],
  );

  useEffect(() => {
    if (!editMode) setEditingKey(null);
  }, [editMode]);

  const tabPanelId = `${baseId}-panel`;
  const catalogMatches = [...(risk.riskAnalysis.catalogMatches ?? [])].sort(
    (left, right) => {
      const byAffinity = catalogAffinityPercent(right) - catalogAffinityPercent(left);
      if (byAffinity !== 0) return byAffinity;
      if (left.affinityRank != null && right.affinityRank != null) {
        return left.affinityRank - right.affinityRank;
      }
      return left.riskId.localeCompare(right.riskId, "en", { numeric: true });
    },
  );
  const bestCatalogMatch =
    catalogMatches.find((match) => match.selected) ?? catalogMatches[0];
  const catalogDomainScores = new Map<string, number>();
  for (const match of catalogMatches) {
    const domain = formatRiskDomain(match.domain);
    if (!domain || domain === "—") continue;
    const current = catalogDomainScores.get(domain) ?? 0;
    catalogDomainScores.set(
      domain,
      Math.max(current, displayedDomainPercent(match)),
    );
  }
  const catalogDomains = [...catalogDomainScores.entries()];

  return (
    <div className="riskDetail riskDetail--page">
      <article
        className="riskDetail__shell"
        aria-labelledby={titleElementId ?? `${baseId}-title`}
      >
        {!titleElementId ? (
          <>
            <h2 id={`${baseId}-title`} className="riskDetail__srTitle">
              {formatDisplayValue(risk.title)}
            </h2>
            <header className="riskDetail__header">
              <div className="riskDetail__headerMain">
                <p className="riskDetail__riskId">{formatRiskId(risk)}</p>
              </div>
              <div className="riskDetail__headerActions">
                <span
                  className={`riskDetail__confidence riskDetail__confidence--${risk.confidence.toLowerCase()}`}
                >
                  <Sparkles size={14} strokeWidth={2} aria-hidden />
                  {confidenceLabel(risk.confidence)}
                </span>
                {risk.modelName ? (
                  <span className="riskDetail__modelTag" title="Extraction model">
                    {risk.modelName}
                  </span>
                ) : null}
              </div>
            </header>
          </>
        ) : null}

        {!hideTabBar ? (
          <RiskDetailTabBar
            idPrefix={baseId}
            tab={tab}
            onTabChange={setTab}
            tabPanelId={tabPanelId}
          />
        ) : null}

        <div
          ref={tabContentRef}
          id={tabPanelId}
          role="tabpanel"
          aria-labelledby={`${baseId}-tab-${tab}`}
          className="riskDetail__body"
        >
          {tab === "overview" ? (
            <>
              <DetailActionBar
                editMode={editMode}
                onEdit={onEdit}
                onSave={onSave}
                onCancel={onCancel}
                saveDisabled={saveDisabled}
                saving={saving}
              />
              <section
                className="riskDetail__section riskDetail__section--source riskDetail__cardSection"
                aria-labelledby={`${baseId}-source`}
              >
                <h3 id={`${baseId}-source`} className="riskDetail__sectionTitle">
                  <FileText size={16} strokeWidth={2} aria-hidden />
                  Source Article
                </h3>
                <div className="riskDetail__sourceColumns">
                  <dl className="riskDetail__classification riskDetail__sourceGrid">
                    <DetailInfoCard
                      title="Title"
                      icon={BookOpen}
                      onEdit={live ? () => requestEdit("articleTitle") : undefined}
                    >
                      {formatDisplayValue(live ? live.articleTitle : risk.articleTitle)}
                    </DetailInfoCard>
                    <DetailInfoCard
                      title="URL"
                      icon={Link2}
                      headerHref={risk.articleUrl}
                      headerActionLabel="Open article in new tab"
                    >
                      <a
                        href={risk.articleUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="riskDetail__link"
                      >
                        {risk.articleUrl}
                      </a>
                    </DetailInfoCard>
                  </dl>
                  <dl className="riskDetail__classification riskDetail__sourceGrid">
                    <DetailInfoCard
                      title="Article ID"
                      value={formatArticleId(risk.articleId)}
                      icon={Hash}
                      ddClassName="riskDetail__classCardValue--articleId"
                    />
                    <DetailInfoCard
                      title="Ingested"
                      value={risk.ingestedAt}
                      icon={Clock}
                    />
                    {/*
                    <DetailInfoCard
                      title="Quality score"
                      value={risk.qualityScore}
                      icon={Gauge}
                      ddClassName="riskDetail__classCardValue--qualityScore"
                    />
                    */}
                    <DetailInfoCard
                      title="Grounding score"
                      value={displayGroundingScore(risk)}
                      icon={Gauge}
                      ddClassName="riskDetail__classCardValue--qualityScore"
                    />
                  </dl>
                </div>
              </section>

              <section
                className="riskDetail__section riskDetail__cardSection"
                aria-labelledby={`${baseId}-classification`}
              >
                <h3 id={`${baseId}-classification`} className="riskDetail__sectionTitle">
                  <Target size={16} strokeWidth={2} aria-hidden />
                  Classification
                </h3>
                <dl className="riskDetail__classification">
                  <DetailInfoCard
                    title="Risk title"
                    icon={FileText}
                    onEdit={live ? () => requestEdit("riskTitle") : undefined}
                  >
                    {formatDisplayValue(live ? live.riskTitle : risk.title)}
                  </DetailInfoCard>
                  <DetailInfoCard
                    title="Domain"
                    icon={Globe}
                    onEdit={live ? () => requestEdit("domains") : undefined}
                  >
                    {formatRiskDomain(live ? live.domains : risk.domain)}
                  </DetailInfoCard>
                  <DetailInfoCard
                    title="Primary Risk"
                    icon={AlertTriangle}
                    onEdit={live ? () => requestEdit("primaryRisk") : undefined}
                  >
                    {formatDisplayValue(live ? live.primaryRisk : risk.primaryRisk)}
                  </DetailInfoCard>
                  <DetailInfoCard
                    title="Secondary Risk"
                    icon={ShieldCheck}
                    onEdit={live ? () => requestEdit("secondaryRisk") : undefined}
                  >
                    {formatDisplayValue(live ? live.secondaryRisk : risk.secondaryRisk)}
                  </DetailInfoCard>
                  <DetailInfoCard
                    title="Intent"
                    icon={Flag}
                    onEdit={live ? () => requestEdit("intent") : undefined}
                  >
                    {formatDisplayValue(live ? live.intent : risk.intent)}
                  </DetailInfoCard>
                  <DetailInfoCard
                    title="AI Product"
                    icon={Package}
                    onEdit={live ? () => requestEdit("aiProduct") : undefined}
                  >
                    {formatProductCell(
                      live
                        ? { name: live.aiProductName, vendor: live.aiProductVendor }
                        : risk.product,
                    )}
                  </DetailInfoCard>
                </dl>
              </section>

              <section
                className="riskDetail__section riskDetail__cardSection"
                aria-labelledby={`${baseId}-riskRating`}
              >
                <h3 id={`${baseId}-riskRating`} className="riskDetail__sectionTitle">
                  <Gauge size={16} strokeWidth={2} aria-hidden />
                  Risk Rating (Likelihood × Impact)
                </h3>
                <dl className="riskDetail__classification riskDetail__classification--rating">
                  <DetailInfoCard title="Likelihood" icon={BarChart3}>
                    <span>
                      {risk.riskScoring?.likelihood != null
                        ? `${risk.riskScoring.likelihood} — ${risk.riskScoring.likelihoodLabel}`
                        : "—"}
                    </span>
                    {risk.riskScoring?.likelihoodReasoning ? (
                      <Prose
                        text={risk.riskScoring.likelihoodReasoning}
                        className="riskDetail__ratingReasoning"
                      />
                    ) : null}
                  </DetailInfoCard>
                  <DetailInfoCard title="Impact" icon={AlertTriangle}>
                    <span>
                      {risk.riskScoring?.impact != null
                        ? `${risk.riskScoring.impact} — ${risk.riskScoring.impactLabel}`
                        : "—"}
                    </span>
                    {risk.riskScoring?.impactReasoning ? (
                      <Prose
                        text={risk.riskScoring.impactReasoning}
                        className="riskDetail__ratingReasoning"
                      />
                    ) : null}
                  </DetailInfoCard>
                  <DetailInfoCard title="Severity" icon={Gauge}>
                    <span>
                      {risk.riskScoring?.severityScore != null
                        ? `${risk.riskScoring.severityScore} / 25 — ${risk.riskScoring.severityBand}`
                        : "—"}
                    </span>
                    {risk.riskScoring?.lossCategories?.length ? (
                      <p className="riskDetail__ratingReasoning">
                        Loss categories (FAIR):{" "}
                        {risk.riskScoring.lossCategories.join(", ")}
                      </p>
                    ) : null}
                  </DetailInfoCard>
                </dl>
              </section>

              {risk.evidenceDiscipline ? (
                <EvidenceDisciplineSection
                  baseId={baseId}
                  info={risk.evidenceDiscipline}
                  assessment={risk.assessment}
                />
              ) : null}
              {risk.assessment ? (
                <AssessmentSection baseId={baseId} assessment={risk.assessment} />
              ) : null}

              <section
                className="riskDetail__section"
                aria-labelledby={`${baseId}-description`}
              >
                <SectionHeading
                  id={`${baseId}-description`}
                  icon={ScrollText}
                  onEdit={live ? () => requestEdit("description") : undefined}
                >
                  Description
                </SectionHeading>
                <DetailText>{formatDisplayValue(live ? live.description : risk.description)}</DetailText>
              </section>

              <div className="riskDetail__dualColRow">
                <div className="riskDetail__dualCol riskDetail__dualCol--stack">
                  <section
                    className="riskDetail__section"
                    aria-labelledby={`${baseId}-attack`}
                  >
                    <SectionHeading
                      id={`${baseId}-attack`}
                      icon={AlertTriangle}
                      onEdit={live ? () => requestEdit("attackVector") : undefined}
                    >
                      Attack Vector
                    </SectionHeading>
                    <DetailText>{formatDisplayValue(live ? live.attackVector : risk.attackVector)}</DetailText>
                  </section>
                  <section
                    className="riskDetail__section"
                    aria-labelledby={`${baseId}-indicators`}
                  >
                    <SectionHeading
                      id={`${baseId}-indicators`}
                      icon={Eye}
                      onEdit={live ? () => requestEdit("observableIndicators") : undefined}
                    >
                      Observable Indicators
                    </SectionHeading>
                    <DetailText>
                      {formatDisplayValue(live ? live.observableIndicators : risk.observableIndicators)}
                    </DetailText>
                  </section>
                </div>
                <div className="riskDetail__dualCol riskDetail__dualCol--stack">
                  <section
                    className="riskDetail__section"
                    aria-labelledby={`${baseId}-sector`}
                  >
                    <SectionHeading
                      id={`${baseId}-sector`}
                      icon={Building2}
                      onEdit={live ? () => requestEdit("sector") : undefined}
                    >
                      Sector
                    </SectionHeading>
                    <DetailText>{formatDisplayValue(live ? live.sector : risk.sector)}</DetailText>
                  </section>
                  <section
                    className="riskDetail__section"
                    aria-labelledby={`${baseId}-industry`}
                  >
                    <SectionHeading
                      id={`${baseId}-industry`}
                      icon={Factory}
                      onEdit={live ? () => requestEdit("industry") : undefined}
                    >
                      Industry
                    </SectionHeading>
                    <DetailText>{formatDisplayValue(live ? live.industry : risk.industry)}</DetailText>
                  </section>
                  <section
                    className="riskDetail__section"
                    aria-labelledby={`${baseId}-timing`}
                  >
                    <SectionHeading
                      id={`${baseId}-timing`}
                      icon={Clock}
                      onEdit={live ? () => requestEdit("timing") : undefined}
                    >
                      Timing
                    </SectionHeading>
                    <DetailText>{formatDisplayValue(live ? live.timing : risk.timing)}</DetailText>
                  </section>
                </div>
              </div>
            </>
          ) : tab === "analysis" ? (
            <>
              <DetailActionBar
                editMode={editMode}
                onEdit={onEdit}
                onSave={onSave}
                onCancel={onCancel}
                saveDisabled={saveDisabled}
                saving={saving}
              />
              <section
                className="riskDetail__section"
                aria-labelledby={`${baseId}-extracted-risk`}
              >
                <SectionHeading
                  id={`${baseId}-extracted-risk`}
                  icon={FileText}
                  onEdit={live ? () => requestEdit("extractedRisk") : undefined}
                >
                  Extracted Risk (from article)
                </SectionHeading>
                <div className="riskDetail__extractedRisk">
                  <div className="riskDetail__catalogMatchHead">
                    <span className="riskDetail__riskIdPill riskDetail__extractedRiskId">
                      {formatRiskId(risk)}
                    </span>
                    {bestCatalogMatch ? (
                      <CatalogMatchScores match={bestCatalogMatch} />
                    ) : null}
                  </div>
                  <div className="riskDetail__catalogMatchTitleRow">
                    <p className="riskDetail__extractedRiskTitle">
                      {formatDisplayValue(live ? live.riskTitle : risk.title)}
                    </p>
                  </div>
                  <DetailText>{formatDisplayValue(live ? live.description : risk.description)}</DetailText>
                  <div className="riskDetail__mappingDomains">
                    <p className="riskDetail__mappingDomainLine">
                      <span className="riskDetail__mappingDomainLabel">Extracted Risk Mapping</span>
                      <span className="riskDetail__domainHighlight riskDetail__domainHighlight--inline">
                        {formatRiskDomain(live ? live.domains : risk.domain)}
                      </span>
                    </p>
                    <p className="riskDetail__mappingDomainLine">
                      <span className="riskDetail__mappingDomainLabel">Catalog Risk Mappings</span>
                      {catalogDomains.length > 0 ? (
                        <span className="riskDetail__mappingDomainPills">
                          {catalogDomains.map(([domain]) => (
                            <span
                              key={domain}
                              className="riskDetail__domainHighlight riskDetail__domainHighlight--inline"
                            >
                              {`${domain}`}
                              {/* {`${domain} ${percent}%`} */}
                            </span>
                          ))}
                        </span>
                      ) : (
                        <span className="riskDetail__mappingDomainValues">—</span>
                      )}
                    </p>
                  </div>
                </div>
              </section>

              <section
                className="riskDetail__section"
                aria-labelledby={`${baseId}-catalog-matches`}
              >
                <h3 id={`${baseId}-catalog-matches`} className="riskDetail__sectionTitle">
                  <Link2 size={16} strokeWidth={2} aria-hidden />
                  Catalog Risk Mappings
                </h3>
                {catalogMatches.length === 0 ? (
                  <p className="riskDetail__empty">
                    No catalog mappings met the minimum relevance threshold for this
                    risk.
                  </p>
                ) : (
                  <ol className="riskDetail__catalogList">
                    {catalogMatches.map((match) => (
                      <CatalogMatchCard key={match.riskId} match={match} />
                    ))}
                  </ol>
                )}
              </section>

              {/* Risk Analysis
              <section
                className="riskDetail__section"
                aria-labelledby={`${baseId}-risk-analysis`}
              >
                <h3 id={`${baseId}-risk-analysis`} className="riskDetail__sectionTitle">
                  <Brain size={16} strokeWidth={2} aria-hidden />
                  Risk Analysis
                </h3>
                <div className="riskDetail__analysisStack">
                  <AnalysisBlock
                    label="Risk identified"
                    text={risk.riskAnalysis.risk_identified}
                    icon={SearchCheck}
                  />
                  <AnalysisBlock
                    label="Article context"
                    text={risk.riskAnalysis.article_context}
                    icon={BookOpen}
                  />
                  <AnalysisBlock
                    label="Alignment reasoning"
                    text={risk.riskAnalysis.alignment_reasoning}
                    icon={Link2}
                  />
                </div>
              </section>
              */}

              {/* Model Self-Evaluation
              <section
                className="riskDetail__section"
                aria-labelledby={`${baseId}-model-eval`}
              >
                <h3 id={`${baseId}-model-eval`} className="riskDetail__sectionTitle">
                  <BarChart3 size={16} strokeWidth={2} aria-hidden />
                  Model Self-Evaluation
                </h3>
                <AnalysisBlock
                  label="Decision rationale"
                  text={risk.modelSelfEvaluation.decision_rationale}
                  icon={ClipboardList}
                />
              </section>
              */}
            </>
          ) : tab === "scores" ? (
            <>
              <section
                className="riskDetail__section riskDetail__section--overall"
                aria-labelledby={`${baseId}-overall-score`}
              >
                <div className="riskDetail__overallHead">
                  <h3
                    id={`${baseId}-overall-score`}
                    className="riskDetail__sectionTitle riskDetail__overallLabel"
                  >
                    <Gauge size={16} strokeWidth={2} aria-hidden />
                    Overall Accuracy Score
                  </h3>
                  <div className="riskDetail__overallRight">
                    <p className="riskDetail__overallValue">
                      {risk.scores.overall.value}/{risk.scores.overall.max}
                    </p>
                    <p className="riskDetail__overallConfidence">
                      {confidenceLabel(risk.confidence)}
                    </p>
                  </div>
                </div>
                <ScoreBar
                  value={risk.scores.overall.value}
                  max={risk.scores.overall.max}
                />
                <DetailText>{formatDisplayValue(risk.scores.justification.decision_rationale)}</DetailText>
              </section>

              <ul className="riskDetail__evidenceList riskDetail__evidenceList--scores">
                {risk.scores.metrics.map((metric) => (
                  <li key={metric.label} className="riskDetail__evidenceItem">
                    <div className="riskDetail__evidenceItemHead">
                      <div className="riskDetail__classCardHead">
                        <span className="riskDetail__classCardIcon" aria-hidden>
                          <ScoreMetricIcon label={metric.label} />
                        </span>
                        <h4 className="riskDetail__innerCardTitle">{metric.label}</h4>
                      </div>
                      <span className="riskDetail__evidenceStrength riskDetail__scoreMetricValue">
                        {metric.value}/{metric.max}
                      </span>
                    </div>
                    <Prose
                      text={metric.reasoning?.trim() || "—"}
                      className="riskDetail__evidenceText"
                    />
                  </li>
                ))}
              </ul>

              {/* Score Justification — content moved under Overall Accuracy Score
              <section
                className="riskDetail__section"
                aria-labelledby={`${baseId}-score-justification`}
              >
                <h3
                  id={`${baseId}-score-justification`}
                  className="riskDetail__sectionTitle"
                >
                  <ClipboardList size={16} strokeWidth={2} aria-hidden />
                  Score Justification
                </h3>
                <div className="riskDetail__analysisStack">
                  <AnalysisBlock
                    label="Overall decision"
                    iconLabel="Overall decision"
                    text={risk.scores.justification.decision_rationale}
                  />
                  {risk.scores.metrics.map((metric) => (
                    <AnalysisBlock
                      key={metric.label}
                      label={metric.label}
                      iconLabel={metric.label}
                      text={metric.reasoning ?? ""}
                    />
                  ))}
                </div>
              </section>
              */}
            </>
          ) : (
            <>
              <section
                className="riskDetail__section"
                aria-labelledby={`${baseId}-evidence-snippet`}
              >
                <h3 id={`${baseId}-evidence-snippet`} className="riskDetail__sectionTitle">
                  <Quote size={16} strokeWidth={2} aria-hidden />
                  Evidence Snippet
                </h3>
                <Prose
                  text={risk.evidence.snippet.trim() || "No snippet available."}
                  className="riskDetail__evidenceSnippet"
                />
              </section>

              <div className="riskDetail__dualColRow">
                <section
                  className="riskDetail__section"
                  aria-labelledby={`${baseId}-evidence-data`}
                >
                  <h3 id={`${baseId}-evidence-data`} className="riskDetail__sectionTitle">
                    <Database size={16} strokeWidth={2} aria-hidden />
                    Data to Identify Risk
                  </h3>
                  <DetailText>{formatDisplayValue(risk.evidence.dataToIdentifyRisk)}</DetailText>
                </section>

                <section
                  className="riskDetail__section"
                  aria-labelledby={`${baseId}-evidence-sources`}
                >
                  <h3 id={`${baseId}-evidence-sources`} className="riskDetail__sectionTitle">
                    <Link2 size={16} strokeWidth={2} aria-hidden />
                    Evidence Sources
                  </h3>
                  <DetailText>{formatDisplayValue(risk.evidence.sources)}</DetailText>
                </section>
              </div>

              {/* Evidence Breakdown
              <section
                className="riskDetail__section"
                aria-labelledby={`${baseId}-evidence-breakdown`}
              >
                <h3 id={`${baseId}-evidence-breakdown`} className="riskDetail__sectionTitle">
                  <Layers size={16} strokeWidth={2} aria-hidden />
                  Evidence Breakdown
                </h3>
                {risk.evidence.breakdown.length === 0 ? (
                  <p className="riskDetail__empty">No structured evidence breakdown.</p>
                ) : (
                  <ul className="riskDetail__evidenceList riskDetail__evidenceList--breakdown">
                    {orderEvidenceBreakdown(risk.evidence.breakdown).map(
                      ({ item, headingIndex }) => {
                        const HeadingIcon =
                          EVIDENCE_BREAKDOWN_ICONS[headingIndex] ?? AlertTriangle;
                        const headingLabel =
                          EVIDENCE_BREAKDOWN_HEADING_LABELS[headingIndex] ??
                          EVIDENCE_BREAKDOWN_HEADING_LABELS[0];
                        return (
                      <li
                        key={`${headingLabel}-${headingIndex}`}
                        className="riskDetail__evidenceItem"
                      >
                        <div className="riskDetail__evidenceItemHead">
                          <div className="riskDetail__classCardHead">
                            <span className="riskDetail__classCardIcon" aria-hidden>
                              <HeadingIcon size={16} strokeWidth={2} />
                            </span>
                            <h4 className="riskDetail__innerCardTitle">{headingLabel}</h4>
                          </div>
                          {item.strength?.trim() ? (
                            <span className="riskDetail__evidenceStrength">
                              {formatEvidenceStrength(item.strength)}
                            </span>
                          ) : null}
                        </div>
                        <Prose text={item.sourceText} className="riskDetail__evidenceText" />
                        <dl className="riskDetail__evidenceFacts">
                          <div className="riskDetail__evidenceFactRow">
                            <dt>Specificity</dt>
                            <dd className="riskDetail__evidenceFactValue">
                              {item.specificity?.trim()
                                ? formatEvidenceFactValue(item.specificity)
                                : "—"}
                            </dd>
                          </div>
                          <div className="riskDetail__evidenceFactRow">
                            <dt>Taxonomy alignment</dt>
                            <dd className="riskDetail__evidenceFactValue">
                              {item.taxonomyAlignment?.trim()
                                ? formatEvidenceFactValue(item.taxonomyAlignment)
                                : "—"}
                            </dd>
                          </div>
                        </dl>
                      </li>
                        );
                      },
                    )}
                  </ul>
                )}
              </section>
              */}
            </>
          )}
        </div>
      </article>
      {fieldEditSpec ? (
        <FieldEditDialog
          key={fieldEditSpec.key}
          spec={fieldEditSpec}
          onClose={() => setEditingKey(null)}
          onApply={handleFieldApply}
        />
      ) : null}
    </div>
  );
});

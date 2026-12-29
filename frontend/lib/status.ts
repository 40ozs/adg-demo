/**
 * The one status dictionary (D-ADG, priority 9): every status, severity or state word the application shows maps
 * to a tone and a label here, so the five vocabularies that grew up separately (finding badges, change badges,
 * `status-ok|warn|bad`, coverage badges with symbols, verdict classes) cannot disagree.
 *
 * Rules (design contract §6, D-ADG-5):
 * - **Success means a verified state**, never "nothing bad": low and informational severities are neutral, a
 *   verdict of "granted" or "no grant" is the engine's answer and neutral, and only a state the backend asserts as
 *   complete and current is success.
 * - **Tone is independent of order.** The documented sort orders (severity, alert state, run status, ...) are
 *   presentation orders in `lib/sort-orders.ts`; nothing here ranks anything, and nothing there colours anything.
 * - Text first: the label always carries the meaning; a symbol and a colour are redundant with it.
 * - A value the dictionary does not know is a warning that shows the raw value, so a new backend state is never
 *   quietly shown as fine.
 */

export type StatusTone = "danger" | "warning" | "neutral" | "success" | "info";

export interface Status {
  readonly tone: StatusTone;
  readonly label: string;
  /** A glyph kept where the application already had one (✓ ◐ ⊘ ✕); never the only carrier of the meaning. */
  readonly symbol?: string;
}

export type StatusDomain =
  | "severity"
  | "verdict"
  | "certainty"
  | "limitingLayer"
  | "scopeState"
  | "completeness"
  | "coverage"
  | "alertState"
  | "runStatus";

const s = (tone: StatusTone, label: string, symbol?: string): Status =>
  symbol === undefined ? { tone, label } : { tone, label, symbol };

const DICTIONARY: Readonly<Record<StatusDomain, Readonly<Record<string, Status>>>> = {
  // The rule's assigned severity. Low and informational are neutral: a finding is not "ok".
  severity: {
    critical: s("danger", "critical"),
    high: s("danger", "high"),
    medium: s("warning", "medium"),
    low: s("neutral", "low"),
    informational: s("neutral", "informational"),
    info: s("neutral", "info"),
  },
  // The engine's answer, as text. Indeterminate is "unknown", not a value.
  verdict: {
    granted: s("neutral", "granted"),
    denied: s("neutral", "denied"),
    no_grant: s("neutral", "no grant"),
    indeterminate: s("warning", "indeterminate", "⚠"),
  },
  // How exactly the engine bounds the answer; anything but "certain" qualifies it.
  certainty: {
    certain: s("neutral", "certain"),
    at_most: s("warning", "at most"),
    at_least: s("warning", "at least"),
    uncertain: s("warning", "uncertain"),
  },
  // Which ACL layer narrowed the right. A labelled facet, never a colour.
  limitingLayer: {
    both: s("neutral", "share and NTFS"),
    smb_share: s("neutral", "share"),
    ntfs: s("neutral", "NTFS"),
    none: s("neutral", "none"),
    unknown: s("warning", "unknown"),
  },
  // A collector scope's latest attempt.
  scopeState: {
    collected: s("neutral", "Collected", "✓"),
    partial: s("warning", "Partial", "◐"),
    unavailable: s("warning", "Unavailable", "⊘"),
    failed: s("danger", "Failed", "✕"),
    running: s("neutral", "Running", "…"),
  },
  // A scope's collection state. Complete is neutral (owner, final fixes): a finished result is not good news; partial warns, failed is danger.
  completeness: {
    complete: s("neutral", "complete", "✓"),
    partial: s("warning", "partial", "◐"),
    none: s("warning", "none", "∅"),
    in_progress: s("neutral", "in progress", "…"),
  },
  // The overall coverage verdict beside a count.
  coverage: {
    complete: s("neutral", "Complete", "✓"),
    partial: s("warning", "Partial", "◐"),
    incomplete: s("warning", "Incomplete", "⚠"),
    none: s("warning", "Nothing collected", "∅"),
  },
  alertState: {
    open: s("warning", "open"),
    notice: s("info", "notice"),
    resolved: s("neutral", "resolved"),
  },
  // A scan run's outcome.
  runStatus: {
    failed: s("danger", "failed", "✕"),
    partial: s("warning", "partial", "◐"),
    running: s("neutral", "running", "…"),
    succeeded: s("neutral", "succeeded", "✓"),
  },
};

/** The status of `value` in `domain`; an unknown value is a warning that names it. */
export function statusOf(domain: StatusDomain, value: string): Status {
  return Object.hasOwn(DICTIONARY[domain], value)
    ? (DICTIONARY[domain][value] as Status)
    : { tone: "warning", label: value, symbol: "?" };
}

/**
 * The tone as the application's CSS class suffix (`status-bad`, `status-warn`, `status-ok`, `status-neutral`,
 * `status-info`), for the markup that predates enterprise-ui's Badge.
 */
export const LEGACY_TONE = {
  danger: "bad",
  warning: "warn",
  success: "ok",
  neutral: "neutral",
  info: "info",
} as const satisfies Record<StatusTone, string>;

export type LegacyTone = (typeof LEGACY_TONE)[StatusTone];

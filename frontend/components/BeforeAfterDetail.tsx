import type { JSX, ReactNode } from "react";

export interface BeforeAfterRow {
  readonly term: string;
  readonly before: ReactNode;
  readonly after: ReactNode;
}

/**
 * A fixed set of attributes of ONE record, shown at two moments (D-ADG: an exempt "structured detail display").
 *
 * Not a table: the rows are the attributes of one thing, not records to order, so there is nothing to sort and no
 * sort control is offered. Each attribute is a term with its two readings named in words ("Before", "After").
 */
export function BeforeAfterDetail({
  label,
  beforeLabel = "Before",
  afterLabel = "After",
  rows,
}: {
  label: string;
  beforeLabel?: string;
  afterLabel?: string;
  rows: readonly BeforeAfterRow[];
}): JSX.Element {
  return (
    <section aria-label={label} className="comparison">
      <p className="comparison-title">
        <strong>{label}</strong>
      </p>
      <dl className="comparison-rows">
        {rows.map((row) => (
          <div key={row.term} className="comparison-row" role="group" aria-label={row.term}>
            <dt>{row.term}</dt>
            <dd>
              <span className="comparison-side">{beforeLabel}</span> {row.before}
            </dd>
            <dd>
              <span className="comparison-side">{afterLabel}</span> {row.after}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

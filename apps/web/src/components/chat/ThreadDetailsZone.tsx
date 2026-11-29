import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/** A zone of the session overview: a small title over rows, split from the next by a hairline. */
export function ThreadDetailsZone({
  id,
  title,
  titleAside,
  children,
}: {
  id: string;
  title: string;
  /** Right-aligned text in the title line, for a count or a short summary. */
  titleAside?: ReactNode;
  children: ReactNode;
}) {
  const headingId = `thread-details-${id}-heading`;
  return (
    <section className="ade-details-zone" aria-labelledby={headingId} data-thread-details-zone={id}>
      <div className="ade-details-zone__h">
        <h3 id={headingId} className="ade-details-zone__title">
          {title}
        </h3>
        {titleAside ? <span className="ade-details-zone__aside">{titleAside}</span> : null}
      </div>
      <div className="ade-details-zone__b">{children}</div>
    </section>
  );
}

/** One row: icon, label, then a value pinned to the right. A row with `onClick` is a button. */
export function ThreadDetailsZoneRow({
  icon,
  label,
  value,
  tooltip,
  onClick,
  disabled,
  ariaLabel,
  className,
}: {
  icon: ReactNode;
  label: ReactNode;
  value?: ReactNode;
  /** Full text shown on hover, for a value that is cut short. */
  tooltip?: string | undefined;
  onClick?: ((event: React.MouseEvent<HTMLElement>) => void) | undefined;
  disabled?: boolean | undefined;
  ariaLabel?: string | undefined;
  className?: string | undefined;
}) {
  const content = (
    <>
      <span className="ade-details-row__icon" aria-hidden>
        {icon}
      </span>
      <span className="ade-details-row__label">{label}</span>
      {value === undefined ? null : <span className="ade-details-row__value">{value}</span>}
    </>
  );
  const row =
    onClick === undefined ? (
      <div className={cn("ade-details-row", className)}>{content}</div>
    ) : (
      <button
        type="button"
        className={cn("ade-details-row ade-details-row--action ade-touch-target", className)}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={onClick}
      >
        {content}
      </button>
    );
  if (tooltip === undefined) return row;
  return (
    <Tooltip>
      <TooltipTrigger render={row} />
      <TooltipPopup side="top" className="max-w-96 break-words">
        {tooltip}
      </TooltipPopup>
    </Tooltip>
  );
}

/** The quiet line a zone shows when it has nothing, cannot read, or failed. */
export function ThreadDetailsZoneNote({
  children,
  tone = "muted",
}: {
  children: ReactNode;
  tone?: "muted" | "error";
}) {
  return (
    <p className={cn("ade-details-note", tone === "error" && "ade-details-note--error")}>
      {children}
    </p>
  );
}

/** A 12px muted line that names a group of rows inside a zone. */
export function ThreadDetailsZoneSubhead({ children }: { children: ReactNode }) {
  return <p className="ade-details-subhead">{children}</p>;
}

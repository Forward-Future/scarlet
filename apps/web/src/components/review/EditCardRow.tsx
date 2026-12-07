import type { ReactNode } from "react";

/** The same label column for the comparison, the editor's check and any one-sided description. */
export function EditCardRow({ label, children }: { label: string; children: ReactNode }) {
  return <div className="edit-card-row" data-label={label}>
    <span className="edit-card-label">{label}</span>
    {children}
  </div>;
}

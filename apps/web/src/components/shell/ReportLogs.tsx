/** The same per-report choice on the full form and beside one-click reports. */
export function ReportLogs({ checked, onChange, disabled, compact }: {
  checked: boolean; onChange(checked: boolean): void; disabled?: boolean; compact?: boolean;
}) {
  return (
    <label className={`inline-flex items-center cursor-pointer whitespace-nowrap ${compact ? "gap-1 text-[12px] text-muted" : "gap-2 text-[13px] text-fg"}`}
      title={compact ? "Include diagnostic logs, recent errors and system details" : undefined}
      onClick={e => e.stopPropagation()}>
      <input type="checkbox" className="accent-hi cursor-pointer" checked={checked} disabled={disabled}
        onChange={e => onChange(e.currentTarget.checked)} />
      {compact ? "Include logs" : "Include diagnostic logs"}
    </label>
  );
}

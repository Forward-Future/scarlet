export function ConnectionState({ connected }: { connected: boolean }) {
  return <span className="flex min-w-0 items-center gap-2.5">
    <span aria-hidden className={`size-2 shrink-0 rounded-full ${connected ? "bg-ok" : "bg-dim"}`} />
    <span className="break-words min-w-0">{connected ? "Connected" : "Not connected"}</span>
  </span>;
}

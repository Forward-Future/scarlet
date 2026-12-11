import type { AgentId } from "@scarlet/shared";
import claudeLogo from "../../assets/providers/claude.svg";
import geminiLogo from "../../assets/providers/gemini.svg";
import lmstudioLogo from "../../assets/providers/lmstudio.svg";
import ollamaLogo from "../../assets/providers/ollama.svg";
import openaiLogo from "../../assets/providers/openai.svg";
import openrouterLogo from "../../assets/providers/openrouter.svg";
import { AGENT_LABEL } from "../../stores/hosts";
import { Icon } from "../ui/primitives";

export type ModelScope = AgentId | "favorites" | "all";

const logos: Record<Exclude<AgentId, "api" | "custom" | "opencode">, string> = {
  claude: claudeLogo, codex: openaiLogo, gemini: geminiLogo, ollama: ollamaLogo, lmstudio: lmstudioLogo, openrouter: openrouterLogo,
};

export function ModelProviders<T extends ModelScope>({ providers, active, onChange, compact = false, warnProviders }: {
  providers: T[]; active?: T; onChange: (value: T) => void; compact?: boolean; warnProviders?: readonly T[];
}) {
  const labels = { ...AGENT_LABEL, favorites: "Favorites", all: "All" };
  return (
    <div aria-label="Providers" role="group" className={compact
      ? "flex shrink-0 flex-col items-center gap-1 border-r border-line bg-bg/50 p-1.5"
      : "flex flex-wrap gap-1 border-b border-line pb-3"}>
      {providers.map(id => {
        const label = labels[id];
        const warn = warnProviders?.includes(id);
        return <button key={id} type="button" title={warn ? `${label} · Not signed in` : label} aria-label={label} aria-description={warn ? "Not signed in" : undefined} aria-pressed={active === id}
          className={`inline-flex items-center justify-center gap-2 rounded-md hover:bg-raised hover:text-fg focus-visible:bg-raised ${active === id ? "bg-raised text-fg" : "text-muted"} ${compact ? "size-8" : "px-3 py-2 text-[13px]"}`}
          onClick={() => onChange(id)}>
          <ProviderIcon id={id} />
          {!compact && label}
          {!compact && warn && <span className="size-1.5 rounded-full bg-warn" aria-hidden />}
        </button>;
      })}
    </div>
  );
}

export function ProviderIcon({ id, size = 16 }: { id: ModelScope; size?: number }) {
  if (id === "all") return null;
  if (id === "favorites") return <Icon name="star" size={size} />;
  if (id === "opencode") return <svg aria-hidden width={size} height={size} viewBox="0 0 16 16" className="shrink-0" fill="currentColor">
    <path fillRule="evenodd" d="M2 1h12v14H2zm3 3v8h6V4z" /><path opacity=".5" d="M5 7h6v5H5z" />
  </svg>;
  if (id === "api") return <span aria-hidden className="font-mono font-semibold text-[11px] leading-none">{"{}"}</span>;
  // A custom endpoint is whatever server the editor named: a plain link, not anyone's logo.
  if (id === "custom") return <span aria-hidden className="inline-flex shrink-0"><Icon name="link" size={size} /></span>;
  return <img src={logos[id]} alt="" width={size} height={size} style={{ width: size, height: size }} className="shrink-0" />;
}

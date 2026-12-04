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

const logos: Partial<Record<Exclude<AgentId, "api" | "custom">, string>> = {
  claude: claudeLogo, codex: openaiLogo, gemini: geminiLogo, ollama: ollamaLogo, lmstudio: lmstudioLogo, openrouter: openrouterLogo,
};

export function ModelProviders<T extends ModelScope>({ providers, active, onChange, compact = false }: {
  providers: T[]; active?: T; onChange: (value: T) => void; compact?: boolean;
}) {
  const labels = { ...AGENT_LABEL, favorites: "Favorites", all: "All" };
  return (
    <div aria-label="Providers" role="group" className={compact
      ? "flex shrink-0 flex-col items-center gap-1 border-r border-line bg-bg/50 p-1.5"
      : "flex flex-wrap gap-1 border-b border-line pb-3"}>
      {providers.map(id => {
        const label = labels[id];
        return <button key={id} type="button" title={label} aria-label={label} aria-pressed={active === id}
          className={`inline-flex items-center justify-center gap-2 rounded-md hover:bg-raised hover:text-fg focus-visible:bg-raised ${active === id ? "bg-raised text-fg" : "text-muted"} ${compact ? "size-8" : "px-3 py-2 text-[13px]"}`}
          onClick={() => onChange(id)}>
          <ProviderIcon id={id} />
          {!compact && label}
        </button>;
      })}
    </div>
  );
}

export function ProviderIcon({ id, size = 16 }: { id: ModelScope; size?: number }) {
  if (id === "all") return null;
  if (id === "favorites") return <Icon name="star" size={size} />;
  if (id === "api") return <span aria-hidden className="font-mono font-semibold text-[11px] leading-none">{"{}"}</span>;
  // A custom endpoint is whatever server the editor named: a plain link, not anyone's logo.
  if (id === "custom") return <span aria-hidden className="inline-flex shrink-0"><Icon name="link" size={size} /></span>;
  const logo = logos[id];
  // DeepSeek and MiniMax have no mark here yet: their initials stand for them.
  if (!logo) {
    return <span aria-hidden className="inline-flex shrink-0 items-center justify-center rounded-sm bg-raised font-semibold"
      style={{ width: size, height: size, fontSize: Math.max(7, size * 0.45) }}>{id === "deepseek" ? "DS" : "MM"}</span>;
  }
  return <img src={logo} alt="" width={size} height={size} style={{ width: size, height: size }} className="shrink-0" />;
}

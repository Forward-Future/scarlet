import { chooseListener, chooseWatcher, hearingModels, listenerKey, watchingModels, type AgentId, type Listener } from "@scarlet/shared";
import { AGENT_LABEL, useHostsStore } from "../../stores/hosts";
import { PreferenceSelect } from "../ui/PreferenceSelect";
import { Icon, InlineError, type IconName } from "../ui/primitives";
import { ManageSignIn } from "./ModelSettings";
import { useServerSetting } from "./useServerSetting";

interface HelperSpec {
  setting: "listening" | "watching";
  headingId: string;
  selectId: string;
  icon: IconName;
  title: string;
  subtitle: string;
  selectLabel: string;
  listModels: typeof hearingModels;
  chooseModel: typeof chooseListener;
  offLine: string;
  missingLine: (name: string) => string;
  activeLine: (name: string) => string;
  loadingLine: string;
  noneLine: string;
}

const HEARING_SPEC: HelperSpec = {
  setting: "listening",
  headingId: "hearing-heading",
  selectId: "hearing-model",
  icon: "audio",
  title: "Hearing",
  subtitle: "Which model hears the sound for models that can’t.",
  selectLabel: "Hearing model",
  listModels: hearingModels,
  chooseModel: chooseListener,
  offLine: "Off: models that can’t hear read the transcript and a picture of the sound instead.",
  missingLine: name => `${name} isn’t signed in, so nothing hears for now. Sign in again or choose another model.`,
  activeLine: name => `${name} hears the sound for models that can’t, so Scarlet catches a stumble or a clipped word the transcript misses.`,
  loadingLine: "Looking for models that can hear…",
  noneLine: "No model here can hear. Sign in to Gemini so Scarlet hears cuts instead of only reading the transcript.",
};

const VISION_SPEC: HelperSpec = {
  setting: "watching",
  headingId: "vision-heading",
  selectId: "vision-model",
  icon: "film",
  title: "Vision",
  subtitle: "Which model watches video for models that can’t.",
  selectLabel: "Vision model",
  listModels: watchingModels,
  chooseModel: chooseWatcher,
  offLine: "Off: models that can’t watch video look at still frames and the transcript instead.",
  missingLine: name => `${name} isn’t signed in, so nothing watches video for now. Sign in again or choose another model.`,
  activeLine: name => `${name} watches video for models that can’t, so Scarlet sees how cuts, graphics and demos play with sound.`,
  loadingLine: "Looking for models that watch video…",
  noneLine: "No model here watches video. Sign in to Gemini so Scarlet can watch how the edit plays.",
};

function HelperModelSettings({ spec, onSignIn }: { spec: HelperSpec; onSignIn?: () => void }) {
  const { hosts, status } = useHostsStore();
  const { value, busy, error, choose } = useServerSetting(spec.setting);
  if (!value) return error ? <InlineError>{error}</InlineError> : null;
  const agents = hosts.filter(h => h.online).flatMap(h => h.agents);
  const nameOf = (l: Listener) => l.agent === "gemini" && !l.model ? "Gemini"
    : agents.find(a => a.id === l.agent)?.modelLabels?.[l.model ?? ""] ?? l.model ?? AGENT_LABEL[l.agent as AgentId];
  const models = spec.listModels(agents);
  const picked = value !== "auto" && value !== "off" ? value : undefined;
  const missing = picked && !models.some(l => listenerKey(l) === picked);
  // A model that isn't signed in now goes by the name it was saved under; one saved with no name of its own goes by its maker's.
  const savedName = (key: string) => {
    const [agent = "", ...rest] = key.split(":");
    const model = rest.join(":");
    return model && model !== "default" ? model : AGENT_LABEL[agent as AgentId] ?? agent;
  };
  const pickedName = picked && (missing ? savedName(picked) : nameOf(models.find(l => listenerKey(l) === picked)!));
  const options = [
    { value: "auto", label: "Automatic" },
    ...models.map(l => ({ value: listenerKey(l) as string, label: nameOf(l) })),
    ...(missing ? [{ value: picked, label: `${pickedName} (not signed in)` }] : []),
    { value: "off", label: "Off" },
  ];
  const chosen = spec.chooseModel(agents, value);
  const signIn = <ManageSignIn onSignIn={onSignIn} />;
  return (
    <section className="card transcription-preferences check-in-preferences" aria-labelledby={spec.headingId}>
      <div className="transcription-header">
        <div className="transcription-heading">
          <span className="transcription-glyph"><Icon name={spec.icon} size={22} /></span>
          <div>
            <h2 id={spec.headingId}>{spec.title}</h2>
            <p>{spec.subtitle}</p>
          </div>
        </div>
        <div className="min-w-0">
          <label className="label" htmlFor={spec.selectId}>{spec.selectLabel}</label>
          <PreferenceSelect id={spec.selectId} value={value} disabled={busy} options={options} onChange={next => void choose(next)}
            valueLabel={value === "auto" && chosen ? `Automatic · ${nameOf(chosen)}` : undefined} />
        </div>
      </div>
      {/* One span: the status line lays its children out side by side, and this is one sentence. */}
      <p className="transcription-status text-muted"><span>{
        value === "off" ? spec.offLine
        : missing ? <>{spec.missingLine(pickedName!)} {signIn}</>
        : chosen ? spec.activeLine(nameOf(chosen))
        : status === "loading" ? spec.loadingLine
        : <>{spec.noneLine} {signIn}</>
      }</span></p>
      {error && <InlineError>{error}</InlineError>}
    </section>
  );
}

/**
 * Which model hears audio for models that can't hear (Claude, most of Codex's): Automatic, the best one signed
 * in; one the editor picks; or Off. Saved for every project (`settings.listening`).
 */
export function ListeningSettings({ onSignIn }: { onSignIn?: () => void } = {}) {
  return <HelperModelSettings spec={HEARING_SPEC} onSignIn={onSignIn} />;
}

/**
 * Which model watches video for models that can't watch (Claude, Codex, local models): Automatic, the best one
 * signed in; one the editor picks; or Off. Saved for every project (`settings.watching`).
 */
export function VisionSettings({ onSignIn }: { onSignIn?: () => void } = {}) {
  return <HelperModelSettings spec={VISION_SPEC} onSignIn={onSignIn} />;
}

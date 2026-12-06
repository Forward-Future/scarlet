import { chooseListener, chooseWatcher, hearingModels, listenerKey, watchingModels, type AgentId, type Listener } from "@scarlet/shared";
import { AGENT_LABEL, useHostsStore } from "../../stores/hosts";
import { ProviderIcon } from "../agent/ModelProviders";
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
  selectLabel: "Hearing model",
  listModels: hearingModels,
  chooseModel: chooseListener,
  offLine: "Off: models that can’t hear read the transcript and a picture of the sound instead.",
  missingLine: name => `${name} isn’t available, so nothing hears for now. Sign in again or choose another model.`,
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
  selectLabel: "Vision model",
  listModels: watchingModels,
  chooseModel: chooseWatcher,
  offLine: "Off: models that can’t watch video look at still frames and the transcript instead.",
  missingLine: name => `${name} isn’t signed in, so nothing watches video for now. Sign in again or choose another model.`,
  activeLine: name => `${name} watches video for models that can’t, so Scarlet sees how cuts, graphics and demos play with sound.`,
  loadingLine: "Looking for models that watch video…",
  noneLine: "No model here watches video. Sign in to Gemini so Scarlet can watch how the edit plays.",
};

type HelperState = ReturnType<typeof useServerSetting<"listening" | "watching">>;

function HelperModelRow({ spec, state, onSignIn }: { spec: HelperSpec; state: HelperState; onSignIn?: () => void }) {
  const { hosts, status } = useHostsStore();
  const { value, busy, error, choose } = state;
  if (!value) return error ? <li className="task-model-row-error"><InlineError>{error}</InlineError></li> : null;
  const agents = hosts.filter(h => h.online).flatMap(h => h.agents);
  const nameOf = (l: Listener) => l.agent === "gemini" && !l.model ? "Gemini"
    : agents.find(a => a.id === l.agent)?.modelLabels?.[l.model ?? ""] ?? l.model ?? AGENT_LABEL[l.agent as AgentId];
  const models = spec.listModels(agents);
  const picked = value !== "auto" && value !== "off" ? value : undefined;
  const missing = Boolean(picked && !models.some(l => listenerKey(l) === picked));
  // A model that isn't signed in now goes by the name it was saved under; one saved with no name of its own goes by its maker's.
  const savedAgent = (key: string): AgentId | undefined => {
    const id = key.split(":")[0] ?? "";
    return Object.hasOwn(AGENT_LABEL, id) ? id as AgentId : undefined;
  };
  const savedName = (key: string) => {
    const [agent = "", ...rest] = key.split(":");
    const model = rest.join(":");
    return model && model !== "default" ? model : AGENT_LABEL[agent as AgentId] ?? agent;
  };
  const pickedName = picked && (missing ? savedName(picked) : nameOf(models.find(l => listenerKey(l) === picked)!));
  const chosen = spec.chooseModel(agents, value);
  const options = [
    { value: "auto", label: "Automatic" },
    ...models.map((l, i) => ({
      value: listenerKey(l) as string,
      label: nameOf(l),
      icon: <ProviderIcon id={l.agent as AgentId} size={13} />,
      divider: i === 0,
    })),
    ...(missing && picked ? [{
      value: picked,
      label: `${pickedName} (not signed in)`,
      icon: savedAgent(picked) ? <ProviderIcon id={savedAgent(picked)!} size={13} /> : undefined,
      divider: models.length === 0,
    }] : []),
    { value: "off", label: "Off", divider: true },
  ];
  const triggerLabel = value === "auto"
    ? (chosen ? nameOf(chosen) : status === "loading" ? "…" : "None")
    : undefined;
  const triggerTitle = value === "auto" && chosen
    ? `Automatic · ${nameOf(chosen)}`
    : missing ? `${pickedName} (not signed in)` : undefined;
  const triggerAgent = chosen?.agent ?? (missing && picked ? savedAgent(picked) : undefined);
  const triggerIcon = triggerAgent ? <ProviderIcon id={triggerAgent as AgentId} size={13} /> : null;
  const triggerClass = missing ? "is-warn" : (value === "off" || !chosen) ? "is-muted" : undefined;
  const signIn = <ManageSignIn onSignIn={onSignIn} />;

  return (
    <li className="task-model-row task-model-helper" data-helper={spec.setting} aria-labelledby={spec.headingId}>
      <div className="task-model-text">
        <div className="task-model-helper-head">
          <span className="task-model-helper-icon"><Icon name={spec.icon} size={14} /></span>
          <span id={spec.headingId} className="task-model-helper-name">{spec.title}</span>
        </div>
        <p className={`task-model-helper-status${missing ? " is-warn" : ""}`}>
          {value === "off" ? spec.offLine
            : missing ? <>{spec.missingLine(pickedName!)} {signIn}</>
            : chosen ? spec.activeLine(nameOf(chosen))
            : status === "loading" ? spec.loadingLine
            : <>{spec.noneLine} {signIn}</>}
        </p>
      </div>
      <div className="task-model-pick">
        <PreferenceSelect
          id={spec.selectId}
          label={spec.selectLabel}
          value={value}
          disabled={busy}
          options={options}
          onChange={next => void choose(next)}
          valueLabel={triggerLabel}
          valueIcon={triggerIcon}
          className={triggerClass}
          title={triggerTitle}
        />
      </div>
      {error && <div className="task-model-row-error"><InlineError>{error}</InlineError></div>}
    </li>
  );
}

/**
 * Hearing and Vision rows inside Settings → Models › Task models: which models hear audio and watch video
 * for models that can't. Saved for every project (`settings.listening`, `settings.watching`).
 */
export function MediaModelRows({ listening, watching, onSignIn }: {
  listening: HelperState;
  watching: HelperState;
  onSignIn?: () => void;
}) {
  return (
    <>
      <HelperModelRow spec={HEARING_SPEC} state={listening} onSignIn={onSignIn} />
      <HelperModelRow spec={VISION_SPEC} state={watching} onSignIn={onSignIn} />
    </>
  );
}

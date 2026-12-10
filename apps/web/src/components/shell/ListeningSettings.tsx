import { chooseImageGenerator, chooseListener, chooseWatcher, hearingModels, imageGenerationModels, imageGeneratorForAgent, listenerKey, mediaModelKey, mediaModelProfiles, watchingModels, type AgentId, type Listener } from "@scarlet/shared";
import { AGENT_LABEL, onlineAgents, useHostsStore } from "../../stores/hosts";
import { modelChoices, type ModelChoice } from "../../stores/modelPicker";
import { ModelSelectorPicker, type ModelPickerSpecialOption } from "../agent/ModelSelectorPicker";
import { Icon, InlineError, type IconName } from "../ui/primitives";
import { ManageSignIn } from "./ModelSettings";
import { useServerSetting } from "./useServerSetting";

interface HelperSpec {
  setting: "listening" | "watching" | "imageGeneration";
  headingId: string;
  selectId: string;
  icon: IconName;
  title: string;
  selectLabel: string;
  allowOff?: boolean;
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
  noneLine: "No model here can hear. Refresh models or sign in to an account that supports audio.",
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
  noneLine: "No Vision model is available. Refresh models or sign in to an account that supports video review.",
};

const IMAGE_GENERATION_SPEC: HelperSpec = {
  setting: "imageGeneration",
  headingId: "image-generation-heading",
  selectId: "image-generation-model",
  icon: "image",
  title: "Image generation",
  selectLabel: "Image generation helper",
  allowOff: true,
  listModels: imageGenerationModels,
  chooseModel: chooseImageGenerator,
  offLine: "Off: Scarlet only uses your footage, web captures, and drawn motion graphics.",
  missingLine: name => `Sign in to Gemini to use ${name}, or choose another option.`,
  activeLine: name => `${name} generates custom illustrations, transparent props, and concept visuals when an edit calls for one.`,
  loadingLine: "Looking for image-generation helpers…",
  noneLine: "Sign in to Gemini to generate images with Nano Banana.",
};

type HelperState = ReturnType<typeof useServerSetting<"listening" | "watching" | "imageGeneration">>;

function HelperModelRow({ spec, state, onSignIn }: { spec: HelperSpec; state: HelperState; onSignIn?: () => void }) {
  const { hosts, customOpenaiModels, customClaudeModels, customGeminiModels, status } = useHostsStore();
  const { value: setting, error, choose } = state;
  if (!setting) return error ? <li className="task-model-row-error"><InlineError>{error}</InlineError></li> : null;
  const value = mediaModelKey(setting);
  const tuning = typeof setting === "string" ? undefined : setting;
  const online = onlineAgents(hosts, customOpenaiModels, customClaudeModels, customGeminiModels);
  const rawAgents = hosts.filter(h => h.online).flatMap(h => h.agents);
  const generating = spec.setting === "imageGeneration";
  const allChoices = generating ? [] : modelChoices(online);
  const nameOf = (l: Listener) => l.label ?? (l.agent === "gemini" && !l.model ? "Gemini"
    : rawAgents.find(a => a.id === l.agent)?.modelLabels?.[l.model ?? ""] ?? l.model ?? AGENT_LABEL[l.agent as AgentId]);
  const chosen = spec.chooseModel(rawAgents, value);
  const models = spec.listModels(rawAgents);
  const choices: ModelChoice[] = models.map(l => {
    const existing = allChoices.find(c => c.agent === l.agent && c.model === l.model);
    // Image choices name the generator, but its session supplies the available effort and speed options.
    const runner = generating && chosen?.agent === l.agent ? chosen : l;
    const profiles = mediaModelProfiles(rawAgents, runner, spec.chooseModel);
    const defaultEffort = profiles[0]?.defaultEffort;
    const label = nameOf(l);
    return {
      key: generating ? listenerKey(l) : `${l.agent}:${l.model ?? ""}`,
      imageGenerator: generating,
      agent: l.agent as AgentId,
      model: l.model,
      name: label,
      label,
      ...existing,
      profiles,
      defaultEffort: profiles.every(p => p.defaultEffort === defaultEffort) ? defaultEffort : undefined,
    };
  });
  const helperAgents = online.filter(a => choices.some(c => c.agent === a.id));
  // Older settings named the session that called the generator. Keep that route until the editor changes it.
  const picked = value === "auto" || value === "off" ? undefined
    : generating && chosen ? listenerKey({ agent: chosen.agent }) : value;
  const missing = Boolean(picked && status !== "loading" && !models.some(l => listenerKey(l) === picked));
  // A model that isn't signed in now goes by the name it was saved under; one saved with no name of its own goes by its maker's.
  const savedAgent = (key: string): AgentId | undefined => {
    const id = key.split(":")[0] ?? "";
    return Object.hasOwn(AGENT_LABEL, id) ? id as AgentId : undefined;
  };
  const savedName = (key: string) => {
    const [agent = "", ...rest] = key.split(":");
    const model = rest.join(":");
    if (generating) return imageGeneratorForAgent(agent)?.label ?? "Image generator";
    return model && model !== "default" ? model : AGENT_LABEL[agent as AgentId] ?? agent;
  };
  const unavailable = missing && picked ? allChoices.find(c => c.key === picked) : undefined;
  const missingRunner = generating && missing && picked && models.some(l => l.agent === savedAgent(picked));
  const missingStatus = unavailable || missingRunner ? "unavailable" : "not signed in";
  const pickedName = missingRunner ? "Previous selection" : missing && picked ? unavailable?.name ?? savedName(picked) : undefined;
  const autoChosen = spec.chooseModel(rawAgents, "auto");
  const pickerValue = generating ? picked ?? value : value.replace(/:default$/, ":");
  const leadingOptions: readonly ModelPickerSpecialOption[] = [
    { value: "auto", label: "Automatic", description: autoChosen ? nameOf(autoChosen) : "Best available" },
    ...(spec.allowOff ? [{ value: "off", label: "Off", description: "Don’t generate images" }] : []),
  ];
  const triggerLabel = value === "auto"
    ? (chosen ? nameOf(chosen) : status === "loading" ? "…" : "None")
    : value === "off" ? "Off" : undefined;
  const triggerTitle = value === "auto"
    ? (chosen ? `Automatic · ${nameOf(chosen)}` : "Automatic")
    : missing ? `${pickedName} (${missingStatus})` : undefined;
  const triggerAgent = value === "off"
    ? null
    : ((chosen?.agent ?? (missing && picked ? savedAgent(picked) : undefined)) as AgentId | undefined) ?? null;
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
            : missingRunner ? "The previous selection is unavailable. Choose an image generator."
            : unavailable ? `${unavailable.name} is no longer available for ${spec.title}. Refresh models or choose another model.`
            : missing ? <>{spec.missingLine(pickedName!)} {signIn}</>
            : chosen?.sampledVision ? `${nameOf(chosen)} reviews timestamped frames with matching sound. It can miss motion between frames.`
            : chosen ? spec.activeLine(nameOf(chosen))
            : status === "loading" ? spec.loadingLine
            : <>{spec.noneLine} {signIn}</>}
        </p>
      </div>
      <div className="task-model-pick">
        <ModelSelectorPicker
          id={spec.selectId}
          label={spec.selectLabel}
          value={pickerValue}
          effort={tuning?.effort}
          serviceTier={tuning?.serviceTier}
          choices={choices}
          agents={helperAgents}
          missing={missing && picked ? { agent: savedAgent(picked), name: pickedName!, status: missingStatus } : undefined}
          leadingOptions={leadingOptions}
          triggerLabel={triggerLabel}
          triggerAgent={triggerAgent}
          triggerTitle={triggerTitle}
          muted={value === "off" || (!missing && !chosen)}
          warn={missing}
          onChange={({ model, ...options }) => {
            if (model === "auto" || (spec.allowOff && model === "off")) return void choose(model);
            const choice = choices.find(c => c.key === model);
            if (!choice) return;
            // Tuning a previously saved session must not switch it to a different one.
            const key = generating && model === picked ? value : listenerKey(choice);
            void choose(options.effort || options.serviceTier ? { model: key, ...options } : key);
          }}
        />
      </div>
      {error && <div className="task-model-row-error"><InlineError>{error}</InlineError></div>}
    </li>
  );
}

/**
 * Hearing, Vision, and Image generation rows inside Settings → Models › Task models.
 * Saved for every project (`settings.listening`, `settings.watching`, `settings.imageGeneration`).
 */
export function MediaModelRows({ listening, watching, imageGeneration, onSignIn }: {
  listening: HelperState;
  watching: HelperState;
  imageGeneration?: HelperState;
  onSignIn?: () => void;
}) {
  return (
    <>
      <HelperModelRow spec={HEARING_SPEC} state={listening} onSignIn={onSignIn} />
      <HelperModelRow spec={VISION_SPEC} state={watching} onSignIn={onSignIn} />
      {imageGeneration && <HelperModelRow spec={IMAGE_GENERATION_SPEC} state={imageGeneration} onSignIn={onSignIn} />}
    </>
  );
}

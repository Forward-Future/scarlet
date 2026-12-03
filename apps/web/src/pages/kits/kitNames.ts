import type { KitKind, KitPreference } from "@scarlet/shared";

export const kinds: Record<KitKind, { one: string; many: string }> = {
  skill: { one: "Skill", many: "Skills" },
  style: { one: "Style", many: "Styles" },
  transition: { one: "Transition", many: "Transitions" },
  lut: { one: "LUT", many: "LUTs" },
};
/** As the settings themselves are named. */
export const preferenceNames: Record<KitPreference, string> = {
  defaultStyle: "Default style",
  talkingToYou: "Talking to you",
  checkIn: "Ask me to check",
  cutsAsItGoes: "Show a pass’s cuts as it goes",
  learningChecks: "Offer rules",
  taskModels: "Task models",
};

/** An item as it is called in a message. */
export const kitItemName = ({ kind, name }: { kind: KitKind; name: string }) => kind === "skill" ? `/${name}` : kind === "style" ? `@${name}` : name;

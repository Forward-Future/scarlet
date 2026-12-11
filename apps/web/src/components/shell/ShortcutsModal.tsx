import { useEffect } from "react";
import { useInRouterContext, useNavigate } from "react-router-dom";
import { isTextEntry } from "../../lib/hotkeys";
import { usePlayerStore, type SpeedUpRate } from "../../stores/player";
import {
  ACTION_BY_ID,
  bindingTokens,
  DEFAULT_STEP_BACK_MS,
  isMacPlatform,
  OPEN_SETTINGS_BINDING,
  REPORT_PROBLEM_BINDING,
  stepBackLabel,
  useShortcutsStore,
  wheelPanTokens,
  wheelZoomTokens,
  type BindingMap,
  type ShortcutActionId,
  type WheelPanBinding,
  type WheelZoomBinding,
} from "../../stores/shortcuts";
import { useUiStore } from "../../stores/ui";
import { Kbd, Modal } from "../ui/primitives";

interface ModalRow {
  key: string;
  tokens: string[];
  what: string;
  where: string;
}

function buildRows(
  bindings: BindingMap,
  wheelZoom: WheelZoomBinding,
  wheelPan: WheelPanBinding,
  mac: boolean,
  speedUpRate: SpeedUpRate,
  stepBackMs: number,
): ModalRow[] {
  const platformKey = mac ? "⌘" : "Ctrl";
  const single = (id: ShortcutActionId, what: string, where: string): ModalRow[] => {
    const tokens = bindingTokens(bindings[id], mac);
    return tokens.length ? [{ key: id, tokens, what, where }] : [];
  };
  const pair = (a: ShortcutActionId, b: ShortcutActionId, what: string, where: string): ModalRow[] => {
    const tA = bindingTokens(bindings[a], mac);
    const tB = bindingTokens(bindings[b], mac);
    if (!tA.length && !tB.length) return [];
    return [{ key: `${a}-${b}`, tokens: [...tA, ...tB], what, where }];
  };
  const stepPair = (a: ShortcutActionId, b: ShortcutActionId, pairWhat: string, aWhat: string, bWhat: string): ModalRow[] => {
    const tA = bindingTokens(bindings[a], mac);
    const tB = bindingTokens(bindings[b], mac);
    if (tA.length === 1 && tB.length === 1) return [{ key: `${a}-${b}`, tokens: [...tA, ...tB], what: pairWhat, where: "Preview" }];
    return [...single(a, aWhat, "Preview"), ...single(b, bWhat, "Preview")];
  };
  const stepRows = (): ModalRow[] => {
    const back = stepBackLabel(stepBackMs);
    if (
      stepBackMs === DEFAULT_STEP_BACK_MS
      && bindings.stepBack === "ArrowLeft"
      && bindings.stepForward === "ArrowRight"
      && bindings.stepFrameBack === "Shift+ArrowLeft"
      && bindings.stepFrameForward === "Shift+ArrowRight"
    ) {
      return pair("stepBack", "stepForward", "Back / forward 1 second (1 frame with Shift)", "Preview");
    }
    return [
      ...(stepBackMs === DEFAULT_STEP_BACK_MS
        ? stepPair("stepBack", "stepForward", "Back / forward 1 second", back, "Forward 1 second")
        : [...single("stepBack", back, "Preview"), ...single("stepForward", "Forward 1 second", "Preview")]),
      ...stepPair("stepFrameBack", "stepFrameForward", "Back / forward 1 frame", "Back 1 frame", "Forward 1 frame"),
    ];
  };
  const speedRow = (): ModalRow[] => {
    const up = bindings.speedUp;
    const down = bindings.speedDown;
    if (up === "L" && down === "Shift+L") {
      return [{ key: "speed", tokens: ["L"], what: `Play at 1×, then speed up to ${speedUpRate}× (again for +0.5×, Shift slower)`, where: "Preview" }];
    }
    const rows: ModalRow[] = [];
    if (down) rows.push({ key: "speedDown", tokens: bindingTokens(down, mac), what: "Slower playback", where: "Preview" });
    if (up) rows.push({ key: "speedUp", tokens: bindingTokens(up, mac), what: `Play at 1×, then speed up to ${speedUpRate}× (again for +0.5×)`, where: "Preview" });
    return rows;
  };
  const zoomRow = (): ModalRow[] => {
    const tOut = bindingTokens(bindings.zoomOut, mac);
    const tIn = bindingTokens(bindings.zoomIn, mac);
    const fit = bindingTokens(bindings.zoomFit, mac).join(mac ? " " : "+");
    const rows: ModalRow[] = [];
    if (tOut.length || tIn.length) {
      rows.push({
        key: "zoom",
        tokens: [...tOut, ...tIn],
        what: fit ? `Zoom the timeline out / in (${fit} to fit)` : "Zoom the timeline out / in",
        where: "Timeline",
      });
    } else if (fit) {
      rows.push({ key: "zoomFit", tokens: bindingTokens(bindings.zoomFit, mac), what: "Fit whole timeline", where: "Timeline" });
    }
    return rows;
  };

  return [
    { key: "settings", tokens: bindingTokens(OPEN_SETTINGS_BINDING, mac), what: "Open Settings", where: "Everywhere" },
    { key: "reportProblem", tokens: bindingTokens(REPORT_PROBLEM_BINDING, mac), what: "Report a problem", where: "Everywhere" },
    { key: "select-all", tokens: [platformKey, "A"], what: "Select all projects", where: "Projects" },
    { key: "find-skill", tokens: [platformKey, "F"], what: "Find in skill", where: "Skill Editor" },
    { key: "clear-sel", tokens: ["Esc"], what: "Clear the selection", where: "Projects" },
    { key: "skills", tokens: ["/"], what: "Choose an editing skill", where: "Start of an edit message" },
    ...single("voiceHold", "Hold to talk", "In a project"),
    ...single("applySuggestion", "Apply the suggestion on screen (or Add to-do)", "Suggestion or to-do"),
    ...single("markDone", "Mark to-do done", "To-do card"),
    ...single("revise", "Revise what is on screen", "Edit, call or suggestion"),
    ...single("keep", "Keep the edit or call on screen", "Edit or call card"),
    ...single("reject", "Reject the edit or call on screen", "Edit or call card"),
    ...single("compare", "Switch between Before and After", "Edit comparison"),
    ...single("playPause", "Play / pause", "Preview"),
    ...single("shuttleBack", "Rewind (shuttle)", "Preview"),
    ...single("shuttleStop", "Stop / pause shuttle", "Preview"),
    ...single("shuttleForward", "Play forward (shuttle)", "Preview"),
    ...pair("prevEdit", "nextEdit", "Previous / next edit or call", "Edit or call card"),
    ...stepRows(),
    ...speedRow(),
    ...single("chatSend", "Send message", "Chat box"),
    ...single("chatBack", "Rewind while typing", "Chat box"),
    ...single("chatPause", "Play / pause while typing", "Chat box"),
    ...single("chatForward", "Play forward while typing", "Chat box"),
    ...zoomRow(),
    { key: "wheelZoom", tokens: wheelZoomTokens(wheelZoom, mac), what: "Zoom the timeline (pinch always zooms)", where: "Timeline" },
    { key: "wheelPan", tokens: wheelPanTokens(wheelPan, mac), what: "Scroll along the timeline", where: "Timeline" },
    ...single("nudgeEdge", ACTION_BY_ID.nudgeEdge.what + " with ← or →", ACTION_BY_ID.nudgeEdge.where),
    ...single("freeTrim", ACTION_BY_ID.freeTrim.what, ACTION_BY_ID.freeTrim.where),
    ...single("markTimeRange", ACTION_BY_ID.markTimeRange.what + " by clicking or dragging", ACTION_BY_ID.markTimeRange.where),
    ...single("clearRange", "Clear the marked range (also Esc or Delete)", "Timeline"),
    ...single("aimChat", "Type a message at the playhead", "In a project"),
    ...single("markFrame", "Mark the current frame", "Preview"),
    ...single("markDraw", "Draw freehand", "Frame marking"),
    ...single("markBox", "Draw a box", "Frame marking"),
    ...single("markPoint", "Drop a point", "Frame marking"),
    { key: "close-card", tokens: ["Esc"], what: "Close what is on screen", where: "Edit, call or suggestion" },
    { key: "close-pop", tokens: ["Esc"], what: "Close a popover or leave Settings", where: "Everywhere" },
    { key: "help", tokens: ["?"], what: "This list", where: "Everywhere" },
  ];
}

function CustomizeInSettingsButton({ onDone }: { onDone(): void }) {
  const navigate = useNavigate();
  return (
    <button
      type="button"
      className="btn-quiet text-[12px]"
      onClick={() => {
        onDone();
        navigate("/settings#shortcuts");
      }}
    >
      Customize in Settings →
    </button>
  );
}

export function ShortcutsModal() {
  const open = useUiStore((s) => s.shortcutsOpen);
  const setOpen = useUiStore((s) => s.setShortcutsOpen);
  const bindings = useShortcutsStore((s) => s.bindings);
  const stepBackMs = useShortcutsStore((s) => s.stepBackMs);
  const wheelZoom = useShortcutsStore((s) => s.wheelZoom);
  const wheelPan = useShortcutsStore((s) => s.wheelPan);
  const speedUpRate = usePlayerStore((s) => s.speedUpRate);
  const inRouter = useInRouterContext();

  // Page shortcuts stop while a dialog is open, this one included, so the list listens for the key that closes it.
  useEffect(() => {
    if (!open) return;
    const close = (e: KeyboardEvent) => {
      if (e.key !== "?" || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || isTextEntry(e.target)) return;
      e.preventDefault();
      // The press that opened the list keeps repeating while the key is held. Only a new press closes it.
      if (!e.repeat) setOpen(false);
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [open, setOpen]);

  // The list names the keys of the computer it is on.
  const mac = isMacPlatform();
  const rows = buildRows(bindings, wheelZoom, wheelPan, mac, speedUpRate, stepBackMs);

  return (
    <Modal
      open={open}
      onClose={() => setOpen(false)}
      title="Keyboard shortcuts"
      width={540}
      footer={inRouter ? <CustomizeInSettingsButton onDone={() => setOpen(false)} /> : undefined}
    >
      <table className="w-full text-[12.5px]">
        <tbody>
          {rows.map((s) => (
            <tr key={s.key} className="border-b border-line/60 last:border-0">
              <td className="py-1.5 pr-3 whitespace-nowrap">
                <span className="inline-flex gap-1">
                  {s.tokens.map((k, i) => (
                    <Kbd key={`${k}-${i}`}>{k}</Kbd>
                  ))}
                </span>
              </td>
              <td className="py-1.5 pr-4 text-fg">{s.what}</td>
              <td className="py-1.5 text-dim text-right whitespace-nowrap">{s.where}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Modal>
  );
}

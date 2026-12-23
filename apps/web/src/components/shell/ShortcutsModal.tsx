import { useEffect } from "react";
import { useInRouterContext, useNavigate } from "react-router-dom";
import { isTextEntry } from "../../lib/hotkeys";
import { usePlayerStore, type SpeedUpRate } from "../../stores/player";
import {
  ACTION_BY_ID,
  bindingTokens,
  DEFAULT_STEP_BACK_MS,
  FIXED_APP_SHORTCUTS,
  isMacPlatform,
  SHORTCUT_GROUPS,
  stepBackLabel,
  useShortcutsStore,
  wheelPanTokens,
  wheelZoomTokens,
  type BindingMap,
  type ShortcutActionId,
  type ShortcutGroup,
  type WheelPanBinding,
  type WheelZoomBinding,
} from "../../stores/shortcuts";
import { useUiStore } from "../../stores/ui";
import { Kbd, Modal } from "../ui/primitives";

interface ModalRow {
  key: string;
  tokens: string[];
  what: string;
}

/** The list in the groups Settings → Shortcuts uses, then the keys that belong to neither the video nor its chat. */
function buildGroups(
  bindings: BindingMap,
  wheelZoom: WheelZoomBinding,
  wheelPan: WheelPanBinding,
  mac: boolean,
  speedUpRate: SpeedUpRate,
  stepBackMs: number,
): { label: string; rows: ModalRow[] }[] {
  const platformKey = mac ? "⌘" : "Ctrl";
  const single = (id: ShortcutActionId, what: string): ModalRow[] => {
    const tokens = bindingTokens(bindings[id], mac);
    return tokens.length ? [{ key: id, tokens, what }] : [];
  };
  const pair = (a: ShortcutActionId, b: ShortcutActionId, what: string): ModalRow[] => {
    const tA = bindingTokens(bindings[a], mac);
    const tB = bindingTokens(bindings[b], mac);
    if (!tA.length && !tB.length) return [];
    return [{ key: `${a}-${b}`, tokens: [...tA, ...tB], what }];
  };
  const stepPair = (a: ShortcutActionId, b: ShortcutActionId, pairWhat: string, aWhat: string, bWhat: string): ModalRow[] => {
    const tA = bindingTokens(bindings[a], mac);
    const tB = bindingTokens(bindings[b], mac);
    if (tA.length === 1 && tB.length === 1) return [{ key: `${a}-${b}`, tokens: [...tA, ...tB], what: pairWhat }];
    return [...single(a, aWhat), ...single(b, bWhat)];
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
      return pair("stepBack", "stepForward", "Back / forward 1 second (1 frame with Shift)");
    }
    return [
      ...(stepBackMs === DEFAULT_STEP_BACK_MS
        ? stepPair("stepBack", "stepForward", "Back / forward 1 second", back, "Forward 1 second")
        : [...single("stepBack", back), ...single("stepForward", "Forward 1 second")]),
      ...stepPair("stepFrameBack", "stepFrameForward", "Back / forward 1 frame", "Back 1 frame", "Forward 1 frame"),
    ];
  };
  const speedRow = (): ModalRow[] => {
    const up = bindings.speedUp;
    const down = bindings.speedDown;
    if (up === "L" && down === "Shift+L") {
      return [{ key: "speed", tokens: ["L"], what: `Play at 1×, then speed up to ${speedUpRate}× (again for +0.5×, Shift slower)` }];
    }
    const rows: ModalRow[] = [];
    if (down) rows.push({ key: "speedDown", tokens: bindingTokens(down, mac), what: "Slower playback" });
    if (up) rows.push({ key: "speedUp", tokens: bindingTokens(up, mac), what: `Play at 1×, then speed up to ${speedUpRate}× (again for +0.5×)` });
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
        what: fit ? `Zoom the timeline out / in (${fit} to fit)` : "Zoom the timeline out / in"
      });
    } else if (fit) {
      rows.push({ key: "zoomFit", tokens: bindingTokens(bindings.zoomFit, mac), what: "Fit whole timeline" });
    }
    return rows;
  };

  const label = (id: ShortcutGroup) => SHORTCUT_GROUPS.find(g => g.id === id)!.label;
  return [
    { label: label("playback"), rows: [
      ...single("playPause", "Play / pause"),
      ...single("shuttleBack", "Rewind (shuttle)"),
      ...single("shuttleStop", "Stop / pause shuttle"),
      ...single("shuttleForward", "Play forward (shuttle)"),
      ...stepRows(),
      ...speedRow(),
    ] },
    { label: label("chat"), rows: [
      { key: "skills", tokens: ["/"], what: "Choose an editing skill, at the start of a message" },
      ...single("chatSend", "Send message"),
      ...single("chatBack", "Rewind while typing"),
      ...single("chatPause", "Play / pause while typing"),
      ...single("chatForward", "Play forward while typing"),
    ] },
    { label: label("review"), rows: [
      ...pair("prevEdit", "nextEdit", "Previous / next edit or call"),
      ...single("keep", "Keep the edit or call on screen"),
      ...single("revise", "Revise what is on screen"),
      ...single("reject", "Reject the edit or call on screen"),
      ...single("compare", "Switch between Before and After"),
      ...single("applySuggestion", "Apply the suggestion on screen (or Add to-do)"),
      ...single("markDone", "Mark to-do done"),
      { key: "close-card", tokens: ["Esc"], what: "Close what is on screen" },
    ] },
    { label: label("project"), rows: [
      ...single("voiceHold", "Hold to talk"),
      ...single("aimChat", "Type a message at the playhead"),
      ...zoomRow(),
      { key: "wheelZoom", tokens: wheelZoomTokens(wheelZoom, mac), what: "Zoom the timeline (pinch always zooms)" },
      { key: "wheelPan", tokens: wheelPanTokens(wheelPan, mac), what: "Scroll along the timeline" },
      ...single("nudgeEdge", ACTION_BY_ID.nudgeEdge.what + " with ← or →"),
      ...single("freeTrim", ACTION_BY_ID.freeTrim.what),
      ...single("markTimeRange", ACTION_BY_ID.markTimeRange.what + " by clicking or dragging"),
      ...single("clearRange", "Clear the marked range (also Esc or Delete)"),
    ] },
    { label: label("marks"), rows: [
      ...single("markFrame", "Mark the current frame"),
      ...single("markDraw", "Draw freehand"),
      ...single("markBox", "Draw a box"),
      ...single("markPoint", "Drop a point"),
    ] },
    { label: "Projects & skills", rows: [
      { key: "select-all", tokens: [platformKey, "A"], what: "Select all projects" },
      { key: "clear-sel", tokens: ["Esc"], what: "Clear the selection" },
      { key: "find-skill", tokens: [platformKey, "F"], what: "Find in skill" },
    ] },
    { label: "Everywhere", rows: [
      ...FIXED_APP_SHORTCUTS.map(({ id, keys, what }) => ({ key: id, tokens: bindingTokens(keys.join("+"), mac), what })),
      { key: "close-pop", tokens: ["Esc"], what: "Close a popover or leave Settings" },
      { key: "help", tokens: ["?"], what: "This list" },
    ] },
  ].filter(g => g.rows.length > 0);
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
  const groups = buildGroups(bindings, wheelZoom, wheelPan, mac, speedUpRate, stepBackMs);

  return (
    <Modal
      open={open}
      onClose={() => setOpen(false)}
      title="Keyboard shortcuts"
      width={540}
      footer={inRouter ? <CustomizeInSettingsButton onDone={() => setOpen(false)} /> : undefined}
    >
      <div className="space-y-5">
        {groups.map(({ label, rows }) => (
          <section key={label} aria-label={label}>
            <h3 className="eyebrow mb-1">{label}</h3>
            <table className="w-full text-[13px]">
              <tbody>
                {rows.map((s) => (
                  <tr key={s.key} className="border-b border-line/60 last:border-0">
                    <td className="w-[132px] py-1.5 pr-3 whitespace-nowrap">
                      <span className="inline-flex gap-1">
                        {s.tokens.map((k, i) => (
                          <Kbd key={`${k}-${i}`}>{k}</Kbd>
                        ))}
                      </span>
                    </td>
                    <td className="py-1.5 text-fg">{s.what}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ))}
      </div>
    </Modal>
  );
}

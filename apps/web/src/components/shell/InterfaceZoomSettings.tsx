import { shortKeyLabel } from "../../lib/shortcutLabels";
import { changeInterfaceZoom, MAX_INTERFACE_ZOOM, MIN_INTERFACE_ZOOM, useInterfaceZoom } from "../../stores/interfaceZoom";
import { Icon, InlineError } from "../ui/primitives";
import { MENU_ITEM_CLASS } from "./WorkspaceNavigation";

const zoomButtons = {
  out: { label: "Zoom interface out", title: "Zoom out", key: "Mod+-", text: "−" },
  in: { label: "Zoom interface in", title: "Zoom in", key: "Mod++", text: "+" },
  reset: { label: "Reset interface zoom", title: "Reset to 100%", key: "Mod+0", text: "Reset" },
};

function ZoomButton({ action, percent, menu = false }: {
  action: keyof typeof zoomButtons; percent: number; menu?: boolean;
}) {
  const { label, title, key, text } = zoomButtons[action];
  const reset = action === "reset";
  const disabled = reset ? percent === 100 : percent === (action === "in" ? MAX_INTERFACE_ZOOM : MIN_INTERFACE_ZOOM);
  const shortcut = shortKeyLabel(key);
  // A menu item stays focusable at the limit so the arrow keys can still move off it.
  return <button type="button" role={menu ? "menuitem" : undefined}
    className={menu
      ? `h-7 rounded-md hover:bg-raised focus-visible:bg-raised ${reset ? "w-11 tabular-nums" : "w-7 text-lg aria-disabled:text-dim"}`
      : reset ? "btn-quiet -mr-3" : "btn-icon text-lg"}
    aria-label={menu && reset ? `${percent}%, ${label}` : label}
    title={`${title} (${shortcut})`} aria-description={shortcut}
    disabled={!menu && disabled} aria-disabled={menu && disabled || undefined}
    onClick={() => { if (!disabled) void changeInterfaceZoom(action); }}>
    {menu && reset ? `${percent}%` : text}
  </button>;
}

function ZoomError() {
  const failed = useInterfaceZoom(s => s.failed);
  return failed && <InlineError>Scarlet couldn’t change the interface size. Try again.</InlineError>;
}

export function InterfaceZoomMenu() {
  const percent = useInterfaceZoom(s => s.percent);
  return <>
    <div role="group" aria-label="Interface zoom" className={`${MENU_ITEM_CLASS} py-0.5! text-fg`}>
      <Icon name="zoom" />Zoom
      <div className="ml-auto flex items-center">
        <ZoomButton menu action="out" percent={percent} />
        <ZoomButton menu action="reset" percent={percent} />
        <ZoomButton menu action="in" percent={percent} />
      </div>
    </div>
    <ZoomError />
  </>;
}

export function InterfaceZoomSettings() {
  const percent = useInterfaceZoom(s => s.percent);
  return (
    <section className="card transcription-preferences" aria-labelledby="interface-zoom-heading">
      <div className="flex items-center justify-between gap-3 px-5 pt-[18px] pb-4">
        <div className="transcription-heading">
          <span className="transcription-glyph"><Icon name="zoom" size={22} /></span>
          <div>
            <h2 id="interface-zoom-heading">Interface zoom</h2>
            <p>Resize everything in Scarlet on this computer.</p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <div className="flex items-center rounded-lg border border-line bg-bg">
            <ZoomButton action="out" percent={percent} />
            <output aria-label="Interface zoom" className="w-12 text-center tabular-nums">{percent}%</output>
            <ZoomButton action="in" percent={percent} />
          </div>
          <ZoomButton action="reset" percent={percent} />
        </div>
      </div>
      <ZoomError />
    </section>
  );
}

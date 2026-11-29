/**
 * On macOS the window has no title bar of its own (`titleBarStyle: "Overlay"` in tauri.conf.json): its three buttons sit in
 * the top-left corner of the page, level with the first heading, and each page's top row moves the window
 * (`data-tauri-drag-region`). This marks the page so the heading in that corner makes room for the buttons, and gives the
 * room back in full screen, where macOS hides them. Windows and Linux keep their own title bar and are left alone.
 */
export function startTitleBar(platform: string): void {
  if (platform !== "macos") return;
  const root = document.documentElement;
  root.dataset.titleBar = "overlay";
  void (async () => {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const win = getCurrentWindow();
    const sync = async () => { root.toggleAttribute("data-fullscreen", await win.isFullscreen()); };
    await sync();
    await win.onResized(() => { void sync().catch(() => undefined); });
  })().catch(() => undefined);
}

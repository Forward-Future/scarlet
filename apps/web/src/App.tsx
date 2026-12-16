import { useEffect, useLayoutEffect } from "react";
import { listenForFileDrops } from "./lib/dropTargets";
import type { DesktopPlatform } from "./lib/desktop";
import { changesComputer, projectDevice } from "./lib/deviceScope";
import { arriveOnComputer } from "./lib/switchComputer";
import { rememberProject, rememberProjectPlace } from "./lib/updatePlace";
import { useReleaseFieldOnOutsidePress } from "./lib/uiHooks";
import { createBrowserRouter, createRoutesFromElements, Navigate, Route, RouterProvider, useLocation, useParams } from "react-router-dom";
import { openFromLibrary } from "./components/shell/openFromLibrary";
import { AppShell } from "./components/shell/AppShell";
import { BootSplash } from "./components/shell/BootSplash";
import { RouteErrorScreen } from "./components/shell/RouteErrorScreen";
import { ProjectsPage } from "./pages/ProjectsPage";
import { learnNavigation, skillNavigation, styleNavigation } from "./pages/settingsEditorNavigation";
import { useUiStore } from "./stores/ui";
import { startInterfaceZoom } from "./stores/interfaceZoom";

/** An older link to a page inside a project opens the project, with what the link carried. */
export function ProjectHome() {
  const { id = "" } = useParams();
  const { search, hash } = useLocation();
  return <Navigate to={{ pathname: `/p/${encodeURIComponent(id)}`, search, hash }} replace />;
}

/** Legacy `/settings/style-guides/*` links forward to `/settings/styles/*`, keeping any route state. */
function LegacyStyleRedirect({ to }: { to?: string }) {
  const { styleGuideId } = useParams();
  const { search, hash, state } = useLocation();
  const pathname = to ?? (styleGuideId ? `/settings/styles/${encodeURIComponent(styleGuideId)}` : "/settings/styles");
  return <Navigate to={{ pathname, search, hash }} state={state} replace />;
}

const loadSkillEditor = async () => ({ Component: (await import("./pages/SkillEditorPage")).SkillEditorPage });
const loadStyleGuideEditor = async () => ({ Component: (await import("./pages/StyleGuideEditorPage")).StyleGuideEditorPage });
const loadLearnEditor = async () => ({ Component: (await import("./pages/LearnEditorPage")).LearnEditorPage });

const router = createBrowserRouter(createRoutesFromElements(
  <>
    {/* Older links from when Scarlet had accounts */}
    <Route path="/login" element={<Navigate to="/" replace />} />
    <Route path="/register" element={<Navigate to="/" replace />} />
    <Route element={<AppShell />} hydrateFallbackElement={<BootSplash />} errorElement={<RouteErrorScreen />}>
      <Route index element={<ProjectsPage />} />
      <Route path="/settings/kits" element={<Navigate to="/settings#import-export" replace />} />
      <Route path="/settings" lazy={async () => ({ Component: (await import("./pages/SettingsPage")).SettingsPage })}>
        <Route path="skills" lazy={async () => ({ Component: (await import("./pages/SkillsPage")).SkillsPage })} />
        <Route path="styles" lazy={async () => ({ Component: (await import("./pages/StyleGuidesPage")).StyleGuidesPage })} />
        <Route path="learn" lazy={async () => ({ Component: (await import("./pages/LearnPage")).LearnPage })} />
        <Route path="style-guides" element={<LegacyStyleRedirect to="/settings/styles" />} />
      </Route>
      <Route path="/settings/skills/new" lazy={loadSkillEditor} />
      <Route path="/settings/skills/:skillId" {...skillNavigation.route} lazy={loadSkillEditor} />
      <Route path="/settings/styles/new" lazy={loadStyleGuideEditor} />
      <Route path="/settings/styles/:styleGuideId" {...styleNavigation.route} lazy={loadStyleGuideEditor} />
      <Route path="/settings/learn/new" lazy={loadLearnEditor} />
      <Route path="/settings/learn/:learnId" {...learnNavigation.route} lazy={loadLearnEditor} />
      <Route path="/settings/style-guides/new" element={<LegacyStyleRedirect to="/settings/styles/new" />} />
      <Route path="/settings/style-guides/:styleGuideId" element={<LegacyStyleRedirect />} />
      {/* The loader is for the library's cards. Without it the next tab takes over at once, together with its computer. */}
      <Route path="/p/:id" loader={openFromLibrary} shouldRevalidate={() => false}
        lazy={async () => ({ Component: (await import("./components/shell/ProjectDesk")).ProjectRoute })}>
        <Route index lazy={async () => ({ Component: (await import("./pages/SimpleWorkspace")).SimpleWorkspace })} />
        <Route path="*" element={<ProjectHome />} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Route>
  </>
));

// Keep a full restart bookmark even when Back can reveal the live workspace.
let previousLocation = router.state.location;
// The address says which computer the window is on before its engine has answered.
let device = projectDevice(previousLocation.pathname, previousLocation.search);
router.subscribe(({ location }) => {
  if (changesComputer(previousLocation, location, device)) {
    const next = projectDevice(location.pathname, location.search);
    // This hears of a page before React shows it, so a tab's computer and its project change in the same paint.
    if (!arriveOnComputer(next)) {
      if (location.pathname === "/") rememberProject(null);
      window.location.replace(location.pathname + location.search + location.hash);
      return;
    }
    device = next;
  }
  if (location.pathname.startsWith("/settings") && !previousLocation.pathname.startsWith("/settings")) {
    useUiStore.setState({ settingsReturnTo: rememberProjectPlace(previousLocation) });
  }
  previousLocation = location;
});

export function App({ platform }: { platform: DesktopPlatform }) {
  useLayoutEffect(() => startInterfaceZoom(platform), [platform]);
  useEffect(() => listenForFileDrops(platform), [platform]);
  useReleaseFieldOnOutsidePress();
  useEffect(() => {
    // Control+, everywhere; Cmd+, too on macOS.
    const mac = platform === "macos";
    const openSettings = (event: KeyboardEvent) => {
      const primary = event.ctrlKey !== event.metaKey && (event.ctrlKey || mac);
      if (event.key !== "," || !primary || event.altKey || event.shiftKey || event.isComposing) return;
      event.preventDefault();
      if (event.repeat) return;
      useUiStore.getState().setShortcutsOpen(false);
      if (!router.state.location.pathname.startsWith("/settings")) void router.navigate("/settings");
    };
    window.addEventListener("keydown", openSettings, true);
    return () => window.removeEventListener("keydown", openSettings, true);
  }, [platform]);
  return <RouterProvider router={router} />;
}

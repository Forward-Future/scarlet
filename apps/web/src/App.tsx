import { useEffect } from "react";
import { listenForFileDrops } from "./lib/dropTargets";
import type { DesktopPlatform } from "./lib/desktop";
import { projectDevice } from "./lib/deviceScope";
import { rememberProject, captureProjectPlace } from "./lib/updatePlace";
import { createBrowserRouter, createRoutesFromElements, Navigate, Route, RouterProvider, useLocation, useParams } from "react-router-dom";
import { AppShell } from "./components/shell/AppShell";
import { BootSplash } from "./components/shell/BootSplash";
import { ReportProblemHost } from "./components/shell/ReportProblem";
import { RouteErrorScreen } from "./components/shell/RouteErrorScreen";
import { ProjectsPage } from "./pages/ProjectsPage";
import { useUiStore } from "./stores/ui";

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

const router = createBrowserRouter(createRoutesFromElements(
  <>
    {/* Older links from when Scarlet had accounts */}
    <Route path="/login" element={<Navigate to="/" replace />} />
    <Route path="/register" element={<Navigate to="/" replace />} />
    <Route element={<AppShell />} hydrateFallbackElement={<BootSplash />} errorElement={<RouteErrorScreen />}>
      <Route index element={<ProjectsPage />} />
      <Route path="/settings" lazy={async () => ({ Component: (await import("./pages/SettingsPage")).SettingsPage })}>
        <Route path="skills" lazy={async () => ({ Component: (await import("./pages/SkillsPage")).SkillsPage })} />
        <Route path="styles" lazy={async () => ({ Component: (await import("./pages/StyleGuidesPage")).StyleGuidesPage })} />
        <Route path="kits" lazy={async () => ({ Component: (await import("./pages/KitsPage")).KitsPage })} />
        <Route path="style-guides" element={<LegacyStyleRedirect to="/settings/styles" />} />
      </Route>
      <Route path="/settings/skills/new" lazy={loadSkillEditor} />
      <Route path="/settings/skills/:skillId" lazy={loadSkillEditor} />
      <Route path="/settings/styles/new" lazy={loadStyleGuideEditor} />
      <Route path="/settings/styles/:styleGuideId" lazy={loadStyleGuideEditor} />
      <Route path="/settings/style-guides/new" element={<LegacyStyleRedirect to="/settings/styles/new" />} />
      <Route path="/settings/style-guides/:styleGuideId" element={<LegacyStyleRedirect />} />
      <Route path="/p/:id" lazy={async () => ({ Component: (await import("./components/shell/ProjectLayout")).ProjectLayout })}>
        <Route index lazy={async () => ({ Component: (await import("./pages/SimpleWorkspace")).SimpleWorkspace })} />
        <Route path="*" element={<ProjectHome />} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Route>
  </>
));

// Capture the playhead before the router unmounts the workspace, whichever control opened Settings.
let previousLocation = router.state.location;
const initialDevice = projectDevice(previousLocation.pathname,previousLocation.search);
if (previousLocation.pathname.startsWith("/settings")) {
  try {
    const place = sessionStorage.getItem("scarlet.deviceSettingsReturn");
    sessionStorage.removeItem("scarlet.deviceSettingsReturn");
    if (place?.startsWith("/p/")) useUiStore.setState({settingsReturnTo:place});
  } catch { /* Optional navigation state. */ }
}
router.subscribe(({ location }) => {
  const nextDevice = projectDevice(location.pathname, location.search);
  if (nextDevice !== initialDevice && (nextDevice || !location.pathname.startsWith("/p/") || location.pathname !== previousLocation.pathname)) {
    if (location.pathname === "/") rememberProject(null);
    if (location.pathname.startsWith("/settings")) {
      const place = captureProjectPlace(previousLocation);
      if (place) try { sessionStorage.setItem("scarlet.deviceSettingsReturn",place); } catch { /* Optional navigation state. */ }
    }
    window.location.replace(location.pathname + location.search + location.hash);
    return;
  }
  if (location.pathname.startsWith("/settings") && !previousLocation.pathname.startsWith("/settings")) {
    useUiStore.setState({ settingsReturnTo: captureProjectPlace(previousLocation) });
  }
  previousLocation = location;
});

export function App({ platform }: { platform: DesktopPlatform }) {
  useEffect(() => listenForFileDrops(platform), [platform]);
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
  return <>
    <RouterProvider router={router} />
    <ReportProblemHost />
  </>;
}

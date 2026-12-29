import { useEffect, useState } from "react";
import { matchPath } from "react-router-dom";
import type { ProjectSummary } from "@scarlet/shared";
import { activeDevice, errorMessage, localApi } from "../../lib/client";
import { projectDevice } from "../../lib/deviceScope";
import { PreferenceSelect } from "../ui/PreferenceSelect";
import { InlineError, Spinner } from "../ui/primitives";
import { GooglePhotosConnection } from "./DriveConnection";
import { GooglePhotosPicker } from "./GooglePhotosPicker";

export function GooglePhotosSettings({ returnTo }: { returnTo?: string | null }) {
  const place = returnTo && new URL(returnTo, window.location.href);
  const current = place && !activeDevice && !projectDevice(place.pathname, place.search)
    ? matchPath("/p/:id", place.pathname)?.params.id : undefined;
  return <GooglePhotosConnection><ProjectPicker current={current} /></GooglePhotosConnection>;
}

function ProjectPicker({ current }: { current?: string }) {
  const [projects, setProjects] = useState<ProjectSummary[]>();
  const [selected, setSelected] = useState("");
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let live = true;
    setError("");
    void localApi().projects().then(({ projects }) => {
      if (live) setProjects(projects);
    }, e => { if (live) setError(errorMessage(e)); });
    return () => { live = false; };
  }, [retry]);

  const project = projects?.find(p => p.id === current) ?? projects?.find(p => p.id === selected);
  return <div className="flex items-center gap-3 flex-wrap border-t border-line pt-4">
    {error ? <><InlineError>{error}</InlineError>
      <button type="button" className="btn-ghost" onClick={() => setRetry(n => n + 1)}>Retry</button></>
      : !projects ? <Spinner className="size-4" />
      : !projects.length ? <p className="text-muted">Create a project on this computer to add files from Google Photos.</p>
      : <>
        {project && project.id === current ? <p className="flex-1 min-w-0 break-words text-muted">Add to {project.name}</p>
          : <PreferenceSelect label="Project for Google Photos" className="flex-1 min-w-0" value={selected} onChange={setSelected}
            valueLabel={project?.name ?? "Choose a project"} options={projects.map(p => ({ value: p.id, label: p.name }))} />}
        <button type="button" className="btn-ghost" disabled={!project} onClick={() => setOpen(true)}>Choose from Google Photos</button>
        {open && project && <GooglePhotosPicker projectId={project.id} projectName={project.name} startOnOpen onClose={() => setOpen(false)} />}
      </>}
  </div>;
}

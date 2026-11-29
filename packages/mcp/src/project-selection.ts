import type { ProjectSummary } from "@scarlet/shared";

/**
 * Order projects most recently updated first, breaking ties by creation time and then server order.
 * Engine ISO-8601 UTC timestamps sort chronologically with lexical comparison.
 */
export function sortProjectsNewestFirst(projects: readonly ProjectSummary[]): ProjectSummary[] {
  return projects
    .map((project, index) => ({ project, index }))
    .sort((a, b) => {
      const byUpdated = (b.project.updatedAt ?? "").localeCompare(a.project.updatedAt ?? "");
      if (byUpdated !== 0) return byUpdated;
      const byCreated = (b.project.createdAt ?? "").localeCompare(a.project.createdAt ?? "");
      if (byCreated !== 0) return byCreated;
      return a.index - b.index;
    })
    .map(entry => entry.project);
}

/** Most recently updated non-archived project, or the most recently updated archived project if all are archived. */
export function pickLatestProject(projects: readonly ProjectSummary[]): ProjectSummary | undefined {
  const ordered = sortProjectsNewestFirst(projects);
  return ordered.find(project => !project.archived) ?? ordered[0];
}

/**
 * Resolve a requested project target: omitted or `"latest"` selects and follows the most recently updated project;
 * otherwise matches by exact id, exact name, or unique case-insensitive name.
 */
export function resolveProjectSelection(
  projects: readonly ProjectSummary[],
  requested?: string,
): { project: ProjectSummary; followLatest: boolean } {
  const target = requested?.trim();
  if (!target || target.toLowerCase() === "latest") {
    const latest = pickLatestProject(projects);
    if (!latest) throw new Error("No projects found in Scarlet. Create a project in Scarlet first.");
    return { project: latest, followLatest: true };
  }

  const byId = projects.find(project => project.id === target);
  if (byId) return { project: byId, followLatest: false };

  const ordered = sortProjectsNewestFirst(projects);
  const exactName = ordered.filter(project => project.name === target);
  if (exactName.length === 1) return { project: exactName[0]!, followLatest: false };
  if (exactName.length > 1) {
    throw new Error(
      `Multiple projects are named "${target}": ${exactName.map(p => `${p.name} (${p.id})`).join(", ")}. Specify a projectId instead.`,
    );
  }

  const lower = target.toLowerCase();
  const ciName = ordered.filter(project => project.name.toLowerCase() === lower);
  if (ciName.length === 1) return { project: ciName[0]!, followLatest: false };
  if (ciName.length > 1) {
    throw new Error(
      `Multiple projects match "${target}": ${ciName.map(p => `${p.name} (${p.id})`).join(", ")}. Specify a projectId instead.`,
    );
  }

  throw new Error(`Project "${target}" was not found. Call project_list to see available projects.`);
}

import { useCallback, useEffect, useState } from 'react';

import { listCanonicalProjects, type CanonicalProject } from '../api';

let projectLabelCache: ReadonlyMap<string, string> = new Map();

function projectLabels(projects: readonly CanonicalProject[]): ReadonlyMap<string, string> {
  return new Map(projects.map((project) => [project.id, project.display_name || project.project_key || project.id]));
}

/** The display name of each registered project, by id. */
export function useProjectLabels(): (projectId: string) => string {
  const [labels, setLabels] = useState(projectLabelCache);
  useEffect(() => {
    let active = true;
    const show = (projects: CanonicalProject[]) => {
      projectLabelCache = projectLabels(projects);
      if (active) setLabels(projectLabelCache);
    };
    listCanonicalProjects({ warm: true, onCached: show }).then(show).catch(() => undefined);
    return () => { active = false; };
  }, []);
  return useCallback((projectId: string) => labels.get(projectId) ?? projectId, [labels]);
}

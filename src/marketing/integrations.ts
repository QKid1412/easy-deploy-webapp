/**
 * How the growth integrations plug into a deploy: the public settings they
 * add to the website's environment, and the lines they add to the plan.
 * Used by the engine and by `vibe-deploy env`, so both see the same values.
 */
import { join } from 'node:path';
import type { VibeConfig } from '../config/schema.js';
import type { EnvVarSpec } from '../environment/manifest.js';
import type { PlannedAction } from '../providers/types.js';
import { analyticsEnvSpecs } from './analytics.js';
import { ProjectFiles } from './project-files.js';
import { detectFramework } from './seo.js';

/** Public settings for the configured analytics providers (none when nothing is configured). */
export async function marketingEnvSpecs(projectRoot: string, config: VibeConfig): Promise<EnvVarSpec[]> {
  const analytics = config.marketing?.analytics ?? {};
  if (!analytics.posthog && !analytics.ga4 && !analytics.clarity && !config.marketing?.siteUrl) return [];
  const files = await ProjectFiles.load(join(projectRoot, config.deployment.rootDirectory ?? ''));
  return analyticsEnvSpecs(config, files, detectFramework(files));
}

export function marketingPlanActions(specs: EnvVarSpec[]): PlannedAction[] {
  if (specs.length === 0) return [];
  return [
    {
      provider: 'core',
      kind: 'update',
      title: 'Give the website its analytics settings',
      detail: specs.map((spec) => spec.key).join(', '),
    },
  ];
}

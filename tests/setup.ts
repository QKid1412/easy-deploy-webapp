/**
 * Runs before every test file: points VIBE_DEPLOY_HOME at a throwaway folder,
 * so no test can write to the developer's real ~/.vibe-deploy (credential
 * index, preferences) even if it forgets to isolate itself.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

const home = mkdtempSync(join(tmpdir(), 'vibe-deploy-home-'));
process.env.VIBE_DEPLOY_HOME = home;

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

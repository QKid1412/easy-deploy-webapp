/**
 * Project detection: what the CLI can infer about a codebase before asking
 * the user anything.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { detectProject } from '../src/detection/detect.js';
import { makeTempDir, removeDir, writeProjectFile } from './helpers.js';

const created: string[] = [];

afterEach(async () => {
  await Promise.all(created.splice(0).map(removeDir));
});

async function project(files: Record<string, string>): Promise<string> {
  const dir = await makeTempDir('vibe-detect-');
  created.push(dir);

  for (const [path, contents] of Object.entries(files)) {
    await writeProjectFile(dir, path, contents);
  }
  return dir;
}

function packageJson(deps: Record<string, string>, devDeps: Record<string, string> = {}): string {
  return JSON.stringify({ name: 'demo-app', dependencies: deps, devDependencies: devDeps }, null, 2);
}

describe('detectProject', () => {
  it('reports nothing for an empty directory', async () => {
    const dir = await project({});
    const result = await detectProject(dir);

    expect(result.signals.every((signal) => !signal.present)).toBe(true);
    expect(result.suggestion.database).toBe('none');
    expect(result.suggestion.payments).toBe('none');
    expect(result.framework).toBeNull();
  });

  it('detects a full Next.js + Drizzle + Stripe + R2 + Resend stack', async () => {
    const dir = await project({
      'package.json': packageJson(
        {
          next: '15.0.0',
          react: '19.0.0',
          'drizzle-orm': '0.36.0',
          '@neondatabase/serverless': '0.10.0',
          stripe: '17.0.0',
          '@aws-sdk/client-s3': '3.700.0',
          resend: '4.0.0',
        },
        { typescript: '5.7.0', tailwindcss: '3.4.0', 'drizzle-kit': '0.28.0' },
      ),
      'tsconfig.json': '{}',
      'drizzle.config.ts': 'export default {};',
    });

    const result = await detectProject(dir);
    const present = (id: string) => result.signals.find((signal) => signal.id === id)?.present;

    expect(present('nextjs')).toBe(true);
    expect(present('typescript')).toBe(true);
    expect(present('tailwind')).toBe(true);
    expect(present('drizzle')).toBe(true);
    expect(present('stripe')).toBe(true);
    expect(present('resend')).toBe(true);

    expect(result.framework).toBe('nextjs');
    expect(result.suggestion).toEqual({
      github: true,
      database: 'neon',
      orm: 'drizzle',
      payments: 'stripe',
      storage: 'r2',
      email: 'resend',
    });
  });

  it('detects Vite as the framework when Next.js is absent', async () => {
    const dir = await project({
      'package.json': packageJson({ react: '19.0.0' }, { vite: '5.0.0' }),
      'vite.config.ts': 'export default {};',
    });

    expect((await detectProject(dir)).framework).toBe('vite');
  });

  it('infers a database from DATABASE_URL in .env.example', async () => {
    const dir = await project({
      'package.json': packageJson({}),
      '.env.example': 'DATABASE_URL=\nOTHER=1\n',
    });

    expect((await detectProject(dir)).suggestion.database).toBe('neon');
  });

  it('infers R2 from environment variable names', async () => {
    const dir = await project({
      'package.json': packageJson({}),
      '.env.example': 'R2_BUCKET_NAME=\n',
    });

    expect((await detectProject(dir)).suggestion.storage).toBe('r2');
  });

  it('never suggests Drizzle without a database', async () => {
    const dir = await project({
      'package.json': packageJson({ 'drizzle-orm': '0.36.0' }),
    });

    const suggestion = (await detectProject(dir)).suggestion;
    expect(suggestion.orm).toBe('drizzle');
    expect(suggestion.database).toBe('neon');
  });

  it('finds Stripe usage in source when it is not a dependency', async () => {
    const dir = await project({
      'package.json': packageJson({}),
      'app/api/checkout/route.ts': 'export async function POST() { /* stripe checkout */ }',
    });

    expect((await detectProject(dir)).suggestion.payments).toBe('stripe');
  });

  it('derives the project name from package.json, stripping the scope', async () => {
    const dir = await project({
      'package.json': JSON.stringify({ name: '@acme/My_Cool App' }),
    });

    expect((await detectProject(dir)).suggestedName).toBe('my-cool-app');
  });

  it('falls back to the folder name when package.json has none', async () => {
    const dir = await project({ 'package.json': '{}' });
    const result = await detectProject(dir);

    expect(result.suggestedName.length).toBeGreaterThan(0);
    expect(result.suggestedName).toMatch(/^[a-z0-9-]+$/);
  });

  it('detects the package manager from the lockfile', async () => {
    const npmProject = await project({ 'package.json': '{}' });
    expect((await detectProject(npmProject)).packageManager).toBe('npm');

    const pnpmProject = await project({ 'package.json': '{}', 'pnpm-lock.yaml': '' });
    expect((await detectProject(pnpmProject)).packageManager).toBe('pnpm');

    const yarnProject = await project({ 'package.json': '{}', 'yarn.lock': '' });
    expect((await detectProject(yarnProject)).packageManager).toBe('yarn');
  });

  it('records evidence for each detected signal', async () => {
    const dir = await project({ 'package.json': packageJson({ next: '15.0.0' }) });
    const signal = (await detectProject(dir)).signals.find((entry) => entry.id === 'nextjs');

    expect(signal?.present).toBe(true);
    expect(signal?.evidence).toContain('package.json');
  });
});

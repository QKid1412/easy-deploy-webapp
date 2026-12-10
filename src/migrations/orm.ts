/**
 * The project's ORM, whichever it is: which runner applies its migrations,
 * what to call it, where it lives, and whether its tool is installed.
 */
import type { VibeConfig } from '../config/schema.js';
import type { MigrationRunOptions, MigrationRunResult } from './common.js';
import { detectDrizzle, drizzleRoot, runMigrations } from './drizzle.js';
import { detectPrisma, prismaRoot, runPrismaMigrations } from './prisma.js';

/** "Drizzle" or "Prisma", for headings and messages. */
export function ormTitle(config: VibeConfig): string {
  return config.services.orm === 'prisma' ? 'Prisma' : 'Drizzle';
}

/** Applies the project's migrations with its ORM's runner. */
export function runOrmMigrations(options: MigrationRunOptions): Promise<MigrationRunResult> {
  return options.config.services.orm === 'prisma' ? runPrismaMigrations(options) : runMigrations(options);
}

/** The folder the ORM's tool runs in (the repository root or the website folder). */
export function ormRoot(projectRoot: string, config: VibeConfig): Promise<string> {
  return config.services.orm === 'prisma' ? prismaRoot(projectRoot, config) : drizzleRoot(projectRoot, config);
}

/** The migration tool (drizzle-kit or prisma) is a dependency of the project. */
export async function ormToolInstalled(projectRoot: string, config: VibeConfig): Promise<boolean> {
  return config.services.orm === 'prisma'
    ? (await detectPrisma(projectRoot, config)).hasPrismaCli
    : (await detectDrizzle(projectRoot, config)).hasDrizzleKit;
}

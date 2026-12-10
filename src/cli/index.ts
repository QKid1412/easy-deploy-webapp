#!/usr/bin/env node
/**
 * vibe-deploy CLI entry point. The commands themselves are in program.ts.
 */
import { logger } from '../core/logger.js';
import { renderError } from './errors.js';
import { createProgram, type GlobalFlags } from './program.js';

const program = createProgram();

async function main(): Promise<void> {
  try {
    await program.parseAsync(process.argv);
  } catch (error) {
    const debug = program.opts<GlobalFlags>().debug ?? process.env.VIBE_DEPLOY_DEBUG === '1';
    process.exitCode = renderError(error, debug);
  }
}

process.on('unhandledRejection', (reason) => {
  process.exitCode = renderError(reason, process.env.VIBE_DEPLOY_DEBUG === '1');
});

// Ctrl+C during a prompt should exit quietly, not dump a stack trace.
process.on('SIGINT', () => {
  logger.print('');
  logger.print('Cancelled.');
  process.exit(130);
});

void main();

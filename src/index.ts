/**
 * Public API surface.
 *
 * Most people only use the `vibe-deploy` CLI, but the pieces are importable so
 * a project can type-check its own `vibe.config.ts`, or embed the deployment
 * engine in a custom script.
 */

// Configuration
export {
  defineConfig,
  parseConfig,
  validateConsistency,
  vibeConfigSchema,
  type VibeConfig,
  type VibeConfigInput,
  type ServiceSelection,
  type StripeProduct,
} from './config/schema.js';
export { loadConfig, requireConfig, findConfigFile, hasConfig } from './config/load.js';
export { renderConfigFile, writeConfigFile, ensureGitignore } from './config/generate.js';
export { readGlobalConfig, writeGlobalConfig, isSetupComplete } from './config/global.js';

// Detection
export { detectProject, type DetectionResult, type DetectionSignal } from './detection/detect.js';

// Credentials
export {
  getCredentials,
  requireCredentials,
  saveCredentials,
  deleteCredentials,
  hasCredentials,
  listConfiguredProviders,
} from './credentials/manager.js';
export { getBackend, isUsingFallbackStore, InMemoryBackend, setBackend } from './credentials/store.js';
export type {
  ProviderId,
  CredentialMap,
  SecretStoreBackend,
} from './credentials/types.js';

// Environment
export {
  EnvManifest,
  envVar,
  isClientExposed,
  looksSecret,
  ALL_TARGETS,
  type EnvVarSpec,
  type EnvTarget,
  type EnvIssue,
} from './environment/manifest.js';

// Providers
export { allProviders, getProvider, enabledProviders } from './providers/registry.js';
export type {
  Provider,
  DeploymentContext,
  PlannedAction,
  ValidationResult,
  ProviderCategory,
} from './providers/types.js';

// Deployment
export { deploy, planDeployment, type DeployOptions, type DeployResult } from './deployment/engine.js';
export { buildPlan, renderPlan, type DeploymentPlan } from './deployment/plan.js';
export { readState, writeState, updateState, type ProjectState } from './deployment/state.js';
export { verifyDeployment, type VerificationResult } from './deployment/verify.js';

// Migrations
export {
  analyzeSql,
  analyzeSqlFiles,
  splitStatements,
  type MigrationAnalysis,
  type MigrationFinding,
} from './migrations/safety.js';
export { detectDrizzle, runMigrations, hashMigrations } from './migrations/drizzle.js';
export { detectPrisma, runPrismaMigrations } from './migrations/prisma.js';

// Utilities
export { mask, maskDeep, previewSecret, previewConnectionString, registerSecret } from './utils/mask.js';
export { VibeError, AuthError, CancelledError, isVibeError } from './utils/errors.js';

// Runtime helpers for application code
export {
  createStorage,
  buildObjectKey,
  S3CompatibleStorage,
  type StorageProvider,
  type UploadInput,
  type UploadResult,
} from './runtime/storage/index.js';

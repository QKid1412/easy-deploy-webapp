/**
 * Human explanations for failures.
 *
 * The engine and providers raise precise, technical `VibeError`s. That is the
 * right thing for Advanced Mode and for bug reports, but "Neon API error
 * (401)" means nothing to a beginner. `explainError()` turns any failure into
 * a headline, an explanation, advice, what changed and the recovery actions
 * that fit, e.g.:
 *
 *   ❌ I couldn't connect to Neon.
 *   This usually means the Neon login has expired, or the key was deleted.
 *   Reconnecting takes about a minute - I'll open Neon for you.
 *   Nothing was changed.
 *
 * The technical message is kept (masked) for "Show me what went wrong".
 */
import type { ProviderId } from '../credentials/types.js';
import { PROVIDER_IDS } from '../credentials/types.js';
import { CancelledError, NonInteractiveError, VibeError, errorMessage } from '../utils/errors.js';
import { mask } from '../utils/mask.js';
import { PROVIDER_GUIDES } from './catalog.js';

export type ErrorKind =
  | 'auth'
  | 'permission'
  | 'missing-credentials'
  | 'network'
  | 'rate-limit'
  | 'outage'
  | 'not-found'
  | 'conflict'
  | 'plan-limit'
  | 'build'
  | 'git-missing'
  | 'git-identity'
  | 'git-push'
  | 'cli-missing'
  | 'migration-declined'
  | 'backup-failed'
  | 'rollback-unavailable'
  | 'rollback-failed'
  | 'environment'
  | 'config'
  | 'non-interactive'
  | 'cancelled'
  | 'unknown';

export type RecoveryActionId =
  | 'reconnect'
  | 'retry'
  | 'skip'
  | 'details'
  | 'open-dashboard'
  | 'exit';

export interface RecoveryAction {
  id: RecoveryActionId;
  label: string;
}

export interface FriendlyError {
  kind: ErrorKind;
  provider?: ProviderId;
  /** "I couldn't connect to Neon." */
  headline: string;
  /** "This usually means the Neon login has expired." */
  explanation: string;
  /** What the user can do, in plain words. */
  advice?: string;
  /** "Nothing was changed." / "What was already set up is safe." */
  changes: string;
  changesMade: boolean;
  /** Actions that make sense for this failure, most useful first. */
  actions: RecoveryAction[];
  /** Masked technical detail - only shown on request or in Advanced Mode. */
  technical: string;
}

/** Maps anything a provider writes in `error.provider` onto a provider id. */
export function normaliseProvider(value: string | undefined): ProviderId | undefined {
  if (!value) return undefined;
  const lower = value.toLowerCase();
  if ((PROVIDER_IDS as string[]).includes(lower)) return lower as ProviderId;
  if (lower.includes('r2') || lower.includes('cloudflare')) return 'cloudflare-r2';
  for (const id of PROVIDER_IDS) {
    if (lower.includes(id) || lower.includes(PROVIDER_GUIDES[id].name.toLowerCase())) return id;
  }
  return undefined;
}

function statusOf(error: unknown): number | undefined {
  if (error instanceof VibeError && error.status) return error.status;
  const match = errorMessage(error).match(/\((\d{3})\)/);
  return match ? Number(match[1]) : undefined;
}

function technicalText(error: unknown): string {
  if (error instanceof VibeError) {
    const parts = [error.message];
    if (error.reason) parts.push(error.reason);
    return mask(parts.join('\n'));
  }
  return mask(errorMessage(error));
}

/** Classifies a failure. Order matters: the most specific signal wins. */
export function classifyError(error: unknown): ErrorKind {
  if (error instanceof CancelledError) return 'cancelled';
  if (error instanceof NonInteractiveError) return 'non-interactive';

  const status = statusOf(error);
  const message = errorMessage(error).toLowerCase();
  const reason = error instanceof VibeError ? (error.reason ?? '').toLowerCase() : '';
  const text = `${message}\n${reason}`;

  if (message.startsWith('missing credentials') || /no \S+ credentials found/.test(text)) {
    return 'missing-credentials';
  }
  if (status === 401 || /authentication failed|unauthori[sz]ed|invalid (api )?(key|token)|expired/.test(text)) {
    return 'auth';
  }
  if (status === 403 || /forbidden|lack the required scope|permission|not allowed/.test(text)) {
    return 'permission';
  }
  // Before plan-limit: a backup that hit Neon's branch limit needs its own advice.
  if (/database backup failed/.test(text)) return 'backup-failed';
  // Before plan-limit too: Vercel's Hobby rollback limit says "upgrade".
  if (/^(rollback failed|database restore failed)|not live yet/.test(message)) return 'rollback-failed';
  if (/^(nothing to roll back|no database backup to restore|this backup cannot be restored|this backup is of a different)/.test(message)) {
    return 'rollback-unavailable';
  }
  if (/needs (your|explicit) confirmation/.test(message)) return 'non-interactive';
  if (status === 402 || /quota|plan limit|limit reached|exceeded|upgrade your plan|payment required/.test(text)) {
    return 'plan-limit';
  }
  if (status === 429 || /rate limit/.test(text)) return 'rate-limit';
  // Our own wait for a build or release ran out - not a connection problem,
  // so it must win over the "timed out" network rule below.
  if (/timed out waiting for the (vercel build|render deploy)/.test(text)) return 'build';
  if (/timed out|could not reach|enotfound|econnrefused|econnreset|etimedout|network|fetch failed/.test(text)) {
    return 'network';
  }
  if (status !== undefined && status >= 500) return 'outage';
  if (/git is not installed|`git` was not found/.test(text)) return 'git-missing';
  if (/commit identity|user\.name/.test(text)) return 'git-identity';
  if (/git push failed/.test(text)) return 'git-push';
  if (/cli is not installed|was not found on your path/.test(text)) return 'cli-missing';
  if (/build failed|deployment (error|failed|canceled)|remote build/.test(text)) {
    return 'build';
  }
  if (/destructive migration declined|stopped before the database was modified/.test(text)) {
    return 'migration-declined';
  }
  if (/environment variable validation/.test(text)) return 'environment';
  if (/configuration is invalid|not configured for vibe-deploy|vibe\.config/.test(text)) return 'config';
  if (status === 404) return 'not-found';
  if (status === 409 || /already exists/.test(text)) return 'conflict';
  return 'unknown';
}

const EXIT: RecoveryAction = { id: 'exit', label: 'Exit' };
const DETAILS: RecoveryAction = { id: 'details', label: '🔍 Show me what went wrong' };
const RETRY: RecoveryAction = { id: 'retry', label: '🔄 Try again' };

/** Builds the human explanation for any error. */
export function explainError(error: unknown, providerHint?: ProviderId): FriendlyError {
  const kind = classifyError(error);
  const provider =
    normaliseProvider(error instanceof VibeError ? error.provider : undefined) ?? providerHint;
  const name = provider ? PROVIDER_GUIDES[provider].name : 'the service';
  const changesMade = error instanceof VibeError ? error.changesMade : false;
  const changes = changesMade
    ? "Don't worry - everything that was already set up is safe, and will be reused next time."
    : 'Nothing was changed.';

  const reconnect: RecoveryAction = {
    id: 'reconnect',
    label: provider ? `Yes — reconnect ${name} now` : 'Reconnect my accounts',
  };
  const skip: RecoveryAction | null =
    // The hosts cannot be skipped: without them there is nothing to deploy.
    provider && provider !== 'vercel' && provider !== 'render' ? { id: 'skip', label: `Skip ${name}` } : null;
  const dashboard: RecoveryAction | null = provider
    ? { id: 'open-dashboard', label: `🌐 Open ${name}` }
    : null;

  const base = { kind, provider, changes, changesMade, technical: technicalText(error) };
  const compact = (actions: Array<RecoveryAction | null>) =>
    actions.filter((action): action is RecoveryAction => action !== null);

  switch (kind) {
    case 'auth':
      return {
        ...base,
        headline: `I couldn't connect to ${name}.`,
        explanation: `This usually means the ${name} login has expired, or the key was deleted.`,
        advice: `Reconnecting takes about a minute - I'll open ${name} for you.`,
        actions: compact([reconnect, RETRY, skip, EXIT]),
      };
    case 'permission':
      return {
        ...base,
        headline: `${name} said Vibe Deploy isn't allowed to do that.`,
        explanation: `The key you connected doesn't have enough permission${provider ? ` (it needs: ${PROVIDER_GUIDES[provider].permissions})` : ''}.`,
        advice: 'Reconnect and create a new key with the permissions shown.',
        actions: compact([reconnect, DETAILS, skip, EXIT]),
      };
    case 'missing-credentials':
      return {
        ...base,
        headline: provider ? `${name} isn't connected yet.` : 'Some accounts are not connected yet.',
        explanation: 'Vibe Deploy needs to connect to each service your app uses before it can set them up.',
        advice: 'No problem - I can connect them now.',
        actions: compact([{ id: 'reconnect', label: `🔧 Connect ${provider ? name : 'my accounts'}` }, skip, EXIT]),
      };
    case 'network':
      return {
        ...base,
        headline: provider ? `I couldn't reach ${name}.` : "I couldn't reach the internet.",
        explanation: 'This is usually a Wi-Fi hiccup, a VPN, or a company firewall.',
        advice: 'Check that you are online, then try again.',
        actions: compact([RETRY, DETAILS, EXIT]),
      };
    case 'rate-limit':
      return {
        ...base,
        headline: `${name} asked us to slow down.`,
        explanation: 'Too many requests were sent in a short time. This clears up on its own.',
        advice: 'Wait about a minute, then try again.',
        actions: compact([RETRY, EXIT]),
      };
    case 'outage':
      return {
        ...base,
        headline: `${name} is having problems right now.`,
        explanation: `This is on ${name}'s side, not yours.`,
        advice: 'Try again in a few minutes.',
        actions: compact([RETRY, dashboard, DETAILS, EXIT]),
      };
    case 'plan-limit':
      return {
        ...base,
        headline: `Your ${name} plan has reached a limit.`,
        explanation: `Free plans have limits (for example, a maximum number of projects). ${name} is refusing to create more.`,
        advice: `Open ${name} to remove an old project or upgrade your plan, then try again.`,
        actions: compact([dashboard, RETRY, DETAILS, EXIT]),
      };
    case 'not-found':
      return {
        ...base,
        headline: `${name} couldn't find something it expected.`,
        explanation:
          'It may have been deleted from the website, or the key belongs to a different account.',
        advice: 'Trying again lets Vibe Deploy recreate or re-link it.',
        actions: compact([RETRY, reconnect, DETAILS, EXIT]),
      };
    case 'conflict':
      return {
        ...base,
        headline: `${name} already has something with that name.`,
        explanation: 'Vibe Deploy will reuse it when you try again.',
        actions: compact([RETRY, DETAILS, EXIT]),
      };
    case 'build':
      if (/timed out waiting/i.test(errorMessage(error))) {
        return {
          ...base,
          headline: `${name === 'the service' ? 'The deploy' : `The ${name} deploy`} is taking longer than expected.`,
          explanation: 'I stopped waiting, but the build or release may still finish on its own.',
          advice: `Check its progress in ${name === 'the service' ? 'the dashboard' : `the ${name} dashboard`}, then try again if it failed.`,
          actions: compact([dashboard, RETRY, DETAILS, EXIT]),
        };
      }
      return {
        ...base,
        headline: "Your app didn't build.",
        explanation:
          'Something in the code stopped it from building on Vercel - usually a typo, a missing package, or a type error.',
        advice:
          'Run your app locally (npm run build) to see the same error. Your AI coding assistant can usually fix it if you paste the error.',
        actions: compact([DETAILS, RETRY, dashboard, EXIT]),
      };
    case 'git-missing':
      return {
        ...base,
        headline: 'Git is not installed on this computer.',
        explanation: 'Git keeps a history of your code and is needed to upload it to GitHub.',
        advice: 'Install it from https://git-scm.com/downloads (the default options are fine), then try again.',
        actions: compact([RETRY, EXIT]),
      };
    case 'git-identity':
      return {
        ...base,
        headline: 'Git needs to know your name first.',
        explanation: 'Every saved version of your code is labelled with a name and email.',
        advice: 'Try again - I will ask for them and set them up for this project.',
        actions: compact([RETRY, EXIT]),
      };
    case 'git-push':
      return {
        ...base,
        headline: "I couldn't upload your code to GitHub.",
        explanation:
          'Usually the online copy has changes this computer does not, or your key cannot write to that repository.',
        actions: compact([DETAILS, RETRY, reconnect, EXIT]),
      };
    case 'cli-missing':
      return {
        ...base,
        headline: `A ${name} helper program is missing.`,
        explanation: 'The option you chose needs an extra program that is not installed.',
        advice: 'Reconnect and choose "paste a key" instead - it works without extra programs.',
        actions: compact([reconnect, DETAILS, EXIT]),
      };
    case 'migration-declined':
      return {
        ...base,
        headline: 'I stopped before changing your database.',
        explanation:
          'The latest database update would delete data, and it was not confirmed. Your data is untouched.',
        advice:
          'Ask your AI assistant to change the schema so no columns or tables are removed, or confirm the deletion if it is intended.',
        actions: compact([DETAILS, RETRY, EXIT]),
      };
    case 'backup-failed':
      return {
        ...base,
        headline: "I couldn't back up your database, so I didn't change it.",
        explanation:
          'Before updating your database I save a copy in Neon, so a bad update can be undone. Neon would not make the copy. Your data is untouched.',
        advice: /limit|quota/i.test(technicalText(error))
          ? 'Your Neon plan has a limit on database branches. Open Neon, delete branches you no longer need, then try again.'
          : 'Try again. If it keeps failing, you can turn the backup off with migrations.backup: false in vibe.config.ts.',
        actions: compact([RETRY, dashboard, DETAILS, EXIT]),
      };
    case 'rollback-unavailable':
      return {
        ...base,
        headline: "There's no earlier version I can go back to.",
        explanation: /backup/i.test(base.technical)
          ? 'I can only restore the database from a copy I saved right before a database update, and there is no usable one.'
          : 'Going back needs an earlier version that was live, and I could not find one for this app.',
        advice: 'Fixing the problem and deploying again is the way forward.',
        actions: compact([DETAILS, EXIT]),
      };
    case 'rollback-failed': {
      const notLive = /not live yet/i.test(base.technical);
      return {
        ...base,
        headline: /database/i.test(base.technical)
          ? "I couldn't restore your database."
          : notLive
            ? 'Your new version is ready, but not live yet.'
            : "I couldn't go back to the previous version.",
        explanation: /hobby|upgrade/i.test(base.technical)
          ? "On Vercel's free plan you can only go back one version (to the one just before the current)."
          : notLive
            ? 'Your site was rolled back earlier, so Vercel waits for a go-ahead before switching to a new version, and that step failed.'
            : `${name} would not make the change.`,
        advice: notLive
          ? 'Try again, or open Vercel, pick the newest deployment and choose Promote.'
          : 'Try again in a minute. "Show me what went wrong" lists exactly what was already done.',
        actions: compact([DETAILS, RETRY, dashboard, EXIT]),
      };
    }
    case 'environment':
      return {
        ...base,
        headline: "Some of your app's settings are missing.",
        explanation: 'Your app needs a value that Vibe Deploy cannot create by itself.',
        actions: compact([DETAILS, RETRY, EXIT]),
      };
    case 'config':
      return {
        ...base,
        headline: "This project's Vibe Deploy settings need attention.",
        explanation: 'Choose "Configure this project" from the menu and Vibe Deploy will fix them.',
        actions: compact([DETAILS, EXIT]),
      };
    case 'non-interactive':
      return {
        ...base,
        headline: 'I need to ask you a question, but this terminal cannot answer.',
        explanation: 'Vibe Deploy is running without a keyboard (for example in CI, or with --yes).',
        advice: 'Run `vibe-deploy` in a normal terminal window.',
        actions: [EXIT],
      };
    case 'cancelled':
      return {
        ...base,
        headline: 'Cancelled.',
        explanation: 'You stopped the process.',
        actions: [EXIT],
      };
    default:
      return {
        ...base,
        headline: provider ? `Something went wrong with ${name}.` : 'Something went wrong.',
        explanation: "I don't recognise this problem, but trying again often helps.",
        actions: compact([RETRY, DETAILS, EXIT]),
      };
  }
}

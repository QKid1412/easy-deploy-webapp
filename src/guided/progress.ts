/**
 * Installer-style deployment progress.
 *
 *   🚀 Deploying my-app
 *
 *   [████████████████░░░░] 78%
 *
 *   ✓ Connected GitHub
 *   ✓ Created Vercel project
 *   → Building application...
 *   ○ Checking your website
 *
 * On a TTY the block is redrawn in place. If anything else wrote to the
 * terminal in between (a prompt, a warning), the block is printed afresh
 * below it instead, so nothing is ever overwritten. Without a TTY (CI, tests)
 * only the transitions are printed, one line each.
 */
import { logger, colors } from '../core/logger.js';
import { isAdvanced } from '../core/mode.js';
import type { DeployStepId, ProgressEvent } from '../deployment/engine.js';

interface StepLabel {
  active: string;
  done: string;
  /** Shown instead of `done` when the resource already existed. */
  reused?: string;
  /** Advanced Mode label. */
  technical: string;
}

export const STEP_LABELS: Record<DeployStepId, StepLabel> = {
  check: { active: 'Checking your project...', done: 'Project checked', technical: 'Validate config and credentials' },
  github: { active: 'Saving your code to GitHub...', done: 'Connected GitHub', reused: 'Code saved to GitHub', technical: 'GitHub repository + push' },
  vercel: { active: 'Setting up your website on Vercel...', done: 'Created Vercel project', reused: 'Vercel project ready (reused)', technical: 'Vercel project link/create' },
  render: { active: 'Setting up your backend on Render...', done: 'Created Render service', reused: 'Backend service ready (reused)', technical: 'Render web service link/create' },
  neon: { active: 'Creating your database...', done: 'Created Neon database', reused: 'Database ready (reused - your data is kept)', technical: 'Neon project, branch and connection string' },
  stripe: { active: 'Connecting payments...', done: 'Connected Stripe', technical: 'Stripe products, prices and webhook endpoint' },
  'cloudflare-r2': { active: 'Setting up file storage...', done: 'Created R2 bucket', reused: 'File storage ready (reused)', technical: 'R2 bucket and S3 credentials' },
  resend: { active: 'Setting up email...', done: 'Configured Resend', technical: 'Resend API key and sender' },
  environment: { active: 'Configuring your app...', done: 'Environment configured', technical: 'Environment manifest validated and pushed' },
  migrations: { active: 'Updating your database safely...', done: 'Database updated safely', technical: 'Database migrations' },
  deploy: { active: 'Building application...', done: 'Built and deployed', technical: 'Build + deploy' },
  verify: { active: 'Checking your website...', done: 'Website is responding', technical: 'Health check' },
};

type StepStatus = 'pending' | 'active' | 'done' | 'skipped' | 'failed';

function label(step: DeployStepId, status: StepStatus, reused = false): string {
  const labels = STEP_LABELS[step];
  if (isAdvanced()) return `${labels.technical}${reused && status === 'done' ? ' (reused)' : ''}`;
  if (status === 'done' || status === 'skipped') return (reused && labels.reused) || labels.done;
  return labels.active.replace(/\.\.\.$/, '');
}

export class ProgressView {
  private readonly status = new Map<DeployStepId, StepStatus>();
  private readonly details = new Map<DeployStepId, string>();
  private renderedLines = 0;
  private lastCount = -1;
  private readonly live: boolean;
  /** Steps whose resource already existed before this deploy. */
  private readonly reused: Set<DeployStepId>;

  /**
   * `live` redraws the block in place. It defaults to on for an interactive
   * terminal; Advanced Mode turns it off because raw logs stream alongside.
   */
  constructor(
    private readonly title: string,
    private readonly steps: DeployStepId[],
    options: { live?: boolean; reused?: Iterable<DeployStepId> } = {},
  ) {
    for (const step of steps) this.status.set(step, 'pending');
    this.live = (options.live ?? true) && Boolean(process.stdout.isTTY) && !process.env.CI;
    this.reused = new Set(options.reused ?? []);
  }

  /** Prints the header and the initial (all pending) block. */
  begin(): void {
    logger.render('');
    logger.render(colors.bold(`🚀 ${this.title}`));
    logger.render('');
    if (this.live) this.draw();
  }

  handle(event: ProgressEvent): void {
    if (!this.status.has(event.step)) return;

    switch (event.type) {
      case 'start':
        this.status.set(event.step, 'active');
        if (!this.live) logger.render(`${colors.cyan('→')} ${label(event.step, 'active')}...`);
        break;
      case 'done':
        this.status.set(event.step, 'done');
        if (event.detail) this.details.set(event.step, event.detail);
        if (!this.live) logger.render(`${colors.green('✓')} ${label(event.step, 'done', this.reused.has(event.step))}`);
        break;
      case 'skip':
        this.status.set(event.step, 'skipped');
        if (event.detail) this.details.set(event.step, event.detail);
        if (!this.live) logger.render(`${colors.dim('✓')} ${label(event.step, 'skipped')}${colors.dim(' (nothing to do)')}`);
        break;
      case 'fail':
        this.status.set(event.step, 'failed');
        if (!this.live) logger.render(`${colors.red('✗')} ${label(event.step, 'failed')} ${colors.dim('- stopped')}`);
        break;
    }

    if (this.live) this.draw();
  }

  percent(): number {
    const finished = [...this.status.values()].filter((value) => value === 'done' || value === 'skipped').length;
    return Math.round((finished / Math.max(1, this.steps.length)) * 100);
  }

  /** Final summary line after the view is finished. */
  /** After a failure the recovery screen offers the details instead. */
  end(succeeded: boolean): void {
    if (!this.live) {
      logger.render('');
      logger.render(`${this.bar()} ${this.percent()}%`);
    }
    logger.render('');
    if (succeeded && !isAdvanced()) {
      logger.render(colors.dim('Detailed logs are saved - choose "View detailed logs" to see them.'));
    }
  }

  private bar(): string {
    const width = 20;
    const filled = Math.round((this.percent() / 100) * width);
    return `[${colors.green('█'.repeat(filled))}${colors.dim('░'.repeat(width - filled))}]`;
  }

  private lines(): string[] {
    const lines = [`${this.bar()} ${this.percent()}%`, ''];
    for (const step of this.steps) {
      const status = this.status.get(step) ?? 'pending';
      const text = label(step, status, this.reused.has(step));
      const detail = isAdvanced() && this.details.get(step) ? colors.dim(` (${this.details.get(step)})`) : '';
      switch (status) {
        case 'done':
          lines.push(`${colors.green('✓')} ${text}${detail}`);
          break;
        case 'skipped':
          lines.push(`${colors.dim('✓')} ${text}${colors.dim(' (nothing to do)')}`);
          break;
        case 'active':
          lines.push(`${colors.cyan('→')} ${colors.bold(text)}...`);
          break;
        case 'failed':
          lines.push(`${colors.red('✗')} ${text}`);
          break;
        default:
          lines.push(`${colors.dim('○')} ${colors.dim(text)}`);
      }
    }
    return lines;
  }

  private draw(): void {
    const lines = this.lines();
    // Redraw in place only when nothing else has been printed since the
    // last render - otherwise we would erase a prompt or a warning.
    if (this.renderedLines > 0 && logger.outputCount() === this.lastCount) {
      logger.renderRaw(`\x1b[${this.renderedLines}A\x1b[0J`);
    }
    for (const line of lines) logger.render(line);
    this.renderedLines = lines.length;
    this.lastCount = logger.outputCount();
  }
}

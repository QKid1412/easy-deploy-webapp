/**
 * `vibe-deploy help [topic]` and the "❓ Help" menu.
 *
 * Help is organised around questions a beginner actually has ("Why do I need
 * Stripe?", "What is an API key?"), not around flags.
 */
import { colors } from '../core/logger.js';
import * as ui from '../core/ui.js';
import { CAPABILITIES, CONCEPTS, PROVIDER_GUIDES, findTopic } from '../guide/catalog.js';
import { blank, gotIt, say } from './shared.js';

const COMMANDS: Array<[string, string]> = [
  ['vibe-deploy', 'Start here - a menu that does everything below'],
  ['vibe-deploy setup', 'Connect your accounts (one time per computer)'],
  ['vibe-deploy explain', 'What does my app need?'],
  ['vibe-deploy deploy', 'Put this app online'],
  ['vibe-deploy status', 'Is my app live? Which services does it use?'],
  ['vibe-deploy rollback', 'My site broke after a deploy: go back to the previous version'],
  ['vibe-deploy credentials', 'See, test, add, reconnect or remove connections'],
  ['vibe-deploy marketing-check', 'Can people find it, and can it email and take payments?'],
  ['vibe-deploy ci', 'Let GitHub deploy on every push'],
  ['vibe-deploy mode', 'Switch between Beginner and Advanced Mode'],
  ['vibe-deploy help <topic>', 'Explain something, e.g. help stripe'],
];

/** Old command names that still run, and what they are now (`command` is the one whose flags apply). */
export const COMMAND_ALIASES: Record<string, { command: string; now: string }> = {
  'seo-check': { command: 'marketing-check', now: 'vibe-deploy marketing-check --only seo [--fix]' },
  services: { command: 'status', now: 'the Services section of vibe-deploy status (--json includes it)' },
};

export function commandAlias(name: string): { command: string; now: string } | undefined {
  return Object.hasOwn(COMMAND_ALIASES, name) ? COMMAND_ALIASES[name] : undefined;
}

/** Prints the answer for one topic. Returns false when nothing matched. */
export function explainTopic(query: string): boolean {
  const alias = commandAlias(query.trim());
  if (alias) {
    blank();
    say(`${colors.cyan(`vibe-deploy ${query.trim()}`)} still works. It is now: ${alias.now}`);
    blank();
    return true;
  }

  const topic = findTopic(query);
  if (!topic) return false;

  blank();
  if (topic.kind === 'provider') {
    const guide = topic.guide;
    const capability = CAPABILITIES[guide.capability];
    say(colors.bold(`? Why do I need ${guide.name}?`));
    blank();
    say(guide.whatIsIt);
    say(guide.whyConnect);
    blank();
    say(colors.dim(`Used for: ${capability.name.toLowerCase()} - ${capability.why.charAt(0).toLowerCase()}${capability.why.slice(1)}`));
    say(colors.dim(`Cost: ${guide.freeTier}`));
    say(colors.dim(`Sign up: ${guide.signupUrl}`));
  } else if (topic.kind === 'capability') {
    const guide = topic.guide;
    const provider = PROVIDER_GUIDES[guide.provider];
    say(colors.bold(`${guide.emoji} ${guide.name}`));
    blank();
    say(guide.why);
    if (guide.examples) say(colors.dim(`For example: ${guide.examples.join(', ')}.`));
    blank();
    say(`Vibe Deploy uses ${provider.name}: ${provider.whatIsIt}`);
  } else {
    say(colors.bold(topic.guide.title));
    blank();
    say(topic.guide.answer);
  }
  blank();
  return true;
}

function renderOverview(): void {
  blank();
  say(colors.bold('🚀 Vibe Deploy - help'));
  blank();
  say(`The easiest way to use Vibe Deploy is to run ${colors.cyan('vibe-deploy')} and pick from the menu.`);
  say("You don't need to remember any commands.");
  blank();
  say(colors.bold('Commands'));
  for (const [command, description] of COMMANDS) {
    say(`  ${colors.cyan(command.padEnd(26))} ${description}`);
  }
  blank();
  say(colors.bold('Ask about anything'));
  say(`  ${colors.cyan('vibe-deploy help stripe')}      ${colors.cyan('vibe-deploy help database')}`);
  say(`  ${colors.cyan('vibe-deploy help "api key"')}   ${colors.cyan('vibe-deploy help webhooks')}`);
  blank();
  say(colors.dim('Topics: ' + [...Object.values(PROVIDER_GUIDES).map((guide) => guide.name.split(' ')[0].toLowerCase()), ...CONCEPTS.map((concept) => concept.id)].join(', ')));
  blank();
  say(colors.dim('Guides: docs/FIRST_DEPLOYMENT.md and docs/TROUBLESHOOTING_FOR_HUMANS.md'));
  say(colors.dim('All flags: vibe-deploy --help'));
  blank();
}

export async function helpCommand(topic?: string): Promise<number> {
  if (!topic) {
    renderOverview();
    return 0;
  }
  if (explainTopic(topic)) return 0;

  blank();
  say(`I don't have an explanation for "${topic}" yet.`);
  say(colors.dim('Try one of: vibe-deploy help stripe | database | "api key" | webhooks | migrations'));
  blank();
  return 1;
}

/** The interactive "❓ Help" picker from the main menu. */
export async function runHelpMenu(): Promise<void> {
  for (;;) {
    const choice = await ui.select<string>({
      message: 'What would you like to know?',
      options: [
        ...CONCEPTS.map((concept) => ({ value: concept.id, label: concept.title })),
        ...Object.values(PROVIDER_GUIDES).map((guide) => ({ value: guide.id, label: `Why do I need ${guide.name}?` })),
        { value: 'back', label: '← Back' },
      ],
      initialValue: CONCEPTS[0].id,
      fallback: 'back',
    });
    if (choice === 'back') return;
    explainTopic(choice);
    await gotIt();
  }
}

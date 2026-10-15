/**
 * `vibe-deploy mode [beginner|advanced]` and the settings screen.
 */
import { colors } from '../core/logger.js';
import * as ui from '../core/ui.js';
import { getMode, saveMode, type ExperienceMode } from '../core/mode.js';
import { blank, done, say } from './shared.js';

const DESCRIPTIONS: Record<ExperienceMode, string> = {
  beginner: 'Plain English. Hides keys, IDs, connection strings and raw logs.',
  advanced: 'Shows everything: resource IDs, setting names, evidence and raw logs.',
};

export async function modeCommand(value?: string): Promise<number> {
  if (value) {
    const mode = value.toLowerCase();
    if (mode !== 'beginner' && mode !== 'advanced') {
      say(`Unknown mode "${value}". Use: vibe-deploy mode beginner  or  vibe-deploy mode advanced`);
      return 1;
    }
    await saveMode(mode);
    blank();
    done(`${mode === 'beginner' ? 'Beginner' : 'Advanced'} Mode is on.`);
    say(colors.dim(`  ${DESCRIPTIONS[mode]}`));
    blank();
    return 0;
  }

  await runSettings();
  return 0;
}

/** The "🎚 Settings" screen: currently the Beginner/Advanced toggle. */
export async function runSettings(): Promise<void> {
  const current = getMode();
  blank();
  say(colors.bold('⚙️  Settings'));
  blank();
  say(`You are in ${colors.bold(current === 'beginner' ? 'Beginner Mode' : 'Advanced Mode')}.`);
  say(colors.dim(DESCRIPTIONS[current]));
  blank();

  const choice = await ui.select<ExperienceMode | 'back'>({
    message: 'Which mode would you like?',
    options: [
      { value: 'beginner', label: 'Beginner Mode', hint: current === 'beginner' ? 'current - recommended' : 'recommended' },
      { value: 'advanced', label: 'Advanced Mode', hint: current === 'advanced' ? 'current' : 'show technical details' },
      { value: 'back', label: '← Back' },
    ],
    initialValue: current,
    fallback: 'back',
  });
  if (choice === 'back' || choice === current) return;

  await saveMode(choice);
  done(`${choice === 'beginner' ? 'Beginner' : 'Advanced'} Mode is on.`);
}

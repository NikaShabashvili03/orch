// Claude's Settings dialog: Status · Config · Usage · Stats (Tab cycles, Esc closes),
// and /cost for this session.
import { log } from '../ui.js';
import { statsLines } from '../limits.js';
import { settingsDialog } from '../dialog.js';
import { VERSION, live, alias } from './shared.js';

export const commands = alias({
  status: ({ engine }) => settingsDialog(engine, { tab: 'Status', version: VERSION, session: live.session }),
  cost: ({ engine }) => { engine.cost(); },
  // Usage: every agent's subscription limits, live from each CLI.
  usage: ({ engine }) => settingsDialog(engine, { tab: 'Usage', version: VERSION, session: live.session }),
  stats: async ({ engine }, arg) => {
    if (arg) log(statsLines({ days: parseInt(arg, 10) || 7, project: /here|project/.test(arg) ? engine.cwd : undefined }, process.stdout.columns || 100).join('\n'));
    else await settingsDialog(engine, { tab: 'Stats', version: VERSION, session: live.session });
  },
}, { tokens: 'cost' });

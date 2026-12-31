#!/usr/bin/env node
import { createRequire } from 'node:module';
import { Command } from 'commander';
import { cmdLogin } from './commands/login.js';
import { cmdInit, cmdListHarnesses } from './commands/init.js';
import { cmdUp } from './commands/up.js';
import { cmdDown } from './commands/down.js';
import { cmdStatus } from './commands/status.js';
import { cmdAttach } from './commands/attach.js';
import { cmdCompact } from './commands/compact.js';
import { cmdLogout } from './commands/logout.js';
import { cmdRefresh } from './commands/refresh.js';
import {
  cmdAccountList,
  cmdAccountUse,
  cmdAccountRemove,
  cmdAccountAdd,
} from './commands/account.js';

// Single source of truth: read version from package.json at runtime.
// `../package.json` resolves from dist/bin.js to the package root post-install;
// npm always includes package.json in the tarball regardless of `files`.
const require = createRequire(import.meta.url);
const { version } = require('../package.json') as { version: string };

const program = new Command();

program
  .name('moot')
  .description('Host-side operator CLI for the Moot agent team workflow')
  .version(version);

program
  .command('login')
  .description('Authenticate against mootup.io and store credential')
  .option('--token <pat>', 'Personal access token (prompts if omitted)')
  .option('--api-url <url>', 'Moot API URL', 'https://mootup.io')
  .option('--profile <name>', 'Named profile (default "default")')
  .action((opts) => cmdLogin(opts));

program
  .command('init')
  .description('Adopt agents in an existing space or install a team')
  .option('--force', 'Rotate keys for already-keyed agents (destructive)', false)
  .option('--yes', 'Skip all confirmation prompts', false)
  .option('--api-url <url>', 'Moot API URL (overrides stored credential)')
  .option('--profile <name>', 'Named profile (default "default")')
  .option('--space-id <id>', 'Adopt sponsored agents in this existing space (defaults to [convo].space_id)')
  .option('--archetype <id>', 'Archetype to install (skips prompt)')
  .option(
    '--harness <name>',
    'Harness integration (claude-code, cursor-agent, cursor-ide, codex, sdk)',
    'claude-code',
  )
  .option('--show-token', 'For --harness sdk, print the full PAT plaintext', false)
  .option('--list-harnesses', 'List supported harnesses and exit', false)
  .action((opts) => {
    if (opts.listHarnesses) {
      cmdListHarnesses();
      return;
    }
    return cmdInit(opts);
  });

program
  .command('logout')
  .description('Revoke OAuth installation and clear local credential')
  .option('--profile <name>', 'Named profile (default "default")')
  .option('--all', 'Revoke all installations (alias for logout; multi-install deferred)', false)
  .action((opts) => cmdLogout(opts));

program
  .command('refresh')
  .description('Refresh the stored OAuth access token')
  .option('--profile <name>', 'Named profile (default "default")')
  .action((opts) => cmdRefresh(opts));

program
  .command('up')
  .description('Bring the devcontainer up and start the agent team')
  .action(() => cmdUp({}));

program
  .command('down [role]')
  .description('Stop agents (optionally a specific role)')
  .action((role) => cmdDown({ role }));

program
  .command('status')
  .description('Show running agents')
  .action(() => cmdStatus({}));

program
  .command('attach <role>')
  .description('Attach to a role\'s tmux session')
  .action((role) => cmdAttach({ role }));

program
  .command('compact [role]')
  .description('Compact a role\'s context (all roles if omitted)')
  .action((role) => cmdCompact({ role }));

const accountCmd = program
  .command('account')
  .description('Manage local CLI profiles (multi-account)');

accountCmd
  .command('list')
  .description('List registered profiles and mark the current default')
  .action(() => cmdAccountList());

accountCmd
  .command('use <name>')
  .description('Set the default profile')
  .action((name: string) => cmdAccountUse({ name }));

accountCmd
  .command('remove <name>')
  .description('Remove a profile and its credentials')
  .option('--force', 'Remove even if last profile or current default', false)
  .action((name: string, opts: { force?: boolean }) =>
    cmdAccountRemove({ name, force: opts.force === true }),
  );

accountCmd
  .command('add <name>')
  .description('Register a new profile (alias for `moot login --profile <name>`)')
  .option('--token <pat>', 'Personal access token (prompts if omitted)')
  .option('--api-url <url>', 'Moot API URL', 'https://mootup.io')
  .action((name: string, opts: { token?: string; apiUrl?: string }) =>
    cmdAccountAdd({ name, ...(opts.token !== undefined ? { token: opts.token } : {}), ...(opts.apiUrl !== undefined ? { apiUrl: opts.apiUrl } : {}) }),
  );

program.parseAsync(process.argv).catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});

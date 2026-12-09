import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { commandsEndpoint, parseArgs, parseDevVars } from '../../scripts/register-commands';
import {
  COMMANDS,
  CWL_COMMAND,
  CWL_SUBCOMMANDS,
  FLAG_SCOPES,
  INSTALL_PERMISSIONS,
  installUrl,
  LEADERBOARD_SCOPES,
  LEADERBOARD_SORTS,
  LINEUP_MODES,
  type CommandOptionDefinition,
} from '../../src/worker/commands';
import { ApplicationCommandOptionType as Opt } from '../../src/worker/discord';
import { AUTOCOMPLETE_HANDLERS, createDefaultRegistry } from '../../src/worker/handlers';

const NAME = /^[-_\p{L}\p{N}\p{sc=Deva}\p{sc=Thai}]{1,32}$/u;

function sub(name: string): CommandOptionDefinition {
  const found = CWL_COMMAND.options?.find((o) => o.name === name);
  if (!found) throw new Error(`no subcommand ${name}`);
  return found;
}

function option(subcommand: string, name: string): CommandOptionDefinition | undefined {
  return sub(subcommand).options?.find((o) => o.name === name);
}

/** Discord's validation rules, applied recursively. */
function validate(options: CommandOptionDefinition[], path: string): void {
  expect(options.length, path).toBeLessThanOrEqual(25);
  expect(new Set(options.map((o) => o.name)).size, `${path}: duplicate option names`).toBe(options.length);
  let seenOptional = false;
  for (const o of options) {
    const where = `${path} ${o.name}`;
    expect(o.name, where).toMatch(NAME);
    expect(o.name, where).toBe(o.name.toLowerCase());
    expect(o.description.length, where).toBeGreaterThan(0);
    expect(o.description.length, where).toBeLessThanOrEqual(100);
    if (o.type !== Opt.SUB_COMMAND && o.type !== Opt.SUB_COMMAND_GROUP) {
      if (o.required) expect(seenOptional, `${where}: required after optional`).toBe(false);
      else seenOptional = true;
    }
    if (o.choices) {
      expect(o.autocomplete, `${where}: choices + autocomplete`).toBeFalsy();
      expect(o.choices.length, where).toBeLessThanOrEqual(25);
      for (const c of o.choices) {
        expect(c.name.length, where).toBeGreaterThan(0);
        expect(c.name.length, where).toBeLessThanOrEqual(100);
        expect(String(c.value).length, where).toBeLessThanOrEqual(100);
      }
    }
    if (o.options) validate(o.options, where);
  }
}

/** Discord caps the combined text of a command (names, descriptions, choice names/values) at 8000. */
function commandTextLength(options: CommandOptionDefinition[] = []): number {
  return options.reduce(
    (n, o) =>
      n +
      o.name.length +
      o.description.length +
      (o.choices ?? []).reduce((m, c) => m + c.name.length + String(c.value).length, 0) +
      commandTextLength(o.options),
    0,
  );
}

describe('/cwl definition', () => {
  it('is a guild-install, guild-context chat command', () => {
    expect(COMMANDS).toEqual([CWL_COMMAND]);
    expect(CWL_COMMAND).toMatchObject({ name: 'cwl', type: 1, integration_types: [0], contexts: [0] });
    expect(CWL_COMMAND.description.length).toBeLessThanOrEqual(100);
  });

  it('has exactly the planned subcommands', () => {
    expect(CWL_COMMAND.options?.map((o) => o.name)).toEqual([...CWL_SUBCOMMANDS]);
    expect(CWL_COMMAND.options?.every((o) => o.type === Opt.SUB_COMMAND)).toBe(true);
  });

  it("passes Discord's validation rules", () => {
    validate(CWL_COMMAND.options ?? [], '/cwl');
    expect(CWL_COMMAND.name.length + CWL_COMMAND.description.length + commandTextLength(CWL_COMMAND.options)).toBeLessThanOrEqual(8000);
  });

  it('offers private:Boolean on every data subcommand', () => {
    for (const name of CWL_SUBCOMMANDS.filter((s) => s !== 'help')) {
      expect(option(name, 'private')?.type, name).toBe(Opt.BOOLEAN);
      expect(sub(name).options?.at(-1)?.name, name).toBe('private');
    }
    expect(sub('help').options).toBeUndefined();
  });

  it('declares the expected option shapes', () => {
    expect(option('leaderboard', 'scope')?.choices?.map((c) => c.value)).toEqual([...LEADERBOARD_SCOPES]);
    expect(option('leaderboard', 'sort')?.choices?.map((c) => c.value)).toEqual([...LEADERBOARD_SORTS]);
    expect(option('player', 'player')).toMatchObject({ type: Opt.STRING, required: true, autocomplete: true });
    expect(option('flags', 'scope')?.choices?.map((c) => c.value)).toEqual([...FLAG_SCOPES]);
    expect(option('flags', 'player')).toMatchObject({ type: Opt.STRING, required: false, autocomplete: true });
    for (const name of ['war', 'plan', 'review']) {
      expect(option(name, 'round'), name).toMatchObject({ type: Opt.INTEGER, min_value: 1, max_value: 7 });
      expect(option(name, 'round')?.required, name).toBeFalsy();
    }
    expect(option('lineup', 'mode')?.choices?.map((c) => c.value)).toEqual([...LINEUP_MODES]);
    for (const name of ['war', 'review']) {
      expect(option(name, 'season'), name).toMatchObject({ type: Opt.STRING, autocomplete: true });
      expect(option(name, 'season')?.required, name).toBeFalsy();
    }
  });

  it('has a handler for every subcommand and a provider for every autocomplete option', () => {
    const registry = createDefaultRegistry();
    for (const name of CWL_SUBCOMMANDS) expect(registry.get(name), name).toBeDefined();
    const autocompleteOptions = (CWL_COMMAND.options ?? []).flatMap((s) => (s.options ?? []).filter((o) => o.autocomplete).map((o) => `${s.name}.${o.name}`));
    expect(Object.keys(AUTOCOMPLETE_HANDLERS).sort()).toEqual(autocompleteOptions.sort());
  });
});

describe('install link', () => {
  it('adds only the slash commands (guild install): no bot user, no channel permissions', () => {
    const url = installUrl('123456789012345678');
    expect(url).toBe('https://discord.com/oauth2/authorize?client_id=123456789012345678&scope=applications.commands&integration_type=0');
    // Every reply goes through the interaction webhook, so a leaked token can't act as a bot member.
    expect(url).not.toMatch(/\bbot\b|permissions=/);
    // The old constant stays exported (deprecated) for anything that still prints it.
    expect(INSTALL_PERMISSIONS).toBe(String(2048 + 16384 + 65536));
  });

  it('docs/SETUP.md shows that same link, and nothing tells anyone to put the bot token on the Worker', () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
    const setup = read('docs/SETUP.md');
    const shown = installUrl('APPLICATION_ID').replace('APPLICATION_ID', '<APPLICATION_ID>');
    expect(setup).toContain(`\`\`\`\n${shown}\n\`\`\``);
    for (const url of setup.match(/https:\/\/discord\.com\/oauth2\/authorize\S*/g) ?? []) expect(url).toBe(shown);
    // The token is for `npm run register` only (local .dev.vars), never a Worker secret.
    for (const file of ['docs/SETUP.md', 'wrangler.jsonc', '.dev.vars.example', 'README.md']) {
      expect(read(file), file).not.toMatch(/secret put DISCORD_BOT_TOKEN/);
    }
    const example = read('.dev.vars.example');
    expect(example).toContain('Only for `npm run register`');
    expect(example).toContain('Do NOT set it as a Worker secret');
    expect(example).not.toMatch(/set the same values/i);
  });
});

describe('register-commands helpers', () => {
  it('parses .dev.vars files', () => {
    const vars = parseDevVars(
      [
        '# comment',
        'DISCORD_APPLICATION_ID=123',
        'export DISCORD_BOT_TOKEN="abc.def#ghi"  # trailing comment',
        "DISCORD_GUILD_ID='456'",
        'COC_API_TOKEN=tok # note',
        'EMPTY=',
        'not a line',
      ].join('\r\n'),
    );
    expect(vars).toEqual({ DISCORD_APPLICATION_ID: '123', DISCORD_BOT_TOKEN: 'abc.def#ghi', DISCORD_GUILD_ID: '456', COC_API_TOKEN: 'tok', EMPTY: '' });
  });

  it('parses CLI flags', () => {
    expect(parseArgs([])).toEqual({ dryRun: false, global: false, help: false });
    expect(parseArgs(['--dry-run', '--guild', '42'])).toMatchObject({ dryRun: true, guildId: '42' });
    expect(parseArgs(['--guild=7', '--global'])).toMatchObject({ guildId: '7', global: true });
    expect(() => parseArgs(['--guild'])).toThrow();
    expect(() => parseArgs(['--nope'])).toThrow(/Unknown argument/);
  });

  it('targets the global or guild bulk-overwrite endpoint', () => {
    expect(commandsEndpoint('1')).toBe('https://discord.com/api/v10/applications/1/commands');
    expect(commandsEndpoint('1', '2')).toBe('https://discord.com/api/v10/applications/1/guilds/2/commands');
  });
});

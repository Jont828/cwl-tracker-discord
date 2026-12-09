/**
 * Register the /cwl slash command with Discord.
 *
 *   npm run register                     # DISCORD_GUILD_ID set → that server (instant); otherwise global
 *   npm run register -- --guild <id>     # register in a specific server
 *   npm run register -- --global         # register globally even if DISCORD_GUILD_ID is set
 *   npm run register -- --dry-run        # print the JSON payload + install URL; no API call
 *
 * Reads DISCORD_APPLICATION_ID, DISCORD_BOT_TOKEN and DISCORD_GUILD_ID from the environment, falling back
 * to .dev.vars in the repo root (environment variables win). Re-run after changing src/worker/commands.ts.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMANDS, installUrl } from '../src/worker/commands';
import { DISCORD_API_BASE } from '../src/worker/discord';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USER_AGENT = 'DiscordBot (https://github.com/Jont828/cwl-tracker-discord, 0.1.0)';

const USAGE = `Usage: npm run register -- [--guild <id> | --global] [--dry-run]
  --guild <id>  register in one server (instant). Default: DISCORD_GUILD_ID if set
  --global      register for every server the app is installed in (may take a few minutes)
  --dry-run     print the command JSON and the install URL without calling Discord`;

export interface RegisterArgs {
  dryRun: boolean;
  global: boolean;
  guildId?: string;
  help: boolean;
}

/** Parse CLI flags. Throws on unknown flags or a missing --guild value. */
export function parseArgs(argv: readonly string[]): RegisterArgs {
  const args: RegisterArgs = { dryRun: false, global: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--global') args.global = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--guild') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('--guild needs a server id');
      args.guildId = value;
    } else if (arg?.startsWith('--guild=')) args.guildId = arg.slice('--guild='.length);
    else throw new Error(`Unknown argument: ${arg}\n${USAGE}`);
  }
  return args;
}

/**
 * Parse a .dev.vars/.env file: KEY=value lines, optional `export ` prefix, single/double quotes,
 * full-line and trailing ` # comments`. Tiny on purpose (no dotenv dependency).
 */
export function parseDevVars(text: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1] as string;
    const rest = (match[2] ?? '').trim();
    const quoted = /^(["'])(.*?)\1(?:\s+#.*)?$/.exec(rest);
    vars[key] = quoted ? (quoted[2] ?? '') : rest.replace(/\s+#.*$/, '').trim();
  }
  return vars;
}

/** Bulk-overwrite endpoint for the app's commands: global, or one guild's. */
export function commandsEndpoint(applicationId: string, guildId?: string): string {
  const app = encodeURIComponent(applicationId);
  return guildId
    ? `${DISCORD_API_BASE}/applications/${app}/guilds/${encodeURIComponent(guildId)}/commands`
    : `${DISCORD_API_BASE}/applications/${app}/commands`;
}

interface Settings {
  applicationId?: string;
  token?: string;
  guildId?: string;
}

function loadSettings(): Settings {
  const file = path.join(ROOT, '.dev.vars');
  const fromFile = existsSync(file) ? parseDevVars(readFileSync(file, 'utf8')) : {};
  const pick = (key: string) => process.env[key]?.trim() || fromFile[key]?.trim() || undefined;
  return { applicationId: pick('DISCORD_APPLICATION_ID'), token: pick('DISCORD_BOT_TOKEN'), guildId: pick('DISCORD_GUILD_ID') };
}

/** Explain the usual registration failures in plain words. */
function failureHint(status: number, body: string, applicationId: string, guildId?: string): string {
  if (status === 401) return 'The bot token was rejected. Reset it (Developer Portal → Bot → Reset Token) and update DISCORD_BOT_TOKEN.';
  if (status === 403 || body.includes('"code": 50001') || body.includes('"code":50001')) {
    return guildId
      ? `The app isn't in server ${guildId} yet. Open this link, add it to the server, then run this again:\n  ${installUrl(applicationId)}`
      : 'The token does not belong to this application. Check DISCORD_APPLICATION_ID and DISCORD_BOT_TOKEN.';
  }
  if (status === 404) return 'Unknown application or server. Check DISCORD_APPLICATION_ID and DISCORD_GUILD_ID.';
  if (status === 400) return 'Discord rejected the command definition (see the error above); fix src/worker/commands.ts.';
  return 'Unexpected error; try again in a minute.';
}

async function main(argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  const settings = loadSettings();
  const applicationId = settings.applicationId;
  const guildId = args.global ? undefined : args.guildId ?? settings.guildId;
  const scope = guildId ? `server ${guildId}` : 'all servers (global)';

  if (args.dryRun) {
    console.log(JSON.stringify(COMMANDS, null, 2));
    console.log(`\nWould PUT ${applicationId ? commandsEndpoint(applicationId, guildId) : '(DISCORD_APPLICATION_ID not set)'} for ${scope}.`);
    if (applicationId) console.log(`Install URL: ${installUrl(applicationId)}`);
    return 0;
  }

  if (!applicationId || !settings.token) {
    console.error('Missing DISCORD_APPLICATION_ID and/or DISCORD_BOT_TOKEN. Set them in the environment or in .dev.vars (copy .dev.vars.example).');
    return 1;
  }
  if (!/^\d{15,22}$/.test(applicationId)) {
    console.error(`DISCORD_APPLICATION_ID should be the numeric Application ID, got "${applicationId}".`);
    return 1;
  }
  if (guildId && !/^\d{15,22}$/.test(guildId)) {
    console.error(`DISCORD_GUILD_ID should be a numeric server id, got "${guildId}".`);
    return 1;
  }

  const res = await fetch(commandsEndpoint(applicationId, guildId), {
    method: 'PUT',
    headers: { authorization: `Bot ${settings.token}`, 'content-type': 'application/json', 'user-agent': USER_AGENT },
    body: JSON.stringify(COMMANDS),
  });
  const body = await res.text();
  if (!res.ok) {
    console.error(`Registration failed: HTTP ${res.status}\n${body}\n`);
    console.error(failureHint(res.status, body, applicationId, guildId));
    return 1;
  }
  const registered = JSON.parse(body) as Array<{ id: string; name: string }>;
  const when = guildId ? 'available now' : 'may take a few minutes to appear';
  console.log(`Registered ${registered.length} command(s) for ${scope} (${when}):`);
  for (const c of registered) console.log(`  /${c.name}  (id ${c.id})`);
  console.log(`\nInstall URL (add the bot to a server): ${installUrl(applicationId)}`);
  return 0;
}

function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : err);
      process.exitCode = 1;
    },
  );
}

/**
 * Real-data fixtures for the /cwl handler tests.
 *
 * - The real snapshot: built in-process at SNAPSHOT_NOW from the committed history frozen at TEST_DATA_CUTOFF
 *   (tests/helpers/data.ts), so results don't depend on what the pipeline last wrote to src/web/public/data/
 *   (git-ignored; absent in CI). CWL_TEST_USE_DISK_SNAPSHOT=1 uses the generated files instead when they have a
 *   lineup recommendation. Detail files (data/players/*.json, data/seasons/*.json) come from the same source.
 *   {@link diskSnapshot} is the file on disk as it is, whatever its round.
 * - A fabricated live official API: our real rounds 1-5, round 6 on battle day vs Asya Hunları (11 TH19 +
 *   4 TH18, partially attacked) and round 7 in preparation vs Dutch Loyality.
 * - runCommand(): drives the real router (handleCommand) with the snapshot injected through RouterDeps and
 *   captures the handler's RAW payload (before the router clamps it) for limit checks.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect } from 'vitest';
import type { Snapshot } from '../../src/core/analytics/types';
import type { RawCwlWar, RawLeagueGroup, RawWarClan } from '../../src/core/coc-api-types';
import { CONFIG } from '../../src/core/config';
import { buildSnapshot } from '../../src/core/snapshot';
import type { Season, War, WarSide } from '../../src/core/types';
import { embedLength, Limits, type Embed, type InteractionOption, type InteractionResponse, type MessagePayload } from '../../src/worker/discord';
import type { Env } from '../../src/worker/env';
import { displayWidth, PHONE_WIDTH } from '../../src/worker/format';
import { createDefaultRegistry } from '../../src/worker/handlers';
import { CommandRegistry, handleCommand, type RouterDeps } from '../../src/worker/router';
import { fileSafe } from '../../src/worker/site-data';
import { loadSeasons, REPO_ROOT } from '../helpers/data';
import { APP_ID, commandInteraction, fakeCtx, jsonResponse, mockFetch, noSleep, SITE, WEBHOOK_PREFIX } from './helpers';

export const OUR_TAG = '#JYVRY0L';
export const SNAPSHOT_NOW = '2026-12-08T22:45:00.000Z';
/** "Now" for handler tests: 12 minutes after the snapshot. */
export const NOW = new Date('2026-12-08T22:57:00.000Z');
export const CURRENT_SEASON = '2026-12-01';

const DATA_DIR = path.join(REPO_ROOT, 'src', 'web', 'public', 'data');

export interface RealData {
  /** snapshot.json text (for JSON.parse timing). */
  text: string;
  snapshot: Snapshot;
  source: 'disk' | 'built';
  /** A detail file by site path ("data/players/JPYJVQYG.json"), or undefined. */
  detail(sitePath: string): unknown;
}

let cached: RealData | undefined;

/** src/web/public/data/snapshot.json as it is (any round, any state), or undefined when missing or unreadable. */
export function diskSnapshot(): { text: string; snapshot: Snapshot } | undefined {
  const file = path.join(DATA_DIR, 'snapshot.json');
  if (!existsSync(file)) return undefined;
  try {
    const text = readFileSync(file, 'utf8');
    const snapshot = JSON.parse(text) as Snapshot;
    return snapshot?.schemaVersion === 1 && Array.isArray(snapshot.players) ? { text, snapshot } : undefined;
  } catch {
    return undefined; // missing or half-written (another process is regenerating it)
  }
}

function fromDisk(): RealData | undefined {
  const disk = diskSnapshot();
  if (!disk?.snapshot.current?.lineup) return undefined;
  const detail = (sitePath: string) => {
    const f = path.join(DATA_DIR, sitePath.replace(/^data\//, ''));
    try {
      return existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')) as unknown) : undefined;
    } catch {
      return undefined; // being regenerated right now
    }
  };
  return { text: disk.text, snapshot: disk.snapshot, source: 'disk', detail };
}

function built(): RealData {
  const out = buildSnapshot({
    seasons: loadSeasons(),
    clanTag: CONFIG.clanTag,
    clanName: CONFIG.clanName,
    eligibleMinTH: CONFIG.eligibleMinTH,
    siteUrl: CONFIG.siteUrl,
    now: SNAPSHOT_NOW,
  });
  const files = new Map<string, unknown>();
  for (const d of out.seasonDetails) files.set(`data/seasons/${fileSafe(d.season.id)}.json`, JSON.parse(JSON.stringify(d)));
  for (const d of out.playerDetails) files.set(`data/players/${fileSafe(d.summary.tag.replace(/^#/, ''))}.json`, JSON.parse(JSON.stringify(d)));
  const text = JSON.stringify(out.snapshot);
  return { text, snapshot: JSON.parse(text) as Snapshot, source: 'built', detail: (p) => files.get(p) };
}

/**
 * The real snapshot + detail files (cached for the test file). By default they are built in-process from the
 * history frozen at TEST_DATA_CUTOFF (tests/helpers/data.ts) at SNAPSHOT_NOW, so the handler tests are
 * deterministic no matter what the data pipeline has written to src/web/public/data/ since.
 * CWL_TEST_USE_DISK_SNAPSHOT=1 tests against the generated files on disk instead (when they have a lineup).
 */
export function realData(): RealData {
  cached ??= (process.env.CWL_TEST_USE_DISK_SNAPSHOT === '1' ? fromDisk() : undefined) ?? built();
  return cached;
}

/** A deep copy of the real snapshot, safe to modify. */
export function snapshotCopy(): Snapshot {
  return structuredClone(realData().snapshot);
}

/** A snapshot with only the fields the loader validates plus a few players (no current/strategy/model/flags/seasons). */
export function minimalSnapshot(): Snapshot {
  return {
    schemaVersion: 1,
    generatedAt: SNAPSHOT_NOW,
    players: [
      { tag: '#JPYJVQYG', name: 'Lord Thanatos', th: 19, inCurrentRoster: true, rating: { xTriple: 0.86 } },
      { tag: '#L2J0J28L', name: 'Ciribaski', th: 19, inCurrentRoster: true, rating: { xTriple: 0.84 } },
      { tag: '#2Q082LLY', name: 'Paul', th: 19, inCurrentRoster: true, rating: { xTriple: 0.4 } },
      { tag: '#9VGPL8QJ', name: 'Old Timer', th: 17, inCurrentRoster: false, rating: { xTriple: 0.7 } },
    ],
  } as unknown as Snapshot;
}

// ───────────────────────────── Fabricated live official API ─────────────────────────────

export const LIVE_BASE = 'https://coc.example/v1';
export const LIVE_ENV: Partial<Env> = { COC_API_TOKEN: 'test-token', COC_API_BASE_URL: LIVE_BASE };

type Route = (url: string, init?: RequestInit) => Response | Promise<Response>;

function rawSide(side: WarSide): RawWarClan {
  return {
    tag: side.tag,
    name: side.name,
    stars: side.stars,
    destructionPercentage: side.destruction,
    attacks: side.attacksUsed,
    members: side.members.map((m) => ({
      tag: m.tag,
      name: m.name,
      townhallLevel: m.th,
      mapPosition: m.mapPosition,
      attacks: m.attacks.map((a) => ({
        attackerTag: a.attackerTag,
        defenderTag: a.defenderTag,
        stars: a.stars,
        destructionPercentage: a.destruction,
        order: a.order,
        duration: a.duration,
      })),
    })),
  };
}

function rawWar(war: War): RawCwlWar {
  return {
    state: war.state,
    teamSize: war.teamSize,
    attacksPerMember: 1,
    preparationStartTime: war.preparationStartTime,
    startTime: war.startTime,
    endTime: war.endTime,
    clan: rawSide(war.sides[0]),
    opponent: rawSide(war.sides[1]),
  };
}

function storedCurrentSeason(): Season {
  const season = loadSeasons().find((s) => s.id === CURRENT_SEASON);
  if (!season) throw new Error(`stored season ${CURRENT_SEASON} missing`);
  return season;
}

/** Our round-6 attacks so far: [our rank, their rank, stars, destruction]. */
export const ROUND6_OUR_HITS: [number, number, number, number][] = [
  [13, 13, 3, 100],
  [11, 10, 3, 100],
  [8, 7, 2, 93],
  [2, 2, 3, 100],
  [6, 1, 1, 68],
  [3, 3, 3, 100],
];

export interface FakeLive {
  routes: Record<string, Route>;
  round6: RawCwlWar;
  round7: RawCwlWar;
  ourRound6Lineup: { tag: string; name: string; rank: number }[];
}

/** Official API routes for LIVE_BASE (league group + our wars). */
export function fakeLiveApi(): FakeLive {
  const season = storedCurrentSeason();
  const ourWars = season.wars.filter((w) => w.sides.some((s) => s.tag === OUR_TAG));
  const round5 = ourWars.find((w) => w.round === 5)!;
  const ourSide5 = round5.sides.find((s) => s.tag === OUR_TAG)!;
  const ours = ourSide5.members.map((m) => ({ tag: m.tag, name: m.name, th: m.th, rank: m.rank }));
  const roster = (name: string) => {
    const clan = season.clans.find((c) => c.name === name);
    if (!clan) throw new Error(`clan ${name} missing`);
    return [...clan.roster].sort((a, b) => b.th - a.th || a.tag.localeCompare(b.tag)).slice(0, 15);
  };
  const asya = season.clans.find((c) => c.name === 'Asya Hunları')!;
  const dutch = season.clans.find((c) => c.name === 'Dutch Loyality')!;
  const asyaLineup = roster('Asya Hunları');
  const dutchLineup = roster('Dutch Loyality');

  // Round 6 on battle day: interleaved orders, ours odd, theirs even.
  const ourAttacks = new Map<string, { defenderTag: string; stars: number; destructionPercentage: number; order: number }>();
  ROUND6_OUR_HITS.forEach(([ourRank, theirRank, stars, destruction], i) => {
    ourAttacks.set(ours[ourRank - 1]!.tag, { defenderTag: asyaLineup[theirRank - 1]!.tag, stars, destructionPercentage: destruction, order: 2 * i + 1 });
  });
  const theirHits: [number, number, number][] = [
    [1, 1, 3],
    [2, 2, 2],
    [5, 6, 3],
    [9, 9, 3],
    [12, 12, 2],
    [14, 15, 3],
    [15, 14, 2],
  ];
  const theirAttacks = new Map<string, { defenderTag: string; stars: number; destructionPercentage: number; order: number }>();
  theirHits.forEach(([theirRank, ourRank, stars], i) => {
    theirAttacks.set(asyaLineup[theirRank - 1]!.tag, { defenderTag: ours[ourRank - 1]!.tag, stars, destructionPercentage: stars === 3 ? 100 : 88, order: 2 * i + 2 });
  });
  const ourStars = ROUND6_OUR_HITS.reduce((s, h) => s + h[2], 0);
  const theirStars = theirHits.reduce((s, h) => s + h[2], 0);
  const round6: RawCwlWar = {
    state: 'inWar',
    teamSize: 15,
    attacksPerMember: 1,
    preparationStartTime: '20261207T011020.000Z',
    startTime: '20261208T011020.000Z',
    endTime: '20261209T011020.000Z',
    clan: {
      tag: OUR_TAG,
      name: 'Reddit Alpha',
      stars: ourStars,
      destructionPercentage: 37.4,
      attacks: ROUND6_OUR_HITS.length,
      members: ours.map((m) => {
        const a = ourAttacks.get(m.tag);
        return { tag: m.tag, name: m.name, townhallLevel: m.th, mapPosition: m.rank, attacks: a ? [{ attackerTag: m.tag, duration: 150, ...a }] : [] };
      }),
    },
    opponent: {
      tag: asya.tag,
      name: asya.name,
      stars: theirStars,
      destructionPercentage: 41.2,
      attacks: theirHits.length,
      members: asyaLineup.map((m, i) => {
        const a = theirAttacks.get(m.tag);
        return { tag: m.tag, name: m.name, townhallLevel: m.th, mapPosition: i + 1, attacks: a ? [{ attackerTag: m.tag, duration: 160, ...a }] : [] };
      }),
    },
  };
  const round7: RawCwlWar = {
    state: 'preparation',
    teamSize: 15,
    attacksPerMember: 1,
    preparationStartTime: '20261208T011026.000Z',
    startTime: '20261209T011026.000Z',
    endTime: '20261210T011026.000Z',
    clan: { tag: dutch.tag, name: dutch.name, stars: 0, destructionPercentage: 0, attacks: 0, members: dutchLineup.map((m, i) => ({ tag: m.tag, name: m.name, townhallLevel: m.th, mapPosition: i + 1, attacks: [] })) },
    opponent: { tag: OUR_TAG, name: 'Reddit Alpha', stars: 0, destructionPercentage: 0, attacks: 0, members: ours.map((m) => ({ tag: m.tag, name: m.name, townhallLevel: m.th, mapPosition: m.rank, attacks: [] })) },
  };

  const rounds = season.rounds.map((r) => ({ warTags: [...r.warTags] }));
  const group: RawLeagueGroup = {
    state: 'inWar',
    season: '2026-12',
    warLeague: season.league,
    clans: season.clans.map((c) => ({ tag: c.tag, name: c.name, members: c.roster.map((m) => ({ tag: m.tag, name: m.name, townHallLevel: m.th })) })),
    rounds,
  };
  const warUrl = (tag: string) => `${LIVE_BASE}/clanwarleagues/wars/${encodeURIComponent(tag)}`;
  const routes: Record<string, Route> = {
    [`${LIVE_BASE}/clans/${encodeURIComponent(OUR_TAG)}/currentwar/leaguegroup`]: () => jsonResponse(group),
  };
  for (const w of ourWars) routes[warUrl(w.warTag)] = () => jsonResponse(rawWar(w));
  // Ours is the second war listed in rounds 6 and 7 (the client walks the round until it finds us).
  routes[warUrl(rounds[5]!.warTags[1]!)] = () => jsonResponse(round6);
  routes[warUrl(rounds[6]!.warTags[1]!)] = () => jsonResponse(round7);
  return { routes, round6, round7, ourRound6Lineup: ours };
}

// ───────────────────────────── Running commands ─────────────────────────────

export interface RunOptions {
  /** Snapshot served by the loader (default: the real one). `null` = unavailable. */
  snapshot?: Snapshot | null;
  env?: Partial<Env>;
  /** Extra fetch routes (official API, site files). */
  routes?: Record<string, Route>;
  /** Detail-file loader (default: the real files). */
  loadSiteJson?: RouterDeps['loadSiteJson'];
  now?: Date;
}

export interface RunResult {
  response: InteractionResponse;
  /** What Discord receives (inline data or the deferred PATCH body). */
  payload: MessagePayload;
  /** The handler's own payload before the router's clamping (undefined if it threw). */
  raw?: MessagePayload;
  deferred: boolean;
  calls: ReturnType<typeof mockFetch>['calls'];
}

/** Run `/cwl <sub> ...options` through the real router with injected data. */
export async function runCommand(sub: string, options: InteractionOption[] = [], opts: RunOptions = {}): Promise<RunResult> {
  const env: Env = { DISCORD_PUBLIC_KEY: 'unused', DISCORD_APPLICATION_ID: APP_ID, SITE_URL: SITE, ...opts.env };
  const mock = mockFetch({ [WEBHOOK_PREFIX]: () => jsonResponse({ id: 'msg' }), ...opts.routes });
  const ctx = fakeCtx();
  const snapshot = opts.snapshot === undefined ? realData().snapshot : (opts.snapshot ?? undefined);
  let raw: MessagePayload | undefined;
  const base = createDefaultRegistry();
  const registry = new CommandRegistry();
  for (const name of base.subcommands) {
    const handler = base.get(name)!;
    registry.register(name, {
      ...handler,
      run: async (c) => {
        raw = await handler.run(c);
        return raw;
      },
    });
  }
  const deps: RouterDeps = {
    fetchImpl: mock.fetch,
    now: () => opts.now ?? NOW,
    loadSnapshot: async () => snapshot,
    loadSiteJson: opts.loadSiteJson ?? (async (_env, sitePath) => realData().detail(sitePath)),
    sleep: noSleep,
  };
  const response = await handleCommand(commandInteraction(sub, options), env, ctx, registry, deps);
  if (response.type === 4) return { response, payload: response.data, raw, deferred: false, calls: mock.calls };
  await ctx.flush();
  const patch = mock.calls.find((c) => c.method === 'PATCH');
  return { response, payload: patch?.body as MessagePayload, raw, deferred: true, calls: mock.calls };
}

/** Shorthand for an option. */
export const opt = (name: string, value: string | number | boolean): InteractionOption => ({
  name,
  type: typeof value === 'number' ? 4 : typeof value === 'boolean' ? 5 : 3,
  value,
});

/** A deep copy of the real snapshot with `current` changed by `mutate`. */
export function withCurrent(mutate: (current: NonNullable<Snapshot['current']>, snapshot: Snapshot) => void): Snapshot {
  const s = snapshotCopy();
  mutate(s.current!, s);
  return s;
}

/** Run, then assert the shared invariants: handler succeeded, limits (unclamped and sent), phone-width tables, no error embed. */
export async function runChecked(sub: string, options: InteractionOption[] = [], opts: RunOptions = {}): Promise<RunResult> {
  const result = await runCommand(sub, options, opts);
  expect(result.raw, `/cwl ${sub} threw: ${allText(result.payload)}`).toBeDefined();
  expectWithinLimits(result.raw);
  expectWithinLimits(result.payload);
  expectPhoneWidth(result.payload);
  expect(allText(result.payload)).not.toMatch(/Something went wrong|took too long/);
  return result;
}

// ───────────────────────────── Assertions ─────────────────────────────

const fences = (s: string) => s.split('```').length - 1;

/** Every Discord limit, checked on an UNCLAMPED payload (so nothing would be cut), plus non-empty texts. */
export function expectWithinLimits(p: MessagePayload | undefined): void {
  expect(p).toBeDefined();
  const payload = p!;
  if (payload.content !== undefined) expect(payload.content.length).toBeLessThanOrEqual(Limits.content);
  expect(payload.embeds?.length ?? 0).toBeLessThanOrEqual(Limits.embeds);
  let total = 0;
  for (const e of payload.embeds ?? []) {
    expect(e.title?.length ?? 0).toBeLessThanOrEqual(Limits.embedTitle);
    expect(e.description?.length ?? 0).toBeLessThanOrEqual(Limits.embedDescription);
    if (e.description !== undefined) expect(fences(e.description) % 2).toBe(0);
    expect(e.footer?.text.length ?? 0).toBeLessThanOrEqual(Limits.footerText);
    expect(e.fields?.length ?? 0).toBeLessThanOrEqual(Limits.embedFields);
    for (const f of e.fields ?? []) {
      expect(f.name.trim().length, `empty field name in "${e.title}"`).toBeGreaterThan(0);
      expect(f.value.trim().length, `empty field value "${f.name}"`).toBeGreaterThan(0);
      expect(f.name.length).toBeLessThanOrEqual(Limits.fieldName);
      expect(f.value.length, `field "${f.name}" too long`).toBeLessThanOrEqual(Limits.fieldValue);
      expect(fences(f.value) % 2).toBe(0);
    }
    if (e.url !== undefined) expect(e.url).toMatch(/^https?:\/\/\S+$/);
    total += embedLength(e);
  }
  expect(total).toBeLessThanOrEqual(Limits.embedTotal);
}

/** Lines inside ``` blocks of every embed text. */
export function codeLines(p: MessagePayload): string[] {
  const texts = (p.embeds ?? []).flatMap((e: Embed) => [e.description ?? '', ...(e.fields ?? []).map((f) => f.value)]);
  const lines: string[] = [];
  for (const t of texts) {
    const parts = t.split('```');
    for (let i = 1; i < parts.length; i += 2) lines.push(...(parts[i] ?? '').split('\n').filter((l) => l.length));
  }
  return lines;
}

/** Monospace tables fit a phone: every code-block line at most 38 columns. */
export function expectPhoneWidth(p: MessagePayload): void {
  for (const line of codeLines(p)) expect(displayWidth(line), `too wide: "${line}"`).toBeLessThanOrEqual(PHONE_WIDTH);
}

/** All visible text of a payload (for "contains" checks). */
export function allText(p: MessagePayload | undefined): string {
  if (!p) return '';
  return [p.content ?? '', ...(p.embeds ?? []).flatMap((e) => [e.title ?? '', e.description ?? '', ...(e.fields ?? []).flatMap((f) => [f.name, f.value]), e.footer?.text ?? ''])].join('\n');
}

export function firstEmbed(p: MessagePayload | undefined): Embed {
  const e = p?.embeds?.[0];
  expect(e).toBeDefined();
  return e!;
}

/**
 * Row lines of a /cwl plan embed, wherever they are (the description list of an older plan, or the
 * "Wave N" fields), sorted by sequence and normalized to "1. **Name** (#1) → …": the escaped "1\." becomes
 * "1." and the 🔒 reservation marker is dropped.
 */
export function planRows(embed: Embed): string[] {
  const texts = [embed.description ?? '', ...(embed.fields ?? []).filter((f) => /^Wave \d/.test(f.name)).map((f) => f.value)];
  return texts
    .flatMap((t) => t.split('\n'))
    .filter((l) => /^\d+\\?\. /.test(l))
    .map((l) => l.replace(/^(\d+)\\\./, '$1.').replace(/^(\d+\.) 🔒 /, '$1 '))
    .sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10));
}

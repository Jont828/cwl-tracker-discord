/**
 * Server-renders every dashboard page against the real CWL history to catch runtime errors.
 *
 * The site's JSON (data/snapshot.json, data/seasons/*.json, data/players/*.json) is built in memory from
 * the committed history with buildSnapshot() — the same function `npm run snapshot` uses — at a fixed
 * clock, then served to the app through a mocked fetch. (src/web/public/data is generated and not
 * committed, so CI has no files to read.)
 */
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { ReactElement } from 'react';
import { renderToString } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { RULE_CONSTANTS } from '../../src/core/analytics/thresholds';
import type { BonusRecommendation, Flag, PlanRow, PlayerDetail, ReviewedAttack, SeasonDetail, Snapshot, SnapshotPlayer, WarPlan } from '../../src/core/analytics/types';
import { CONFIG } from '../../src/core/config';
import { buildSnapshot, type BuildSnapshotOutput } from '../../src/core/snapshot';
import type { Season } from '../../src/core/types';
import { App, preloadRoute } from '../../src/web/src/App';
import { NameList } from '../../src/web/src/components/ui';
import { NowProvider, SnapshotProvider } from '../../src/web/src/lib/context';
import { invalidate, load, PATHS, peek, prime } from '../../src/web/src/lib/data';
import { compareFlags } from '../../src/web/src/lib/flags';
import { dayTime } from '../../src/web/src/lib/format';
import { incompleteText } from '../../src/web/src/lib/seasons';
import { parseRoute } from '../../src/web/src/lib/route';
import AboutPage from '../../src/web/src/pages/About';
import BonusPage from '../../src/web/src/pages/Bonus';
import DashboardPage from '../../src/web/src/pages/Dashboard';
import FlagsPage from '../../src/web/src/pages/Flags';
import LeaderboardPage from '../../src/web/src/pages/Leaderboard';
import PlayerPage from '../../src/web/src/pages/Player';
import StrategyPage from '../../src/web/src/pages/Strategy';
import WarsPage from '../../src/web/src/pages/Wars';
import { loadSeasons, REPO_ROOT } from '../helpers/data';

const NOW_ISO = '2026-12-08T22:45:00.000Z';
const NOW = Date.parse(NOW_ISO);

let built: BuildSnapshotOutput;
let snap: Snapshot;
const files = new Map<string, string>();

function publish(out: BuildSnapshotOutput): void {
  files.clear();
  files.set(PATHS.snapshot, JSON.stringify(out.snapshot));
  for (const d of out.seasonDetails) files.set(PATHS.season(d.season.id), JSON.stringify(d));
  for (const d of out.playerDetails) files.set(PATHS.player(d.summary.tag), JSON.stringify(d));
  invalidate();
}

const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const body = files.get(url.split('?')[0]!);
  return body === undefined
    ? new Response('not found', { status: 404 })
    : new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
});

function build(seasons: Season[], modelParams?: Snapshot['model']): BuildSnapshotOutput {
  return buildSnapshot({
    seasons,
    clanTag: CONFIG.clanTag,
    clanName: CONFIG.clanName,
    eligibleMinTH: CONFIG.eligibleMinTH,
    siteUrl: CONFIG.siteUrl,
    now: NOW_ISO,
    modelParams,
  });
}

/** Render a page inside the providers the app gives it. */
function render(page: ReactElement, snapshot: Snapshot = snap): string {
  return renderToString(
    <NowProvider now={NOW}>
      <SnapshotProvider snapshot={snapshot}>{page}</SnapshotProvider>
    </NowProvider>,
  );
}

/** Rendered text must never leak placeholder values. */
function expectClean(html: string): void {
  expect(html).not.toMatch(/NaN/);
  expect(html).not.toMatch(/>undefined</);
  expect(html).not.toMatch(/\[object Object\]/);
  expect(html).not.toMatch(/Infinity/);
}

/** Text as react-dom/server escapes it. */
const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');

/** The end of a player link to `name` (names are bidi-isolated inside the link). */
const linkTo = (name: string) => `<bdi>${esc(name)}</bdi></a>`;

/** Visible text of server-rendered HTML (tags and text-node separators removed, entities decoded, spaces collapsed). */
function plain(html: string): string {
  return html
    .replace(/<!-- -->/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .replace(/ ([,.;:)])/g, '$1')
    .replace(/\( /g, '(');
}

beforeAll(async () => {
  vi.stubGlobal('fetch', fetchMock);
  built = build(loadSeasons());
  publish(built);
  snap = await load<Snapshot>(PATHS.snapshot);
});

afterAll(() => {
  vi.unstubAllGlobals();
  invalidate();
});

describe('data loading', () => {
  it('loads the snapshot and detail files through fetch', async () => {
    expect(snap.clan.name).toBe(CONFIG.clanName);
    const cur = snap.current!;
    const season = await load<SeasonDetail>(PATHS.season(cur.season));
    expect(season.wars.length).toBeGreaterThan(0);
    const player = await load<PlayerDetail>(PATHS.player(snap.players[0]!.tag));
    expect(player.summary.tag).toBe(snap.players[0]!.tag);
    await expect(load(PATHS.player('#NOPE0000'))).rejects.toThrow(/Not found/);
  });

  it('detail file names match the snapshot build script', () => {
    // When the generated site data exists locally, every player/season the snapshot lists has its file.
    const dir = path.join(REPO_ROOT, 'src', 'web', 'public', 'data');
    if (!existsSync(path.join(dir, 'players'))) return;
    const players = new Set(readdirSync(path.join(dir, 'players')));
    const seasons = new Set(readdirSync(path.join(dir, 'seasons')));
    for (const d of built.playerDetails) expect(players.has(PATHS.player(d.summary.tag).replace('data/players/', ''))).toBe(true);
    for (const d of built.seasonDetails) expect(seasons.has(PATHS.season(d.season.id).replace('data/seasons/', ''))).toBe(true);
  });
});

describe('app shell', () => {
  it('renders the dashboard route with header, navigation and footer credit', () => {
    const html = renderToString(<App path="#/" now={NOW} />);
    expect(html).toContain(snap.clan.name);
    expect(html).toContain('aria-label="Main"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('Data: ClashKing API (api.clashk.ing) and the official Clash of Clans API');
    expect(html).toContain('Group standings');
    expectClean(html);
  });

  it('renders lazy routes (suspense fallback) and the not-found page without throwing', () => {
    for (const p of ['#/leaderboard', '#/player/JPYJVQYG', '#/flags', '#/wars', '#/strategy', '#/about']) {
      const html = renderToString(<App path={p} now={NOW} />);
      expect(html).toContain('Loading');
    }
    const missing = renderToString(<App path="#/nowhere" now={NOW} />);
    expect(missing).toContain('Page not found');
  });
});

describe('pages', () => {
  it('dashboard: season, standings zones, live gap, lineup, flags, freshness', () => {
    const html = render(<DashboardPage />);
    const cur = snap.current!;
    expect(html).toContain(cur.standings.outlook.slice(0, 40).replace(/&/g, '&amp;').replace(/'/g, '&#x27;'));
    expect(html).toContain('zone-promo');
    expect(html).toContain('zone-demo');
    if (!cur.liveDataAvailable && cur.liveRound) expect(html).toContain(`Round ${cur.liveRound} is live — live data not configured`);
    if (cur.lineup) {
      expect(html).toContain(`Lineup for round ${cur.lineup.round}`);
      const lineup = cardHtml(html, `Lineup for round ${cur.lineup.round}`);
      // One rating column, named like the leaderboard's (the top-third column duplicated it).
      expect(lineup).toContain('<span>Rating</span>');
      expect(lineup).not.toContain('<span>vs top</span>');
      expect(lineup).not.toContain('<span>xTriple</span>');
      expect(plain(lineup)).toContain('Conf. = how much recent data backs the rating');
    }
    expect(html).toContain('Data freshness');
    expectClean(html);
  });

  it('leaderboard: every scope, filter and sort key', () => {
    const keys = ['name', 'th', 'xTriple', 'xTop', 'attacks', 'tripleRate', 'avgStars', 'soePerAttack', 'lowHits', 'missed', 'avgReach', 'avgOrderPct'];
    for (const scope of ['current', 'recent', 'all']) {
      for (const sort of keys) {
        for (const extra of ['', '&roster=0&eligible=1', '&dir=asc&q=lord']) {
          const route = parseRoute(`#/leaderboard?scope=${scope}&sort=${sort}${extra}`);
          if (route.page !== 'leaderboard') throw new Error('route');
          const html = render(<LeaderboardPage query={route.query} />);
          expect(html).toContain('aria-sort=');
          expectClean(html);
        }
      }
    }
    const html = render(<LeaderboardPage query={new URLSearchParams('roster=0&former=show')} />);
    for (const p of snap.players) expect(html).toContain(p.name.replace(/&/g, '&amp;').replace(/'/g, '&#x27;').replace(/"/g, '&quot;').replace(/</g, '&lt;'));
    expect(html).toContain('role="img"');
  });

  it('leaderboard: one rating column, abbreviations explained on the page and to screen readers', () => {
    const html = render(<LeaderboardPage query={new URLSearchParams('roster=0')} />);
    const text = plain(html);
    // The top-third rating matched the rating to within a point: no second column for it.
    expect(html).not.toContain('<span>xTop</span>');
    // A visible legend for the abbreviated headers (title tooltips never reach touch or keyboard users).
    for (const t of ['Att. = attacks', 'SoE/att = stars over expected per attack', '≤1★ = hits of 1★ or less', 'Reach = average spots above their own', 'Order = where they attack in our order']) {
      expect(text).toContain(t);
    }
    expect(html).toContain('href="#/about"');
    // Each explained header's sort button is described by the explanation.
    const described = [...html.matchAll(/aria-describedby="([^"]+)"/g)].map((m) => m[1]!);
    expect(described.length).toBeGreaterThanOrEqual(8);
    for (const id of described) expect(html).toContain(`<span id="${id}" hidden="">`);
    // An old link sorted by the removed column still renders, sorted by the rating.
    const old = render(<LeaderboardPage query={new URLSearchParams('sort=xTop&dir=desc')} />);
    expect(old).toMatch(/aria-sort="descending"[^>]*><button[^>]*><span>Rating<\/span>/);
    expectClean(old);
  });

  it('player: every player renders with charts, attack log, defense and flags', async () => {
    for (const p of snap.players) {
      await load<PlayerDetail>(PATHS.player(p.tag));
      const html = render(<PlayerPage tag={p.tag.slice(1)} />);
      expect(html).toContain('Attack log');
      expect(html).toContain('xTriple');
      expect(html).not.toContain('Loading attacks');
      expectClean(html);
    }
    const lord = render(<PlayerPage tag="jpyjvqyg" />);
    expect(lord).toContain('Lord Thanatos');
    expect(lord).toContain('3★ rate by season');
    expect(lord).toContain('Stars over expected by season');
    // Plain words instead of model jargon; no duplicate of the rating.
    const text = plain(lord);
    expect(text).not.toContain('effective of');
    expect(text).toMatch(/Confidence (high|medium|low) \(\d+ attacks; older seasons count less\)/);
    expect(text).not.toContain('Against top-third bases');
    // The stat labels are explained on the page, not only in hover titles.
    expect(text).toContain('Stars over expected = actual stars minus what an average attacker gets on the same targets');
    expect(text).toContain(`Hitting up / down = ${snap.config.thresholds.reachUp}+ spots above / below their own`);
    expect(text).toContain('Order = when they attacked in our order (0% = first, 100% = last)');
  });

  it('player: unknown tag shows not-found once the detail 404s', async () => {
    await load(PATHS.player('#PQ0LL0LL')).catch(() => undefined);
    const html = render(<PlayerPage tag="PQ0LL0LL" />);
    expect(html).toContain('Player not found');
  });

  it('player: a route with no tag in it (#/player/%20, %23, %2523) is not found, not loading forever', () => {
    for (const raw of ['#/player/%20', '#/player/%23', '#/player/%2523']) {
      const route = parseRoute(raw);
      if (route.page !== 'player') throw new Error(`route ${raw}`);
      const html = render(<PlayerPage tag={route.tag} />);
      expect(html).toContain('Player not found');
      expect(html).not.toContain('Loading player');
      expect(plain(html)).toContain("isn't a player tag");
      expectClean(html);
    }
  });

  it('flags: groupings and filters', () => {
    const queries = ['', 'severity=high,medium,low,info', 'group=severity', 'severity=info', 'kind=low_star', 'kind=missed_attack&group=severity', 'severity=low&kind=shoutout'];
    for (const q of queries) {
      const html = render(<FlagsPage query={new URLSearchParams(q)} />);
      expect(html).toContain('What the flags mean');
      expect(html).toContain('Overreach');
      expectClean(html);
    }
    // The definitions state the rules core/analytics/flags.ts applies.
    const text = plain(render(<FlagsPage />));
    const t = snap.config.thresholds;
    expect(text).toContain(
      `Underperforming ${t.minAttacksForTrend}+ hits over the last ${Math.max(t.windowSeasons, RULE_CONSTANTS.trendWindowSeasons)} seasons clearly below an average attacker`,
    );
    expect(text).toContain(
      `Chronic overreach ${RULE_CONSTANTS.chronicOverreachFails}+ failed overreaches in the last ${t.windowSeasons} seasons, or ${RULE_CONSTANTS.chronicOverreachMultiSeasonFails} in different seasons — only counted when a better base was open and the plan didn't send them there.`,
    );
    expect(text).toContain(`Overreach Hit ${t.overreach}+ spots above their own rank`);
    expect(text).toContain('Top hitter on an easy base');
    expect(text).not.toContain('Wasted top hitter');
    // A prompt for a conversation, not a verdict: no "bench" wording; every window is stated.
    expect(text).toContain('Talk to first');
    expect(text).toContain('A flag is a prompt for a conversation, not a verdict');
    // (flag details are the core's text; the page's own wording never says "bench")
    expect(text).not.toContain('Bench / talk-to');
    expect(text).not.toContain('benching');
    expect(text.slice(0, text.indexOf('Severity High'))).not.toMatch(/bench/i);
    expect(text).toContain('Severity: High = talk before the next lineup; Medium = worth a word; Low = keep an eye on it; Shout-out = praise.');
    const trend = Math.max(t.windowSeasons, RULE_CONSTANTS.trendWindowSeasons);
    expect(text).toContain(`long-run trends over the last ${trend} seasons`);
    expect(text).toContain(`underperforming covers the last ${trend} seasons`);
    // Each flag on the page says which seasons it covers (or which war it is about).
    const all = plain(render(<FlagsPage query={new URLSearchParams('severity=high,medium,low,info')} />));
    if (snap.flags.some((f) => f.kind === 'underperforming')) expect(all).toContain(`Underperforming Last ${trend} seasons`);
  });

  it('wars: every season, every round of recent seasons, unknown season', async () => {
    const byIndex = [...snap.seasons].sort((a, b) => b.index - a.index);
    for (const s of byIndex) {
      const detail = await load<SeasonDetail>(PATHS.season(s.id));
      const html = render(<WarsPage season={s.id} />);
      expect(html).toContain('Season history');
      expectClean(html);
      if (s.index >= byIndex[0]!.index - 2) {
        for (const w of detail.wars) {
          const page = render(<WarsPage season={s.id} round={w.round} />);
          expect(page).toContain('Attack log');
          expect(page).toContain(w.review ? 'War review' : 'No review');
          expectClean(page);
        }
      }
    }
    const unknown = render(<WarsPage season="nope" />);
    expect(unknown).toContain('isn');
  });

  it('wars: right-to-left names are bidi-isolated next to numbers; the review explains its columns', async () => {
    const rtl = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
    let found: { season: string; war: SeasonDetail['wars'][number] } | undefined;
    for (const s of [...snap.seasons].sort((a, b) => b.index - a.index)) {
      const detail = await load<SeasonDetail>(PATHS.season(s.id));
      const w = detail.wars.find((x) => rtl.test(x.opponent.name));
      if (w) {
        found = { season: s.id, war: w };
        break;
      }
    }
    expect(found).toBeDefined(); // 34 of our wars were against right-to-left clan names
    const { season, war } = found!;
    const name = esc(war.opponent.name);
    const html = render(<WarsPage season={season} round={war.round} />);
    // "<name> · 95.2% · 15/15 attacks": isolated, so the numbers keep their order after an Arabic name.
    expect(html).toContain(`<span class="side-label"><bdi>${name}</bdi> · `);
    expect(html).toContain(`vs <bdi>${name}</bdi>`);
    expect(html).not.toContain(`<span class="side-label">${name}`);
    if (season === '2026-12-01' && war.round === 2) expect(html).toContain('<bdi>عاشق');
    // Every enemy lineup name is isolated too (our players' names are, inside their links).
    for (const e of war.lineups.theirs) expect(html).toContain(`<bdi>${esc(e.name)}</bdi>`);
    for (const e of war.lineups.ours) expect(html).toContain(linkTo(e.name));
    const legend = plain(html);
    expect(legend).toContain('Team cost = expected stars the pick cost the team: the best plan at that moment for everyone still to hit (one base each)');
    expect(legend).toContain('What the best plan had instead = the base that plan gave them, and who it had on the base they took (not shown for 3★ hits)');
    expect(legend).not.toContain('Regret');
    expectClean(html);
  });

  it('names in prose are isolated one by one, so two right-to-left names never swap places', () => {
    const html = renderToString(<NameList names={['عاشق', 'نرمين', 'Lord']} last=" or " />);
    expect(html).toBe('<bdi>عاشق</bdi>, <bdi>نرمين</bdi> or <bdi>Lord</bdi>');
  });

  it('strategy and about', () => {
    const strategy = render(<StrategyPage />);
    expect(strategy).toContain('3★ rate by reach');
    expect(strategy).toContain('3★ rate by attack timing');
    expect(strategy).toContain('Plan efficiency');
    expect(strategy).toContain('By TH difference');
    expectClean(strategy);
    const about = render(<AboutPage />);
    expect(about).toContain('Data: ClashKing API (api.clashk.ing) and the official Clash of Clans API.');
    expect(about).toContain('https://github.com/jont828/cwl-tracker-discord');
    expectClean(about);
  });
});

// ───────────── newer snapshot fields (fabricated, so they're covered before the real data has them) ─────────────

const OPP6 = { tag: '#OPP6', name: 'Opponent Six' };
const OPP7 = { tag: '#OPP7', name: 'Opponent Seven' };

function rosterOf(s: Snapshot): SnapshotPlayer[] {
  return s.players.filter((p) => p.inCurrentRoster);
}

/** A 15-attacker plan; with `waves`, rows get waves (sequence follows the waves) and #1 is reserved with a backup. */
function fabricatePlan(s: Snapshot, waves: boolean, releaseAt?: string): WarPlan {
  const roster = rosterOf(s).slice(0, 15);
  const n = roster.length;
  const waveOf = (i: number): 1 | 2 | 3 => (i < 3 || i >= n - 3 ? 1 : i < 9 ? 2 : 3);
  const rows: PlanRow[] = roster.map((p, i) => ({
    attackerTag: p.tag,
    attackerName: p.name,
    attackerRank: i + 1,
    attackerTH: p.th,
    defenderTag: `#ENEMY${i}`,
    defenderName: `Enemy base ${i + 1}`,
    defenderRank: i + 1,
    defenderTH: i >= n - 3 ? 18 : 19,
    currentStars: 0,
    pTriple: 0.9 - i * 0.01,
    expectedNewStars: 2.85 - i * 0.02,
    sequence: i + 1,
    slot: 1,
    ...(waves ? { wave: waveOf(i) } : {}),
  }));
  if (waves) {
    rows.sort((a, b) => a.wave! - b.wave! || a.sequence - b.sequence).forEach((r, i) => (r.sequence = i + 1));
    Object.assign(rows.find((r) => r.defenderRank === 1)!, {
      reserved: true,
      backupTag: roster[1]!.tag,
      backupName: roster[1]!.name,
      premium: 0.17,
      // The planner's Discord-style note: the web keeps only the instruction after the dash.
      note: `Reserved for you until 03:45 UTC · backup: ${roster[1]!.name} — hit early`,
    });
    Object.assign(rows.find((r) => r.defenderRank === n)!, { note: 'TH18 freebie — hit early so no top hitter ends up on it' });
  }
  return {
    warTag: '#FAKEWAR',
    season: s.current!.season,
    round: 6,
    state: 'inWar',
    opponent: OPP6,
    generatedAt: NOW_ISO,
    ourStars: 0,
    theirStars: 0,
    attacksLeft: n,
    theirAttacksLeft: n,
    ...(waves && releaseAt ? { releaseAt } : {}),
    expectedFinalStars: 40.2,
    rows,
    openBases: [],
    notes: waves
      ? [
          `Full plan: ${n} attackers on ${n} bases — expected ≈ 40.2★ if everyone follows it`,
          `Reserved: #1 for ${roster[0]!.name} (backup ${roster[1]!.name}). Reserved bases are held until 03:45 UTC (2h before the end), then the named backup takes them — remind anchors at 01:45 UTC`,
          'Go in waves (wave 1 = anchors, then freebies; wave 2 = everyone else, hardest base first). Re-run /cwl plan after any failed hit',
        ]
      : [],
  };
}

const METHOD = 'Score = new stars + stars over expected on the bases taken, so hard bases never cost anyone a bonus.';

/** 7 bonuses (4 league + 3 wins), 14 candidates, the 3rd and 10th ruled out for a missed attack. */
function fabricateBonus(s: Snapshot, final: boolean): BonusRecommendation {
  let picked = 0;
  const candidates = rosterOf(s)
    .slice(0, 14)
    .map((p, i) => {
      const out = i === 2 || i === 9;
      const c: BonusRecommendation['candidates'][number] = {
        tag: p.tag,
        name: p.name,
        score: 24 - i * 1.3,
        newStars: 21 - i,
        attacks: 6,
        triples: Math.max(1, 6 - (i >> 2)),
        starsOverExpected: 2.5 - i * 0.45,
        missed: out ? 1 : 0,
        recommended: false,
        reason: `Fabricated reason ${i + 1}.`,
      };
      if (out) c.disqualified = `Missed an attack in round ${(i % 5) + 1}`;
      else if (picked < 7) {
        c.recommended = true;
        picked++;
      }
      return c;
    });
  return { season: s.current!.season, count: 7, base: 4, wins: 3, medalsEach: 90, final, method: METHOD, candidates };
}

/** First player on the dashboard's talk-to list (current roster, most serious flag). */
function topTalkTo(s: Snapshot): SnapshotPlayer | undefined {
  const roster = new Set(rosterOf(s).map((p) => p.tag));
  const flag = s.flags.filter((f) => f.severity !== 'info' && roster.has(f.playerTag)).sort(compareFlags)[0];
  return s.players.find((p) => p.tag === flag?.playerTag);
}

interface Fabricated {
  snapshot: Snapshot;
  /** Roster player marked as having left (the top of the talk-to list when there is one). */
  left: SnapshotPlayer;
  /** Non-roster players marked as having left. */
  formerOutside: SnapshotPlayer[];
}

function fabricate(opts: { final?: boolean; rounds?: boolean; bonus?: boolean } = {}): Fabricated {
  const s = structuredClone(built.snapshot);
  const cur = s.current!;
  cur.plan = fabricatePlan(s, true, new Date(NOW + 5 * 3_600_000).toISOString());
  cur.nextPlan = fabricatePlan(s, false);
  if (opts.bonus === false) delete cur.bonus;
  else cur.bonus = fabricateBonus(s, !!opts.final);
  delete cur.battleWar;
  delete cur.prepWar;
  cur.liveRound = 6;
  cur.prepRound = 7;
  cur.liveDataAvailable = false;
  cur.remainingOpponents = opts.rounds === false ? [{ ...OPP6 }, { ...OPP7 }] : [{ ...OPP6, round: 6 }, { ...OPP7, round: 7 }];
  for (const p of s.players) p.inClan = true;
  const left = topTalkTo(s) ?? rosterOf(s)[0]!;
  left.inClan = false;
  const formerOutside = s.players.filter((p) => !p.inCurrentRoster).slice(0, 3);
  for (const p of formerOutside) p.inClan = false;
  return { snapshot: s, left, formerOutside };
}

/** The HTML of the card whose heading is `title` (up to the next card). */
function cardHtml(html: string, title: string): string {
  const at = html.indexOf(`>${title}</h2>`);
  if (at < 0) return '';
  const next = html.indexOf('<section class="card', at);
  return next < 0 ? html.slice(at) : html.slice(at, next);
}

describe('newer snapshot fields', () => {
  it('dashboard: plan grouped by wave with the reserved base, its backup, premium and release time', () => {
    const { snapshot } = fabricate();
    const html = render(<DashboardPage />, snapshot);
    const text = plain(html);
    const plan = snapshot.current!.plan!;
    const reserved = plan.rows.find((r) => r.reserved)!;
    expect(text).toContain('Wave 1 — go early (6)');
    expect(text).toContain('Wave 2 — everyone else (6)');
    expect(text).toContain('Wave 3 — cleanups and backups (3)');
    expect(html.match(/wave-head">Wave \d/g)).toHaveLength(3); // the preparation plan has no waves
    expect(html).toContain('aria-label="Battle-day plan: Wave 1 — go early"');
    expect(html).toContain('aria-label="Plan for the war in preparation: assignments"');
    expect(text).toContain(`#1 is held for ${reserved.attackerName} until`);
    expect(text).toContain('(in 5 h)');
    expect(text).toContain(`If it is still open then, ${reserved.backupName} takes it.`);
    expect(text).toContain(`Remind ${reserved.attackerName} at `);
    expect(text).toContain("(in 3 h) if they haven't attacked.");
    // The planner's UTC "Reserved: …" note is replaced by the local-time note; the other notes stay.
    expect(text).not.toContain('Reserved: #1 for');
    expect(text).toContain('Full plan: 15 attackers on 15 bases');
    expect(text).toContain('Re-run /cwl plan after any failed hit');
    // Reserved row: only the instruction is left of its note; other notes are untouched.
    expect(text).not.toContain('Reserved for you until');
    expect(text).toContain('0★ 90% 2.85 Hit early');
    expect(text).toContain('TH18 freebie — hit early so no top hitter ends up on it');
    expect(text).toContain(`Backup ${reserved.backupName} · skill premium +17 pts`);
    expect(html).toContain('class="reserved"');
    expect(html).toContain('Reserved</span>');
    expectClean(html);

    // Past the release time the note says the backup may take it.
    const released = structuredClone(snapshot);
    released.current!.plan!.releaseAt = new Date(NOW - 20 * 60_000).toISOString();
    const after = plain(render(<DashboardPage />, released));
    expect(after).toContain(`(20 min ago). ${reserved.backupName} takes #1 if it is still open.`);
    expect(after).not.toContain('Remind ');

    // No release time: still held, no time shown.
    const open = structuredClone(snapshot);
    delete open.current!.plan!.releaseAt;
    expect(plain(render(<DashboardPage />, open))).toContain(
      `#1 is held for ${reserved.attackerName}. If it is still open late in the war, ${reserved.backupName} takes it.`,
    );

    // Two reserved bases, no backup on file for one of them: the note speaks of "their attackers".
    const two = structuredClone(snapshot);
    const rows = two.current!.plan!.rows;
    Object.assign(rows.find((r) => r.defenderRank === 2)!, { reserved: true, premium: 0.04 });
    const both = plain(render(<DashboardPage />, two));
    expect(both).toContain('Reserved bases are held for their attackers until');
    expect(both).toContain('If one is still open then, its backup takes it.');
    expect(both).toContain('No backup named · skill premium +4 pts');
  });

  it('dashboard: bonus medals card, so far and final', () => {
    const { snapshot } = fabricate();
    const bonus = snapshot.current!.bonus!;
    const html = render(<DashboardPage />, snapshot);
    const card = cardHtml(html, 'Bonus medals');
    const text = plain(card);
    expect(card).not.toBe('');
    expect(text).toContain('So far');
    expect(text).toContain('Bonuses so far 7 4 league + 3 wins');
    expect(text).toContain('Medals each 90');
    expect(text).toContain('If we win the rest up to');
    expect(text).toContain('So far: every further war win adds one more bonus');
    expect(text).toContain('Recommended (7 of 7)');
    const recommended = bonus.candidates.filter((c) => c.recommended);
    for (const c of recommended) expect(card).toContain(linkTo(c.name));
    expect(text).toContain(`${recommended[0]!.score.toFixed(1)} ${recommended[0]!.newStars}`);
    const next = bonus.candidates.filter((c) => !c.recommended && !c.disqualified);
    expect(text).toContain(`Next in line: ${next[0]!.name} (${next[0]!.score.toFixed(1)}, `);
    expect(text).toContain('behind)');
    expect(text).toContain('Not eligible:');
    expect(text).toContain('Missed an attack in round 3');
    expect(text).toContain(`How it's scored: ${METHOD}`);
    expect(card).toContain('href="#/bonus"');
    expectClean(html);

    const final = plain(cardHtml(render(<DashboardPage />, fabricate({ final: true }).snapshot), 'Bonus medals'));
    expect(final).toContain('Final');
    expect(final).not.toContain('Bonuses so far');
    expect(final).toContain('Medals handed out 630 final');
    expect(final).toContain('Final: the season has ended');

    // Level at the cut-off (the core then breaks the tie on 3★ hits and destruction).
    const level = fabricate();
    const lb = level.snapshot.current!.bonus!;
    const lastIn = lb.candidates.filter((c) => c.recommended).at(-1)!;
    const firstOut = lb.candidates.find((c) => !c.recommended && !c.disqualified)!;
    firstOut.score = lastIn.score;
    expect(plain(cardHtml(render(<DashboardPage />, level.snapshot), 'Bonus medals'))).toContain(
      `Next in line: ${firstOut.name} (${firstOut.score.toFixed(1)}, level with the cut-off)`,
    );
    const escaped = firstOut.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    expect(plain(render(<BonusPage />, level.snapshot))).toMatch(new RegExp(`${escaped} [^]*? level `));

    // A league without a known medal value per bonus.
    const unknownMedals = fabricate();
    delete unknownMedals.snapshot.current!.bonus!.medalsEach;
    const noMedals = plain(cardHtml(render(<DashboardPage />, unknownMedals.snapshot), 'Bonus medals'));
    expect(noMedals).toContain('Medals each — not known for');
    expectClean(render(<BonusPage />, unknownMedals.snapshot));

    // Older snapshots without a bonus: no card.
    expect(render(<DashboardPage />, fabricate({ bonus: false }).snapshot)).not.toContain('>Bonus medals</h2>');
  });

  it('dashboard: remaining opponents by round, and the candidates when the round is unknown', () => {
    const known = plain(render(<DashboardPage />, fabricate().snapshot));
    expect(known).toContain('Still to play: R6 Opponent Six (battle day) R7 Opponent Seven (prep)');
    expect(known).toContain('Battle day: round 6 vs Opponent Six');
    expect(known).toContain('Preparation: round 7 vs Opponent Seven');

    const { snapshot } = fabricate({ rounds: false });
    const unknown = plain(render(<DashboardPage />, snapshot));
    const ended = snapshot.current!.wars.filter((w) => w.result === 'win' || w.result === 'loss' || w.result === 'tie').map((w) => w.round);
    expect(unknown).toContain('Still to play: Opponent Six, Opponent Seven —');
    expect(unknown).not.toContain('×TH');
    expect(unknown).toContain('order not known yet');
    if (ended.join() === '1,2,3,4,5' && snapshot.current!.standings.rows.length === 8) {
      expect(unknown).toContain('rounds 6 and 7, order not known yet');
      expect(unknown).toContain('Battle day: round 6 — opponent not known yet (Opponent Six or Opponent Seven)');
    }
  });

  it('membership: former members leave the talk-to list and get a badge in the lineup card', () => {
    const { snapshot, left } = fabricate();
    const before = cardHtml(render(<DashboardPage />, { ...snapshot, players: built.snapshot.players }), 'Talk to first');
    const after = cardHtml(render(<DashboardPage />, snapshot), 'Talk to first');
    expect(after).not.toBe('');
    if (before.includes(linkTo(left.name))) expect(after).not.toContain(linkTo(left.name));
    const lineup = snapshot.current!.lineup;
    if (lineup?.candidates.some((c) => c.tag === left.tag)) expect(cardHtml(render(<DashboardPage />, snapshot), `Lineup for round ${lineup.round}`)).toContain('Left clan');
  });

  it('membership: leaderboard hides former members by default for current/recent, shows them all-time', () => {
    const { snapshot, formerOutside } = fabricate();
    const names = formerOutside.map((p) => linkTo(p.name));
    const page = (q: string) => render(<LeaderboardPage query={new URLSearchParams(q)} />, snapshot);

    for (const q of ['roster=0', 'roster=0&scope=recent', 'roster=0&scope=all&former=hide']) {
      const html = page(q);
      for (const n of names) expect(html).not.toContain(n);
      expect(html).toContain('Hide former members');
      expect(plain(html)).toMatch(/former members? hidden/);
      expectClean(html);
    }
    for (const q of ['roster=0&scope=all', 'roster=0&former=show']) {
      const html = page(q);
      for (const n of names) expect(html).toContain(n);
      expect(html).toContain('Left clan');
      expect(plain(html)).not.toMatch(/former members? hidden/);
    }
    // Without membership data there is nothing to filter on: no toggle, nobody hidden.
    const unknown = structuredClone(snapshot);
    for (const p of unknown.players) delete p.inClan;
    const html = render(<LeaderboardPage query={new URLSearchParams('roster=0')} />, unknown);
    expect(html).not.toContain('Hide former members');
    for (const n of names) expect(html).toContain(n);
  });

  it('membership: player header and war lineups mark players who left', async () => {
    const { snapshot, left } = fabricate();
    await load<PlayerDetail>(PATHS.player(left.tag));
    const player = render(<PlayerPage tag={left.tag.slice(1)} />, snapshot);
    expect(player).toContain('Left clan');
    expectClean(player);
    const stayed = snapshot.players.find((p) => p.inClan === true)!;
    await load<PlayerDetail>(PATHS.player(stayed.tag));
    expect(render(<PlayerPage tag={stayed.tag.slice(1)} />, snapshot)).not.toContain('Left clan');

    const season = snapshot.current!.season;
    const detail = await load<SeasonDetail>(PATHS.season(season));
    const war = detail.wars.at(-1)!;
    const gone = war.lineups.ours[0]!;
    const marked = structuredClone(snapshot);
    for (const p of marked.players) p.inClan = p.tag !== gone.tag;
    const html = render(<WarsPage season={season} round={war.round} />, marked);
    const ours = cardHtml(html, `${esc(snapshot.clan.name)}</bdi> lineup`);
    expect(ours).toContain(`${linkTo(gone.name)} `);
    expect(ours.match(/Left clan/g)).toHaveLength(1);
    expectClean(html);
  });

  it('bonus page: count, lists, reasons and the published rule; empty without a bonus', () => {
    const { snapshot } = fabricate();
    const bonus = snapshot.current!.bonus!;
    const html = render(<BonusPage />, snapshot);
    const text = plain(html);
    expect(text).toContain('Bonus medals');
    expect(text).toContain('Bonuses so far 7 4 league + 3 wins');
    for (const t of ['Recommended', 'Next in line', 'Not eligible', 'The rule', 'Behind', 'Why']) expect(html).toContain(t);
    for (const c of bonus.candidates.filter((x) => !x.disqualified)) expect(html).toContain(linkTo(c.name));
    expect(text).toContain('— Missed an attack in round 3');
    expect(text).toContain(`Ranking: ${METHOD}`);
    expect(text).toContain('Missed attacks: a missed attack rules a player out for the season.');
    // The core's method sentence states the missed-attack rule itself: not repeated.
    const stated = structuredClone(snapshot);
    stated.current!.bonus!.method = `${METHOD} A missed attack disqualifies.`;
    expect(plain(render(<BonusPage />, stated))).not.toContain('Missed attacks: a missed attack rules a player out');
    expect(text).toContain('4 league + 3 wins = 7 bonuses so far.');
    expect(text).toContain('Each bonus is 90 league medals.');
    expect(text).toContain('8★ or more in the season gets the full amount');
    expect(text).toContain('Fabricated reason 1.');
    expectClean(html);

    const final = plain(render(<BonusPage />, fabricate({ final: true }).snapshot));
    expect(final).toContain('= 7 bonuses.');
    expect(final).toContain('Final: the season has ended');

    const none = render(<BonusPage />, fabricate({ bonus: false }).snapshot);
    expect(none).toContain('No bonus recommendation in this snapshot yet');
    expectClean(none);
  });

  it('bonus route is linked from the navigation and lazy-loads', () => {
    const html = renderToString(<App path="#/bonus" now={NOW} />);
    expect(html).toContain('href="#/bonus" aria-current="page"');
    expect(html).toContain('Loading');
    expect(renderToString(<App path="#/" now={NOW} />)).toContain('href="#/bonus"');
  });
});

// ───────────── review follow-ups: team-level review, talk-to windows, incomplete seasons, TH mixes, plan holds ─────────────

describe('review follow-ups', () => {
  it('wars: the review names what the best plan had instead (team-level), who it had on the pick, and nothing for 3★ hits', async () => {
    const season = snap.current!.season;
    const path = PATHS.season(season);
    const original = await load<SeasonDetail>(path);
    const detail = structuredClone(original);
    const war = detail.wars.find((w) => w.review?.attacks.length)!;
    const review = war.review!;
    const { bestAlt: _alt, planOnTarget: _on, ...first } = review.attacks[0]!;
    const base: ReviewedAttack = { ...first, tags: [], regret: 0 };
    const alt = (rank: number, name: string, pTriple: number) => ({ defenderTag: `#ALT${rank}`, defenderName: name, defenderRank: rank, expectedNewStars: 2.4, pTriple });
    review.insights = []; // the core's sentences; this checks the panel's own wording
    review.attacks = [
      {
        ...base,
        attackId: 'x:1',
        order: 1,
        attackerName: 'Picky Pat',
        attackerRank: 9,
        defenderRank: 5,
        stars: 1,
        newStars: 1,
        regret: 0.62,
        tags: ['low_star'],
        bestAlt: alt(2, 'Alt Base Two', 0.71),
        planOnTarget: { attackerTag: war.lineups.ours[3]!.tag, attackerName: 'Planned Paula', attackerRank: 4 },
      },
      // A 3★ paid off: no alternative, even with a team cost and a tag.
      {
        ...base,
        attackId: 'x:2',
        order: 2,
        attackerName: 'Tripler Tom',
        stars: 3,
        newStars: 3,
        regret: 0.4,
        tags: ['top_hitter_on_easy'],
        bestAlt: alt(3, 'Never Shown Base', 0.8),
        planOnTarget: { attackerTag: '#NOPE', attackerName: 'Never Shown Holder', attackerRank: 10 },
      },
      { ...base, attackId: 'x:3', order: 3, attackerName: 'Costly Cam', defenderRank: 7, stars: 2, newStars: 2, regret: 0.3, tags: [], bestAlt: alt(8, 'Alt Base Eight', 0.66) },
      // Untagged 3★ with a team cost: not listed with the tagged attacks.
      { ...base, attackId: 'x:4', order: 4, attackerName: 'Silent Sam', stars: 3, newStars: 3, regret: 0.3, tags: [], bestAlt: alt(9, 'Never Shown Nine', 0.7) },
    ];
    prime(path, detail);
    try {
      const html = render(<WarsPage season={season} round={war.round} />);
      const text = plain(html);
      expect(html).toContain('What the best plan had instead');
      expect(html).toContain('<span>Team cost</span>');
      expect(html).not.toContain('Better option');
      expect(text).toContain('#2 Alt Base Two (71% 3★ odds) plan had Planned Paula (#4) on #5');
      expect(text).toContain('#8 Alt Base Eight (66% 3★ odds)');
      expect(text).not.toContain('Never Shown');
      expect(text).toContain('Tagged attacks (3)');
      expect(text).toContain('Tripler Tom');
      expect(text).not.toContain('Silent Sam');
      // Plain words: "3★ odds", "the best plan at war start (one base each)".
      expect(text).toContain('Hindsight: the targets we chose vs the best plan at war start (one base each)');
      expect(text).toContain('Best plan at war start');
      expect(text).not.toMatch(/P\(3★\)|1:1 plan|Optimal plan|Regret/);
      expectClean(html);
    } finally {
      prime(path, original);
    }
    expect(plain(render(<AboutPage />))).toContain('Team cost (war review) Expected stars a pick cost the team: the best plan at that moment for everyone still to hit');
  });

  it('dashboard: "Talk to first" — a prompt for a conversation; every flag states its window; shout-outs counted by kind', () => {
    const { snapshot } = fabricate();
    for (const p of snapshot.players) p.inClan = true;
    const [a, b, c, d] = rosterOf(snapshot);
    const season = snapshot.current!.season;
    const flag = (p: SnapshotPlayer, key: string, f: Pick<Flag, 'kind' | 'severity'> & Partial<Flag>): Flag => ({
      id: `${f.kind}:${p.tag}:${key}`,
      playerTag: p.tag,
      playerName: p.name,
      title: `${f.kind} title`,
      detail: `${f.kind} detail`,
      ...f,
    });
    snapshot.flags = [
      flag(a!, '#W2', { kind: 'missed_attack', severity: 'high', season, round: 2, warTag: '#W2' }),
      flag(b!, season, { kind: 'chronic_overreach', severity: 'high', season }),
      flag(c!, season, { kind: 'underperforming', severity: 'medium' }),
      flag(d!, season, { kind: 'late_top_hitter', severity: 'low', season }),
      // An older snapshot's late_top_hitter at 'info' is not a shout-out (nor a talk).
      flag(a!, `${season}:old`, { kind: 'late_top_hitter', severity: 'info', season }),
      flag(b!, `${season}:perfect`, { kind: 'shoutout', severity: 'info', season }),
      flag(c!, `${season}:trend`, { kind: 'shoutout', severity: 'info', season }),
    ];
    const html = render(<DashboardPage />, snapshot);
    expect(html).not.toContain('Bench / talk-to');
    const card = plain(cardHtml(html, 'Talk to first'));
    const t = snapshot.config.thresholds;
    const trend = Math.max(t.windowSeasons, RULE_CONSTANTS.trendWindowSeasons);
    expect(card).toContain('A flag is a prompt for a conversation, not a verdict.');
    expect(card).not.toContain('Flags from the last');
    expect(card).toContain(`Chronic overreach ${b!.name} Last ${t.windowSeasons} seasons`);
    expect(card).toContain(`Underperforming ${c!.name} Last ${trend} seasons`);
    expect(card).toContain(`Late top hitter ${d!.name} Last ${t.windowSeasons} seasons`);
    expect(card).toMatch(new RegExp(`Missed attack ${a!.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\S+ \\d{4} · R2`));
    expect(card).toContain('Plus 2 shout-outs');
    expectClean(html);

    // Nothing to raise: the empty state names the window.
    const quiet = structuredClone(snapshot);
    quiet.flags = quiet.flags.filter((f) => f.kind === 'shoutout');
    expect(plain(cardHtml(render(<DashboardPage />, quiet), 'Talk to first'))).toContain(
      `Nothing to raise — no missed attacks, low-star hits or overreaches in the last ${t.windowSeasons} seasons.`,
    );
  });

  it('wars: an ended season with wars missing says "Data incomplete" on its standings, rank, rounds and in the season history', async () => {
    // Real data: every incomplete season states its numbers.
    for (const s of snap.seasons.filter((x) => x.partial)) {
      const d = await load<SeasonDetail>(PATHS.season(s.id));
      const text = plain(render(<WarsPage season={s.id} />));
      expect(text).toContain(`${incompleteText(d.standings ?? s)!}.`);
      expect(text).toContain(incompleteText(s)!);
      if (d.standings) expect(text).toContain('· not final');
    }

    // Fabricated: a complete 8-clan season made incomplete (21 of 28 stored, our round-7 war missing).
    const ended = [...snap.seasons].filter((x) => x.state === 'ended' && !x.partial && x.warsExpected === 28).sort((x, y) => y.index - x.index)[0]!;
    const path = PATHS.season(ended.id);
    const original = await load<SeasonDetail>(path);
    expect(plain(render(<WarsPage season={ended.id} />))).not.toContain('· not final');
    const detail = structuredClone(original);
    const coverage = { partial: true, warsStored: 21, warsExpected: 28 };
    Object.assign(detail.season, coverage);
    Object.assign(detail.standings!, coverage);
    detail.wars = detail.wars.filter((w) => w.round !== 7);
    const snapshot = structuredClone(snap);
    Object.assign(snapshot.seasons.find((x) => x.id === ended.id)!, coverage);
    prime(path, detail);
    try {
      const html = render(<WarsPage season={ended.id} />, snapshot);
      const text = plain(html);
      expect(text).toContain('Data incomplete: 21 of 28 group wars stored. Ranks and stars count the stored wars only — the real final table may differ.');
      expect(text).toMatch(/Rank \d+(st|nd|rd|th) of 8 · not final/);
      expect(text).toContain("Round 7 isn't stored — data incomplete.");
      expect(plain(cardHtml(html, 'Season history'))).toContain('Data incomplete: 21 of 28 group wars stored');
      expectClean(html);
    } finally {
      prime(path, original);
    }

    // Dashboard: the current season's standings carry the same caveat when its data is incomplete.
    const cur = structuredClone(snap);
    Object.assign(cur.current!.standings, { partial: true, warsStored: 20, warsExpected: 28 });
    const card = plain(cardHtml(render(<DashboardPage />, cur), 'Current season'));
    expect(card).toContain('Data incomplete: 20 of 28 group wars stored.');
    expect(plain(render(<DashboardPage />))).toMatch(new RegExp(`${snap.current!.standings.roundsCompleted} of 7 wars stored`));
  });

  it('dashboard: each clan still to play with its TH mix (their latest lineup, or their league roster)', () => {
    type Remaining = NonNullable<Snapshot['current']>['remainingOpponents'];
    const { snapshot } = fabricate();
    snapshot.current!.remainingOpponents = [
      { ...OPP6, round: 6, thCounts: { 19: 12, 18: 3 }, thCountsFrom: 'war' },
      { ...OPP7, round: 7, thCounts: [{ th: 19, count: 15 }], thCountsFrom: 'war' },
    ] as unknown as Remaining;
    const html = render(<DashboardPage />, snapshot);
    expect(plain(cardHtml(html, 'Current season'))).toContain(
      'Still to play: R6 Opponent Six (battle day) · 12×TH19 + 3×TH18 R7 Opponent Seven (prep) · 15×TH19',
    );
    expectClean(html);

    const unordered = fabricate({ rounds: false }).snapshot;
    unordered.current!.remainingOpponents = [
      { ...OPP6, thCounts: { 19: 15 }, thCountsFrom: 'war' },
      { ...OPP7, thCounts: { 19: 11, 18: 4, 16: 1 }, thCountsFrom: 'roster' },
    ] as unknown as Remaining;
    expect(plain(cardHtml(render(<DashboardPage />, unordered), 'Current season'))).toContain(
      'Still to play: Opponent Six (15×TH19), Opponent Seven (league roster: 11×TH19 + 4×TH18 + 1×TH16) —',
    );

    // A roster mix on a known round, and malformed counts (left out).
    const odd = fabricate().snapshot;
    odd.current!.remainingOpponents = [
      { ...OPP6, round: 6, thCounts: { 19: 11, 18: 4, 16: 1 }, thCountsFrom: 'roster' },
      { ...OPP7, round: 7, thCounts: { 19: 'many' } },
    ] as unknown as Remaining;
    const text = plain(cardHtml(render(<DashboardPage />, odd), 'Current season'));
    expect(text).toContain('R6 Opponent Six (battle day) · league roster: 11×TH19 + 4×TH18 + 1×TH16 R7 Opponent Seven (prep)');
    expect(text).not.toContain('many');
  });

  it('dashboard plan: backups holding their hit, take-overs of lapsed bases, and how hard each base is', () => {
    const { snapshot } = fabricate();
    const plan = snapshot.current!.plan!;
    const reserved = plan.rows.find((r) => r.reserved)!;
    const hold = plan.rows.find((r) => r.wave === 3)!;
    const heldNote = `Backup for #${reserved.defenderRank} (${reserved.attackerName}): hold your hit until 03:45 UTC — if #${reserved.defenderRank} is still open then, take it; otherwise hit #${hold.defenderRank}`;
    Object.assign(hold, {
      backupFor: { defenderTag: reserved.defenderTag, defenderRank: reserved.defenderRank, attackerTag: reserved.attackerTag, attackerName: reserved.attackerName },
      note: heldNote,
    });
    for (const r of plan.rows) Object.assign(r, { hardness: r.defenderRank, avgPTriple: 0.6 + r.defenderRank / 100 });
    const html = render(<DashboardPage />, snapshot);
    const card = cardHtml(html, 'Battle-day plan');
    const text = plain(card);
    expect(text).toContain(`Holding hit as backup for ${reserved.attackerName} on #${reserved.defenderRank} until ${dayTime(plan.releaseAt)}`);
    expect(text).toContain(`If #${reserved.defenderRank} is still open then, take it; otherwise hit #${hold.defenderRank}`);
    expect(text).not.toContain('hold your hit until 03:45 UTC');
    expect(card).toContain('Backup</span>');
    expect(card).toContain('<span>Avg hitter</span>');
    expect(card).toContain('<span>3★ odds</span>');
    expect(text).toContain('61% · hardest');
    expect(text).toContain('62% · 2nd-hardest');
    expect(text).toContain('63% · 3rd-hardest');
    expect(text).not.toContain('4th-hardest');
    expect(text).toContain("Avg hitter = an average hitter's 3★ odds on that base (lower = harder)");
    expect(text).not.toContain('P(3★)');
    // The preparation plan has no difficulty: no column for it.
    expect(cardHtml(html, 'Plan for the war in preparation')).not.toContain('Avg hitter');
    expectClean(html);

    // Past the release time the backup takes the reserved base if it is still open.
    const released = structuredClone(snapshot);
    released.current!.plan!.releaseAt = new Date(NOW - 20 * 60_000).toISOString();
    expect(plain(cardHtml(render(<DashboardPage />, released), 'Battle-day plan'))).toContain(
      `Backup for ${reserved.attackerName} on #${reserved.defenderRank}, released ${dayTime(released.current!.plan!.releaseAt)} — take #${reserved.defenderRank} if it is still open`,
    );

    // Reservations lapsed and the plan was re-solved: who takes which held base now.
    const lapsed = structuredClone(snapshot);
    const rows = lapsed.current!.plan!.rows;
    for (const r of rows) {
      delete r.reserved;
      delete r.backupFor;
    }
    Object.assign(rows.find((r) => r.defenderRank === 2)!, {
      takesOverFrom: { attackerTag: reserved.attackerTag, attackerName: reserved.attackerName },
      note: `Take #2 now — it was held for \u2068${reserved.attackerName}\u2069 until 03:45 UTC`,
    });
    const after = plain(cardHtml(render(<DashboardPage />, lapsed), 'Battle-day plan'));
    expect(after).toContain(`Takes #2 now — held for ${reserved.attackerName}`);
    expect(after).not.toContain('it was held for');
  });
});

describe('live variant', () => {
  it('renders battle-day and preparation wars with plans when live data is present', async () => {
    // Pretend round 5 is still on battle day (half the attacks done) and a round 6 war is in preparation.
    const seasons = structuredClone(loadSeasons());
    const current = seasons.reduce((a, b) => ((a.startTime ?? '') > (b.startTime ?? '') ? a : b));
    const ours = (w: Season['wars'][number]) => w.sides.some((s) => s.tag === CONFIG.clanTag);
    const last = current.wars.filter(ours).sort((a, b) => b.round - a.round)[0]!;
    current.state = 'inWar';
    last.state = 'inWar';
    // On the clock: battle day ends after NOW; the prep war's battle day starts when it ends.
    last.startTime = '2026-12-08T01:10:00.000Z';
    last.endTime = '2026-12-09T01:10:00.000Z';
    for (const side of last.sides) {
      for (const m of side.members) m.attacks = m.attacks.filter((a) => a.order <= 12);
      side.attacksUsed = side.members.reduce((n, m) => n + m.attacks.length, 0);
    }
    const prep = structuredClone(last);
    prep.state = 'preparation';
    prep.round = last.round + 1;
    prep.warTag = '#PREPWAR00';
    prep.preparationStartTime = '2026-12-08T01:10:00.000Z';
    prep.startTime = '2026-12-09T01:10:00.000Z';
    prep.endTime = '2026-12-10T01:10:00.000Z';
    for (const side of prep.sides) {
      side.stars = 0;
      side.destruction = 0;
      side.attacksUsed = 0;
      for (const m of side.members) m.attacks = [];
    }
    current.wars.push(prep);

    const live = build(seasons, built.snapshot.model);
    publish(live);
    const liveSnap = await load<Snapshot>(PATHS.snapshot);
    expect(liveSnap.current?.battleWar).toBeDefined();
    const html = render(<DashboardPage />, liveSnap);
    expect(html).toContain('Battle day');
    if (liveSnap.current?.plan) expect(html).toContain('Battle-day plan');
    if (liveSnap.current?.nextPlan) expect(html).toContain('Plan for the war in preparation');
    expectClean(html);

    // Wars page: #/wars opens the war on battle day (not the empty prep war), and live wars aren't "ended".
    const detail = await load<SeasonDetail>(PATHS.season(current.id));
    expect(detail.wars.map((w) => w.result)).toContain('preparation');
    const byDefault = plain(render(<WarsPage season={current.id} />, liveSnap));
    expect(byDefault).toContain(`Round ${last.round} vs`);
    expect(byDefault).not.toContain(`Round ${prep.round} vs`);
    expect(byDefault).toMatch(/Battle day ends .+ \(in 2\.4 h\)/);
    expect(byDefault).not.toContain('Battle day ended');
    const battle = plain(render(<WarsPage season={current.id} round={last.round} />, liveSnap));
    expect(battle).toMatch(/Battle day ends .+ \(in 2\.4 h\)/);
    expect(battle).not.toContain('Battle day ended');
    const preparation = plain(render(<WarsPage season={current.id} round={prep.round} />, liveSnap));
    expect(preparation).toMatch(/Battle day starts .+ \(in 2\.4 h\)/);
    expect(preparation).not.toContain('Battle day ended');
    const ended = detail.wars.find((w) => w.result === 'win' || w.result === 'loss' || w.result === 'tie')!;
    expect(plain(render(<WarsPage season={current.id} round={ended.round} />, liveSnap))).toContain('Battle day ended');

    // An old snapshot without the round fields still explains the gap (estimated from war end times).
    const old = structuredClone(built.snapshot);
    delete old.current!.liveRound;
    delete old.current!.prepRound;
    delete old.current!.liveDataAvailable;
    const oldHtml = render(<DashboardPage />, old);
    expect(oldHtml).toMatch(/Round \d (should be|is) live — live data not configured/);

    publish(built);
    await load(PATHS.snapshot);
  });
});

describe('start of a season', () => {
  it("dashboard: no wars stored yet reads 'no attacks yet', not a 0% 3★ rate", () => {
    // ClashKing has the new group but no war yet (the collector stores groups with 0 wars).
    const seasons = structuredClone(loadSeasons());
    const current = seasons.reduce((a, b) => ((a.startTime ?? '') > (b.startTime ?? '') ? a : b));
    current.state = 'inWar';
    current.wars = [];
    const fresh = build(seasons, built.snapshot.model).snapshot;
    const summary = fresh.seasons.find((x) => x.id === fresh.current?.season);
    expect(summary?.ourAttacks).toBe(0);
    const text = plain(cardHtml(render(<DashboardPage />, fresh), 'Data freshness'));
    expect(text).toContain('0 wars stored · no attacks yet');
    expect(text).not.toContain('3★ rate 0%');
    expectClean(render(<DashboardPage />, fresh));
    // With attacks the rate shows as before.
    expect(plain(cardHtml(render(<DashboardPage />), 'Data freshness'))).toMatch(/wars? stored · our 3★ rate \d+%/);
  });
});

describe('deep links', () => {
  it('fetch the snapshot, the page chunk and its data file at once; a preloaded page renders without a fallback', async () => {
    const err = vi.spyOn(console, 'error');
    invalidate();
    fetchMock.mockClear();
    const ready = preloadRoute(parseRoute('#/player/JPYJVQYG'));
    // Both files are requested before anything renders (not snapshot → render → chunk → mount → player file).
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toEqual(expect.arrayContaining([PATHS.snapshot, PATHS.player('#JPYJVQYG')]));
    await ready;
    expect(peek(PATHS.player('#JPYJVQYG')).state).toBe('ready');
    const html = renderToString(<App path="#/player/JPYJVQYG" now={NOW} />);
    expect(html).toContain('Lord Thanatos');
    expect(html).toContain('3★ rate by season');
    expect(html).not.toContain('Loading');

    // #/wars/<season>/<round>: the season file with the snapshot; #/wars: the default season once the snapshot is in.
    invalidate();
    fetchMock.mockClear();
    const season = snap.current!.season;
    const wars = preloadRoute(parseRoute(`#/wars/${season}/2`));
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toEqual(expect.arrayContaining([PATHS.snapshot, PATHS.season(season)]));
    await wars;
    const page = renderToString(<App path={`#/wars/${season}/2`} now={NOW} />);
    expect(page).toContain('Attack log');
    expect(page).not.toContain('Loading');
    invalidate();
    fetchMock.mockClear();
    await preloadRoute(parseRoute('#/wars'));
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toEqual(expect.arrayContaining([PATHS.snapshot, PATHS.season(season)]));
    // Malformed tags don't request anything beyond the snapshot.
    fetchMock.mockClear();
    await preloadRoute(parseRoute('#/player/%23'));
    expect(fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith('data/players/'))).toEqual([]);
    // Server rendering with the layout effect stays quiet.
    expect(err).not.toHaveBeenCalled();
    err.mockRestore();
    snap = await load<Snapshot>(PATHS.snapshot);
  });
});

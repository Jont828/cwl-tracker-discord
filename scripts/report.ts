/**
 * War-leader report in the terminal: standings + outlook (with the remaining opponents by round), the strongest
 * eligible attackers (players who left the clan marked), bench/talk-to flags, target guidance, strategy
 * recommendations, the current war plan, the next lineup, the league-bonus recommendation and the key insights from
 * this season's war reviews.
 *
 *   npx tsx scripts/report.ts                          # plain text (npm run report)
 *   npx tsx scripts/report.ts --markdown               # Markdown (GitHub / Discord)
 *   npx tsx scripts/report.ts --player "Lord Thanatos" # one player, by name or tag
 *   npx tsx scripts/report.ts --data /tmp/site/data    # another snapshot directory
 *
 * Reads the bundle written by `npm run snapshot` (src/web/public/data/). When it is missing, the bundle is built in
 * memory from data/ (stored seasons + data/live.json + data/meta.json).
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  BonusRecommendation,
  Flag,
  PlayerDetail,
  Snapshot,
  SnapshotPlayer,
  StatBlock,
  TargetGuidance,
  WarPlan,
} from '../src/core/analytics/types';
import { CONFIG } from '../src/core/config';
import { buildSnapshot } from '../src/core/snapshot';
import { normalizeTag } from '../src/core/tags';
import { loadAllSeasons, loadLive, loadMeta, ROOT } from './lib/store';

// ───────────────────────────── args ─────────────────────────────

interface Args {
  markdown: boolean;
  player?: string;
  data: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { markdown: false, data: path.join(ROOT, 'src', 'web', 'public', 'data') };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--markdown' || a === '--md') args.markdown = true;
    else if (a === '--player') args.player = argv[++i];
    else if (a === '--data') args.data = path.resolve(argv[++i] ?? args.data);
    else if (a === '--help' || a === '-h') {
      console.log('usage: npx tsx scripts/report.ts [--player <name|tag>] [--markdown] [--data <dir with snapshot.json>]');
      process.exit(0);
    }
  }
  return args;
}

// ───────────────────────────── data ─────────────────────────────

interface Bundle {
  snapshot: Snapshot;
  /** In-memory player details when the bundle was built here (else read from disk on demand). */
  details?: Map<string, PlayerDetail>;
  source: string;
}

async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

async function loadBundle(dir: string): Promise<Bundle> {
  const file = path.join(dir, 'snapshot.json');
  const snapshot = await readJson<Snapshot>(file);
  if (snapshot) return { snapshot, source: file.startsWith(ROOT + path.sep) ? path.relative(ROOT, file) : file };
  const out = buildSnapshot({
    seasons: await loadAllSeasons(),
    live: await loadLive(),
    clanTag: CONFIG.clanTag,
    clanName: CONFIG.clanName,
    eligibleMinTH: CONFIG.eligibleMinTH,
    siteUrl: CONFIG.siteUrl,
    now: process.env.SNAPSHOT_NOW ?? new Date().toISOString(),
    meta: await loadMeta(),
  });
  return {
    snapshot: out.snapshot,
    details: new Map(out.playerDetails.map((d) => [d.summary.tag, d])),
    source: 'built in memory from data/ (no snapshot.json found)',
  };
}

async function playerDetail(bundle: Bundle, dir: string, tag: string): Promise<PlayerDetail | undefined> {
  return bundle.details?.get(tag) ?? readJson<PlayerDetail>(path.join(dir, 'players', `${tag.replace(/^#/, '').replace(/[^0-9A-Za-z_-]/g, '_')}.json`));
}

// ───────────────────────────── formatting ─────────────────────────────

const WRAP = 110;
const pct = (p: number | undefined) => (p === undefined || !Number.isFinite(p) ? '–' : `${Math.round(p * 100)}%`);
const chance = (p: number | undefined) => (p === undefined ? '–' : p < 0.005 ? '<1%' : p > 0.995 ? '>99%' : pct(p));
const signed = (x: number, digits = 2) => `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(digits)}`;
const perAttack = (b: StatBlock | undefined) => (b && b.attacks ? signed(b.starsOverExpected / b.attacks) : '–');
/** Two decimals with a typographic minus ("−0.85"). */
const num2 = (x: number) => (x < 0 ? `−${Math.abs(x).toFixed(2)}` : x.toFixed(2));
const len = (s: string) => [...s].length;
const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

/** Collects report lines; renders headings, wrapped text, bullets and tables as plain text or Markdown. */
class Doc {
  readonly lines: string[] = [];
  constructor(readonly md: boolean) {}

  title(text: string): void {
    this.lines.push(this.md ? `# ${text}` : `${text}\n${'═'.repeat(Math.min(WRAP, len(text)))}`);
  }

  section(text: string): void {
    this.lines.push('', this.md ? `## ${text}` : `${text}\n${'─'.repeat(Math.min(WRAP, len(text)))}`);
  }

  sub(text: string): void {
    this.lines.push('', this.md ? `### ${text}` : `▸ ${text}`);
  }

  text(text: string): void {
    this.lines.push(...(this.md ? [text] : wrap(text, WRAP)));
  }

  blank(): void {
    this.lines.push('');
  }

  bullets(items: string[], indent = 0): void {
    const pad = ' '.repeat(indent);
    for (const item of items) {
      if (this.md) this.lines.push(`${pad}- ${item}`);
      else wrap(item, WRAP - indent - 2).forEach((l, i) => this.lines.push(`${pad}${i ? '  ' : '• '}${l}`));
    }
  }

  numbered(items: string[]): void {
    items.forEach((item, i) => {
      const lead = `${i + 1}. `;
      if (this.md) this.lines.push(`${lead}${item}`);
      else wrap(item, WRAP - lead.length).forEach((l, j) => this.lines.push(`${j ? ' '.repeat(lead.length) : lead}${l}`));
    });
  }

  /** `align`: one char per column, 'l' or 'r'. */
  table(headers: string[], rows: string[][], align = ''): void {
    const right = (i: number) => align[i] === 'r';
    if (this.md) {
      const esc = (s: string) => s.replace(/\|/g, '\\|');
      this.lines.push(`| ${headers.map(esc).join(' | ')} |`, `|${headers.map((_, i) => (right(i) ? '---:' : ':---')).join('|')}|`);
      for (const r of rows) this.lines.push(`| ${r.map(esc).join(' | ')} |`);
      return;
    }
    const widths = headers.map((h, i) => Math.max(len(h), ...rows.map((r) => len(r[i] ?? ''))));
    const fmt = (cells: string[]) =>
      cells
        .map((c, i) => {
          const gap = ' '.repeat(Math.max(0, widths[i]! - len(c)));
          return right(i) ? gap + c : c + gap;
        })
        .join('  ')
        .trimEnd();
    this.lines.push(fmt(headers), widths.map((w) => '─'.repeat(w)).join('  '));
    for (const r of rows) this.lines.push(fmt(r));
  }

  toString(): string {
    return this.lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
  }
}

function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      if (line && len(line) + 1 + len(word) > width) {
        out.push(line);
        line = word;
      } else line = line ? `${line} ${word}` : word;
    }
    out.push(line);
  }
  return out;
}

const fmtTime = (iso: string | undefined) => (iso ? `${iso.slice(0, 16).replace('T', ' ')} UTC` : '–');

// ───────────────────────────── club report ─────────────────────────────

function clanReport(doc: Doc, s: Snapshot, source: string): void {
  const cur = s.current;
  doc.title(`CWL report — ${s.clan.name} (${s.clan.tag})`);
  const live = s.sources.officialLive ? `live official API data fetched ${fmtTime(s.sources.liveFetchedAt)}` : 'no live data (ClashKing history only)';
  doc.text(`Generated ${fmtTime(s.generatedAt)} · ${live} · model ${String(s.model.kind)} · ${source}`);

  if (cur) currentSeason(doc, s);
  topAttackers(doc, s);
  flagsSection(doc, s);
  guidanceSection(doc, s);
  if (s.strategy.recommendations.length) {
    doc.section('Strategy recommendations');
    doc.numbered(s.strategy.recommendations);
  }
  if (cur) {
    plansSection(doc, s);
    lineupSection(doc, s);
    if (cur.bonus) bonusSection(doc, cur.bonus);
    reviewsSection(doc, s);
  }
}

function currentSeason(doc: Doc, s: Snapshot): void {
  const cur = s.current!;
  const st = cur.standings;
  const size = s.seasons.find((x) => x.id === cur.season)?.warSize;
  doc.section(`Season ${cur.season} — ${cur.league?.name ?? 'CWL'}${size ? ` (${size}v${size})` : ''}, ${cur.state}`);

  const status: string[] = [];
  const opp = (round: number) => cur.remainingOpponents?.find((o) => o.round === round)?.name;
  if (cur.liveRound !== undefined) {
    const w = cur.battleWar;
    status.push(
      w
        ? `Round ${w.round} vs ${w.opponent.name}: battle day, ${w.ourStars}★–${w.theirStars}★ (${w.ourAttacksUsed}/${w.teamSize} attacks used, ${w.ourDestruction.toFixed(1)}% vs ${w.theirDestruction.toFixed(1)}%).`
        : `Round ${cur.liveRound}${opp(cur.liveRound) ? ` vs ${opp(cur.liveRound)}` : ''}: battle day — live data not available, so its score and plan aren't shown (stored ~1 h after the war ends).`,
    );
  }
  if (cur.prepRound !== undefined) {
    const w = cur.prepWar;
    status.push(w ? `Round ${w.round} vs ${w.opponent.name}: preparation day.` : `Round ${cur.prepRound}${opp(cur.prepRound) ? ` vs ${opp(cur.prepRound)}` : ''}: preparation day.`);
  }
  const remaining = cur.remainingOpponents ?? [];
  if (remaining.length) {
    const phase = (r: number) => (r === cur.liveRound ? 'battle day' : r === cur.prepRound ? 'preparation' : 'upcoming');
    const placed = remaining.filter((o) => o.round !== undefined).sort((a, b) => a.round! - b.round!);
    const unplaced = remaining.filter((o) => o.round === undefined);
    const parts = [
      ...placed.map((o) => `R${o.round} ${o.name} (${phase(o.round!)})`),
      ...unplaced.map((o) => `${o.name} (round unknown)`),
    ];
    status.push(
      `Still to play: ${parts.join(', ')}.` +
        (unplaced.length > 1 ? ' Rounds come from live data or the current-war pointer (npm run collect); the rest by elimination.' : ''),
    );
  }
  if (cur.liveRound === undefined && cur.prepRound === undefined && cur.state !== 'ended') status.push('No round in progress.');
  status.forEach((x) => doc.text(x));
  doc.blank();
  doc.text(st.outlook);
  const spots = [st.promotionSpots ? `top ${st.promotionSpots} promote` : '', st.demotionSpots ? `bottom ${st.demotionSpots} demote` : ''].filter(Boolean);
  if (spots.length) doc.text(`League rules: ${spots.join(', ')}; standings = war stars + 10 per war win, ties broken by total destruction.`);
  doc.blank();
  const hasLive = st.rows.some((r) => r.live);
  doc.table(
    ['#', 'Clan', 'W-L-T', 'Stars', 'Total', 'Dest %', 'Promo', 'Demo', ...(hasLive ? ['Live'] : [])],
    st.rows.map((r) => [
      String(r.rank),
      r.clanTag === s.clan.tag ? `${r.name} ◀` : r.name,
      `${r.wins}-${r.losses}-${r.ties}`,
      String(r.stars),
      String(r.totalStars),
      r.destruction.toFixed(1),
      chance(r.promotionChance),
      chance(r.demotionChance),
      ...(hasLive ? [r.live ? `${r.live.stars}–${r.live.opponentStars}` : ''] : []),
    ]),
    'rlrrrrrrr',
  );
}

function topAttackers(doc: Doc, s: Snapshot): void {
  const min = s.config.eligibleMinTH;
  const tiers = new Map((s.strategy.targetGuidance ?? []).map((g) => [g.tag, g]));
  const onRoster = s.players.filter((p) => p.inCurrentRoster && p.th >= min);
  const left = onRoster.filter((p) => p.inClan === false);
  const eligible = onRoster.filter((p) => p.inClan !== false).sort((a, b) => b.rating.xTriple - a.rating.xTriple);
  const top = eligible.slice(0, 15);
  doc.section(`Strongest eligible attackers — top ${top.length} of ${eligible.length} rated players on the roster (TH${min}+)`);
  doc.text(
    'Rating = model 3★ odds vs an average same-TH base at a mirror spot (80% range; positions #1–#12 rate about the same, so it also covers top bases). ' +
      `±★/hit = stars over what an average attacker gets on the same targets, per hit (last ${s.config.thresholds.windowSeasons} seasons / all time). ` +
      'Ratings within each other\'s range are effectively tied.',
  );
  doc.blank();
  doc.table(
    ['#', 'Player', 'Rating (80%)', `3★% L${s.config.thresholds.windowSeasons}`, `±★/hit L${s.config.thresholds.windowSeasons}`, '±★/hit all', 'n', 'Tier', 'Season★'],
    top.map((p, i) => {
      const r = p.rating;
      const recent = p.windows.recent;
      return [
        String(i + 1),
        p.name,
        `${pct(r.xTriple)} (${pct(r.xTripleLow)}–${pct(r.xTripleHigh)})${r.confidence === 'low' ? ' ?' : ''}`,
        recent.attacks ? `${pct(recent.tripleRate)} (${recent.attacks})` : '–',
        perAttack(recent),
        perAttack(p.windows.all),
        String(r.n),
        tiers.get(p.tag)?.tier ?? '',
        p.starsThisSeason !== undefined ? String(p.starsThisSeason) : '',
      ];
    }),
    'rllrrrrlr',
  );
  membershipNote(doc, s, left);
}

/** Who the clan's member list says has left (on this season's roster, or with CWL history). */
function membershipNote(doc: Doc, s: Snapshot, leftRoster: SnapshotPlayer[]): void {
  const known = s.players.some((p) => p.inClan !== undefined);
  doc.blank();
  if (!known) {
    doc.text('Clan membership unknown (no data/meta.json — run npm run collect), so players who left the clan are not marked.');
    return;
  }
  const inClan = s.players.filter((p) => p.inClan === true);
  const notSignedUp = inClan.filter((p) => !p.inCurrentRoster && p.th >= s.config.eligibleMinTH);
  const lines = [
    leftRoster.length
      ? `Left the clan but on this season's roster (can't be fielded): ${leftRoster.map((p) => `${p.name} (${pct(p.rating.xTriple)})`).join(', ')}.`
      : 'Everyone on this season\'s roster is still in the clan.',
  ];
  if (notSignedUp.length) {
    lines.push(
      `In the clan but not on this season's roster (TH${s.config.eligibleMinTH}+, with CWL history): ${notSignedUp
        .slice(0, 10)
        .map((p) => `${p.name} (${pct(p.rating.xTriple)})`)
        .join(', ')}${notSignedUp.length > 10 ? `, … (${notSignedUp.length - 10} more)` : ''}.`,
    );
  }
  lines.forEach((l) => doc.text(l));
}

/** " (left the clan)" for players the member list doesn't include. */
const leftMark = (p: Pick<SnapshotPlayer, 'inClan'> | undefined) => (p?.inClan === false ? ' (left the clan)' : '');

const SEVERITY_RANK: Record<Flag['severity'], number> = { high: 0, medium: 1, low: 2, info: 3 };

function flagsSection(doc: Doc, s: Snapshot): void {
  const serious = s.flags.filter((f) => f.severity === 'high' || f.severity === 'medium');
  const players = new Map(s.players.map((p) => [p.tag, p]));
  const byPlayer = new Map<string, Flag[]>();
  for (const f of serious) byPlayer.set(f.playerTag, [...(byPlayer.get(f.playerTag) ?? []), f]);
  const roster = [...byPlayer].filter(([tag]) => players.get(tag)?.inCurrentRoster);
  const former = [...byPlayer].filter(([tag]) => !players.get(tag)?.inCurrentRoster);
  const order = ([, a]: [string, Flag[]], [, b]: [string, Flag[]]) =>
    Math.min(...a.map((f) => SEVERITY_RANK[f.severity])) - Math.min(...b.map((f) => SEVERITY_RANK[f.severity])) || b.length - a.length;

  doc.section(`Talk to first — ${plural(serious.length, 'high/medium flag')} for ${plural(byPlayer.size, 'player')} (each flag states its window)`);
  doc.text('A flag is a prompt for a conversation, not a verdict.');
  if (!roster.length) doc.text('No high or medium flags for anyone on the current roster.');
  const lineup = s.current?.lineup;
  const high = roster.sort(order).filter(([, flags]) => flags.some((f) => f.severity === 'high'));
  if (high.length) {
    doc.text(
      `Talk to first (high flags): ${high
        .map(([, flags]) => `${flags[0]!.playerName} (${[...new Set(flags.filter((f) => f.severity === 'high').map((f) => KIND_LABEL[f.kind] ?? f.kind))].join(', ')})`)
        .join('; ')}. High flags show the evidence; medium ones the headline.`,
    );
  }
  for (const [tag, flags] of roster) {
    const p = players.get(tag);
    const counts = (['high', 'medium'] as const).map((sev) => [sev, flags.filter((f) => f.severity === sev).length] as const).filter(([, n]) => n);
    const cand = lineup?.candidates.find((c) => c.tag === tag);
    const plays = cand ? `, round ${lineup!.round}: ${cand.selected ? 'plays' : 'sits'}` : '';
    doc.sub(
      `${flags[0]!.playerName}${leftMark(p)}${p ? ` (TH${p.th}, rating ${pct(p.rating.xTriple)}${plays})` : ''} — ${counts.map(([sev, n]) => `${n} ${sev}`).join(', ')}`,
    );
    doc.bullets(
      [...flags]
        .sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])
        .map((f) => (f.severity === 'high' ? `[high] ${f.title}. ${f.detail}` : `[${f.severity}] ${f.title}`)),
      doc.md ? 0 : 2,
    );
  }
  if (former.length) {
    doc.blank();
    doc.text(
      `Former players with flags: ${former
        .sort(order)
        .map(([tag, f]) => {
          const status = players.get(tag)?.inClan;
          return `${f[0]!.playerName} (${f.length}${status === true ? ', still in the clan' : status === false ? ', left the clan' : ''})`;
        })
        .join(', ')}.`,
    );
  }
  const shout = new Map<string, Flag[]>();
  for (const f of s.flags) {
    if (f.kind === 'shoutout' && players.get(f.playerTag)?.inCurrentRoster) shout.set(f.playerTag, [...(shout.get(f.playerTag) ?? []), f]);
  }
  if (shout.size) {
    doc.sub('Shoutouts');
    const list = [...shout.values()].sort((a, b) => b.length - a.length);
    doc.bullets(list.slice(0, 8).map((f) => `${f[0]!.playerName}: ${f.map((x) => x.title).join('; ')}`), doc.md ? 0 : 2);
    if (list.length > 8) doc.text(`${doc.md ? '' : '  '}…and ${plural(list.length - 8, 'more player')}.`);
  }
}

/** Short labels for the "talk to first" summary. */
const KIND_LABEL: Partial<Record<Flag['kind'], string>> = {
  missed_attack: 'missed attack',
  low_star: 'low-star hit',
  repeat_low_star: 'repeat low stars',
  overreach_fail: 'failed overreach',
  chronic_overreach: 'chronic overreach',
  underperforming: 'below expectation',
  zero_value_hit: 'zero-value hit',
  late_top_hitter: 'hits late',
  wasted_top_hitter: 'top hitter on easy base',
};

const TIER_LABEL: Record<TargetGuidance['tier'], string> = {
  anchor: 'Anchor — the hardest same-TH bases, early',
  flex: 'Flex — typical same-TH bases',
  support: 'Support — lower-TH / bottom-of-lineup bases',
  unproven: 'Unproven — too little data',
};

function guidanceSection(doc: Doc, s: Snapshot): void {
  const tg = s.strategy.targetGuidance;
  if (!tg?.length) return;
  doc.section('Target guidance (eligible roster)');
  const avg = tg[0]!.pLeagueAvg;
  doc.text(`Season environment: an average attacker 3★s ${pct(avg)} of average same-TH bases. Odds below are each player's own.`);
  doc.blank();
  for (const tier of ['anchor', 'flex', 'support', 'unproven'] as const) {
    const list = tg.filter((g) => g.tier === tier);
    if (!list.length) continue;
    const show = (g: TargetGuidance) =>
      tier === 'anchor'
        ? `${g.name} ${pct(g.pTop3)} top-3`
        : tier === 'support'
          ? `${g.name} ${pct(g.pSameTH)} same-TH / ${pct(g.pLowerTH)} TH-1`
          : `${g.name} ${pct(g.pSameTH)}`;
    doc.bullets([`${TIER_LABEL[tier]} (${list.length}): ${list.map(show).join(', ')}.`]);
  }
}

function planTable(doc: Doc, plan: WarPlan, title: string): void {
  doc.sub(`${title} — round ${plan.round} vs ${plan.opponent.name} (${plan.state}), expected ${plan.expectedFinalStars.toFixed(1)}★`);
  doc.bullets(plan.notes, doc.md ? 0 : 2);
  doc.blank();
  doc.table(
    ['Seq', 'Attacker', '→ Base', 'Now', 'P(3★)', 'E[new★]', 'Note'],
    plan.rows.map((r) => [
      String(r.sequence),
      `${r.attackerName} (#${r.attackerRank})`,
      `#${r.defenderRank} TH${r.defenderTH} ${r.defenderName}`,
      `${r.currentStars}★`,
      pct(r.pTriple),
      r.expectedNewStars.toFixed(2),
      r.note ?? '',
    ]),
    'rllrrrl',
  );
}

function plansSection(doc: Doc, s: Snapshot): void {
  const cur = s.current!;
  doc.section('War plan');
  if (cur.plan) planTable(doc, cur.plan, 'Battle day (live re-plan)');
  if (cur.nextPlan) planTable(doc, cur.nextPlan, 'Preparation day (full plan)');
  if (!cur.plan && !cur.nextPlan) {
    const rounds = [cur.liveRound !== undefined ? `round ${cur.liveRound} (battle day)` : '', cur.prepRound !== undefined ? `round ${cur.prepRound} (preparation)` : '']
      .filter(Boolean)
      .join(' and ');
    doc.text(
      rounds
        ? `No live war data, so no plan for ${rounds}. Set COC_API_TOKEN (official API via the RoyaleAPI proxy, see docs/SETUP.md) and run npm run collect && npm run snapshot to get one.`
        : 'No war in progress — nothing to plan.',
    );
  }
}

function lineupSection(doc: Doc, s: Snapshot): void {
  const l = s.current!.lineup;
  if (!l) return;
  const picked = l.candidates.filter((c) => c.selected);
  const benched = l.candidates.filter((c) => !c.selected);
  doc.section(`Lineup for round ${l.round} — ${l.mode}, ${picked.length} of ${l.candidates.length} eligible`);
  doc.text(l.why);
  doc.blank();
  const row = (c: (typeof l.candidates)[number], i: number) => [
    String(i + 1),
    c.name,
    pct(c.strength),
    String(c.warsThisSeason),
    c.starsThisSeason !== undefined ? `${c.starsThisSeason}★` : '–',
    ...(l.changes ? [c.inCurrentLineup ? 'yes' : 'no'] : []),
    c.reason,
  ];
  const headers = ['#', 'Player', 'Cautious rating', 'Wars', 'Stars', ...(l.changes ? ['Set now'] : []), 'Why'];
  const align = l.changes ? 'rlrrrll' : 'rlrrrl';
  doc.table(headers, picked.map(row), align);
  if (benched.length) {
    doc.sub('Sitting out');
    doc.table(headers, benched.map(row), align);
  }
}

function bonusSection(doc: Doc, b: BonusRecommendation): void {
  const eligible = b.candidates.filter((c) => !c.disqualified);
  const out = b.candidates.filter((c) => c.disqualified);
  const picks = eligible.filter((c) => c.recommended);
  doc.section(
    `League bonus${b.final ? ' (final)' : ' (so far)'} — ${plural(b.count, 'bonus', 'bonuses')} (${b.base} league base + ${plural(b.wins, 'war win')})` +
      `${b.medalsEach ? `, ${b.medalsEach} medals each` : ''}`,
  );
  doc.text(`Rule: ${b.method}`);
  if (!b.final) doc.text('Not final: every remaining war win adds one more bonus, and the scores still move.');
  if (!b.candidates.length) {
    doc.text('Nobody has attacked yet this season.');
    return;
  }
  doc.text(`Recommended: ${picks.map((c) => c.name).join(', ') || 'nobody yet'}.`);
  doc.blank();
  doc.table(
    ['#', 'Player', 'Score', 'New★', 'vs exp', 'Hits', '3★', 'Missed', 'Bonus'],
    eligible.map((c, i) => [
      String(i + 1),
      c.name,
      num2(c.score),
      String(c.newStars),
      signed(c.starsOverExpected, 2),
      String(c.attacks),
      String(c.triples),
      String(c.missed),
      `${c.recommended ? 'yes' : ''}${c.reason.includes('cut-off') ? `${c.recommended ? ' ' : ''}(tie at the cut-off)` : ''}`,
    ]),
    'rlrrrrrrl',
  );
  if (out.length) {
    doc.blank();
    doc.text(`Not eligible: ${out.map((c) => `${c.name} — ${c.disqualified} (${c.newStars} new ★, score ${num2(c.score)})`).join('; ')}.`);
  }
}

function reviewsSection(doc: Doc, s: Snapshot): void {
  const reviews = s.current!.reviews;
  if (!reviews.length) return;
  doc.section(`This season's wars — key insights (${plural(reviews.length, 'war')})`);
  const ended = reviews.filter((r) => r.result !== 'inProgress');
  if (ended.length) {
    const sum = (f: (r: (typeof ended)[number]) => number) => ended.reduce((acc, r) => acc + f(r), 0);
    const actual = sum((r) => r.ourStars);
    const chosen = sum((r) => r.expectedGivenChoices);
    const optimal = sum((r) => r.optimalExpected);
    const record = (['win', 'loss', 'tie'] as const).map((k) => ended.filter((r) => r.result === k).length);
    doc.text(
      `Ended wars: ${record[0]}W ${record[1]}L${record[2] ? ` ${record[2]}T` : ''}, ${actual}★ vs ${chosen.toFixed(1)}★ expected from the targets chosen ` +
        `(${signed(actual - chosen, 1)}★ execution) and ${optimal.toFixed(1)}★ for the best plan at war start, one base each (${signed(optimal - chosen, 1)}★ from targeting).`,
    );
  }
  const label = { win: 'Won', loss: 'Lost', tie: 'Tied', inProgress: 'In progress' } as const;
  for (const r of [...reviews].sort((a, b) => a.round - b.round)) {
    doc.sub(
      `Round ${r.round} vs ${r.opponent.name} — ${label[r.result]} ${r.ourStars}–${r.theirStars} ` +
        `(expected ${r.expectedGivenChoices.toFixed(1)}★ from the targets chosen, ${r.optimalExpected.toFixed(1)}★ optimal)`,
    );
    doc.bullets(r.insights.slice(1), doc.md ? 0 : 2);
  }
}

// ───────────────────────────── player report ─────────────────────────────

function findPlayer(s: Snapshot, query: string): { match?: SnapshotPlayer; candidates: SnapshotPlayer[] } {
  const q = query.trim().toLowerCase();
  const tag = normalizeTag(query);
  const byTag = s.players.find((p) => p.tag === tag);
  if (byTag) return { match: byTag, candidates: [] };
  const exact = s.players.filter((p) => p.name.toLowerCase() === q);
  if (exact.length === 1) return { match: exact[0], candidates: [] };
  const partial = s.players.filter((p) => p.name.toLowerCase().includes(q));
  if (partial.length === 1) return { match: partial[0], candidates: [] };
  return { candidates: exact.length ? exact : partial };
}

function statRow(label: string, b: StatBlock | undefined): string[] {
  if (!b) return [label, '–', '–', '–', '–', '–', '–', '–', '–', '–'];
  return [
    label,
    String(b.wars),
    String(b.attacks),
    pct(b.tripleRate),
    b.avgStars.toFixed(2),
    pct(b.lowRate),
    signed(b.starsOverExpected, 1),
    perAttack(b),
    String(b.missed),
    pct(b.avgOrderPct),
  ];
}

function playerReport(doc: Doc, s: Snapshot, p: SnapshotPlayer, detail: PlayerDetail | undefined): void {
  const r = p.rating;
  const clan = p.inClan === true ? ', in the clan' : p.inClan === false ? ', no longer in the clan' : '';
  doc.title(`${p.name} (${p.tag}) — TH${p.th}${p.inCurrentRoster ? ', on the current CWL roster' : `, last played ${p.lastSeason}`}${clan}`);
  const g = s.strategy.targetGuidance?.find((x) => x.tag === p.tag);
  const rank = s.players.filter((x) => x.inCurrentRoster && x.th >= s.config.eligibleMinTH).sort((a, b) => b.rating.xTriple - a.rating.xTriple).findIndex((x) => x.tag === p.tag);
  doc.text(
    `Rating ${pct(r.xTriple)} (80%: ${pct(r.xTripleLow)}–${pct(r.xTripleHigh)}, ${r.confidence} confidence, ${r.n} attacks) · ` +
      `${rank >= 0 ? `#${rank + 1} of the eligible roster · ` : ''}` +
      `3★ streak ${p.streaks.currentTriple} (best ${p.streaks.bestTriple}) · seasons ${p.seasonsPlayed} (${p.firstSeason} → ${p.lastSeason})` +
      (p.starsThisSeason !== undefined ? ` · ${p.starsThisSeason} new stars this season (${p.starsThisSeason >= 8 ? 'full medals' : '8 = full medals'})` : ''),
  );
  if (g) {
    doc.text(
      `Target guidance: ${g.tier} — ${g.advice} (top-3 ${pct(g.pTop3)}, same-TH ${pct(g.pSameTH)}, bottom-3 ${pct(g.pBottom3)}, TH-1 ${pct(g.pLowerTH)}; average attacker ${pct(g.pLeagueAvg)}).`,
    );
  }
  const cand = s.current?.lineup?.candidates.find((c) => c.tag === p.tag);
  if (cand) doc.text(`Round ${s.current!.lineup!.round} lineup: ${cand.selected ? 'plays' : 'sits'} — ${cand.reason}.`);
  const bonus = s.current?.bonus;
  const bc = bonus?.candidates.find((c) => c.tag === p.tag);
  if (bonus && bc) {
    const rank = bonus.candidates.filter((c) => !c.disqualified).findIndex((c) => c.tag === p.tag);
    doc.text(
      `League bonus${bonus.final ? '' : ' (so far)'}: ${
        bc.disqualified ? `not eligible — ${bc.disqualified}` : `${bc.recommended ? 'gets one' : 'no'} — #${rank + 1} of ${bonus.candidates.filter((c) => !c.disqualified).length}, ${bonus.count} available`
      } (score ${num2(bc.score)}: ${bc.reason}).`,
    );
  }

  doc.section('Performance');
  doc.table(
    ['Window', 'Wars', 'Attacks', '3★%', 'Avg★', '≤1★%', '±★ total', '±★/hit', 'Missed', 'Order'],
    [statRow('Current season', p.windows.current), statRow(`Last ${s.config.thresholds.windowSeasons} seasons`, p.windows.recent), statRow('All time', p.windows.all)],
    'lrrrrrrrrr',
  );

  if (detail?.summary.bySeason.length) {
    doc.section('By season (newest first)');
    doc.table(
      ['Season', 'League', 'TH', 'Wars', 'Atk', '3★', '3★%', '±★', 'Missed'],
      [...detail.summary.bySeason].reverse().map((l) => [
        l.season,
        l.league ?? '',
        String(l.th),
        String(l.stats.wars),
        String(l.stats.attacks),
        String(l.stats.triples),
        pct(l.stats.tripleRate),
        signed(l.stats.starsOverExpected, 1),
        String(l.stats.missed),
      ]),
      'llrrrrrrr',
    );
  }

  const flags = (detail?.flags ?? s.flags.filter((f) => f.playerTag === p.tag)).filter((f) => f.severity !== 'info');
  doc.section(`Flags (${flags.length})`);
  if (flags.length) doc.bullets(flags.map((f) => `[${f.severity}] ${f.title}. ${f.detail}`));
  else doc.text('None.');

  if (detail?.attacks.length) {
    const recent = detail.attacks.slice(0, 15);
    doc.section(`Recent attacks (${recent.length} of ${detail.attacks.length})`);
    doc.table(
      ['Season', 'R', 'From', '→ Base', 'Stars', 'Dest', 'New★', 'Order'],
      recent.map((a) => [
        a.season,
        String(a.round),
        `#${a.attackerRank}`,
        `#${a.defenderRank} TH${a.defenderTH}${a.isCleanup ? ' (cleanup)' : ''}`,
        '★'.repeat(a.stars) + '☆'.repeat(3 - a.stars),
        `${Math.round(a.destruction)}%`,
        String(a.newStars),
        `${a.sideAttackIndex}/${a.teamSize}`,
      ]),
      'lrrlrrrr',
    );
  }
  if (detail?.missed.length) {
    doc.text(`Missed attacks: ${detail.missed.map((m) => `${m.season} R${m.round}`).join(', ')}.`);
  }
}

// ───────────────────────────── main ─────────────────────────────

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const bundle = await loadBundle(args.data);
  const doc = new Doc(args.markdown);
  if (args.player) {
    const { match, candidates } = findPlayer(bundle.snapshot, args.player);
    if (!match) {
      const shown = candidates.slice(0, 8).map((c) => `${c.name} (${c.tag})`).join(', ');
      const hint = candidates.length ? ` Did you mean: ${shown}${candidates.length > 8 ? `, … (${candidates.length - 8} more)` : ''}?` : '';
      console.error(`No unique player matches "${args.player}".${hint}`);
      process.exit(1);
    }
    playerReport(doc, bundle.snapshot, match, await playerDetail(bundle, args.data, match.tag));
  } else {
    clanReport(doc, bundle.snapshot, bundle.source);
  }
  process.stdout.write(doc.toString());
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

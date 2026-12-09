/**
 * Turns normalized seasons into an enriched, analysis-ready dataset:
 * every attack (all clans in the group) with lineup ranks, reach, TH diff, the war state at the
 * moment of the attack (prior best stars, open bases), plus missed attacks and a war index.
 */
import { sortSeasonsChronologically } from '../normalize';
import { normalizeTag } from '../tags';
import type { Season, Tag, War, WarSide } from '../types';
import type { AttackRecord, Dataset, MissedAttack, SeasonInfo, WarInfo, WarSideInfo } from './types';

export function rankPct(rank: number, teamSize: number): number {
  if (teamSize <= 1) return 0;
  return Math.min(1, Math.max(0, (rank - 1) / (teamSize - 1)));
}

function sideInfo(side: WarSide): WarSideInfo {
  return {
    tag: side.tag,
    name: side.name,
    badgeUrl: side.badgeUrl,
    stars: side.stars,
    destruction: side.destruction,
    attacksUsed: side.attacksUsed,
    lineup: side.members.map((m) => ({ tag: m.tag, name: m.name, th: m.th, rank: m.rank, mapPosition: m.mapPosition })),
  };
}

export function warInfo(war: War, seasonIndex: number, ourClanTag: Tag): WarInfo {
  const ours = normalizeTag(ourClanTag);
  return {
    warTag: war.warTag,
    season: war.season,
    seasonIndex,
    round: war.round,
    state: war.state,
    teamSize: war.teamSize,
    startTime: war.startTime,
    endTime: war.endTime,
    battleModifier: war.battleModifier,
    sides: [sideInfo(war.sides[0]), sideInfo(war.sides[1])],
    ourSide: war.sides[0].tag === ours ? 0 : war.sides[1].tag === ours ? 1 : null,
  };
}

/**
 * Enrich the attacks of one side of a war. Attacks are replayed in `order` so each record knows the
 * state of the defender (prior best stars) and of the whole enemy lineup before it: open bases (not yet 3★'d,
 * the target included) and untouched bases (never attacked by this side, the target excluded — the real
 * alternatives, since in Champion CWL nobody re-hits a base).
 */
export function enrichSideAttacks(
  war: War,
  sideIdx: 0 | 1,
  ctx: { seasonIndex: number; ourClanTag: Tag },
): AttackRecord[] {
  const att = war.sides[sideIdx];
  const def = war.sides[sideIdx === 0 ? 1 : 0];
  const teamSize = war.teamSize || Math.max(att.members.length, def.members.length);
  const defByTag = new Map(def.members.map((m) => [m.tag, m]));
  const best = new Map<Tag, { stars: number; destruction: number; attempts: number }>();
  const ours = normalizeTag(ctx.ourClanTag);
  const raw = att.members
    .flatMap((m) => m.attacks.map((a) => ({ m, a })))
    .sort((x, y) => x.a.order - y.a.order);
  const out: AttackRecord[] = [];
  let idx = 0;
  for (const { m, a } of raw) {
    const d = defByTag.get(a.defenderTag);
    if (!d) continue; // defender not in lineup (data glitch) — skip
    idx++;
    const prior = best.get(d.tag) ?? { stars: 0, destruction: 0, attempts: 0 };
    let open = 0;
    let hardestOpen = 0;
    let untouched = 0;
    let hardestUntouched = 0;
    for (const dm of def.members) {
      const b = best.get(dm.tag);
      if (!b || b.stars < 3) {
        open++;
        if (!hardestOpen || dm.rank < hardestOpen) hardestOpen = dm.rank;
      }
      if (!b && dm.tag !== d.tag) {
        untouched++;
        if (!hardestUntouched || dm.rank < hardestUntouched) hardestUntouched = dm.rank;
      }
    }
    const aSize = Math.max(teamSize, att.members.length);
    const dSize = Math.max(teamSize, def.members.length);
    out.push({
      id: `${war.warTag}:${a.order}`,
      season: war.season,
      seasonIndex: ctx.seasonIndex,
      round: war.round,
      warTag: war.warTag,
      warState: war.state,
      teamSize,
      attackerClan: att.tag,
      defenderClan: def.tag,
      isOurs: att.tag === ours,
      attackerTag: m.tag,
      attackerName: m.name,
      attackerTH: m.th,
      attackerRank: m.rank,
      attackerRankPct: rankPct(m.rank, aSize),
      defenderTag: d.tag,
      defenderName: d.name,
      defenderTH: d.th,
      defenderRank: d.rank,
      defenderRankPct: rankPct(d.rank, dSize),
      stars: a.stars,
      destruction: a.destruction,
      order: a.order,
      duration: a.duration,
      thDiff: d.th - m.th,
      reach: m.rank - d.rank,
      priorBestStars: prior.stars,
      priorBestDestruction: prior.destruction,
      priorAttempts: prior.attempts,
      isCleanup: prior.attempts > 0,
      newStars: Math.max(0, a.stars - prior.stars),
      sideAttackIndex: idx,
      sideOrderPct: teamSize > 1 ? Math.min(1, (idx - 1) / (teamSize - 1)) : 0,
      openBasesBefore: open,
      hardestOpenRankBefore: hardestOpen,
      untouchedBasesBefore: untouched,
      hardestUntouchedRankBefore: hardestUntouched,
    });
    best.set(d.tag, {
      stars: Math.max(prior.stars, a.stars),
      destruction: Math.max(prior.destruction, a.destruction),
      attempts: prior.attempts + 1,
    });
  }
  return out;
}

function missedForSide(war: War, sideIdx: 0 | 1, seasonIndex: number, ourClanTag: Tag): MissedAttack[] {
  if (war.state !== 'warEnded') return [];
  const side = war.sides[sideIdx];
  const ours = normalizeTag(ourClanTag);
  return side.members
    .filter((m) => m.attacks.length < war.attacksPerMember)
    .map((m) => ({
      season: war.season,
      seasonIndex,
      round: war.round,
      warTag: war.warTag,
      clanTag: side.tag,
      isOurs: side.tag === ours,
      playerTag: m.tag,
      playerName: m.name,
      th: m.th,
      rank: m.rank,
      teamSize: war.teamSize,
    }));
}

/** Build the enriched dataset from normalized seasons (any order; sorted chronologically here). */
export function buildDataset(input: Season[], ourClanTag: Tag): Dataset {
  const seasons = sortSeasonsChronologically(input);
  const seasonInfos: SeasonInfo[] = seasons.map((s, i) => ({
    id: s.id,
    index: i,
    startTime: s.startTime,
    state: s.state,
    league: s.league,
    warSize: s.warSize,
  }));
  const wars: WarInfo[] = [];
  const attacks: AttackRecord[] = [];
  const missed: MissedAttack[] = [];
  seasons.forEach((s, seasonIndex) => {
    const sorted = [...s.wars].sort((a, b) => a.round - b.round || a.warTag.localeCompare(b.warTag));
    for (const w of sorted) {
      wars.push(warInfo(w, seasonIndex, ourClanTag));
      if (w.state !== 'warEnded' && w.state !== 'inWar') continue;
      for (const sideIdx of [0, 1] as const) {
        attacks.push(...enrichSideAttacks(w, sideIdx, { seasonIndex, ourClanTag }));
        missed.push(...missedForSide(w, sideIdx, seasonIndex, ourClanTag));
      }
    }
  });
  attacks.sort(
    (a, b) => a.seasonIndex - b.seasonIndex || a.round - b.round || a.warTag.localeCompare(b.warTag) || a.order - b.order,
  );
  return { ourClanTag: normalizeTag(ourClanTag), seasons: seasonInfos, wars, attacks, missed };
}

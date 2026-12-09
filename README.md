<img src="assets/icon.svg" width="64" height="64" alt="">

# cwl-tracker-discord

Clan War League (CWL) tracker for **Reddit Alpha** (`#JYVRY0L`), a Clash of Clans clan. It has two parts:

- a **Discord bot**: the `/cwl` slash command, running on a Cloudflare Worker;
- a **dashboard** on GitHub Pages: <https://jont828.github.io/cwl-tracker-discord/>.

Both read the same analytics bundle. A GitHub Actions job rebuilds it from every stored CWL season, back to 2023-09.
The tracker answers four questions for the war leader:

- Who are our strongest attackers, measured by how hard their targets were and not only by raw 3★ rate?
- Who should we talk to first (and who might sit out a promotion-deciding war)?
- Who should hit which base in this war, and in what order?
- Who has earned the league bonus medals?

## Features

### Discord bot

Add `private: True` to any command to see the reply only yourself.

| Command | What it does |
| --- | --- |
| `/cwl leaderboard [scope] [sort]` | Strongest attackers: difficulty-adjusted rating (with its range), 3★ rate and stars over expected. Covers this season, the last 3 seasons or all time. |
| `/cwl player <player>` | One player: rating, target tier (anchor / flex / support), form, 3★ streak, flags, season-by-season history. |
| `/cwl flags [scope] [player]` | Who to talk to first: missed attacks, 0–1★ hits, failed overreaches, below-expectation form (each with its time window). Also shoutouts. A flag is a prompt for a conversation, not a verdict. |
| `/cwl war [round] [season]` | Score, clock and every hit of a war. On battle day it shows the live war, if live data is on. |
| `/cwl plan [round]` | Who hits which base, in order. The hardest bases go to the hitters with the biggest edge on them, and they attack early. The #1's base is held until a deadline, then passes to a named backup. Lower-TH "freebies" go early to support hitters. |
| `/cwl lineup [mode]` | Recommended lineup for the next round you can still set, who sits and why. Auto mode picks the strongest lineup when promotion or demotion is at stake and shares the wars otherwise. |
| `/cwl standings` | Group table with simulated promotion / demotion chances and the outlook. |
| `/cwl review [round] [season]` | Hindsight review of a war: stars gained vs expected from the targets chosen vs the best plan, wasted hits and overreaches. |
| `/cwl strategy` | Clan-wide targeting insights and the anchor / flex / support / unproven tiers. |
| `/cwl bonus` | Who gets the league bonus medals, by a difficulty-adjusted score. A missed attack disqualifies. |
| `/cwl help` | Every command, whether live data is on, and the dashboard link. |

### Dashboard

| Page | What's on it |
| --- | --- |
| Dashboard | The current season at a glance: group rank, the round in progress, remaining opponents by round, the talk-to list and the latest war. |
| Leaderboard | Every player who has attacked for the clan. Sort and filter by window, roster, eligibility and clan membership. |
| Player | Rating with its uncertainty, target guidance, per-season lines, every attack and defense, and flags. |
| Flags | All talk-to-first flags and shoutouts, filterable by severity and kind. |
| Wars | Every season and war: lineups, every attack (both sides) and the hindsight review. |
| Strategy | Recommendations, target tiers, 3★ rates by reach, TH difference and timing, top-hitter usage, comfort zones and plan efficiency. |
| Bonus medals | This season's bonus count, the ranked candidates, who is ruled out, and the rule used. |
| About | Data sources, how the rating works, definitions and update schedule. |

`npm run report` prints the same analysis in the terminal (`--markdown` for GitHub or Discord,
`--player "Lord Thanatos"` for one player).

## How the rating works

The rating is an **ordinal item-response (IRT) model**, fitted to more than 32,000 CWL attacks from every clan in
our groups. That includes the other seven clans, so every enemy base we face has its own difficulty estimate.

- **Difficulty-adjusted.** Each attack is modelled as attacker skill against base difficulty. Base difficulty
  covers each defender's own base, their lineup position and the TH difference. A 3★ on a top enemy base counts
  for more than a 3★ on the bottom base. The model predicts the whole 0/1/2/3★ outcome, not just 3★ or not.
- **Season-aware.** Every CWL season has its own difficulty level. For example, the first TH19 season was
  about 4 points harder than the TH18 era. The model also accounts for league tier, and recent seasons
  count for more (half-life: 16 seasons). A player's skill carries over when they upgrade their TH.
- **Honest about uncertainty.** A rating is the chance of a 3★ against an average same-TH base in the middle of
  the enemy lineup. It comes with an 80% interval and a confidence level, so 8 attacks don't look as certain as
  200. The lineup planner ranks players at the low end of that interval.
- **Stars over expected** compares a player's stars with what an average attacker would get on the same bases.
  Flags, shoutouts and the bonus score all use it.
- **Validated.** In a rolling-origin backtest over the last 12 seasons, each season was predicted only from
  seasons before it. Out-of-sample log loss for P(3★) was **0.519**, against **0.735** for the naive league
  rate. Rerun it with `npx tsx scripts/backtest.ts`.

The planner treats each war as a one-shot assignment of 15 attackers to 15 bases. In Champion CWL nobody cleans
up after a failed hit: there was 1 re-hit in about 3,900 attacks. Late attackers inherit whatever is left, so the
planner assigns bases up front rather than leaving the order to chance.

## Data sources and credits

- **[ClashKing API](https://api.clashk.ing)** provides the full CWL history: every stored season, all 8 clans in
  the group, every attack. It also provides the clan's current member list and current-war pointer. ClashKing
  is free, with no key needed. Please support them (Creator Code: **ClashKing**).
- **[Official Clash of Clans API](https://developer.clashofclans.com)** provides live data for the war in
  progress and the war in preparation. It is optional and needs `COC_API_TOKEN`. Requests go through the
  [RoyaleAPI proxy](https://docs.royaleapi.com/proxy.html), because GitHub Actions and Workers have no fixed IP
  to allow-list.

This material is unofficial and is not endorsed by Supercell. For more information see Supercell's
[Fan Content Policy](https://www.supercell.com/fan-content-policy).

## Architecture

```
 GitHub Actions: update-data.yml   (cron :07 / :37 every hour; also started by the Worker cron during CWL)
 ┌──────────────────────────────────────────────────────────────────────────────────────────────┐
 │ npm run collect ──► data/seasons/*.json, data/index.json            committed to the repo     │
 │   ClashKing API     data/meta.json  (members + current-war pointer)  not committed            │
 │   official API*     data/live.json  (in-progress wars)               not committed            │
 │        │                                                                                     │
 │        ▼                                                                                     │
 │ npm run snapshot ─► src/web/public/data/  snapshot.json, manifest.json, seasons/*, players/*  │
 │        │                                                                                     │
 │        ▼                                                                                     │
 │ npm run web:build ─► dist/web ──────────────► GitHub Pages: dashboard + data/snapshot.json  │
 └──────────────────────────────────────────────────────────────────────────────────┬───────────┘
                                                                                    │ fetch (cached 2 min)
 Discord ── /cwl interaction ──► Cloudflare Worker (src/worker) ◄───────────────────┘
                                   │
                                   ├──► official CoC API* via RoyaleAPI proxy (live battle day)
                                   └──► cron (*/30, days 1–12) ──► GitHub workflow_dispatch*
                                                                   (GH_DISPATCH_TOKEN)
 * optional
```

| Path | What it holds |
| --- | --- |
| `src/core/` | Runtime-agnostic analytics (it runs in Node, the Worker and the browser): normalizer, dataset, rating model (`model/`), stats, flags, standings, strategy, bonus, planner (`planner/`) and the snapshot builder. |
| `src/worker/` | The Discord bot: signature check, slash-command router, handlers. |
| `src/web/` | The dashboard (React + Vite). |
| `scripts/` | `collect`, `build-snapshot`, `report`, `backtest`, `register-commands`. |
| `data/` | Stored history: `seasons/*.json` and `index.json`. |

## Quick start

Requires Node.js 22.12+, 24 (recommended) or 26+. Not 23 or 25, and not 22 before 22.12: the toolchain (Vitest,
Wrangler, Vite) doesn't support them (`package.json` → `engines`).

```sh
npm ci
npm run collect      # ClashKing history + clan meta (+ live wars when COC_API_TOKEN is set)
npm run snapshot     # builds src/web/public/data/ (SNAPSHOT_NOW=<ISO> pins the clock)
npm run web:dev      # dashboard at http://localhost:5173
npm run report       # war-leader report in the terminal
npm test             # vitest; npm run typecheck for tsc
```

`npm run collect -- --no-live` uses ClashKing only. `--full` re-fetches every season. `--import-dir <dir>` imports
raw ClashKing `group_<season>.json` files offline. If ClashKing or the official API is down, `collect` warns and
keeps the stored data instead of failing; `snapshot` refuses to build from an empty `data/seasons`.

## Deployment

See **[docs/SETUP.md](docs/SETUP.md)**. It covers GitHub Pages, the optional official API key, the Discord
application, deploying the Worker, registering `/cwl`, the data refresh schedule and troubleshooting.

## Configuration

- **`cwl.config.json`** sets the clan tag and name, `eligibleMinTH` (the minimum TH for the clan's CWL
  lineups), the dashboard URL and the display timezone.
- **`src/core/analytics/thresholds.ts`** holds every flag and analysis threshold, with the calibration notes
  behind each one. Examples: what counts as an overreach, a "top hitter", or a late hit, and the rolling window
  (3 seasons).
- **`src/core/analytics/leagues.ts`** has the promotion / demotion spots per league and CWL edition.
  **`src/core/analytics/bonus.ts`** has the bonus counts, medals per bonus and the scoring rule.
- **`wrangler.jsonc`** holds the Worker settings (`SITE_URL`, `CLAN_TAG`, `COC_API_BASE_URL`, `GH_REPO`) and its
  cron.

## Privacy

The dashboard is a **public** GitHub Pages site. Anyone with the link can see every player's ratings, the
talk-to-first flags and the bonus ranking. All of it comes from public game data, but a flag like "missed
attack" or "below expectation" names a real clan member. Share the link with that in mind, and keep sensitive
conversations in Discord (`private: True`).

## Limitations

- **Live battle day needs `COC_API_TOKEN`.** ClashKing stores a CWL war only after it ends, usually 30–75
  minutes later. Without the official API, the round on battle day and the round in preparation are inferred
  from the schedule. Their scores and plans aren't shown, but remaining opponents are still labelled by round
  (from ClashKing's current-war pointer, then by elimination).
- **Ended wars appear with a delay.** After a war ends, the dashboard and bot catch up only once ClashKing has
  stored it and the next pipeline run has finished. An ended season keeps being re-fetched until every war in its
  schedule is stored, for up to 3 days after its last stored war; a few old seasons have wars ClashKing never
  stored (e.g. 2024-10).
- **Promotion rules change by CWL edition.** The promotion / demotion spots come from a table versioned by
  edition. Rows that were never officially announced are marked unverified in `leagues.ts`.
- **Bonus counts assume 15v15.** Medals per bonus are known from Master League I upward. The scoring rule is a
  clan norm; the game leaves the choice to the leader.
- **Membership is a snapshot.** The member list (who left the clan) and the current-war pointer come from
  ClashKing at collection time and are not kept between runs.

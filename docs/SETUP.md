# Setup guide

This repo runs three pieces. You set each one up once; after that everything updates by itself.

| Piece | What it does | Where it runs |
| --- | --- | --- |
| Data pipeline (`.github/workflows/update-data.yml`) | Every 30 minutes: collects CWL data, commits new history to `data/`, builds the analytics snapshot and the dashboard, deploys both to GitHub Pages | GitHub Actions |
| Dashboard | Leaderboards, player pages, flags, war plans | GitHub Pages: <https://jont828.github.io/cwl-tracker-discord/> |
| Discord bot (`src/worker`) | Answers `/cwl ...` slash commands. Reads `data/snapshot.json` from the dashboard, plus live war data from the official API if you add a key | Cloudflare Worker (no server to keep running) |

Time needed: about 30 minutes. Cost: free (public GitHub repo, Cloudflare Workers free plan, Discord).

## What you need

- Admin access to the GitHub repo `Jont828/cwl-tracker-discord`.
- Node.js 22.12+, 24 (recommended) or 26+, with npm. Check with `node --version`. Node 23, 25 and 22 before 22.12 aren't supported by the toolchain (Vitest, Wrangler, Vite).
- The repo on your computer, with dependencies installed:
  ```sh
  git clone https://github.com/Jont828/cwl-tracker-discord.git
  cd cwl-tracker-discord
  npm ci
  ```
- A free Cloudflare account: <https://dash.cloudflare.com/sign-up>.
- A Discord server where you have the **Manage Server** permission.
- Optional: the GitHub CLI (`gh`, logged in with `gh auth login`) for the command-line shortcuts below.

All commands below are run from the repo folder.

---

## (a) Turn on GitHub Pages

1. On GitHub, open the repo → **Settings** → **Pages**.
2. Under **Build and deployment**, set **Source** to **GitHub Actions**.

   Or with the CLI:
   ```sh
   gh api -X POST repos/Jont828/cwl-tracker-discord/pages -f build_type=workflow
   ```
   If Pages was already on with "Deploy from a branch", switch it with `-X PUT` instead of `-X POST`.
3. Run the pipeline once: **Actions** → **Update data & deploy dashboard** → **Run workflow**. With the CLI: `gh workflow run update-data.yml`, then `gh run watch`.
4. When the run is green, check that both of these load:
   - <https://jont828.github.io/cwl-tracker-discord/>
   - <https://jont828.github.io/cwl-tracker-discord/data/snapshot.json> (the file the bot reads)

> GitHub Pages on a **private** repo needs a paid GitHub plan. Keep the repo public; the data is public game data.

## (b) Optional: official Clash of Clans API key (live battle-day data)

**Why:** ClashKing stores a CWL war only after it ends, and sometimes with a delay. The live battle day and the war in preparation (attacks left, current score, live target plans) come only from the official API. Without a key everything else still works, and the current round appears once ClashKing has it.

Official API keys only work from allow-listed IP addresses. GitHub Actions and Cloudflare Workers have no fixed IP, so requests go through the free RoyaleAPI proxy (`https://cocproxy.royaleapi.dev`), which has a fixed IP.

1. Go to <https://developer.clashofclans.com> and register or log in.
2. **My Account** → **Create New Key**.
   - Key name: `cwl-tracker`. Description: anything.
   - **Allowed IP addresses:** `45.79.218.79` (the RoyaleAPI proxy). Before you create the key, confirm the current IP at <https://docs.royaleapi.com/proxy.html>.
3. Click **Create Key**, open the new key, and copy the **Token**.
4. Save it for GitHub Actions (dashboard + snapshot): repo → **Settings** → **Secrets and variables** → **Actions** → **New repository secret**. Name: `COC_API_TOKEN`, value: the token.
   With the CLI: `gh secret set COC_API_TOKEN` (paste the token when asked).
5. Save it for the bot as well, once the Worker exists (step d): `npx wrangler secret put COC_API_TOKEN`.

Optional: to use a different proxy, add an Actions **variable** (not a secret) `COC_API_BASE_URL`, and change `COC_API_BASE_URL` in `wrangler.jsonc`.

## (c) Create the Discord application

1. Open <https://discord.com/developers/applications> → **New Application** → name it (for example "CWL Tracker") → **Create**.
2. On **General Information**, copy the **Application ID** and the **Public Key**. Keep this tab open; you come back to it in step (e).
3. **Bot** (left menu) → **Reset Token** → confirm → copy the token. Discord shows it only once. Only `npm run register` uses it, from your local `.dev.vars` — don't store it on the Worker (it never reads it). Treat it like a password.
   - Leave all **Privileged Gateway Intents** off. The bot never connects to the gateway.
4. **Installation** (left menu):
   - **Installation Contexts:** keep **Guild Install** checked. You don't need User Install.
   - **Install Link:** choose **None**. Step (g) uses our own link.
   - Optional: to stop other people from adding your bot, go to **Bot** → turn **Public Bot** off. Set the Install Link to None first, or Discord refuses. To make the Worker itself ignore other servers, also set `ALLOWED_GUILD_IDS` (step d).
5. Create your local settings file:
   ```sh
   cp .dev.vars.example .dev.vars
   ```
   Fill in `DISCORD_APPLICATION_ID`, `DISCORD_PUBLIC_KEY` and `DISCORD_BOT_TOKEN`. Also fill in `DISCORD_GUILD_ID`, your server's ID: in Discord go to **User Settings** → **Advanced**, turn on **Developer Mode**, then right-click your server icon → **Copy Server ID**.
   `.dev.vars` is git-ignored. Never commit it. The bot token lives only here: `npm run register` (step f) reads it on your computer, and it is **not** one of the Worker secrets in step (d).

## (d) Deploy the Worker (the bot)

```sh
npx wrangler login                               # opens a browser: allow access to your Cloudflare account
npm run worker:deploy                            # prints https://cwl-tracker-bot.<your-subdomain>.workers.dev
npx wrangler secret put DISCORD_PUBLIC_KEY       # paste the Public Key
npx wrangler secret put DISCORD_APPLICATION_ID   # paste the Application ID
npx wrangler secret put COC_API_TOKEN            # optional: the token from step (b) — live battle-day data
npx wrangler secret put GH_DISPATCH_TOKEN        # optional: faster data refresh during CWL (see below)
```

- On a new Cloudflare account, the first deploy asks you to pick a `workers.dev` subdomain. Any name works.
- Secrets apply immediately and survive future deploys. You don't need to redeploy after `secret put`.
- Check: open the printed URL in a browser. It should say `cwl-tracker-bot: ok`.
- The non-secret settings `SITE_URL`, `CLAN_TAG`, `COC_API_BASE_URL` and `GH_REPO` are in `wrangler.jsonc` under `vars`. After changing them, run `npm run worker:deploy` again.
- **Don't** put the Discord bot token on the Worker: it never uses it, and a leaked Worker secret would then be a working bot token. Older versions of this guide said to; if `npx wrangler secret list` shows `DISCORD_BOT_TOKEN`, remove it with `npx wrangler secret delete DISCORD_BOT_TOKEN`.
- Optional: `ALLOWED_GUILD_IDS` (in `wrangler.jsonc` → `vars`, comma-separated server IDs — the `DISCORD_GUILD_ID` from step c) makes the bot answer only in your server. Commands anywhere else get a private "only answers in its clan's Discord server", and suggestions stay empty, so nobody can use the bot (or your Clash of Clans API quota) from another server.

### Optional: refresh the data every 30 minutes during CWL (`GH_DISPATCH_TOKEN`)

GitHub often runs scheduled workflows late (sometimes an hour or more) or skips them when it's busy. The Worker has a cron trigger (`wrangler.jsonc` → `triggers.crons`: every 30 minutes on days 1–12 of each month, when CWL runs) that asks GitHub to run **Update data & deploy dashboard** right away. Without a token the trigger does nothing.

1. GitHub → your avatar → **Settings** → **Developer settings** → **Personal access tokens** → **Fine-grained tokens** → **Generate new token**.
   - **Token name:** `cwl-tracker-dispatch`. **Expiration:** up to a year (put a reminder in your calendar to renew it).
   - **Resource owner:** the owner of the repo (`Jont828`). **Repository access:** **Only select repositories** → `cwl-tracker-discord`.
   - **Permissions** → **Repository permissions** → **Actions:** **Read and write**. Nothing else is needed.
2. **Generate token** and copy it (GitHub shows it only once).
3. Save it on the Worker: `npx wrangler secret put GH_DISPATCH_TOKEN` (paste the token).
4. Check after the next :00 or :30 (days 1–12 of the month): the **Actions** tab shows a run of **Update data & deploy dashboard** started by `workflow_dispatch`, and `npx wrangler tail` prints `[cwl] dispatched update-data.yml`.

The workflow's own schedule keeps running too; runs queue instead of overlapping. On a fork, set `GH_REPO` in `wrangler.jsonc` to `owner/repo`.

## (e) Point Discord at the Worker

Developer Portal → your app → **General Information** → **Interactions Endpoint URL**:

```
https://cwl-tracker-bot.<your-subdomain>.workers.dev/interactions
```

Then click **Save Changes**. Discord immediately sends a signed test request, plus a deliberately bad one. It saves the URL only if the Worker answers both correctly. If saving fails, see [Troubleshooting](#h-troubleshooting).

## (f) Register the `/cwl` command

```sh
npm run register
```

- With `DISCORD_GUILD_ID` set in `.dev.vars`, the command is registered in your server and works **instantly**.
- Without it, the command is registered **globally** (every server the bot is in). It can take a few minutes to appear.
- To see the exact command JSON without calling Discord: `npm run register -- --dry-run`.
- If it reports **Missing Access** (code 50001), the app isn't in your server yet. Do step (g), then run `npm run register` again.
- Run it again whenever `src/worker/commands.ts` changes — including after updating the bot to a version with a new subcommand. `/cwl bonus` is one: if it doesn't show up in Discord, run `npm run register` once (and `npm run worker:deploy` so the Worker can answer it).

## (g) Add the bot to your server

Open the **Install URL** that `npm run register` printed (`npm run register -- --dry-run` prints it too, without calling Discord). It looks like this, with your Application ID:

```
https://discord.com/oauth2/authorize?client_id=<APPLICATION_ID>&scope=applications.commands&integration_type=0
```

Pick your server and click **Authorize**. The link asks only for the `applications.commands` scope: it adds the `/cwl` command, with no bot member and no permissions to grant. Every reply goes through Discord's interaction webhooks, which need neither.

Installed with an older link (`scope=applications.commands%20bot&permissions=83968`)? It keeps working, but the bot member it added isn't needed. To drop it: **Server Settings** → **Integrations** → the app → **Remove App**, add it again with the link above, then run `npm run register` once more.

Then type `/cwl help` in any channel. Every subcommand has an optional `private` setting: `private: True` shows the reply only to you.

### What the commands do

| Command | Use it for |
| --- | --- |
| `/cwl leaderboard [scope] [sort]` | Strongest attackers. **Rtg** is the career rating: the model's 3★ chance against a same-TH base at a mirror spot, adjusted for how hard each target was (older hits count less; it moves slowly). Leaders within the rating's uncertainty of #1 are marked *#1–3 ≈ tied*, and current 3★ streaks of 10+ are listed as the form cue. 3★%, **±★/a** (stars above or below an average attacker on the same bases, per attack) and attack counts cover this season, the last 3 seasons, or all time; the order by Rtg is the same in every scope (`sort: Stars over expected` ranks the window's form). Players who left the clan are left out, except under **All time**, where they're marked *(left)*. |
| `/cwl player <player>` | One player: rating with its range, target tier (anchor / flex / support / unproven) with 3★ odds by kind of base, form per window, 3★ streak, defense, flags from the last 3 seasons and the latest 6 attacks. A player who left the clan is marked *(left)*. |
| `/cwl flags [scope] [player]` | Who to **talk to first** (missed attacks, ≤1★ hits, failed overreach, below expectation), who to watch, notes (e.g. a top hitter who usually goes late) and shoutouts, for this season or the last 3 seasons. A flag is a prompt for a conversation, not a verdict. Add `player:` for the evidence. |
| `/cwl war [round] [season]` | Score, clock and every one of our hits. On battle day it reads the live war when `COC_API_TOKEN` is set, including who is yet to attack. Without live data it says which rounds are in progress and against whom (*Round 6 vs Asya Hunları (live) · Round 7 vs Dutch Loyality (prep)*). |
| `/cwl plan [round]` | Who hits which base, in order, in waves: **Wave 1 — go early** (the strongest hitters on the hardest bases — the ones with the lowest 3★ odds for an average attacker — plus support hitters on lower-TH "freebies", so no top hitter is left with one), then **Wave 2** and **Wave 3**. A 🔒 base is reserved for its hitter — with how hard it is (*their hardest base (3★ odds for an average hitter: 61%)*) and how much better their 3★ odds are than anyone else's (*18 points better than anyone else*) — until the time shown (your local time + "in 3 hours"); after that the plan is re-solved without the hitters who waited and says who takes over (*🔓 Tyler takes #9 now (held for Lord Thanatos until 23:10 UTC)*). With live data it re-plans from the current score before every hit; a round in preparation gets a full plan from both lineups. Without a plan in the data it still says how to split the bases against that opponent (*Round 7 vs Dutch Loyality: 15 TH19 — no freebies; anchors take the hardest*, when the data has their TH mix) and who's an anchor or a support hitter, every percentage labelled. |
| `/cwl lineup [mode]` | Recommended lineup for the next round you can still set, who sits and why (each player's rating and the cautious rating the pick is ranked by). `mode` re-ranks the same candidates as strongest, rotation or balanced. Players who left the clan are marked *(left)* and never picked by a re-rank. |
| `/cwl standings` | Group table with promotion/demotion chances, the outlook, and who we still play (*Round 6 vs Asya Hunları (live)*). |
| `/cwl review [round] [season]` | Hindsight review: actual stars vs the stars expected from the targets chosen vs the best plan at war start (one base each), every hit worth talking about (late ones say where they came: *hit #13 of our 15*), and **What the best plan had instead**: hits under 3★ whose target choice cost the team at least 0.15★ (*the best plan had them on #6 (and Ciribaski on #2), about +0.3★ for the team*). |
| `/cwl strategy` | Clan-wide targeting insights and the anchor / flex / support / unproven tiers (support hitters weakest first: they take the lower-TH bases first). |
| `/cwl bonus` | Who should get the league bonus medals: how many there are (the league's base number + 1 per war win), medals each, the scoring rule (stars over an average attacker on the same bases + new stars, so taking a hard base never costs anyone; a missed attack disqualifies; one bonus each), the recommended players, the next 3 in line, and who is disqualified and why. Says "so far" until the season ends. Post it in the clan channel so everyone knows the rule. |

Every stats reply ends with how old the data is (`Updated 12m ago · Data: ClashKing + CoC API`; with live data `Live war data · snapshot updated 12m ago`, or `Live war data from 3m ago` when a refresh just failed and the last good live data is shown). A typo in `player:` or `season:` gets a private "No player matches …" that only you see.

## (h) Troubleshooting

To see the bot's logs live, run `npx wrangler tail`, then use the command in Discord again. You can also go to the Cloudflare dashboard → **Workers & Pages** → **cwl-tracker-bot** → **Logs**.

**Discord won't save the Interactions Endpoint URL, or the logs show `401 Invalid request signature`**
- `DISCORD_PUBLIC_KEY` doesn't match the app. Copy the **Public Key** from General Information (not the client secret, not the bot token), then run `npx wrangler secret put DISCORD_PUBLIC_KEY` again.
- Check that the URL ends in `/interactions` and that `https://cwl-tracker-bot.<your-subdomain>.workers.dev/` shows `ok`.
- The Worker rejects requests whose timestamp is more than 5 minutes off. This never happens with Discord, but a wrong clock on your computer causes it in local tests.
- A log line saying `DISCORD_PUBLIC_KEY is not a valid 64-character hex key` means extra characters were pasted. Set the secret again.

**"The application did not respond"**
- The Worker didn't answer within 3 seconds, or it crashed. Check `npx wrangler tail`.
- The Interactions Endpoint URL may point to an old or deleted Worker. Check step (e).
- Error 1102, "Worker exceeded resource limits": the free plan allows 10 ms of CPU per request. The handlers only format the snapshot (about 0.5–1 ms in Node including parsing a ~250 KB snapshot, ~2 ms for a live plan; `tests/worker/perf.test.ts` measures it), and the parsed snapshot is cached for 2 minutes. If this still happens, check the size of `data/snapshot.json`; the Workers Paid plan removes the limit.

**The command doesn't show up** (or a newer subcommand such as `/cwl bonus` is missing)
- Run `npm run register` again. Registering in one server is instant; global registration can take minutes.
- Reload Discord with Ctrl+R (Cmd+R on a Mac).
- Make sure you installed the bot with the link from step (g). It includes the `applications.commands` scope.

**"This bot only answers in its clan's Discord server"**
- `ALLOWED_GUILD_IDS` in `wrangler.jsonc` doesn't list this server's ID. Add it (comma-separated) and run `npm run worker:deploy`, or remove the setting to answer everywhere the app is installed.

**"Round 6 vs … (live) — live data isn't configured (see /cwl help)"**
- Stored wars come from ClashKing about an hour after a war ends, so without live data `/cwl war` and `/cwl plan` can only show finished rounds (plus the plan from the last data update, if the pipeline had live data). `/cwl help` shows **Live data: on/off**.
- To get the live battle day and live re-plans, set `COC_API_TOKEN` on the Worker: `npx wrangler secret put COC_API_TOKEN` (step b). "Live data couldn't be loaded right now" instead means the token is set but the API call failed — see **The current round is missing or behind** below.

**"Stats are unavailable right now"**
- The Worker couldn't load `<site>/data/snapshot.json`. Open that URL in a browser; if it 404s, the dashboard deploy failed (check the **Actions** tab), or `SITE_URL` in `wrangler.jsonc` is wrong.

**Stale data**
- The pipeline runs at :07 and :37 past each hour. GitHub can delay scheduled runs, more so when it's busy. Check the **Actions** tab for failed runs. Setting `GH_DISPATCH_TOKEN` on the Worker (step d) adds reliable runs every 30 minutes during CWL.
- The bot keeps the snapshot for 2 minutes, and GitHub Pages caches files for up to 10 minutes.
- To refresh now: **Actions** → **Update data & deploy dashboard** → **Run workflow**.
- GitHub turns off scheduled workflows in public repos after 60 days with no repository activity. Data commits count as activity, but outside CWL there may be none. Turn it back on from the **Actions** tab.

**The current round is missing or behind (ClashKing lag)**
- ClashKing records a CWL war only after it ends, sometimes hours later. Until then, the in-progress battle day and the war in preparation come only from the official API.
- Set `COC_API_TOKEN` (step b) in **both** places: the GitHub secret (dashboard and snapshot) and the Worker secret (live bot answers).
- If the token is set but live data is still missing, look for `accessDenied.invalidIp` in the Action log or `wrangler tail`. It means the key doesn't allow-list `45.79.218.79`. A key made for your home IP won't work.
- ClashKing sometimes marks a season ended before it has stored the last round. The collector keeps fetching an ended season again until every war in its schedule is stored, for up to 3 days after its last stored war ended; the log says `N not stored by ClashKing yet`. After that the missing wars count as never stored (a few old seasons, such as 2024-10, have such gaps; every run lists them in one log line). `npm run collect -- --full` retries them.

**A run warns "ClashKing unavailable" or "Site not rebuilt"**
- ClashKing didn't answer. The run keeps the stored history, still fetches the official API (with `COC_API_TOKEN`) and finishes green with warnings instead of failing.
- Without ClashKing the run has no member list or current-war pointer, so it doesn't rebuild the site unless it has live data or was started by a push to `main`: the deployed site keeps its last member list. The next run retries; nothing needs doing unless the warning persists for hours (check <https://api.clashk.ing>).

**The cron trigger doesn't start the workflow**
- Run `npx wrangler tail` around :00 or :30 on days 1–12 of the month. `workflow dispatch failed: HTTP 401` means the token is wrong or expired (make a new one, step d). `HTTP 403` or `404` means it lacks **Actions: Read and write** on this repository, or `GH_REPO` in `wrangler.jsonc` points elsewhere.
- No log line at all: the token isn't set (`npx wrangler secret list`), or it's after the 12th. Cloudflare dashboard → **Workers & Pages** → **cwl-tracker-bot** → **Settings** → **Trigger Events** shows the cron schedule and its past runs.

**The "Commit refreshed data" job warns or fails**
- Branch protection on `main` may block the bot's push. Let GitHub Actions bypass the rule, or remove it.
- Check repo → **Settings** → **Actions** → **General** → **Workflow permissions**.
- If `main` moved during the run, the job replays its data commit on top (this run's data wins conflicts in `data/`) and retries up to 3 times.
- The site deploy doesn't depend on this job, and the next run collects the same data again and retries the commit.

**`npm run register` fails**
- `401`: the bot token is wrong or was reset. Copy a new one (step c3) into `.dev.vars`.
- `403` or code `50001`: the app isn't in that server (do step g first), or `DISCORD_GUILD_ID` is wrong.

## Data refresh

One run of **Update data & deploy dashboard** (`.github/workflows/update-data.yml`) does this:

1. `npm run collect` gathers the data:
   - **ClashKing → `data/seasons/*.json`, `data/index.json`.** New and unfinished CWL seasons, ended wars only. A season counts as finished once it has ended and every war in its schedule is stored (see **The current round is missing or behind** for ClashKing's gaps). Only seasons whose content changed are rewritten, so a run with nothing new commits nothing.
   - **ClashKing → `data/meta.json`.** The clan's current member list and its current war (the "war pointer": opponent and war tag, usually the round in preparation). The file is not committed; every run writes a new one. The snapshot uses it to mark players who have left the clan (they drop out of the lineup and the bonus list) and to label the remaining opponents by round. If ClashKing fails here, the run continues without it; when ClashKing is down altogether, an existing `meta.json` is kept as it is.
   - **Official API → `data/live.json`.** Only with `COC_API_TOKEN` (step b): the war on battle day and the war in preparation. Not committed.
   - Every source is best-effort: if ClashKing or the official API is down, the run logs a warning and carries on with what it has (see **A run warns "ClashKing unavailable"**).
   - Options: `--no-live` (ClashKing only), `--no-meta` (skip `meta.json`), `--full` (re-fetch every season), `--import-dir <dir>` (offline: import ClashKing `group_<season>.json` files; no ClashKing, official API, `meta.json` or `live.json`).
2. `npm run snapshot` builds `data/snapshot.json` and the detail files from all of the above. It stops with an error if `data/seasons` is missing or empty, so an empty site is never deployed.
3. `npm run web:build`, then deploy to Pages. The bot sees the new snapshot within about 2 minutes. GitHub Pages can cache files for up to 10 more.

The workflow runs these in three jobs, so that code from npm packages never runs next to a token that can push to the repo:

| Job | Can | Does |
| --- | --- | --- |
| **Collect data & build site** | read the repo | `npm ci`, steps 1–2 and the build. Starts from the latest commit on the branch, not the one that triggered the run. |
| **Commit refreshed data** | push | Only git: commits the changed `data/seasons` and `data/index.json` handed over by the first job, `[skip ci]`. Runs only when the data changed. |
| **Deploy to GitHub Pages** | deploy Pages | Publishes the site built by the first job (`main` only). |

What starts a run:

| Trigger | When | Notes |
| --- | --- | --- |
| GitHub schedule | :07 and :37 past every hour | Often late, sometimes by an hour or more, or skipped when GitHub is busy. Turned off after 60 days without repository activity. |
| Worker cron → `workflow_dispatch` | Every 30 minutes on days 1–12 of the month (CWL) | Needs `GH_DISPATCH_TOKEN` on the Worker (step d). Runs queue; they never overlap. |
| Push to `main` | Changes under `src/`, `data/`, `scripts/`, `package*.json`, `cwl.config.json` | Data commits made by the workflow itself are marked `[skip ci]`. |
| By hand | Any time | **Actions** → **Update data & deploy dashboard** → **Run workflow**, or `gh workflow run update-data.yml`. |

A finished war shows up after ClashKing stores it, usually 30–75 minutes after it ends, and the next run picks it up. With `COC_API_TOKEN`, the war in progress is in every snapshot, and the bot also reads it live.

## Local development (optional)

- `npm run worker:dev` runs the bot at <http://localhost:8787> using `.dev.vars`. Discord can't reach `localhost`. To test real slash commands, expose it with a tunnel (for example `cloudflared tunnel --url http://localhost:8787`) and temporarily set the Interactions Endpoint URL to the tunnel URL plus `/interactions`.
- To test the cron trigger locally: `npx wrangler dev --test-scheduled`, then open `http://localhost:8787/__scheduled?cron=*/30+*+1-12+*+*`. With `GH_DISPATCH_TOKEN` in `.dev.vars` this really dispatches the workflow.
- `npm test` runs all tests. `npx vitest run tests/worker` runs only the bot's tests (they use the real snapshot in `src/web/public/data/` when it exists, else build one from `data/seasons`).
- `npx wrangler deploy --dry-run --outdir dist/worker` bundles the Worker without deploying it. CI runs this too.

## Keeping it up to date

| You changed | Run |
| --- | --- |
| Bot code (`src/worker`, or `src/core` used by the bot) | `npm run worker:deploy` |
| The command definition (`src/worker/commands.ts`, e.g. the `season` option of `/cwl war` and `/cwl review`, or a new subcommand like `/cwl bonus`) | `npm run register` (and deploy) |
| Dashboard, analytics, data scripts | Push to `main`; the pipeline redeploys the site |

Using this for another clan or a fork: update `clanTag`, `clanName` and `siteUrl` in `cwl.config.json`, and `SITE_URL` and `CLAN_TAG` in `wrangler.jsonc`.

## Credits

- CWL history comes from the **ClashKing API** (<https://api.clashk.ing>). Many thanks to the ClashKing team; please support them (Creator Code: ClashKing).
- Live war data comes from the official **Clash of Clans API** (<https://developer.clashofclans.com>), through the RoyaleAPI proxy.
- This material is unofficial and is not endorsed by Supercell. For more information see Supercell's Fan Content Policy: <https://www.supercell.com/fan-content-policy>.

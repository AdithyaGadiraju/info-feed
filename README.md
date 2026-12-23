# info-feed

A personal news digest across eight lanes: **ai** (AI News), **ai_dev** (AI Dev), **ai_gamedev** (AI Gamedev), **events** (Events), **markets**, **betting**, **gamedev**, **games**.

It ingests free sources (RSS, Reddit, Hacker News, Hugging Face, GitHub, Steam, crypto prices, and optionally
Twitter), uses Claude or Codex to cluster the raw items into stories with a
short summary and a 1–5 score, fact-checks the best ones, and serves a live
scrolling feed behind basic auth. (It used to post a digest to Discord too; that was
removed on 2026-11-20. The web feed is the only place to read it.)

The three AI lanes split by audience. **ai** (labelled "AI News") is the industry: labs,
models, research, policy. **ai_dev** (labelled "AI Dev") is for building with agentic
tools: Claude Code, Codex and Cursor changelogs, and the blogs where techniques like
context, harness, loop and goal engineering get coined. **ai_gamedev** (labelled "AI
Gamedev") is AI tooling for making games: new 3D, texture, sprite, animation and audio
models, Blender add-ons and MCP servers, and AI assistants for game engines. It is
deliberately wide, ingesting model hubs, GitHub, vendor sites, papers and communities,
and the prompt keeps niche releases. Text-to-3D and image-to-3D generators need
evidence of an advantage over Tripo or Meshy or a useful capability both lack.
Bare Hugging Face listings for these generators skip the model call.

**events** (labelled "Events") is not news. It holds things to take part in: game jams,
hackathons and contests; talks, conferences and expos; grants and early-access
programmes, for game development and for AI in games, 3D and graphics. Each story
carries a facts line (when, where, deadline, cost, prize) and comes back once, three
days before its deadline. See "Events" in `docs/scoring.md`. Lane ids never
change once data exists; display names live in `LANE_LABELS` in `lib/db/types.ts`.

Design decisions live in `docs/adr/`. Read those before changing anything structural;
each one records what was rejected and why.

## How it is used

Three entrypoints, one package, one database.

| Command | What it does |
| --- | --- |
| `npm run digest` | The main one. Runs the whole pipeline once, lane by lane, and exits. |
| `npm run worker` | Optional. Same jobs on a schedule, for when a machine is left running. |
| `npm run dev` | The live feed at `http://localhost:$PORT`. |

`npm run digest` assumes no machine is always on. For each lane it ingests that lane's
sources, enriches the pending items into stories, then fact-checks that lane's best
new stories (score 4+) and marks them digested, so the next run does not check them
again. A lane shows up in the web feed as soon as it is enriched, so you can start
reading while later lanes are still running.

The lanes overlap. Ingestion runs one lane at a time, because Reddit limits requests
per address, but each lane's model work starts as soon as its ingestion ends and runs
alongside the other lanes. A run takes about as long as its slowest lane, not the sum.

```bash
npm run digest                      # since the last digest, capped at 72h
npm run digest -- --lane ai         # one lane only
npm run digest -- --since 24        # last 24 hours
```

A lane can be paused without removing it: add it to `PAUSED_LANES` in
`lib/db/types.ts`. A paused lane keeps its sources and stored stories, but the
digest, worker and web chips skip it until it is taken out of the list again.
`--lane <name>` still runs a paused lane by hand. `betting` is paused at the moment.

It works identically on macOS and Windows: no native modules, no shell-specific scripts.

### The web feed

`/` is the live feed, newest change first, filtered by lane, minimum score, a window
of calendar days on the story's last change, and a search over the title and both
summaries (every word must appear; results stay in date order). Every filter is a URL
param, so a view is a link: `/?lanes=ai&minScore=4&from=2026-10-01&q=godot`. Stories
never expire; only the fetched article bodies are pruned after 30 days.

Each story has a **Mark done** button. A done story leaves the feed and sits under
Show → Done, where **Undo** brings it back. Done is stored on the story
(`stories.done_at`), so it follows you between phone and desktop. When enrichment
rewrites a done story's summary or score it comes back as unread, because what you
read is not what the story says any more; a story that merely gains more sources stays
done. The digest's fact-check ignores done entirely.

## Setup

Requires **Node 24+** and a signed-in Claude or Codex CLI on the machine running the digest, or an Anthropic API key. See [LLM transport](#llm-transport).

```bash
git clone <repo> info-feed && cd info-feed
npm install
cp .env.example .env        # then fill it in, see below
npm run db:migrate          # applies lib/db/schema.sql, safe to run repeatedly
npm run digest -- --since 24
```

`npm run digest` runs the migration itself at startup, so `db:migrate` is only needed
when you want to apply the schema without running a digest.

Each story carries a glossary of the jargon in its summaries, shown as a "Terms"
section on the card: click a term for its simple definition, then click that for the
full one. Enrichment writes it for new stories; stories from before it existed get
theirs from `npm run glossary:backfill -- --max 50` (re-runnable, newest first,
`--min-score` defaults to the feed's 3). Add `--upgrade` to fill in full definitions
for terms that only have a simple one.

Below Terms, a "Products & tech" section explains the niche products and
technologies a story names (ComfyUI, TRELLIS.2, a new model or token), with the same
Simple and Detailed lines plus a facts line: what kind of thing it is, who makes it,
whether it is open source or paid, and a link to its official page. Household names
(OpenAI, Unity, Bitcoin) are skipped. Because most of these names are too new for
the model's training data, it is written by a separate web-search pass
(`lib/explain`), six stories per call, after `npm run digest` posts and after each
worker enrichment, for score 3+ stories first seen in the last three days. Older
stories get theirs from `npm run products:backfill -- --max 50` (re-runnable, newest
first, `--days <n>` to stay recent, `--min-score` defaults to 3). It costs about
$0.02 a story at API prices. The section is written once: a later summary rewrite
does not redo it.

### The database

One Supabase project on the Free plan, used as plain Postgres. No Supabase SDK, no RLS,
no auth: the connection string is the credential.

`DATABASE_URL` must be the **Supavisor pooler string in transaction mode** (dashboard →
Connect → Transaction pooler, port 6543), not the direct connection on 5432. The client
sets `prepare: false` because transaction-mode pooling hands each statement a different
backend and named prepared statements do not survive that.

A Free-plan project **pauses after 7 days without database activity**. When that happens
the next run prints `Supabase project paused, resume it at <dashboard url>` and exits
non-zero. Resume it from the dashboard; no data is lost.

## Environment variables

Copy `.env.example` and fill it in. Required:

| Variable | Notes |
| --- | --- |
| `DATABASE_URL` | Supavisor **pooler** string, transaction mode. |
| `FEED_USER`, `FEED_PASS` | Basic auth for the web feed. Only safe over HTTPS. |
| `TZ` | Digest schedule and rendered timestamps. Default `Australia/Sydney`. |

Optional:

| Variable | Notes |
| --- | --- |
| `PORT` | Port for `next start`. |
| `RETTIWT_API_KEY` | Twitter. Leave empty to skip it entirely, which is the v1 default. |
| `GITHUB_TOKEN` | GitHub repository search. A token with no scopes raises the limit from 10 to 30 searches a minute; without one the source searches unauthenticated, 6.5 s apart. |
| `ANTHROPIC_API_KEY` | Only used when `LLM_TRANSPORT=api`. |

## Fact-check

Every story in a digest is checked against the web (`lib/verify/`). One model call per story searches for the claim and for any response
to it, then returns a verdict, a one-line note and the pages it relied on. All of a
lane's stories are checked at once.

| Verdict | Meaning |
| --- | --- |
| Confirmed | A primary source or an on-the-record statement backs the central claim, or two outlets report it from their own sourcing. |
| Unconfirmed | A single report, unnamed sources, a leak or a rumour. Nothing contradicts it, and nobody with direct knowledge has confirmed it. Also the verdict when the search finds nothing either way. |
| Disputed | Someone with direct knowledge has denied or contradicted the central claim on the record. |
| False | Retracted by its originator, or shown not to have happened. |
| Unchecked | The check failed or timed out. The story is shown anyway. |

The verdict appears as a badge on the story in the web feed. Disputed and False always carry the page that
says so. Only digest stories (score 4+) are checked, so most of the web feed has no
verdict.

A verdict stands until the story changes. When a later run attaches a new item to the
story, for example the denial of an earlier report, the story re-enters the digest and
is checked again. Until then the web feed shows the old verdict as outdated.

A verdict is the model's reading of what it found, not proof. Follow the source link
when it matters. To turn the check off, set `VERIFY_STORIES=off`.

## The dials

**`LLM_MODEL`** (Claude only) — which model does the clustering, summarising and scoring.

| Value | When |
| --- | --- |
| `claude-sonnet-5` | Default. The judgement calls (what is a duplicate, what is actually big) are the product. |
| `claude-haiku-4-5` | Roughly half the cost, weaker judgement. |
| `claude-opus-5` | Better, about 2.5× Sonnet's cost for a job Sonnet handles. |

These are exact model ids. **Never append a date suffix.**

**`ENRICH_INTERVAL_MIN`** — how often the worker enriches, in minutes. Default 60. The
worker also enriches immediately when 15+ items are pending. Set it to `999` during
development so the worker never spends tokens on its own, and trigger runs by hand:

```bash
npm run enrich:once -- --lane ai --max 20
```

**`LLM_CONCURRENCY`** — how many model calls run at once, enrichment and fact-checks
together. Default 8. Lower it if the Claude subscription starts rate-limiting during a
digest. Raise it to finish a large digest sooner.

Two more dials that are not env vars but matter as much: the **engagement thresholds**
in `config/sources.ts` decide how many items reach the model at all, and the **prompt
rubric** in `lib/enrich/prompt.ts` decides what scores a 4 or 5. If the feed is noisy,
raise the score threshold and tighten the rubric rather than changing the UI.

## What it actually costs

Measured on the first real run, 2026-09-14: one `npm run digest -- --since 24`
covering a full day of content. 369 items ingested, 234 removed by the engagement
pre-filter, 139 sent to the model across 5 lanes in 7 calls. The `ai_dev` lane was added
afterwards, so expect roughly one more call per digest on top of these figures.

| | tokens | priced as Sonnet 5 on the API |
| --- | --- | --- |
| input (uncached) | 22 | $0.00 |
| cache writes | 55,495 | $0.14 |
| cache reads | 166,078 | $0.03 |
| output | 40,317 | $0.40 |
| **total** | | **$0.60** |

Two things fall out of that.

**Output tokens are 70% of the bill.** They are the detail summaries. The lever is
the score threshold for generating them, not the number of sources you ingest.

**Every Claude CLI call carries about 14k tokens of Claude Code's own overhead** before
your prompt starts, even with `--restricted`. That makes the number of calls matter
as much as the amount of content, and it is why enrichment never runs for an empty
lane.

So the cadence dominates the monthly number:

| How you run it | Calls/day | Estimated monthly |
| --- | --- | --- |
| `npm run digest` once a day | ~7 | **~$18** |
| `npm run digest` morning and evening | ~12 | ~$23 |
| Worker with `ENRICH_INTERVAL_MIN=60` | ~60-80 | ~$85 |

The hourly worker is roughly four times the cost of running the digest on command
for the same content, because it splits the same items across many more calls and
pays the per-call overhead every time. If you run the worker, raise
`ENRICH_INTERVAL_MIN` to 180 or more. On the default CLI transport none of this is
billed, it draws on the Claude subscription's rate-limit window instead.

**Fact-checking and product explanations** are additional to the figures above.
A digest checks up to 8 stories per lane (12 for `ai_gamedev`). Routine releases
and guides with substantial primary text can be checked in batches of six with
search disabled. A Source-backed verdict needs a matching passage. Unclear cases
go to live search, grouped by lane and topic in batches of three. Routine claims
can stop after one search. Consequential claims, events, markets and changed
evidence require a second search for corroboration or corrections.

Web-checked means the model checked the claim online. Independently verified
also requires separate sourcing and citations on distinct hosts. Earlier verdicts
keep their original labels. Reminders and exact duplicates preserve a current
check. Failed checks stay eligible for the next digest. Product explanations
reuse current notes and citations. `VERIFY_STORIES=off` disables new checks.

## LLM transport

To use Codex, run `codex login` once and set `LLM_TRANSPORT=codex` in `.env`.
Then run `npm run digest` as usual. The same setting covers the worker, single
enrichment runs and both backfills. Restart any running worker after changing it.
Switch back with `LLM_TRANSPORT=cli`. Your Claude model setting stays intact.

Codex uses `gpt-6.2-sol` with low reasoning effort and subagents disabled.
Set `CODEX_MODEL` to override the model. Each call runs
in a temporary directory with user config ignored, shell and apps disabled,
and live web search enabled only for fact-checks and product explanations.
Use a recent native Codex CLI (tested with 0.179.0). Codex reports token usage
without dollar costs. The digest logs progress per full batch and totals tokens
from successful calls, both overall and by stage (enrich, verify, explain).
If Codex reports a usage limit, the digest stops launching
new calls. Unfinished checks remain eligible for the next digest.
For a per-run cap, set `CODEX_DIGEST_MAX_CALLS=25` in `.env`. Blank keeps full
coverage. The cap counts CLI calls including retries across all lanes, verification
and product explanations. Calls vary in token use and may include several searches.
The cap applies only to the digest. Concurrency controls simultaneous calls. The Claude CLI budget `LLM_MAX_CALL_USD` does not apply.


`LLM_TRANSPORT=cli` (default) spawns the local `claude` CLI in headless mode, using
Gadi's Claude subscription. No API key, no bill. It ties the digest to a machine where
`claude` is logged in, and shares the subscription's rate-limit window with interactive
Claude Code sessions.

`LLM_TRANSPORT=api` uses `@anthropic-ai/sdk` with `ANTHROPIC_API_KEY`. **This is required
before deploying to a server**, because the CLI transport only works where someone has
logged in interactively. Tracked as T1 in `TODO.md`.

## Tests

```bash
npm test
```

Vitest. Source tests hit the **live** endpoints on purpose (ADR 0002): mocking a feed
proves nothing about whether the feed still exists. Tests that need a credential skip
themselves when it is absent, so Twitter's live test always skips until a key is set.

## Layout

```
config/sources.ts      lanes, feeds, subreddits, HN queries, watchlist, thresholds
lib/db/                schema.sql, client, migrate, typed queries  <- the only raw SQL
lib/sources/           one file per source, plus index.ts (runner + pre-filter)
lib/fetchBody.ts       readable-text extraction for link items
lib/enrich/            prompt, schema, transport, run  <- clustering, summaries, scores
lib/verify/            policy, prompt, schema, run  <- batched source and web checks
lib/digest/            picks and fact-checks each lane's best new stories
scripts/digest.ts      the on-command pipeline
worker/index.ts        the optional scheduler
app/, components/      the Next.js feed
docs/adr/              why everything is the way it is
```

Everything reads and writes through `lib/db/queries.ts`. Nothing else writes SQL.

## Deploying to the VPS

**Nothing has been deployed.** These are the steps for a separate, explicitly approved
session. Read the blocker first.

### Blocker: the LLM transport

The default `LLM_TRANSPORT=cli` **cannot work on the server**. It shells out to the
`claude` CLI and relies on an interactive subscription login, which a headless box does
not have. Before deploying, resolve `TODO.md` T1:

```bash
LLM_TRANSPORT=api
ANTHROPIC_API_KEY=sk-ant-...
```

Budget roughly US$10–25/month on Sonnet 5 at the default cadence. Until that switch is
made, deploying gets you ingestion and a feed with no enrichment, which is not the product.

### The box is shared

The VPS already runs unrelated production services. The app must stay inside its own
directory, run under its own process-manager entry, bind to one port, and never touch
another service's files, ports or config.

1. **Own directory and own user.**
   ```bash
   sudo mkdir -p /opt/info-feed && sudo chown $USER /opt/info-feed
   git clone <repo> /opt/info-feed && cd /opt/info-feed
   npm ci
   ```
2. **Environment.** Copy `.env.example` to `.env` and fill it in. Set `LLM_TRANSPORT=api`,
   a real `FEED_PASS`, and a `PORT` that nothing
   else on the box is using. Check first:
   ```bash
   ss -tlnp | grep -w <port>     # must print nothing
   ```
3. **Schema.** `npm run db:migrate`
4. **Build.** `npm run build`
5. **Two process-manager entries**, named so they cannot be confused with the existing
   services. Whatever the box already uses (systemd or pm2), match it rather than
   introducing a second supervisor:
   - `info-feed-web` → `npm run start`, bound to `PORT`, restart on failure.
   - `info-feed-worker` → `npm run worker`. Optional. Skip it if you would rather trigger
     `npm run digest` from cron or by hand.
6. **Reverse proxy.** Add one server block to the box's existing proxy pointing a
   hostname at `127.0.0.1:$PORT`. Do not change the proxy's other blocks.
7. **TLS is mandatory.** The feed's only lock is HTTP basic auth, which sends the
   password in base64 on every request. Over plain HTTP it is not a lock at all. Either
   terminate TLS at the proxy with a real certificate, or bind the app to `127.0.0.1`
   and reach it through an SSH tunnel. Never expose it on port 80.
8. **Verify.** `curl -I https://<host>/` returns 401, and with `-u "$FEED_USER:$FEED_PASS"`
   returns 200. Then run one `npm run digest -- --since 6` and confirm new stories appear in the feed.

### Operating it

`runs` is the whole observability story. To see what happened:

```sql
select job, started_at, ok, counts, error from runs order by started_at desc limit 20;
```

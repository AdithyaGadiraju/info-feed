/** The eight lanes. Order here is the digest posting order (ADR 0004). */
export const LANES = ['ai', 'ai_dev', 'ai_gamedev', 'events', 'markets', 'betting', 'gamedev', 'games'] as const;
export type Lane = (typeof LANES)[number];

/**
 * Lanes switched off for now. A paused lane keeps its id, label, sources and
 * stored stories, but nothing ingests, enriches or posts for it and the web feed
 * hides its chip. Flip a lane in or out of this list to toggle it; nothing else
 * needs to change. `--lane <name>` on the one-off scripts still runs a paused
 * lane by hand.
 */
export const PAUSED_LANES: readonly Lane[] = ['betting'];

/** The lanes currently running: LANES minus PAUSED_LANES, in digest order. */
export const ACTIVE_LANES: readonly Lane[] = LANES.filter((l) => !PAUSED_LANES.includes(l));

export function isPausedLane(lane: Lane): boolean {
  return PAUSED_LANES.includes(lane);
}

/**
 * Human labels for the web chips and story badges. The lane
 * id is also a Postgres value, a URL token, a CSS token and an env-var suffix, so
 * it never changes once data exists; this map is the only place a lane is renamed.
 */
export const LANE_LABELS: Record<Lane, string> = {
  ai: 'AI News',
  ai_dev: 'AI Dev',
  ai_gamedev: 'AI Gamedev',
  events: 'Events',
  markets: 'Markets',
  betting: 'Betting',
  gamedev: 'Gamedev',
  games: 'Games',
};

/**
 * Lanes that are enriched as one pool. A source's lane is only a hint for these:
 * the model sees open stories from every lane in the group and files each new
 * story under whichever lane its content belongs to. The AI lanes share sources
 * (Hacker News, Reddit, lab blogs) and differ by what a story is about, not where
 * it came from, so a security incident from a coding-tool feed still lands in ai
 * and a Blender MCP server from a coding feed lands in ai_gamedev.
 */
const LANE_GROUPS: ReadonlyArray<readonly Lane[]> = [['ai', 'ai_dev', 'ai_gamedev']];

/**
 * Lanes that other lanes' batches may file into. An event to take part in (a game
 * jam, a hackathon, a conference) is announced on the same feeds as tools and
 * engine news, so a batch from any lane listed here sees the open events stories
 * and may create one. Before this the Epic AI MegaJam was scored as a weak
 * ai_gamedev story, because that lane ranks tools.
 */
const SHARED_LANES: Partial<Record<Lane, readonly Lane[]>> = {
  events: ['ai', 'ai_dev', 'ai_gamedev', 'gamedev'],
};

/**
 * The lanes enriched together with `lane`, `lane` first: its group, then any
 * shared lane it feeds. A lane with neither returns itself.
 */
export function laneGroup(lane: Lane): Lane[] {
  const group = LANE_GROUPS.find((g) => g.includes(lane)) ?? [lane];
  const shared = LANES.filter((l) => SHARED_LANES[l]?.includes(lane));
  return [lane, ...group.filter((l) => l !== lane), ...shared];
}

export function isLane(v: string): v is Lane {
  return (LANES as readonly string[]).includes(v);
}

export type Score = 1 | 2 | 3 | 4 | 5;

/** `items.story_id` sentinel for items that must never reach the model. */
export const EXCLUDED_STORY_ID = -1;

export interface Engagement {
  likes?: number;
  points?: number;
  upvotes?: number;
  comments?: number;
}

export interface Item {
  id: number;
  source: string;
  externalId: string;
  laneHint: Lane;
  url: string;
  title: string;
  body: string | null;
  author: string | null;
  engagement: Engagement;
  publishedAt: Date;
  fetchedAt: Date;
  /** null = pending, -1 = excluded, >0 = assigned to that story. */
  storyId: number | null;
}

/** An item on its way into the database, before it has an id. */
export interface NewItem {
  source: string;
  externalId: string;
  laneHint: Lane;
  url: string;
  title: string;
  body?: string | null;
  author?: string | null;
  engagement?: Engagement;
  publishedAt: Date;
  /** Set to EXCLUDED_STORY_ID by the pre-filter so enrichment skips the item. */
  storyId?: number | null;
}

/**
 * How far a story's central claim can be trusted, as judged by the fact-check pass
 * (lib/verify). The rules for each verdict live in `lib/verify/prompt.ts`.
 */
export const VERDICTS = ['confirmed', 'unconfirmed', 'disputed', 'false'] as const;
export type Verdict = (typeof VERDICTS)[number];

export const VERDICT_LABELS: Record<Verdict, string> = {
  confirmed: 'Confirmed',
  unconfirmed: 'Unconfirmed',
  disputed: 'Disputed',
  false: 'False',
};

export function isVerdict(v: unknown): v is Verdict {
  return typeof v === 'string' && (VERDICTS as readonly string[]).includes(v);
}

export interface VerificationSource {
  title: string;
  url: string;
}

export interface Verification {
  method?: 'source' | 'web' | 'independent';
  /** Derived from evidence changes, excluding reminders and duplicate links. */
  stale?: boolean;
  verdict: Verdict;
  /** One or two sentences: who confirmed or denied the claim, and what they said. */
  note: string;
  /** The pages the verdict rests on, most important first. */
  sources: VerificationSource[];
  checkedAt: Date;
}

/** One jargon term from a story's summaries: a simple definition and, usually, a full one. */
export interface GlossaryTerm {
  term: string;
  definition: string;
  /** Blank-line separated paragraphs, shown on a click into the definition. */
  full?: string;
}

/** How a product is available, shown in its facts line. */
export const PRODUCT_ACCESS = ['open-source', 'open-weights', 'free', 'freemium', 'paid'] as const;
export type ProductAccess = (typeof PRODUCT_ACCESS)[number];

export const PRODUCT_ACCESS_LABELS: Record<ProductAccess, string> = {
  'open-source': 'Open source',
  'open-weights': 'Open weights',
  free: 'Free',
  freemium: 'Free tier + paid',
  paid: 'Paid',
};

/**
 * One niche product or technology a story names (lib/explain): what it is, in a
 * simple and a full definition like a glossary term, plus a facts line.
 */
export interface ProductEntry {
  /** As the summaries spell it. */
  name: string;
  /** A short noun phrase: "Open-source node-based app for AI image workflows". */
  kind: string;
  /** Who makes or publishes it, when known. */
  maker: string | null;
  access: ProductAccess | null;
  /** Its official page or repository, only ever a URL the model saw. */
  url: string | null;
  definition: string;
  /** Blank-line separated paragraphs, shown on a click into the definition. */
  full?: string;
}

/** What kind of opportunity an events-lane story is. */
export const EVENT_KINDS = ['jam', 'hackathon', 'contest', 'conference', 'talk', 'expo', 'grant', 'program'] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export const EVENT_KIND_LABELS: Record<EventKind, string> = {
  jam: 'Game jam',
  hackathon: 'Hackathon',
  contest: 'Contest',
  conference: 'Conference',
  talk: 'Talk',
  expo: 'Expo',
  grant: 'Grant',
  program: 'Programme',
};

/**
 * The facts line of an events-lane story. Dates are calendar days, `YYYY-MM-DD`,
 * as the organiser states them; null when the sources do not say.
 */
export interface EventFacts {
  kind: EventKind;
  /** First day of the event. */
  starts: string | null;
  /** Last day of the event; null for a one-day event. */
  ends: string | null;
  /** The last day the reader can act: sign-up closes or submissions are due. */
  deadline: string | null;
  /** What the deadline is for: "Submit by", "Register by", "Apply by". */
  deadlineLabel: string | null;
  /** "Online", "Sydney", "Online + San Francisco". */
  where: string | null;
  /** "Free", "US$299", "Free online, US$1,200 in person". */
  cost: string | null;
  /** "US$50k pool"; null when there is no prize. */
  prize: string | null;
}

/** The day the reminder and the "closes in" tag count down to. */
export function eventActionDay(e: EventFacts): string | null {
  return e.deadline ?? e.starts;
}

export interface Story {
  id: number;
  lane: Lane;
  title: string;
  summaryShort: string;
  summaryDetail: string | null;
  score: Score;
  /** Jargon from the summaries, in the order it first appears. Empty when there is none. */
  glossary: GlossaryTerm[];
  /** Niche products and technologies the story names. Empty when none, or not written yet. */
  products: ProductEntry[];
  /** Dates, place, cost and prize. Only events-lane stories have one. */
  event: EventFacts | null;
  firstSeenAt: Date;
  updatedAt: Date;
  digestedAt: Date | null;
  /**
   * Null until the story has been fact-checked. Only stories selected for a digest
   * are checked, so most stories below the digest threshold stay null for good.
   */
  verification: Verification | null;
  /**
   * When the reader marked the story done in the web feed; null while it is still
   * to read. Cleared again by a material update (see applyAssignments).
   */
  doneAt: Date | null;
}

/** One item behind a story, as the fact-check prompt sees it. */
export type StorySource = Pick<Item, 'source' | 'url' | 'title' | 'publishedAt'> & { body?: string | null };

/**
 * A story plus the link to the article behind it: the URL of the best item
 * attached to the story (ranking in `lib/db/queries.ts`). Null only while a
 * story has no items at all, so every consumer treats the link as optional.
 */
export interface StoryWithLink extends Story {
  primaryUrl: string | null;
}

/** A story plus the count of items behind it, for feed cards. */
export interface StoryWithCount extends StoryWithLink {
  itemCount: number;
  /** One of its day's `PICKS_PER_DAY` best score-3 stories (by `near_four`). */
  pick: boolean;
}

/**
 * Score-3 stories promoted into the default feed each day, ranked by the model's
 * `nearFour`. The day is the calendar day of `first_seen_at` in `TZ`.
 */
export const PICKS_PER_DAY = 6;

/**
 * Most stories a lane may show per day in the all-lanes scroll, best first. For
 * lanes the reader wants only the top of (set 2026-11-20: a daily top 3 of
 * general AI news, games and events cut down). Filtering to one lane shows all.
 */
export const LANE_DAILY_CAP: Partial<Record<Lane, number>> = { ai: 3, games: 3, events: 2 };

/** A story plus its sources, for the expanded card and the permalink page. */
export interface StoryWithItems extends StoryWithLink {
  /** Every item behind the story; `items` holds only the newest 50. */
  itemCount: number;
  items: Array<Pick<Item, 'id' | 'source' | 'url' | 'title' | 'author' | 'engagement' | 'publishedAt'>>;
}

export interface DigestRow {
  id: number;
  sentAt: Date;
  lane: Lane;
  storyIds: number[];
  /** HTTP status of the old Discord post; 0 for digests after Discord was removed. */
  discordStatus: number;
}

export interface PriceSnapshot {
  id: number;
  symbol: string;
  price: number;
  ts: Date;
}

export interface RunRow {
  id: number;
  job: string;
  startedAt: Date;
  finishedAt: Date | null;
  ok: boolean | null;
  counts: Record<string, unknown>;
  error: string | null;
}

/**
 * Cursor for the feed's infinite scroll: keyset on (day, tier, updated_at, id).
 * `day` is the `YYYY-MM-DD` of updated_at in `TZ`; `tier` ranks a story inside
 * its day (score 5 = 10, 4 = 8, pick = 7, other 3 = 6, 2 = 4, 1 = 2).
 */
export interface FeedCursor {
  day: string;
  tier: number;
  updatedAt: string;
  id: number;
}

export interface FeedPage {
  stories: StoryWithCount[];
  nextCursor: FeedCursor | null;
}

// ---- Enrichment write contract (ADR 0003) ----
// The shape lib/enrich produces and lib/db/queries.applyAssignments consumes.
// Lives here so the db layer never imports from lib/enrich.

export interface NewStoryInput {
  lane: Lane;
  title: string;
  summaryShort: string;
  summaryDetail: string | null;
  score: Score;
  /** 1-10, how close a score-3 story is to a 4. Only kept when score is 3. */
  nearFour?: number | null;
  glossary: GlossaryTerm[];
  /** Stored only when the story lands in the events lane. */
  event?: EventFacts | null;
}

export type Assignment =
  | {
      itemIds: number[];
      storyId: number;
      updatedShort?: string;
      updatedDetail?: string | null;
      updatedScore?: Score;
      /** Replaces the whole glossary; sent alongside a summary rewrite. */
      updatedGlossary?: GlossaryTerm[];
      /** Replaces the facts of an events story, e.g. when a deadline moves. */
      updatedEvent?: EventFacts;
    }
  | { itemIds: number[]; newStory: NewStoryInput };

export function isNewStoryAssignment(
  a: Assignment,
): a is { itemIds: number[]; newStory: NewStoryInput } {
  return 'newStory' in a;
}

export interface EnrichResult {
  assignments: Assignment[];
  /** Item ids judged noise. Written with story_id = EXCLUDED_STORY_ID. */
  dropped: number[];
}

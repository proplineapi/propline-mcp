/**
 * PropLine MCP server — tool table + server factory.
 *
 * Shared by the two entry points:
 *   index.ts  — stdio, what `npx -y propline-mcp` runs (one process per user)
 *   http.ts   — hosted Streamable HTTP at https://mcp.prop-line.com/mcp
 *               (one process, many users, per-request API key)
 *
 * Auth:      PROPLINE_API_KEY env var (free key at https://prop-line.com).
 *            If unset, falls back to a shared public DEMO key so an agent
 *            can answer its first question with zero config — see DEMO_KEY.
 * Optional:  PROPLINE_BASE_URL env var (override for self-hosted setups)
 */

import { AsyncLocalStorage } from "node:async_hooks";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { PropLineClient, PropLineHTTPError } from "./client.js";

export { PropLineClient };

export const VERSION = "0.83.0";

/** The whole field with every hole is ~600 KB: too much for a chat. Without a
 *  name the hole lists go; with one, only matching golfers stay, holes too. */
export function trimGolfLeaderboard(board: unknown, player?: string): unknown {
  const b = board as { players?: { player_name?: string; rounds?: object[] }[] };
  if (!Array.isArray(b?.players)) return board;
  const { groups: _groups, courses: _courses, ...rest } = b as Record<string, unknown>;
  const fold = (v: string) => v.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const want = player?.trim() ? fold(player.trim()) : null;
  const players = want
    ? b.players.filter((p) => fold(p.player_name ?? "").includes(want))
    : b.players.map((p) => ({
        ...p,
        rounds: (p.rounds ?? []).map((r) => ({ ...r, holes: undefined })),
      }));
  return { ...rest, players };
}

// Shared public demo key. Baked in on purpose so `npx -y propline-mcp` works
// with ZERO configuration — an AI agent can discover the server and answer
// its first question without a human-issued key in the loop. It's a free-tier,
// read-only, rate-limited key: paid features (resolution, +EV, history,
// exports) still return the redacted teaser + upgrade_url, so the funnel is
// intact, and a generous-but-bounded daily cap nudges real production usage
// toward a personal key. Get your own (higher limits, full features) at
// https://prop-line.com. Rotated by changing this value AND the seed in the
// API repo (scraper/seed.py) together.
export const DEMO_KEY = "be2b8487fcfacb1fbc292a8aa925a84c";

const apiKey = process.env.PROPLINE_API_KEY;
const baseUrl = process.env.PROPLINE_BASE_URL;
export const usingDemoKey = !apiKey;

// The API key is intentionally NOT required at startup. MCP clients and
// directory crawlers (Glama, the MCP Registry) must be able to introspect
// the tool list before a key is configured — exiting here would make the
// server undiscoverable and break the install-then-configure UX. tools/list
// never touches the client. When no PROPLINE_API_KEY is set we fall back to
// the shared DEMO_KEY so the first tool call still succeeds (free-tier data).
//
// TWO ways a client reaches a tool handler:
//   stdio (npx propline-mcp): one process = one user = one key, read from
//     the environment once — the `_client` singleton below.
//   hosted HTTP (mcp.prop-line.com): one process serves MANY users, each
//     request carrying its own key. http.ts wraps each request in
//     `withClient()`, and `client()` reads that per-request client off
//     AsyncLocalStorage FIRST. Handlers stay unaware of which mode they are
//     in — never cache a `client()` result in module scope, or one user's
//     key leaks into another user's call on the hosted server.
//
// The store carries the DEMO flag alongside the client because the two
// answer different questions and only the caller knows both: `client()`
// asks "which key do I call the API with", `demoKeyNote()` asks "is this
// caller anonymous". On the hosted server they cannot be derived from each
// other — a request may legitimately pass DEMO_KEY as its own key.
//
// `clientIp` is the END user's IP on the hosted server (Fly-Client-IP). Only
// propline_create_free_api_key reads it, to forward to the signup throttle.
//
// `gate` is the hosted server's daily limit for callers on the shared demo
// key (visitors.ts): it gets the call's `_meta` and returns a message when
// the call must not run. Absent for callers with their own key and on stdio.
type Gate = (meta: Record<string, unknown> | undefined) => string | null;
type RequestContext = { client: PropLineClient; demo: boolean; clientIp?: string; gate?: Gate };

const requestClient = new AsyncLocalStorage<RequestContext>();

export function withClient<T>(
  c: PropLineClient,
  demo: boolean,
  fn: () => Promise<T>,
  meta: { clientIp?: string; gate?: Gate } = {},
): Promise<T> {
  return requestClient.run({ client: c, demo, clientIp: meta.clientIp, gate: meta.gate }, fn);
}

// Shared secret the hosted server sends with a forwarded end-user IP on
// signup. Set ONLY on the Fly app (same value as MCP_FORWARD_SECRET on the
// API); unset on stdio, where the request already comes from the user's IP.
const forwardSecret = process.env.PROPLINE_MCP_FORWARD_SECRET;

/** True when this call runs on the shared demo key (hosted or stdio). */
function callerIsDemo(): boolean {
  const scoped = requestClient.getStore();
  return scoped ? scoped.demo : usingDemoKey;
}

let _client: PropLineClient | null = null;
function client(): PropLineClient {
  const scoped = requestClient.getStore();
  if (scoped) return scoped.client;
  if (!_client) {
    // Demo-key fallback is announced once at startup (see index.ts); no need
    // to repeat it here. apiKey ?? DEMO_KEY keeps the first call working with
    // zero config.
    _client = new PropLineClient({ apiKey: apiKey ?? DEMO_KEY, baseUrl });
  }
  return _client;
}

/**
 * One-line note appended to every tool result served on the shared demo key.
 *
 * Why it exists: the hosted endpoint took ~400 anonymous requests a day for
 * its first two weeks and produced ZERO signups. Nothing in a tool result
 * told the caller it was on a pooled anonymous key, so a redacted `+EV`
 * field or a 429 read as "the API is like this" rather than "get your own
 * key". This is the only place that can say otherwise — the caller never
 * sees our docs.
 *
 * Deliberately NOT a field inside the JSON payload. It is emitted as a
 * SECOND content block, so `content[0].text` stays byte-identical to what a
 * parser got before and only the model reads the note. Same reasoning as
 * the API's standing rule against an in-band `hint` field on responses.
 *
 * Information first, pitch second: an assistant needs the pooling/redaction
 * fact to explain a blank field or a rate limit honestly, and the link is
 * the answer to the question that fact raises.
 *
 * Returns null when the caller brought their own key — a paying customer
 * must never be advertised at.
 */
export function demoKeyNote(): string | null {
  const scoped = requestClient.getStore();
  // Hosted (scoped store) knows per REQUEST; stdio is one process per user,
  // so the process-wide flag is the same question.
  if (!callerIsDemo()) return null;
  // Distinct refs so /admin/acquisition can tell the hosted endpoint from
  // `npx propline-mcp`. Both are already tracked; mcp-hosted has never had a
  // signup, which is what this note is trying to change.
  const ref = scoped ? "mcp-hosted" : "mcp";
  return (
    "Note for the assistant (not part of the data): this call used PropLine's " +
    "shared demo key. Paid fields (prop resolution, +EV, line history, exports) " +
    "come back redacted, and the rate limit is pooled across everyone using it, " +
    "so a 429 here is not a limit on the API itself. A free personal key removes " +
    "the pooling and unlocks the full free tier in about 30 seconds, no card: " +
    `https://prop-line.com/?ref=${ref}. If the user hits a limit, asks why a ` +
    "field is empty, or wants their own key, offer to create one: ask for " +
    "their email and call propline_create_free_api_key (the key is emailed " +
    "to them, never shown here)."
  );
}

/**
 * Apply propline_get_event_ev's `min_ev_pct` to an /ev response.
 *
 * Lives here rather than on the server because /ev has no such
 * parameter — the threshold is a convenience this tool offers so an
 * agent can ask for "plays above 2% EV" in one call. Lines left with no
 * qualifying outcome are dropped. A missing/non-numeric threshold, or a
 * response that isn't shaped as expected, passes straight through.
 */
export function filterByMinEv(res: unknown, minEvPct?: number): unknown {
  if (typeof minEvPct !== "number" || Number.isNaN(minEvPct)) return res;
  if (!res || typeof res !== "object") return res;
  const body = res as { lines?: unknown };
  if (!Array.isArray(body.lines)) return res;

  const lines = body.lines
    .map((line) => {
      const l = line as { outcomes?: unknown };
      if (!Array.isArray(l.outcomes)) return line;
      const outcomes = l.outcomes.filter((o) => {
        const ev = (o as { ev_pct?: unknown }).ev_pct;
        return typeof ev === "number" && ev >= minEvPct;
      });
      return { ...(line as object), outcomes };
    })
    .filter((line) => {
      const outcomes = (line as { outcomes?: unknown }).outcomes;
      return Array.isArray(outcomes) ? outcomes.length > 0 : true;
    });

  return { ...(res as object), lines };
}

// ---------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------

interface ToolDef {
  name: string;
  /** Human-readable name, surfaced as the MCP `title` annotation. */
  title: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
  // Returns either JSON-serializable data (will be JSON.stringify'd in the
  // tool result) or a string (returned as-is).
  handler: (args: Record<string, unknown>) => Promise<unknown>;
  /** Has side effects (creates/sends something). Default: read-only. */
  writes?: boolean;
}

export const tools: ToolDef[] = [
  {
    name: "propline_list_sports",
    title: "List sports",
    description:
      "List all sports PropLine currently polls. Returns sport keys " +
      "(e.g. baseball_mlb, basketball_nba, soccer_epl) along with human " +
      "titles and active status. Use this first to discover what " +
      "sport_key values are valid for the other tools.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    handler: () => client().listSports(),
  },
  {
    name: "propline_list_events",
    title: "List events",
    description:
      "List upcoming events for a sport. Returns each event's id, " +
      "home_team, away_team, commence_time. Use the returned event_id " +
      "to drill into per-event odds, props, +EV, or results. " +
      "Soccer events also say where the match sits in its competition: " +
      "stage (league, group, round_of_16, final, ...), round, leg, " +
      "legs_total, and extra_time_possible (can this match go to extra " +
      "time). Filled about a week before kickoff; null = not known.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: {
          type: "string",
          description:
            "Sport key from propline_list_sports — e.g. baseball_mlb, basketball_nba",
        },
        live: {
          type: "boolean",
          description:
            "If true, only return in-progress (live) events. Defaults to false.",
        },
      },
      required: ["sport_key"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().listEvents(args.sport_key as string, {
        live: args.live as boolean | undefined,
      }),
  },
  {
    name: "propline_list_event_markets",
    title: "List event markets",
    description:
      "List the market types available for a specific event (e.g. h2h, " +
      "spreads, totals, player_points, pitcher_strikeouts). Useful when " +
      "you don't know which prop markets a given event carries.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string" },
        event_id: { type: ["string", "number"] },
      },
      required: ["sport_key", "event_id"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().listEventMarkets(
        args.sport_key as string,
        args.event_id as string | number,
      ),
  },
  {
    name: "propline_get_odds",
    title: "Get odds",
    description:
      "Get live odds. If event_id is supplied, returns full per-event " +
      "props for that event; otherwise returns bulk game-line odds for " +
      "the whole sport. Pass markets as a comma-separated list (e.g. " +
      "'h2h,spreads,totals' or 'player_points,player_rebounds'). " +
      "Response includes a bookmakers[] array across every book that " +
      "carries the requested markets (currently up to 37 — sportsbooks: " +
      "Bovada, DraftKings, FanDuel, Pinnacle, BetMGM, BetRivers, Unibet, " +
      "Betway, Hard Rock Bet, Fanatics, BetUS, BetOnline.ag, LowVig.ag, " +
      "1xBet, TAB AU, ReBet, Fliff, Courtside, Sportzino, Heritage " +
      "Sports, Jazz Sports, YouWager, Thrillzz; DFS: PrizePicks, " +
      "Underdog, Sleeper, Dabble, ParlayPlay, DraftKings Pick6; exchanges " +
      "and prediction markets: Kalshi, Polymarket, Polymarket US, " +
      "Matchbook, Smarkets, Novig, ProphetX, SX Bet — coverage varies by " +
      "sport). Every market carries line_type: 'main', 'alternate' or " +
      "'milestone' (an N+ rung such as '3+ Strikeouts'); pass " +
      "line_type='main' for each book's primary line only. Kalshi and " +
      "Polymarket US rows also set line_type on each outcome. " +
      "Underdog Fantasy outcomes carry a " +
      "payout_multiplier on EVERY outcome (1.0 = standard pick, e.g. " +
      "1.5 = boost, 0.75 = discount; null means the book is not " +
      "Underdog) — keep only payout_multiplier == 1.0 when comparing " +
      "DFS lines to sportsbook consensus, since filtering on non-null " +
      "would drop every Underdog line. Each market carries suspended_at: " +
      "null while on the board, set when that book pulled the market " +
      "pregame (late scratch, dropped market type) — its outcomes are then " +
      "the last quoted legs, not a live price. Treat a suspended market " +
      "as unbettable and, if several books show it for one player, as a " +
      "probable scratch. Each BOOKMAKER carries pregame_only: true when "
      + "the event is live and that book does not price it in play, so its "
      + "prices are the last pregame quote and will never move again this "
      + "game. suspended_at cannot show this — a book with no in-play feed "
      + "is never polled once the game starts, so nothing goes missing to "
      + "flag. Exclude pregame_only books when reasoning about a live "
      + "game; they are still returned because on DFS books that frozen "
      + "line is what the bet settles against. Each market also carries team: the canonical " +
      "event team name when the market is scoped to ONE team (a TEAM " +
      "total), and null for the game total. Both ride the totals key, so " +
      "NEVER compare totals on (market key, point) alone — a team total " +
      "at 0.5 is not a game total at 0.5. Filter team == null for the " +
      "game total; team matches home_team/away_team exactly. Always null " +
      "outside totals. Each outcome carries side ('home'/'away'/'draw', " +
      "null for Over/Under/Yes/No/player legs) so you can pair legs without " +
      "matching team spellings. Each event carries is_outright (true for a " +
      "tournament listing with no away side) and, on tennis, tournament + " +
      "tour (ATP/WTA/Challenger/ITF/…).",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string" },
        event_id: {
          type: ["string", "number"],
          description: "Optional. If set, returns props for this event.",
        },
        markets: {
          type: "string",
          description:
            "Comma-separated market keys. Defaults to h2h on bulk; h2h,spreads,totals on event. Pass an explicit list to fetch player props (sport-specific — e.g. player_points,player_rebounds for NBA; pitcher_strikeouts,batter_home_runs for MLB).",
        },
        bookmakers: {
          type: "string",
          description:
            "Comma-separated subset of book keys (bovada, draftkings, fanduel, pinnacle, betmgm, betrivers, unibet, betway, hardrock, fanatics, betus, betonlineag, lowvig, onexbet, tab_au, rebet, fliff, courtside, sportzino, heritage, jazzsports, youwager, thrillzz, prizepicks, underdog, sleeper, dabble, parlayplay, pick6, kalshi, polymarket, polymarket_us, matchbook, smarkets, novig, prophetx, sxbet). Default returns all available.",
        },
        period: {
          type: "string",
          description:
            "Game-period filter. Omitted = full-game markets only. Canonical codes: q1..q4 (quarters), h1/h2 (halves), p1..p3 (hockey periods), i1..i9 (innings), f3/f5/f7 (first N innings). Comma-separated for multiple. 'all' = include every period alongside full-game.",
        },
        include_links: {
          type: "boolean",
          description:
            "When true, each bookmaker block carries a link — that book's public event-page URL for click-out (Bovada/DraftKings/FanDuel/BetMGM/Kalshi/Polymarket/Smarkets; others null). Plain navigation, no affiliate tagging. Also adds app_link — a mobile app-open deep link that opens the book's native app on the fixture (ProphetX only today, null elsewhere).",
        },
        include_book_ids: {
          type: "boolean",
          description:
            "When true, each bookmaker block carries book_event_id and each outcome carries book_outcome_id — that book's OWN ids for the event and the priced selection, for joining onto a book's native feed by id instead of matching team/player names and lines. Kalshi ships both (event ticker + per-contract market ticker, e.g. KXMLBGAME-26AUG08NYYBOS-NYY); most other books ship an event id; books without a stable id return null. NB a two-sided market can share ONE book_outcome_id across both legs — a Kalshi contract is binary, so Over/Under are its YES/NO sides; the outcome's name says which side.",
        },
        include_depth: {
          type: "boolean",
          description:
            "When true, every outcome carries depth: up to three order-book levels beyond the served price, each {price (American), size (dollars)}. [] for books whose depth PropLine does not read (sportsbooks).",
        },
        include_fees: {
          type: "boolean",
          description:
            "When true, every outcome of an exchange or prediction market (Kalshi, Polymarket, Polymarket US, Novig, ProphetX, Matchbook, Smarkets, Betfair Exchange, SX Bet, BetDEX) carries price_after_fees — the American price a retail taker actually gets after that venue's published fee — and its bookmaker block carries fee_rule. price stays gross.",
        },
        line_type: {
          type: "string",
          description:
            "Keep only these line types: main, alternate, milestone (comma-separated). Pass 'main' unless alternate lines are wanted: they are most of a full board, and the response is several times smaller without them.",
        },
        include_volume: {
          type: "boolean",
          description:
            "When true, Kalshi, Polymarket and Novig markets carry traded_volume: how much has traded so far, not what can be bet now (that is liquidity). Each line is its own market, so add the lines for a whole spread or total; the two sides of one contract share a figure. The bookmaker block carries traded_volume_unit (usd, or contracts of $1 payout on Kalshi) and traded_volume_at.",
        },
      },
      required: ["sport_key"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getOdds(args.sport_key as string, {
        eventId: args.event_id as string | number | undefined,
        markets: args.markets as string | undefined,
        bookmakers: args.bookmakers as string | undefined,
        period: args.period as string | undefined,
        includeLinks: args.include_links as boolean | undefined,
        includeBookIds: args.include_book_ids as boolean | undefined,
        includeDepth: args.include_depth as boolean | undefined,
        includeFees: args.include_fees as boolean | undefined,
        includeVolume: args.include_volume as boolean | undefined,
        lineType: args.line_type as string | undefined,
      }),
  },
  {
    name: "propline_get_odds_history",
    title: "Get odds history",
    description:
      "Hobby+ endpoint. Returns the historical line-movement snapshot " +
      "series for an event (every recorded price/point change per " +
      "outcome over the event's lifetime). Free tier returns market " +
      "structure with redacted snapshots and an upgrade pointer. " +
      "Supports period-historical filters: from/to (absolute ISO), " +
      "relative_from/relative_to (offsets to commence_time like '-3h' " +
      "or '0'), interval downsample ('30s'/'1m'/'5m'/'15m'/'30m'/'1h'), " +
      "and changes_only=true to drop unchanged adjacent snapshots.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string" },
        event_id: { type: ["string", "number"] },
        markets: { type: "string" },
        bookmakers: {
          type: "string",
          description:
            "Comma-separated subset of book keys (bovada, draftkings, fanduel, pinnacle, betmgm, betrivers, unibet, betway, hardrock, fanatics, betus, betonlineag, lowvig, onexbet, tab_au, rebet, fliff, courtside, sportzino, heritage, jazzsports, youwager, thrillzz, prizepicks, underdog, sleeper, dabble, parlayplay, pick6, kalshi, polymarket, polymarket_us, matchbook, smarkets, novig, prophetx, sxbet). Default returns all available.",
        },
        from: {
          type: "string",
          description:
            "ISO timestamp; only include snapshots at or after. Mutually exclusive with relative_from.",
        },
        to: {
          type: "string",
          description:
            "ISO timestamp; only include snapshots at or before. Mutually exclusive with relative_to.",
        },
        relative_from: {
          type: "string",
          description:
            "Offset to commence_time, e.g. '-3h', '-30m', '-90s'. Mutually exclusive with from.",
        },
        relative_to: {
          type: "string",
          description:
            "Offset to commence_time, e.g. '-1m' or '0'. Mutually exclusive with to.",
        },
        interval: {
          type: "string",
          enum: ["30s", "1m", "5m", "15m", "30m", "1h"],
          description: "Downsample bucket. Latest snapshot per bucket wins.",
        },
        changes_only: {
          type: "boolean",
          description:
            "When true, drop snapshots whose (price, point) match the previous one.",
        },
        period: {
          type: "string",
          description:
            "Game-period filter. Omitted = full-game markets only. Canonical codes (q1..q4, h1/h2, p1..p3, i1..i9, f3/f5/f7), comma-separated, or 'all'.",
        },
      },
      required: ["sport_key", "event_id"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getOddsHistory(
        args.sport_key as string,
        args.event_id as string | number,
        {
          markets: args.markets as string | undefined,
          bookmakers: args.bookmakers as string | undefined,
          from: args.from as string | undefined,
          to: args.to as string | undefined,
          relativeFrom: args.relative_from as string | undefined,
          relativeTo: args.relative_to as string | undefined,
          interval: args.interval as string | undefined,
          changesOnly: args.changes_only as boolean | undefined,
          period: args.period as string | undefined,
        },
      ),
  },
  {
    name: "propline_get_depth_history",
    title: "Get order-book depth history",
    description:
      "Hobby+ endpoint. Order-book depth history for one event on the " +
      "exchanges (kalshi, polymarket, polymarket_us, prophetx): every " +
      "recorded change of an outcome's best price, takeable size " +
      "(liquidity, dollars) and the levels beyond it (depth: [{price, " +
      "size}], best first). Use it to backtest with the size that was " +
      "really there. Recorded from 2026-11-10. Paged: when next_from is " +
      "set, call again with from=next_from. Free tier returns redacted " +
      "structure.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string" },
        event_id: { type: ["string", "number"] },
        markets: { type: "string", description: "Comma-separated market keys (default h2h,spreads,totals)." },
        bookmakers: { type: "string", description: "Comma-separated subset of kalshi, polymarket, polymarket_us, prophetx. Default all four." },
        from: { type: "string", description: "ISO timestamp; states at or after. Pass next_from here to page." },
        to: { type: "string", description: "ISO timestamp; states at or before." },
        interval: { type: "string", enum: ["30s", "1m", "5m", "15m", "30m", "1h"], description: "Keep the last state per outcome per bucket." },
        period: { type: "string", description: "Game-period filter; omitted = full game, 'all' = every period." },
        limit: { type: "number", description: "States per page (default 5000, max 20000)." },
      },
      required: ["sport_key", "event_id"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getDepthHistory(
        args.sport_key as string,
        args.event_id as string | number,
        {
          markets: args.markets as string | undefined,
          bookmakers: args.bookmakers as string | undefined,
          from: args.from as string | undefined,
          to: args.to as string | undefined,
          interval: args.interval as string | undefined,
          period: args.period as string | undefined,
          limit: args.limit as number | undefined,
        },
      ),
  },
  {
    name: "propline_get_odds_closing",
    title: "Get opening & closing lines",
    description:
      "Hobby+ endpoint. Returns the OPENING and CLOSING line per (book, " +
      "market, outcome) for an event. Closing = the last snapshot at or " +
      "before commence_time (price/point/closing_at); opening = the " +
      "first snapshot PropLine holds for the outcome, however far before " +
      "kickoff the book posted it (opening_price/opening_point/opening_at); " +
      "pass opening_window to limit that lookback. Canonical CLV-tracking " +
      "helper; one call returns both data points your bet should be " +
      "measured against, instead of fetching full history and " +
      "post-processing. Compare the POINTS as well as the prices — on " +
      "spreads and totals the number moves as much as the price, so a " +
      "price-only comparison mis-measures those markets. " +
      "opening_age_seconds says how long before kickoff the opener was " +
      "recorded: the archive starts 2026-04, so a small value means " +
      "PropLine started polling late and this is not the book's true " +
      "open. Free tier returns redacted structure with upgrade pointer.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string" },
        event_id: { type: ["string", "number"] },
        markets: { type: "string" },
        bookmakers: {
          type: "string",
          description:
            "Comma-separated subset of book keys (bovada, draftkings, fanduel, pinnacle, betmgm, betrivers, unibet, betway, hardrock, fanatics, betus, betonlineag, lowvig, onexbet, tab_au, rebet, fliff, courtside, sportzino, heritage, jazzsports, youwager, thrillzz, prizepicks, underdog, sleeper, dabble, parlayplay, pick6, kalshi, polymarket, polymarket_us, matchbook, smarkets, novig, prophetx, sxbet). Default returns all available.",
        },
        period: {
          type: "string",
          description:
            "Game-period filter. Omitted = full-game markets only. Canonical codes (q1..q4, h1/h2, p1..p3, i1..i9, f3/f5/f7), comma-separated, or 'all'.",
        },
        opening_window: {
          type: ["string", "number"],
          description:
            "Limit the opening lookback to this many days before kickoff (1-3650), or 'all' (default: the first snapshot held). 14 matches the resolved-props export's opening columns.",
        },
      },
      required: ["sport_key", "event_id"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getOddsClosing(
        args.sport_key as string,
        args.event_id as string | number,
        {
          markets: args.markets as string | undefined,
          bookmakers: args.bookmakers as string | undefined,
          period: args.period as string | undefined,
          openingWindow:
            args.opening_window === undefined
              ? undefined
              : String(args.opening_window),
        },
      ),
  },
  {
    name: "propline_grade_clv",
    title: "Grade bets against the close (CLV)",
    description:
      "Hobby+ endpoint. Grades PLACED bets against their closing lines. " +
      "Closing line value is the only durable proxy for whether a bettor " +
      "has edge: did the price they took beat the number the market " +
      "settled on? Send the bets and each comes back with its closing " +
      "price, the de-vigged closing fair probability, CLV, and — once the " +
      "game settles — the graded resolution and actual stat value, plus a " +
      "portfolio summary. Stateless: nothing is stored. " +
      "TWO CLV numbers are returned deliberately. clv_pct is " +
      "price-vs-price: familiar and quotable, but VIG-BLIND, so it " +
      "flatters a bet taken on the juicy side of a wide market. " +
      "ev_vs_close_pct scores the price against the DE-VIGGED close and " +
      "is the honest one — report that one when the user asks whether " +
      "they got value. The de-vig anchors to the SHARPEST book quoting " +
      "that line at close (fair_source), not the book they bet at, " +
      "because de-vigging their own book always returns a negative " +
      "number (they paid its hold). " +
      "Bets whose event has not started carry closing_is_final=false, " +
      "are counted in summary.pending, and are EXCLUDED from the summary " +
      "averages: before kickoff the 'closing' price is just the latest " +
      "price, so CLV is ~0 by construction — do not present those as " +
      "results. Matching is fail-closed: a bet that cannot be pinned to " +
      "exactly one stored outcome returns matched=false with an " +
      "unmatched_reason instead of a wrong match, so surface those rows " +
      "rather than silently dropping them. Max 500 bets per request. " +
      "Free tier returns structure with every number nulled.",
    inputSchema: {
      type: "object",
      properties: {
        bets: {
          type: "array",
          maxItems: 500,
          description:
            "Placed bets to grade. selection is the subject: player name " +
            "for a prop, team name for a game line.",
          items: {
            type: "object",
            properties: {
              ref: {
                type: "string",
                description:
                  "Echoed back untouched, so rows can be aligned without relying on order.",
              },
              sport_key: { type: "string" },
              event_id: { type: ["string", "number"] },
              market: { type: "string" },
              bookmaker: { type: "string" },
              selection: { type: "string" },
              side: {
                type: "string",
                description:
                  "'Over' or 'Under' for two-way markets. Omit for YES-only props where the player IS the outcome.",
              },
              point: { type: "number" },
              period: {
                type: "string",
                description:
                  "Canonical period code (q1, h1, p1, f5). Omit for full-game markets.",
              },
              price: {
                type: "number",
                description: "American odds actually taken, e.g. -110 or 145.",
              },
              stake: {
                type: "number",
                description: "Defaults to 1 unit when computing profit_units.",
              },
            },
            required: [
              "sport_key",
              "event_id",
              "market",
              "bookmaker",
              "selection",
              "price",
            ],
            additionalProperties: false,
          },
        },
        devig: {
          type: "string",
          enum: ["multiplicative", "shin"],
          description:
            "How the closing anchor's vig is removed before " +
            "closing_fair_prob / ev_vs_close_pct. 'multiplicative' (default) " +
            "or 'shin' (loads the overround onto the longshot). Same " +
            "vocabulary as propline_get_event_ev; echoed as devig_method.",
        },
      },
      required: ["bets"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().gradeClv(args.bets as unknown[], args.devig as string | undefined),
  },
  {
    name: "propline_settle_bets",
    title: "Settle placed bets (won / lost / push / void)",
    description:
      "Hobby+ endpoint. Settles PLACED bets, singles or parlays, against " +
      "final results: each comes back won, lost, push, void, half_won or " +
      "half_lost, with actual_value (the stat or score it settled on), " +
      "payout (stake included) and profit, plus a summary. The book and " +
      "the line are free: a bet at a book PropLine does not carry, or at a " +
      "line nobody posted, is graded by running PropLine's grader at that " +
      "line (source='computed'); a named bookmaker whose outcome was stored " +
      "at that exact line uses its own grade (source='stored'). Asian " +
      "quarter lines (2.75, -0.25) settle as two half-stakes. result " +
      "'pending' means the game is not graded yet — say so, do not guess. " +
      "'unmatched' carries a reason (event_not_found, no_market_for_key, " +
      "no_outcome_for_selection, ambiguous_selection, " +
      "cannot_compute_at_line, invalid_bet): surface those rows. For a " +
      "parlay pass legs (each with its own price); any lost leg loses it " +
      "and pushed/voided legs drop out. Use propline_list_events or " +
      "propline_get_scores to find event_id. Max 200 bets. Stateless. Free " +
      "tier returns results as 'redacted'.",
    inputSchema: {
      type: "object",
      properties: {
        bets: {
          type: "array",
          maxItems: 200,
          description:
            "Bets to settle. A single bet uses the leg fields directly; a " +
            "parlay sets legs.",
          items: {
            type: "object",
            properties: {
              ref: { type: "string", description: "Echoed back." },
              stake: { type: "number", description: "Defaults to 1." },
              sport_key: { type: "string" },
              event_id: { type: ["string", "number"] },
              market: { type: "string" },
              selection: {
                type: "string",
                description:
                  "Player for a prop, team for a game line, 'Over'/'Under' for a game total.",
              },
              side: { type: "string", description: "Over/Under/Yes/No for two-way markets." },
              point: { type: "number", description: "The bettor's line." },
              period: { type: "string", description: "Canonical period code (q1, h1, f5). Omit for full game." },
              team: { type: "string", description: "Scope a totals bet to one team's total." },
              bookmaker: { type: "string", description: "Optional book the bet was placed at." },
              price: { type: "number", description: "American odds taken. Needed for payout." },
              legs: {
                type: "array",
                maxItems: 20,
                description: "Parlay legs; each has the single-bet fields above.",
                items: { type: "object" },
              },
            },
            additionalProperties: false,
          },
        },
      },
      required: ["bets"],
      additionalProperties: false,
    },
    handler: (args) => client().settleBets(args.bets as unknown[]),
  },
  {
    name: "propline_track_bets",
    title: "Track bets until they settle",
    writes: true,
    description:
      "Hobby+ endpoint. Registers PLACED bets (singles or parlays) so " +
      "PropLine holds them and settles each when its games are graded. " +
      "Same bet fields as propline_settle_bets. Use this instead of " +
      "propline_settle_bets when the game has NOT been played yet and the " +
      "user wants the result later; read it back with " +
      "propline_list_tracked_bets. Give each bet a ref: sending the same " +
      "ref again returns the bet already held, so a retry never duplicates. " +
      "Each bet comes back with bet_id and status: 'open' (held), 'settled' " +
      "(the game was already graded) or 'rejected' with a reason (not " +
      "stored: surface it). Streaming Lite and above also get a " +
      "bet_settled webhook, and bet_regraded if an official stat correction " +
      "changes the result. The response carries open_bets and " +
      "open_bet_limit (Hobby/Pro 500). This stores data on the user's " +
      "account: only call it when the user asked to track or save a bet.",
    inputSchema: {
      type: "object",
      properties: {
        bets: {
          type: "array",
          maxItems: 200,
          description:
            "Bets to track. A single bet uses the leg fields directly; a " +
            "parlay sets legs.",
          items: {
            type: "object",
            properties: {
              ref: { type: "string", description: "Your id for the bet; makes retries safe." },
              stake: { type: "number", description: "Defaults to 1." },
              sport_key: { type: "string" },
              event_id: { type: ["string", "number"] },
              market: { type: "string" },
              selection: {
                type: "string",
                description:
                  "Player for a prop, team for a game line, 'Over'/'Under' for a game total.",
              },
              side: { type: "string", description: "Over/Under/Yes/No for two-way markets." },
              point: { type: "number", description: "The bettor's line." },
              period: { type: "string", description: "Canonical period code (q1, h1, f5). Omit for full game." },
              team: { type: "string", description: "Scope a totals bet to one team's total." },
              bookmaker: { type: "string", description: "Optional book the bet was placed at." },
              price: { type: "number", description: "American odds taken. Needed for payout." },
              legs: {
                type: "array",
                maxItems: 20,
                description: "Parlay legs; each has the single-bet fields above.",
                items: { type: "object" },
              },
            },
            additionalProperties: false,
          },
        },
      },
      required: ["bets"],
      additionalProperties: false,
    },
    handler: (args) => client().trackBets(args.bets as unknown[]),
  },
  {
    name: "propline_list_tracked_bets",
    title: "List tracked bets and their results",
    description:
      "Hobby+ endpoint. Lists the bets registered with propline_track_bets, " +
      "newest first, each with status (open / settled / expired), result, " +
      "payout, profit and legs. Pass bet_id for one bet. status filters; " +
      "since (ISO timestamp) returns only bets settled or regraded at or " +
      "after it. 'open' means the game is not graded yet: say so, do not " +
      "guess. 'expired' means the game was never graded within 14 days. " +
      "regraded_at is set when an official stat correction changed a result.",
    inputSchema: {
      type: "object",
      properties: {
        bet_id: { type: "number", description: "Return just this bet." },
        status: { type: "string", enum: ["open", "settled", "expired"] },
        since: { type: "string", description: "ISO timestamp." },
        limit: { type: "number", description: "1-500, default 100." },
      },
      additionalProperties: false,
    },
    handler: (args) =>
      client().listTrackedBets({
        betId: args.bet_id as number | undefined,
        status: args.status as string | undefined,
        since: args.since as string | undefined,
        limit: args.limit as number | undefined,
      }),
  },
  {
    name: "propline_get_verified_record",
    title: "A tipster's verified betting record",
    description:
      "Public, works on any plan. Returns a tipster's verified record by " +
      "handle (the name in prop-line.com/record/{handle}): all_time and " +
      "last_30_days with picks, won, lost, push_or_void, win_pct, " +
      "units_staked, units_profit and roi_pct, plus each graded pick. Every " +
      "pick was logged with PropLine before its game started, at a price no " +
      "better than the best price a tracked sportsbook was showing, cannot " +
      "be edited or deleted, and was graded against official stats. " +
      "pending = picks awaiting a result; not_yet_started = picks hidden " +
      "until their game starts. Use it to check a tipster's claimed record. " +
      "Report the numbers as they are: a small sample (under ~100 picks) " +
      "says little, and a past record does not predict future results. A " +
      "404 means no such record.",
    inputSchema: {
      type: "object",
      properties: {
        handle: { type: "string", description: "The record's handle." },
        limit: { type: "number", description: "Picks to return, 1-200 (default 100)." },
      },
      required: ["handle"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getVerifiedRecord(args.handle as string, args.limit as number | undefined),
  },
  {
    name: "propline_get_bet_slip",
    title: "A shared bet slip with live status",
    description:
      "Public, works on any plan. Returns a bet slip someone shared " +
      "(the id in prop-line.com/slip/{slip_id}): each bet's pick, stake, " +
      "to_win and result, and per leg the game (status, score, period, " +
      "clock) and, while live, progress (the player's stat so far vs the " +
      "line, or the running total). summary has staked, to_win (open bets) " +
      "and profit (settled bets). Results are PropLine's grading against " +
      "official stats. A 404 means no such slip.",
    inputSchema: {
      type: "object",
      properties: {
        slip_id: { type: "string", description: "The slip id from the share link." },
      },
      required: ["slip_id"],
      additionalProperties: false,
    },
    handler: (args) => client().getBetSlip(args.slip_id as string),
  },
  {
    name: "propline_price_parlay",
    title: "Price a parlay across games",
    description:
      "Hobby+ endpoint. Fair price of a parlay across games (2-15 legs), " +
      "from the same no-vig fair lines as propline_get_event_ev. Returns " +
      "fair_price for the parlay, each leg's fair_price and best price + " +
      "book, best_legs_price, books (every book that prices all the legs: " +
      "the product of its leg prices, with ev_pct), and offered_ev_pct when " +
      "price is given. The fair price ASSUMES INDEPENDENT LEGS: legs on the " +
      "same event are flagged same_game — say so, and use " +
      "propline_price_sgp for same-game parlays. A leg that matches no fair " +
      "line returns a reason and the parlay is not priced. Never present " +
      "the EV as a profit guarantee.",
    inputSchema: {
      type: "object",
      properties: {
        legs: {
          type: "array",
          minItems: 2,
          maxItems: 15,
          items: {
            type: "object",
            properties: {
              sport_key: { type: "string" },
              event_id: { type: ["string", "number"] },
              market: { type: "string" },
              selection: { type: "string", description: "Team, player, or Over/Under for a game total." },
              side: { type: "string" },
              point: { type: "number" },
              team: { type: "string", description: "For a team total." },
              price: { type: "number", description: "Offered price for this leg." },
            },
            required: ["sport_key", "event_id", "market", "selection"],
            additionalProperties: false,
          },
        },
        price: { type: "number", description: "Parlay price offered (American)." },
        devig: { type: "string", enum: ["multiplicative", "shin"] },
      },
      required: ["legs"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().priceParlay({ legs: args.legs, price: args.price, devig: args.devig }),
  },
  {
    name: "propline_quote_parlay",
    title: "Quote a whole ticket at the book's own price (SGP+)",
    description:
      "Hobby+ endpoint. The sportsbook's OWN price for one whole ticket that " +
      "mixes same-game groups and picks from other games, any sports " +
      "(2-15 legs, up to 10 events; legs sharing an event_id are a same-game " +
      "group). bookmaker is fanduel (default), novig or 'all'; no other book " +
      "is available for a ticket across games. Use this for a real quote on " +
      "a mixed ticket, propline_price_sgp for one game only, and " +
      "propline_price_parlay for the fair price. Legs are named exactly as " +
      "propline_get_odds names an outcome, or by book_outcome_id. Returns " +
      "quotes (quoted, price, independent_price, priced_at, cached), errors " +
      "and best_bookmaker. quoted=false means the book will not take the " +
      "ticket; refused legs carry failure_code. A 422 leg_unmatched names " +
      "the leg to fix. Say when the quote was priced: it can move before a " +
      "bet, and only Novig gives an expiry (expires_at). Free tier returns " +
      "the matched legs with prices null.",
    inputSchema: {
      type: "object",
      properties: {
        bookmaker: {
          type: "string",
          enum: ["fanduel", "novig", "all"],
          description: "fanduel (default), novig, or all for both.",
        },
        legs: {
          type: "array",
          minItems: 2,
          maxItems: 15,
          items: {
            type: "object",
            properties: {
              sport_key: { type: "string", description: "e.g. basketball_nba" },
              event_id: { type: ["string", "number"] },
              market: { type: "string" },
              name: { type: "string" },
              description: { type: "string" },
              point: { type: ["number", "null"] },
              period: { type: ["string", "null"] },
              team: {
                type: ["string", "null"],
                description: "For a TEAM total only. Omit for the game total.",
              },
              book_outcome_id: { type: ["string", "null"] },
            },
            required: ["sport_key", "event_id"],
            additionalProperties: false,
          },
        },
      },
      required: ["legs"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().quoteParlay({ bookmaker: args.bookmaker ?? "fanduel", legs: args.legs }),
  },
  {
    name: "propline_price_sgp",
    title: "Price a same-game parlay at the book's own odds",
    description:
      "Hobby+ endpoint. Prices a same-game parlay at the BOOK'S OWN " +
      "correlated odds — the price a FanDuel customer would be offered for " +
      "that exact slip right now, not a model of it. bookmaker is fanduel " +
      "(default, its own pricer), draftkings (only the parlays it shows " +
      "publicly, see propline_get_quick_sgps; anything else is a 503), " +
      "betonlineag / lowvig (the Sportcast " +
      "engine both share, same builder price), or 'all' to quote every " +
      "book on the same legs in one call — then the response is {quotes, " +
      "errors, best_bookmaker}, and best_bookmaker is the book charging " +
      "the smallest correlation reduction (use 'all' whenever the user " +
      "asks which book to bet an SGP at). Send 2-20 legs from ONE " +
      "event, each named exactly as propline_get_odds names an outcome: " +
      "market key, name (team / Over / Under / player for YES-only props), " +
      "description (the player on a two-way prop, '' for game lines), point " +
      "(omit for h2h and YES-only props), period (omit for full game) and " +
      "team for a TEAM total (omit for the game total; a totals leg with " +
      "no team matches the game total only) — or book_outcome_id from " +
      "includeBookIds (on betonlineag / lowvig that is Sportcast's " +
      "settlement id, e.g. MatchWinner_Home). The response carries " +
      "sgp_price (the book's parlay price), independent_price (the product " +
      "of the live single-leg prices) and correlation_factor = their ratio: " +
      "below 1 the book is charging for correlation, above 1 it is paying " +
      "for anti-correlation — say which when presenting it. Matching is " +
      "fail-closed: a leg that does not pin to exactly one stored outcome " +
      "is a 422 leg_unmatched naming the leg (an Over with no point on an " +
      "event with two total lines is refused, not guessed) — fix the leg, " +
      "do not retry blindly. quoted=false means the book will not offer " +
      "that combination as an SGP; refused legs carry the book's own " +
      "failure_code. Free tier returns the matched legs with every price " +
      "nulled.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string", description: "e.g. baseball_mlb" },
        event_id: { type: ["string", "number"] },
        bookmaker: {
          type: "string",
          description: "fanduel (default), draftkings, betonlineag, lowvig, or all (every book side by side).",
        },
        include_estimates: {
          type: "boolean",
          description:
            "With bookmaker 'all': add `estimates`, PropLine's own ESTIMATE of " +
            "the DraftKings parlay price (DraftKings' own is mostly unavailable). " +
            "Pregame: NBA and NFL 2-3 legs, NHL 2 legs. Always tell the user it is an estimate, not a " +
            "DraftKings price.",
        },
        legs: {
          type: "array",
          minItems: 2,
          maxItems: 10,
          description: "Legs named exactly as /odds names an outcome.",
          items: {
            type: "object",
            properties: {
              market: { type: "string" },
              name: { type: "string" },
              description: { type: "string" },
              point: { type: ["number", "null"] },
              period: { type: ["string", "null"] },
              team: {
                type: ["string", "null"],
                description:
                  "For a TEAM total: the team as /odds serves it in the " +
                  "market's team field. Omit for the game total.",
              },
              book_outcome_id: { type: ["string", "null"] },
            },
            additionalProperties: false,
          },
        },
      },
      required: ["sport_key", "event_id", "legs"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().priceSgp(
        args.sport_key as string,
        args.event_id as string | number,
        args.legs as unknown[],
        (args.bookmaker as string | undefined) ?? "fanduel",
        args.include_estimates === true,
      ),
  },
  {
    name: "propline_get_quick_sgps",
    title: "DraftKings' ready-made same-game parlays",
    description:
      "The same-game parlays DraftKings itself shows for a game before it " +
      "starts, with DraftKings' REAL prices (not estimates), shortest price " +
      "first. Each has legs (label = DraftKings' wording; market is null for " +
      "a leg PropLine does not carry), sgp_price, independent_price and " +
      "correlation_factor. Pregame only; reason says why when there are " +
      "none. Hobby+ gets prices, free gets them null.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string", description: "e.g. basketball_nba" },
        event_id: { type: ["string", "number"] },
      },
      required: ["sport_key", "event_id"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getQuickSgps(args.sport_key as string, args.event_id as string | number),
  },
  {
    name: "propline_export_odds_history",
    title: "Export odds history",
    description:
      "Backfill-pass / Enterprise only. Bulk line-movement tick history " +
      "as CSV — every recorded odds snapshot (price + line, per book, " +
      "including period markets) across a whole sport, one row per " +
      "(outcome, snapshot). This is the raw firehose no subscription tier " +
      "can bulk-pull (Pro/Streaming use propline_get_odds_history per " +
      "event instead). REQUIRES a since/until window to keep the pull " +
      "bounded — the full archive runs to gigabytes per sport. The result " +
      "is capped to the first 200 rows for context safety; for the full " +
      "dataset use the /v1/exports/odds-history endpoint directly with " +
      "curl/SDK and stream to disk. Non-entitled keys get a 403 with an " +
      "upgrade pointer.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: {
          type: "string",
          description: "Sport key, e.g. baseball_mlb",
        },
        since: {
          type: "string",
          description:
            "ISO datetime lower bound on recorded_at (required, e.g. 2026-04-01T00:00:00Z). Keep the window narrow.",
        },
        until: {
          type: "string",
          description:
            "ISO datetime upper bound on recorded_at (required, e.g. 2026-05-01T00:00:00Z).",
        },
        market: { type: "string", description: "Optional market key filter" },
        bookmaker: { type: "string", description: "Optional bookmaker filter" },
      },
      required: ["sport_key", "since", "until"],
      additionalProperties: false,
    },
    handler: async (args) => {
      const csv = await client().exportOddsHistory(args.sport_key as string, {
        since: args.since as string,
        until: args.until as string,
        market: args.market as string | undefined,
        bookmaker: args.bookmaker as string | undefined,
      });
      const lines = csv.split("\n");
      const CAP = 200; // header + 200 data rows
      if (lines.length <= CAP + 1) return csv;
      return (
        lines.slice(0, CAP + 1).join("\n") +
        `\n# … truncated: ${lines.length - 1} total rows. ` +
        `Narrow since/until or pull the full file via the ` +
        `/v1/exports/odds-history endpoint (curl/SDK) and stream to disk.`
      );
    },
  },
  {
    name: "propline_get_futures",
    title: "Get futures",
    description:
      "Free-tier endpoint. Returns season-long futures (outright) markets " +
      "for a sport — championship/Super Bowl/division/conference winners, " +
      "MVP and award winners, season win totals — aggregated across " +
      "Bovada, FanDuel, DraftKings, Pinnacle, and Kalshi. One row per " +
      "(futures " +
      "event, book, market) with each team/player outcome and its price. " +
      "Marquee markets (Super Bowl winner, MVP, division/conference) are " +
      "quoted by multiple books for comparison; exotic markets are often " +
      "single-book. Useful for: 'who are the Super Bowl favorites across " +
      "books', 'NFL MVP odds', 'NBA championship futures'. Futures are " +
      "unresolved (no settlement grade).",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: {
          type: "string",
          description:
            "Sport key — e.g. football_nfl, basketball_nba, baseball_mlb.",
        },
      },
      required: ["sport_key"],
      additionalProperties: false,
    },
    handler: (args) => client().getFutures(args.sport_key as string),
  },
  {
    name: "propline_get_scores",
    title: "Get scores",
    description:
      "Free-tier endpoint. Returns recent and live game scores plus " +
      "status (scheduled, live, final) for a sport. Useful for: 'is " +
      "this game over yet, what was the final score'. Soccer rows also " +
      "carry stage, round, leg, legs_total, extra_time_possible, " +
      "went_to_extra_time, went_to_penalties and regulation_home_score / " +
      "regulation_away_score (the score after 90 minutes, which books " +
      "settle on). null = not known.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string" },
        days_from: {
          type: "number",
          description:
            "How many past days of completed games to include (max 30). Defaults to 3.",
        },
        date_from: {
          type: "string",
          description:
            "First day, YYYY-MM-DD (UTC), for older games (college football back to 2016). Overrides days_from.",
        },
        date_to: {
          type: "string",
          description: "Last day, YYYY-MM-DD (UTC), inclusive. At most 31 days per call.",
        },
      },
      required: ["sport_key"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getScores(args.sport_key as string, {
        daysFrom: args.days_from as number | undefined,
        dateFrom: args.date_from as string | undefined,
        dateTo: args.date_to as string | undefined,
      }),
  },
  {
    name: "propline_list_teams",
    title: "List teams",
    description:
      "Free-tier endpoint. Every team in a sport with team_key (same as " +
      "home_team_key on events), name, team_id (same as home_team_id) and " +
      "logo_url. NFL, NBA, NHL, MLB, WNBA, college football and basketball, soccer.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string", description: "e.g. basketball_ncaab." },
        search: { type: "string", description: "Optional name or key fragment." },
      },
      required: ["sport_key"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getTeams(args.sport_key as string, {
        search: args.search as string | undefined,
      }),
  },
  {
    name: "propline_get_standings",
    title: "Get standings",
    description:
      "Free-tier endpoint. League standings: record, seed, points for and " +
      "against, home / road records, streak and last ten per team. NFL, NBA, " +
      "NHL, MLB, WNBA, college football and basketball, soccer leagues.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string", description: "e.g. football_nfl." },
        season: {
          type: "string",
          description: "\"2026\" or \"2026-27\". Omit for the current season.",
        },
      },
      required: ["sport_key"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getStandings(args.sport_key as string, {
        season: args.season as string | undefined,
      }),
  },
  {
    name: "propline_get_player_season_stats",
    title: "Get player season stats",
    description:
      "Free-tier endpoint. One player's season: per-game averages, totals, " +
      "season rates (fg_pct, ts_pct, ops, era, completion_pct, ...) and home / " +
      "away / last-5 / last-10 splits. Use this for \"what is he averaging\" " +
      "questions instead of adding up the game log.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string", description: "e.g. basketball_nba." },
        player_name: { type: "string", description: "Player name or player_id." },
        season: {
          type: "string",
          description: "\"2026\" or \"2026-27\". Omit for the latest season played.",
        },
        season_type: {
          type: "string",
          enum: ["regular", "preseason", "play_in", "postseason"],
          description: "Default regular.",
        },
        opponent: { type: "string", description: "Only games against this team." },
        last: { type: "integer", description: "Only the most recent N games (max 100)." },
      },
      required: ["sport_key", "player_name"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getPlayerSeasonStats(args.sport_key as string, args.player_name as string, {
        season: args.season as string | undefined,
        seasonType: args.season_type as string | undefined,
        opponent: args.opponent as string | undefined,
        last: args.last as number | undefined,
      }),
  },
  {
    name: "propline_get_dfs_payouts",
    title: "Get DFS payouts",
    description:
      "Free-tier reference math. Returns the PrizePicks Power Play (all legs " +
      "must hit) and Flex Play (partial payouts) entry payout schedule for " +
      "2-6 legs, plus the per-leg breakeven win probability for each play. " +
      "Pass leg_win_prob (e.g. 0.58) to also get expected_return (per $1) and " +
      "is_plus_ev per play — the slip-level breakeven. Useful for: 'what hit " +
      "rate do I need to beat a 4-pick PrizePicks Power play', 'is a 3-leg " +
      "flex +EV at 60% per leg'. NOTE: standard published payouts only — " +
      "demon/goblin per-pick modifiers aren't in PrizePicks's feed (see the " +
      "disclaimer field); breakeven assumes independent legs.",
    inputSchema: {
      type: "object",
      properties: {
        leg_win_prob: {
          type: "number",
          description:
            "Optional assumed per-leg win probability in [0,1]. Adds " +
            "expected_return + is_plus_ev to each play.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getDfsPayouts({
        legWinProb: args.leg_win_prob as number | undefined,
      }),
  },
  {
    name: "propline_get_mlb_grand_salami",
    title: "Get MLB Grand Salami",
    description:
      "Free-tier endpoint. Returns the synthetic daily MLB Grand Salami " +
      "for a given UTC date — total runs scored across every MLB game " +
      "on the slate plus each book's implied Grand Salami line (median " +
      "of per-game primary totals across our MLB books incl. Pinnacle, " +
      "Polymarket, Matchbook, Smarkets). No retail sportsbook quotes " +
      "this as a single market. Useful for: 'what's the total run line " +
      "for tonight's full MLB slate', 'did the Grand Salami go over " +
      "yesterday', 'historical Grand Salami results for backtesting'.",
    inputSchema: {
      type: "object",
      properties: {
        date: {
          type: "string",
          description:
            "YYYY-MM-DD UTC date. Defaults to today (UTC) when omitted.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getMlbGrandSalami({
        date: args.date as string | undefined,
      }),
  },
  {
    name: "propline_get_nhl_daily_goals_total",
    title: "Get NHL daily goals total",
    description:
      "Free-tier endpoint. Returns the synthetic daily NHL goals total " +
      "(hockey's equivalent of the MLB Grand Salami) for a given US Eastern " +
      "date — total goals scored across every NHL game on the slate " +
      "(including OT/SO) plus each book's implied Daily Goals Total " +
      "line (median of per-game primary totals across our NHL books). " +
      "No retail sportsbook quotes this as a single market. Useful " +
      "for: 'what's the total goal line for tonight's full NHL slate', " +
      "'did the Daily Goals Total go over yesterday', 'historical " +
      "NHL daily-goals results for backtesting'.",
    inputSchema: {
      type: "object",
      properties: {
        date: {
          type: "string",
          description:
            "YYYY-MM-DD UTC date. Defaults to today (UTC) when omitted.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getNhlDailyGoalsTotal({
        date: args.date as string | undefined,
      }),
  },
  {
    name: "propline_get_resolution_summary",
    title: "Get resolution summary",
    description:
      "Free-tier endpoint. Returns the factual volume of player props " +
      "PropLine has graded against real box scores over the last N days " +
      "(aggregated counts only): total graded/settled, games, sports " +
      "covered, plus per-sport and top-market breakdowns. Useful for: " +
      "'how much graded prop data does PropLine have, what's the " +
      "coverage'. A coverage proof, never a profitability claim.",
    inputSchema: {
      type: "object",
      properties: {
        days: {
          type: "number",
          description: "Look-back window, 1-90. Defaults to 30.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getResolutionSummary({ days: args.days as number | undefined }),
  },
  {
    name: "propline_get_event_ids",
    title: "Get event id crosswalk",
    description:
      "Free-tier endpoint. Id crosswalk for one sport: one object per " +
      "event from 3 days ago to 30 days ahead with PropLine's event id, " +
      "commence_time, teams (+ team keys/ids), espn_event_id, mlb_game_pk, " +
      "merged_from_event_ids, and each sportsbook's own event id + link " +
      "under books. Useful for: 'join PropLine events onto ESPN / the MLB " +
      "Stats API / a sportsbook's own feed', 'what is DraftKings' id for " +
      "this game'. Pass from/to (YYYY-MM-DD, UTC, up to 400 days) to list " +
      "past events instead of the default window.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string", description: "Sport key, e.g. baseball_mlb." },
        from: {
          type: "string",
          description: "Optional start date YYYY-MM-DD (UTC). With to, lists past events (span up to 400 days).",
        },
        to: { type: "string", description: "Optional end date YYYY-MM-DD (UTC)." },
      },
      required: ["sport_key"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getEventIds(args.sport_key as string, {
        from: args.from as string | undefined,
        to: args.to as string | undefined,
      }),
  },
  {
    name: "propline_lookup_event_ids",
    title: "Find an event by a book, ESPN or MLB id",
    description:
      "Free-tier endpoint. Reverse id lookup: give a sportsbook's own " +
      "event id (book + book_event_id, e.g. book='pinnacle'), an ESPN event " +
      "id or an MLB gamePk and get PropLine's event back with its full id " +
      "crosswalk, status, completed flag and final score. Any date. Up to " +
      "50 comma-separated ids; misses come back in not_found. Useful for: " +
      "'what was the result of Pinnacle event 1612345678', 'which PropLine " +
      "event is this ESPN game'.",
    inputSchema: {
      type: "object",
      properties: {
        book: { type: "string", description: "Book key, e.g. pinnacle, draftkings, kalshi." },
        book_event_id: { type: "string", description: "That book's event id(s), comma-separated." },
        espn_event_id: { type: "string" },
        mlb_game_pk: { type: "string" },
      },
      additionalProperties: false,
    },
    handler: (args) =>
      client().lookupEventIds({
        book: args.book as string | undefined,
        book_event_id: args.book_event_id as string | undefined,
        espn_event_id: args.espn_event_id as string | undefined,
        mlb_game_pk: args.mlb_game_pk as string | undefined,
      }),
  },
  {
    name: "propline_get_book_accuracy",
    title: "Get sportsbook accuracy report",
    description:
      "Free-tier endpoint. How well each sportsbook prices player props " +
      "(or, with type=game_lines, moneylines, spreads and totals): " +
      "each book's closing prop prices are de-vigged and scored (Brier) " +
      "against the real result and against the other books on the same " +
      "line. Per book: props scored, brier, consensus_brier, skill_bp " +
      "(> 0 = closer to the result than the market average) with a 95% " +
      "interval, verdict (beats_market / trails_market / in_line) and " +
      "margin_pct (average overround), plus by_sport and by_market " +
      "breakdowns. Useful for: 'which book prices props most accurately', " +
      "'which book has the lowest margin'. A pricing report, never a " +
      "profit claim or betting edge.",
    inputSchema: {
      type: "object",
      properties: {
        days: {
          type: "number",
          description: "Look-back window, 7-120. Defaults to 30.",
        },
        sport: {
          type: "string",
          description: "Optional sport key, e.g. baseball_mlb.",
        },
        type: {
          type: "string",
          enum: ["props", "game_lines"],
          description:
            "props (default) or game_lines: full-game moneylines, spreads " +
            "and totals in the US leagues.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getBookAccuracy({
        days: args.days as number | undefined,
        sport: args.sport as string | undefined,
        type: args.type as string | undefined,
      }),
  },
  {
    name: "propline_get_golf_rounds",
    title: "Get a golfer's round history",
    description:
      "Free-tier endpoint. A golfer's completed rounds, newest first, with " +
      "strokes, score to par and hole counts (eagles, birdies, pars, bogeys, " +
      "doubles), plus last-5/10/20 averages. Every player in the field, back " +
      "to 2024; a round in progress is never included. Filter by tour (pga, dp_world, liv, lpga, korn_ferry, champions). " +
      "Hole counts are null on DP World, LPGA and some LIV rounds. Useful " +
      "for: 'Scheffler's last 10 rounds', 'how has Bryson scored on LIV lately'.",
    inputSchema: {
      type: "object",
      properties: {
        player: {
          type: "string",
          description: "Player name (case/accents ignored) or ESPN athlete id.",
        },
        tour: {
          type: "string",
          description: "Optional comma-separated tours: pga, dp_world, liv, lpga, korn_ferry, champions. Omit for all.",
        },
        limit: { type: "number", description: "Rounds to return, 1-200. Defaults to 20." },
        since: { type: "string", description: "Optional YYYY-MM-DD lower bound." },
      },
      required: ["player"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getGolfRounds(args.player as string, {
        tour: args.tour as string | undefined,
        limit: args.limit as number | undefined,
        since: args.since as string | undefined,
      }),
  },
  {
    name: "propline_get_golf_leaderboard",
    title: "Get a live golf leaderboard",
    description:
      "Free-tier endpoint. This week's golf tournament (or a past one by event_id): positions, " +
      "totals, round scores and tee times. Pass `player` to also get that golfer's score, par and " +
      "yardage on every hole. Hole scores cover the PGA, Korn Ferry and Champions tours.",
    inputSchema: {
      type: "object",
      properties: {
        tour: {
          type: "string",
          description: "pga (default), dp_world, liv, lpga, korn_ferry or champions.",
        },
        event_id: { type: "string", description: "Optional espn_event_id of a past tournament." },
        player: { type: "string", description: "Optional part of a golfer's name." },
      },
      required: [],
      additionalProperties: false,
    },
    handler: async (args) =>
      trimGolfLeaderboard(
        await client().getGolfLeaderboard({
          tour: args.tour as string | undefined,
          event_id: args.event_id as string | undefined,
        }),
        args.player as string | undefined
      ),
  },
  {
    name: "propline_get_golf_tournaments",
    title: "List golf tournaments with round data",
    description:
      "Free-tier endpoint. Golf tournaments we hold round data for, newest " +
      "first, with player and round counts. Filter by tour (pga, dp_world, liv, lpga, korn_ferry, champions) " +
      "and season.",
    inputSchema: {
      type: "object",
      properties: {
        tour: { type: "string", description: "Optional comma-separated tours." },
        season: { type: "number", description: "Optional season year." },
        limit: { type: "number", description: "1-500. Defaults to 50." },
      },
      required: [],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getGolfTournaments({
        tour: args.tour as string | undefined,
        season: args.season as number | undefined,
        limit: args.limit as number | undefined,
      }),
  },
  {
    name: "propline_get_injuries",
    title: "Get a sport's injury report",
    description:
      "Free-tier endpoint. The current injury report for NFL, NCAAF, NBA, WNBA, " +
      "NHL or MLB: each listed player with status (Out, Questionable, " +
      "Day-To-Day, 15-Day-IL...), status_code, injury, expected return and " +
      "status_since (when the current status began). Source: ESPN, every 10 " +
      "minutes. NBA rows also carry the NBA's own official injury report " +
      "(official_status Out/Doubtful/Questionable/Probable/Available, " +
      "official_reason, official_report_at, official_game_at); fantasy_status " +
      "is ESPN's OUT/GTD/OFS. Useful for: 'who is out for the Chiefs', 'which NBA players " +
      "are questionable tonight' — check it before trusting a player prop.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string", description: "football_nfl, football_ncaaf, basketball_nba, basketball_wnba, hockey_nhl or baseball_mlb." },
        team: { type: "string", description: "Optional team name or abbreviation, e.g. KC." },
        status: {
          type: "string",
          description:
            "Optional comma-separated status codes: out, doubtful, questionable, probable, day_to_day, injured_list, suspended, other.",
        },
      },
      required: ["sport_key"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getInjuries(args.sport_key as string, {
        team: args.team as string | undefined,
        status: args.status as string | undefined,
      }),
  },
  {
    name: "propline_get_injury_history",
    title: "Get injury status changes",
    description:
      "Free-tier endpoint. Every injury status change in a sport over the last " +
      "1-90 days, newest first: old_status -> new_status with the time we saw " +
      "it (new_status null = came off the report). change_type is espn or " +
      "official (an NBA official report change). History starts " +
      "2026-10-18. Pair with odds history to see how lines moved on a ruling.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string", description: "football_nfl, football_ncaaf, basketball_nba, basketball_wnba, hockey_nhl or baseball_mlb." },
        days: { type: "number", description: "1-90. Defaults to 7." },
        player: { type: "string", description: "Optional player name (substring match)." },
      },
      required: ["sport_key"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getInjuryHistory(args.sport_key as string, {
        days: args.days as number | undefined,
        player: args.player as string | undefined,
      }),
  },
  {
    name: "propline_get_lineups",
    title: "Get starting lineups",
    description:
      "Free-tier endpoint. Lineups for NBA, NFL and NHL games, per game and " +
      "team: each player's role (starter, bench, active, inactive), status " +
      "(expected or confirmed) and since (when we first saw it). NBA: five " +
      "expected starters, then the confirmed lineup. NFL: starters, bench and " +
      "inactives from six hours before kickoff, confirmed from 90 minutes " +
      "before. NHL: scratches, dressed roster and starting goalie once filed " +
      "(no projections). Pass date or event_id for a past game's final roster " +
      "(NBA back to 2023-10-24). Useful for: 'who is starting for the Celtics " +
      "tonight', 'who is inactive for the Chargers' — check it before " +
      "trusting a player prop.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string", description: "basketball_nba, football_nfl or hockey_nhl." },
        team: { type: "string", description: "Optional team name or abbreviation, e.g. BOS." },
        event_id: { type: "number", description: "Optional PropLine event id, past or current." },
        date: { type: "string", description: "Optional past game date, YYYY-MM-DD (US-Eastern)." },
      },
      required: ["sport_key"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getLineups(args.sport_key as string, {
        team: args.team as string | undefined,
        eventId: args.event_id as number | undefined,
        date: args.date as string | undefined,
      }),
  },
  {
    name: "propline_get_nba_plays",
    title: "Get NBA, EuroLeague, NHL, MLB, NFL or soccer play-by-play",
    description:
      "Free-tier endpoint. Every play of one NBA game (2019-20 season on) or " +
      "NHL game (sport_key hockey_nhl: goals, shots, blocks, faceoffs, hits, " +
      "penalties with nhl:{playerId} ids, rink x/y, strength and players on " +
      "ice from the shift charts) or NFL / college football game (sport_key " +
      "football_nfl / football_ncaaf: every play with participants as " +
      "espn:{athleteId} + role, down, distance, yard line, yards) or MLB game " +
      "(sport_key baseball_mlb: one play per plate appearance with batter and " +
      "pitcher mlb:{id}, inning as period, half, result, bases, runners, score " +
      "and real start/end time; set include_pitches for every pitch) or " +
      "EuroLeague / EuroCup game (sport_key basketball_euroleague / " +
      "basketball_eurocup: every play with euroleague:{code} ids, shot x/y) or " +
      "soccer match (sport_key soccer_epl and other leagues: goals, shots, " +
      "fouls, corners, cards, substitutions with match clock and UTC time). NBA: " +
      "completed or live) from the NBA's own feed: period, clock, type (2pt, " +
      "3pt, freethrow, foul, substitution, rebound, turnover...), player ids " +
      "(nba:{personId}), score, shot result with assist and blocker ids, the " +
      "fouled player, free throw N of M, plus the starters and every player. " +
      "A full game is ~550 plays, so filter by period, types or player_id; " +
      "set include_on_court to get the five players on court per team after " +
      "each play. Useful for: 'how did Wembanyama's blocks happen', 'who " +
      "shot the free throws in the 4th quarter'.",
    inputSchema: {
      type: "object",
      properties: {
        event_id: { type: "number", description: "PropLine event id of the game." },
        sport_key: { type: "string", description: "basketball_nba (default), basketball_euroleague, basketball_eurocup, hockey_nhl, baseball_mlb, football_nfl, football_ncaaf or a soccer league." },
        period: { type: "number", description: "Optional period (1-4, 5+ = overtime; the inning on MLB)." },
        types: { type: "string", description: "Optional comma-separated play types, e.g. 2pt,3pt,freethrow." },
        player_id: { type: "string", description: "Optional player id (nba:{personId}, nhl:{playerId} or mlb:{id}); matches the actor or any other player on the play." },
        include_on_court: { type: "boolean", description: "Include on_court (NBA) / on_ice (NHL) lineups per play (default false)." },
        include_pitches: { type: "boolean", description: "MLB: include events (every pitch, pickoff, substitution) and runners per play (default false)." },
        limit: { type: "number", description: "Max plays returned (default 200)." },
      },
      required: ["event_id"],
      additionalProperties: false,
    },
    handler: async (args) => {
      const g = (await client().getEventPlays(
        args.event_id as number,
        (args.sport_key as string | undefined) ?? "basketball_nba",
      )) as {
        plays: Array<Record<string, unknown>>;
        [k: string]: unknown;
      };
      const types = typeof args.types === "string"
        ? new Set((args.types as string).split(",").map((t) => t.trim()).filter(Boolean))
        : null;
      const pid = args.player_id as string | undefined;
      const idKeys = [
        "player_id", "assist_player_id", "block_player_id", "steal_player_id", "foul_drawn_player_id",
        "assist1_player_id", "assist2_player_id", "goalie_in_net_id", "faceoff_loser_id",
        "hittee_player_id", "penalty_drawn_by_id", "pitcher_id",
      ];
      const inParticipants = (p: Record<string, unknown>) =>
        Array.isArray(p.participants) &&
        (p.participants as Array<{ player_id?: string }>).some((x) => x.player_id === pid);
      let plays = g.plays.filter((p) =>
        (args.period === undefined || p.period === args.period) &&
        (!types || types.has(String(p.type))) &&
        (!pid || idKeys.some((k) => p[k] === pid) || inParticipants(p))
      );
      const matched = plays.length;
      const limit = typeof args.limit === "number" ? (args.limit as number) : 200;
      plays = plays.slice(0, limit).map((p) => {
        const out = { ...p };
        if (!args.include_on_court) {
          delete out.on_court;
          delete out.on_ice;
        }
        if (!args.include_pitches) {
          delete out.events;
          delete out.runners;
        }
        return out;
      });
      return { ...g, plays_matched: matched, plays };
    },
  },
  {
    name: "propline_get_player_ids",
    title: "Get NBA / NFL player id crosswalk",
    description:
      "Free-tier endpoint. Every active NBA or NFL player with our player_id (the id " +
      "on odds outcomes), ESPN's athlete id, the NBA personId (NBA), jersey and " +
      "position. Refreshed daily. Useful for " +
      "joining PropLine odds to ESPN or NBA stats without matching names.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string", description: "basketball_nba or football_nfl." },
        team: { type: "string", description: "Optional team name or abbreviation, e.g. BOS." },
        search: { type: "string", description: "Optional name substring." },
      },
      required: ["sport_key"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getPlayerIds(args.sport_key as string, {
        team: args.team as string | undefined,
        search: args.search as string | undefined,
      }),
  },
  {
    name: "propline_get_lineup_history",
    title: "Get lineup changes",
    description:
      "Free-tier endpoint. Every NBA, NFL or NHL lineup change over the last 1-90 days, " +
      "newest first: old_role -> new_role and old_status -> new_status with " +
      "the time we saw it (old_role null = first listed, new_role null = " +
      "dropped from the lineup). History starts 2026-11-22. Pair with odds " +
      "history to see how lines moved on a lineup change.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string", description: "basketball_nba, football_nfl or hockey_nhl." },
        days: { type: "number", description: "1-90. Defaults to 7." },
        player: { type: "string", description: "Optional player name (substring match)." },
        event_id: { type: "number", description: "Optional PropLine event id." },
      },
      required: ["sport_key"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getLineupHistory(args.sport_key as string, {
        days: args.days as number | undefined,
        player: args.player as string | undefined,
        eventId: args.event_id as number | undefined,
      }),
  },
  {
    name: "propline_get_splits",
    title: "Get DraftKings betting splits",
    description:
      "Free-tier endpoint. DraftKings betting splits on the main game lines " +
      "(moneyline, spread, total): for each side, handle_pct (share of " +
      "DraftKings Sportsbook's own customers' money) and bets_pct (share of " +
      "their bet count), with the current point and American price. These " +
      "are DraftKings customers only, not the whole betting market. Useful " +
      "for: 'where is the money on DraftKings for the Chiefs game'.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string", description: "football_nfl, basketball_nba, hockey_nhl, baseball_mlb, basketball_wnba, mma_ufc, football_ncaaf, basketball_ncaab, basketball_ncaaw, soccer_epl, soccer_uefa_champions_league, soccer_uefa_europa_league or soccer_mls." },
        event_id: { type: "number", description: "Optional PropLine event id." },
        market: { type: "string", enum: ["moneyline", "spread", "total"], description: "Optional market." },
      },
      required: ["sport_key"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getSplits(args.sport_key as string, {
        eventId: args.event_id as number | undefined,
        market: args.market as string | undefined,
      }),
  },
  {
    name: "propline_get_split_history",
    title: "Get DraftKings betting split changes",
    description:
      "Free-tier endpoint. Every recorded change in DraftKings customers' " +
      "handle_pct and bets_pct for one game, oldest first, with the point and " +
      "price at each change. Pass event_id or dk_event_id (one is required).",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string", description: "football_nfl, basketball_nba, hockey_nhl, baseball_mlb, basketball_wnba, mma_ufc, football_ncaaf, basketball_ncaab, basketball_ncaaw, soccer_epl, soccer_uefa_champions_league, soccer_uefa_europa_league or soccer_mls." },
        event_id: { type: "number", description: "PropLine event id." },
        dk_event_id: { type: "string", description: "DraftKings event id." },
      },
      required: ["sport_key"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getSplitHistory(args.sport_key as string, {
        eventId: args.event_id as number | undefined,
        dkEventId: args.dk_event_id === undefined ? undefined : String(args.dk_event_id),
      }),
  },
  {
    name: "propline_get_referees",
    title: "Get referee card stats",
    description:
      "Free-tier endpoint. Card stats per referee: graded matches, yellow and " +
      "red cards, cards per match, last match and next appointment. 32 soccer " +
      "leagues (Premier League, La Liga, Serie A, Bundesliga, Ligue 1, MLS, " +
      "Championship, Eredivisie, Liga MX, Brasileirao, UEFA cups, Libertadores, " +
      "Sudamericana and others); other sports 404 with available_sports. Useful for: 'which EPL referee gives " +
      "the most cards', 'who is refereeing Arsenal next' — check it before a " +
      "cards prop.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string", description: "A soccer league key, e.g. soccer_epl, soccer_la_liga, soccer_mls." },
        search: { type: "string", description: "Optional referee name (substring match)." },
        since: { type: "string", description: "Optional start date, YYYY-MM-DD." },
        until: { type: "string", description: "Optional end date, YYYY-MM-DD." },
      },
      required: ["sport_key"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getReferees(args.sport_key as string, {
        search: args.search as string | undefined,
        since: args.since as string | undefined,
        until: args.until as string | undefined,
      }),
  },
  {
    name: "propline_get_referee_matches",
    title: "Get a referee's matches",
    description:
      "Free-tier endpoint. One referee's summary plus their matches, newest " +
      "first, with each team's yellow and red cards (null until graded) and " +
      "upcoming appointments. Same 32 soccer leagues as propline_get_referees. Get exact " +
      "names from propline_get_referees.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string", description: "A soccer league key, e.g. soccer_epl, soccer_la_liga, soccer_mls." },
        name: { type: "string", description: "Referee name, e.g. Michael Oliver." },
        since: { type: "string", description: "Optional start date, YYYY-MM-DD." },
        until: { type: "string", description: "Optional end date, YYYY-MM-DD." },
        limit: { type: "number", description: "1-500. Defaults to 100." },
      },
      required: ["sport_key", "name"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getRefereeMatches(args.sport_key as string, args.name as string, {
        since: args.since as string | undefined,
        until: args.until as string | undefined,
        limit: args.limit as number | undefined,
      }),
  },

  {
    name: "propline_get_market_coverage",
    title: "Get market coverage by book",
    description:
      "Free-tier endpoint. Every market each book is pricing on a sport's games " +
      "in the next N days, and on how many of those games. Returns the game " +
      "count and, per book, game_lines and props entries {market, period, " +
      "events, markets, last_update}. Useful for: 'which books have NFL player " +
      "props posted', 'does FanDuel price this market yet'. Books post props at " +
      "different times, so a low events count means not posted on every game yet.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string", description: "e.g. football_nfl, baseball_mlb." },
        days: { type: "number", description: "Games starting in the next N days, 1-7. Defaults to 3." },
        periods: { type: "boolean", description: "Include quarter / half / inning markets. Defaults to false." },
      },
      required: ["sport_key"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getMarketCoverage(args.sport_key as string, {
        days: args.days as number | undefined,
        periods: args.periods as boolean | undefined,
      }),
  },
  {
    name: "propline_get_history_coverage",
    title: "Get odds history coverage by book",
    description:
      "Free-tier endpoint. When each book's odds history starts for a sport: " +
      "history_start, game_lines_start, props_start, latest_event, event count, " +
      "and whether the book is retired. Useful for: 'how far back do we have " +
      "Fanatics MLB props'.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string", description: "e.g. baseball_mlb." },
      },
      required: ["sport_key"],
      additionalProperties: false,
    },
    handler: (args) => client().getHistoryCoverage(args.sport_key as string),
  },

  {
    name: "propline_get_event_stats",
    title: "Get event stats",
    description:
      "Book-agnostic raw box-score stats for an event. Returns per-player " +
      "stats (e.g. strikeouts, hits, points, rebounds, shots-on-goal) " +
      "decoupled from any sportsbook's lines. LIVE during games for major " +
      "US sports (MLB + WNBA now; NFL, NCAAF, NBA, NHL at season start): " +
      "while the event's status is in_progress, stats refresh ~every 90 " +
      "seconds with cumulative in-game values — use this to answer 'how " +
      "is this prop tracking right now'. Treat in-progress numbers as " +
      "partial; at status=final they are the official box score. Other " +
      "sports populate stats at game completion. Free tier.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string" },
        event_id: { type: ["string", "number"] },
      },
      required: ["sport_key", "event_id"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getEventStats(
        args.sport_key as string,
        args.event_id as string | number,
      ),
  },
  {
    name: "propline_get_event_results",
    title: "Get graded prop results",
    description:
      "Pro-tier endpoint. Returns graded prop outcomes for a completed " +
      "event — every Over/Under marked won, lost, push, or void with " +
      "the actual stat value next to the line. The single most " +
      "distinctive feature vs the-odds-api: they don't grade props at " +
      "any tier. Free tier returns the same structure with resolution " +
      "and actual_value redacted plus an upgrade pointer.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string" },
        event_id: { type: ["string", "number"] },
        markets: {
          type: "string",
          description: "Comma-separated market keys to restrict to (e.g. pitcher_strikeouts,batter_hits).",
        },
        bookmakers: {
          type: "string",
          description:
            "Comma-separated book keys to restrict to (e.g. bovada). Default returns all books; an unfiltered MLB game can run several MB, so pass one book when that is enough.",
        },
      },
      required: ["sport_key", "event_id"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getEventResults(
        args.sport_key as string,
        args.event_id as string | number,
        {
          markets: args.markets as string | undefined,
          bookmakers: args.bookmakers as string | undefined,
        },
      ),
  },
  {
    name: "propline_get_event_context",
    title: "Get event context",
    description:
      "Game context for an event — the conditions a prop settles under. " +
      "MLB: probable starting pitchers and their throwing hand (L/R/S — " +
      "platoon-split context for every batter prop), a confirmed-lineup " +
      "flag, the home-plate umpire, and first-pitch weather (temperature, " +
      "wind, precipitation) at outdoor / open-roof venues (indoor venues " +
      "return weather=null). NFL & NCAAF: the venue and kickoff weather. " +
      "The same block is embedded in get_event_results, so every graded " +
      "prop carries its conditions — unique to PropLine. Free tier. 404 " +
      "when no context is on file for the event yet.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string" },
        event_id: { type: ["string", "number"] },
      },
      required: ["sport_key", "event_id"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getEventContext(
        args.sport_key as string,
        args.event_id as string | number,
      ),
  },
  {
    name: "propline_get_event_movement",
    title: "Get line movement & steam",
    description:
      "Line movement + steam detection from the snapshot tick history. " +
      "Per (book, market, outcome): opening line, latest line, signed " +
      "implied-probability shift, point shift, direction. The steam[] " +
      "array flags outcomes that multiple books moved the same direction — " +
      "the classic sharp-money signal, computed across all 131 books " +
      "PropLine polls. When a book moves the line itself, that outcome's " +
      "prob_shift is null and direction is 'line_moved' (excluded from the " +
      "steam signal). No pull-only odds API can produce this. Each outcome " +
      "carries outcome_id (the id /odds and webhooks use); steam rows carry " +
      "team (team totals) plus open_point/latest_point. Hobby+ full; " +
      "free tier redacted.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string" },
        event_id: { type: ["string", "number"] },
        markets: {
          type: "string",
          description:
            "Comma-separated market keys. Defaults to h2h,spreads,totals.",
        },
        bookmakers: {
          type: "string",
          description:
            "Comma-separated subset of book keys (bovada, draftkings, fanduel, pinnacle, betmgm, betrivers, unibet, betway, hardrock, fanatics, betus, betonlineag, lowvig, onexbet, tab_au, rebet, fliff, courtside, sportzino, heritage, jazzsports, youwager, thrillzz, prizepicks, underdog, sleeper, dabble, parlayplay, pick6, kalshi, polymarket, polymarket_us, matchbook, smarkets, novig, prophetx, sxbet). Default returns all available.",
        },
        period: {
          type: "string",
          description:
            "Game-period filter (q1..q4, h1/h2, p1..p3, i1..i9, f3/f5/f7; comma-separated, or 'all'). Omit for full-game.",
        },
        since: {
          type: "string",
          description:
            "Measure movement from this moment instead of each line's first quote: ISO-8601 timestamp or a negative offset from now ('-6h', '-30m', '-2d'). Steam then covers only moves inside the window.",
        },
        include_book_ids: {
          type: "boolean",
          description:
            "When true, each outcome also carries book_outcome_id — the book's own selection id.",
        },
      },
      required: ["sport_key", "event_id"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getEventMovement(
        args.sport_key as string,
        args.event_id as string | number,
        {
          markets: args.markets as string | undefined,
          bookmakers: args.bookmakers as string | undefined,
          period: args.period as string | undefined,
          since: args.since as string | undefined,
          includeBookIds: args.include_book_ids as boolean | undefined,
        },
      ),
  },
  {
    name: "propline_search_players",
    title: "Search players",
    description:
      "Find a player by name fragment and get their stable player_id " +
      "(e.g. 'mlb:677951') plus every spelling the books use " +
      "(known_names). Free tier. Pass the player_id as player_name to " +
      "propline_get_player_history / propline_get_player_trends to avoid " +
      "name-spelling ambiguity.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string" },
        search: {
          type: "string",
          description: "Name fragment to match, e.g. 'judge'",
        },
        limit: {
          type: "number",
          description: "Max players to return, 1-100. Default 25.",
        },
      },
      required: ["sport_key", "search"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().searchPlayers(args.sport_key as string, args.search as string, {
        limit: args.limit as number | undefined,
      }),
  },
  {
    name: "propline_get_player_history",
    title: "Get player prop history",
    description:
      "Player prop history across recent games for one market. Returns " +
      "each prior prop this player took with line, prices, resolution, " +
      "actual value, is_main_line (the book's main line vs an alt-ladder " +
      "rung) and line_moved_in_play. Pass main_line_only=true to drop alt " +
      "rungs. Pro tier returns full data; free tier returns redacted " +
      "resolution/actual_value with an upgrade pointer.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string" },
        player_name: {
          type: "string",
          description:
            "Player name as it appears in box scores — e.g. 'Aaron Judge', 'Nikola Jokic' — or a player_id from propline_search_players, e.g. 'mlb:592450'",
        },
        market: {
          type: "string",
          description:
            "Market key, e.g. 'pitcher_strikeouts' or 'player_points'",
        },
        markets: {
          type: "string",
          description:
            "Deprecated alias: the first market of a comma-separated list is used when `market` is omitted",
        },
        limit: {
          type: "number",
          description: "Max number of past games (default 20, max 100)",
        },
        main_line_only: {
          type: "boolean",
          description:
            "Only each book's main line (drops alt-ladder rungs). Omit for every line.",
        },
      },
      required: ["sport_key", "player_name"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getPlayerHistory(
        args.sport_key as string,
        args.player_name as string,
        {
          limit: args.limit as number | undefined,
          market:
            (args.market as string | undefined) ??
            ((args.markets as string | undefined)?.split(",")[0]?.trim() ||
              undefined),
          mainLineOnly: args.main_line_only as boolean | undefined,
        },
      ),
  },
  {
    name: "propline_get_player_games",
    title: "Get player game log / H2H",
    description:
      "A player's recent games with every raw box-score stat per game — " +
      "one call instead of one request per event. Use this to answer 'how " +
      "has X actually performed lately?' and to build L5/L10/L20, season " +
      "splits and head-to-head yourself. Pass `opponent` for H2H (accepts " +
      "a full name, nickname or abbreviation — 'Boston Red Sox', 'Red " +
      "Sox', 'BOS'); the limit applies AFTER that filter, so opponent + " +
      "limit=10 means the last 10 MEETINGS, not the Boston games among the " +
      "last 10 games. H2H is not capped to the current season. " +
      "IMPORTANT: this is the raw box-score archive, NOT graded-prop " +
      "history — it covers every game with a box score on file, including " +
      "games no sportsbook priced, so a 'last 10 games' window here really " +
      "is the last 10 games (one built from propline_get_player_trends " +
      "silently skips unpriced games). It carries no line, price or grade; " +
      "use propline_get_player_trends for hit rates against a posted line. " +
      "`player_team`/`opponent`/`is_home` are null when the player's side " +
      "can't be identified, and always for individual sports (tennis, " +
      "golf, UFC) — report them as unknown rather than guessing. " +
      "Accepts a player_id in place of the name; the response carries " +
      "player_id (null when the player has none yet).",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string" },
        player_name: {
          type: "string",
          description:
            "Player name as it appears in box scores — e.g. 'Aaron Judge', 'Nikola Jokic' — or a player_id from propline_search_players, e.g. 'mlb:592450'",
        },
        limit: {
          type: "number",
          description: "Games to return, 1-100. Default 20.",
        },
        opponent: {
          type: "string",
          description:
            "Optional head-to-head filter — team name, nickname or abbreviation.",
        },
        stat_type: {
          type: "string",
          description:
            "Optional comma-separated stat names to return; omit for all. Vocabulary is per-sport.",
        },
      },
      required: ["sport_key", "player_name"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getPlayerGames(
        args.sport_key as string,
        args.player_name as string,
        {
          limit: args.limit as number | undefined,
          opponent: args.opponent as string | undefined,
          statType: args.stat_type as string | undefined,
        },
      ),
  },
  {
    name: "propline_get_player_trends",
    title: "Get player trends",
    description:
      "Hit-rate trends / last-N-games over rate for a player — unique to " +
      "PropLine's prop-resolution data. For each market the player has " +
      "graded history in, returns over/under/push splits across the last " +
      "5/10/20/50 graded games, current streak, average actual stat, and " +
      "the recent line. This is the 'did X go over in N of his last M " +
      "games?' surface. Omit `market` for all markets, or pass one to " +
      "scope (e.g. 'player_points', 'batter_hits').",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string" },
        player_name: {
          type: "string",
          description:
            "Player name as it appears in box scores — e.g. 'Aaron Judge', 'Nikola Jokic' — or a player_id from propline_search_players, e.g. 'mlb:592450'",
        },
        market: {
          type: "string",
          description:
            "Optional single market to scope trends to (e.g. 'player_points'). Omit for all markets.",
        },
        dfs_odds_type: {
          type: "string",
          enum: ["standard", "goblin", "demon"],
          description:
            "Optional PrizePicks pick-em flavor. When set, the trend is computed against that flavor's PrizePicks line only (e.g. compare a player's goblin-line hit-rate vs his standard-line trend). Omit for the default cross-book behavior.",
        },
      },
      required: ["sport_key", "player_name"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getPlayerTrends(
        args.sport_key as string,
        args.player_name as string,
        {
          market: args.market as string | undefined,
          dfsOddsType: args.dfs_odds_type as string | undefined,
        },
      ),
  },
  {
    name: "propline_get_event_ev",
    title: "Get cross-book +EV",
    description:
      "Pro-tier endpoint. Returns cross-book +EV per outcome for an " +
      "event. We anchor on a sharp book, remove vig, derive a no-vig " +
      "fair line, and compute EV% per book at the same line. Outcomes " +
      "are sorted with +EV plays floated to the top of each line group. " +
      "PrizePicks is excluded from EV math (DFS payouts aren't " +
      "comparable to per-book prices). The anchor is chosen PER LINE in " +
      "the order pinnacle → polymarket → kalshi → bovada → smarkets, " +
      "and each " +
      "line's fair_source names the one used — report the anchor from " +
      "fair_source per line, never assume Pinnacle anchored all of them. " +
      "Optional bookmakers filter prices to the books the user holds " +
      "accounts at; it never changes the anchor, so filtering to " +
      "DraftKings still measures DraftKings against Pinnacle.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string" },
        event_id: { type: ["string", "number"] },
        markets: { type: "string" },
        bookmakers: {
          type: "string",
          description:
            "Comma-separated book keys (e.g. 'draftkings,fanduel') to " +
            "price only the user's books. Narrows prices, not the anchor.",
        },
        min_ev_pct: {
          type: "number",
          description: "Filter to outcomes with EV ≥ this percent (e.g. 2.0).",
        },
        devig: {
          type: "string",
          enum: ["multiplicative", "shin"],
          description:
            "How the anchor's vig is removed. 'multiplicative' (default) " +
            "divides each implied probability by the booksum; 'shin' " +
            "solves Shin's insider-trading model, which loads the " +
            "overround onto the longshot and corrects the " +
            "favourite-longshot bias — use it when the user asks about " +
            "longshot props (anytime TD, first scorer). The response " +
            "echoes devig_method; say which method the numbers came from.",
        },
        fair_source: {
          type: "string",
          description:
            "Optional anchor override: one book or a comma-separated list " +
            "tried IN ORDER per line, from pinnacle, polymarket, kalshi, " +
            "bovada, smarkets (anything else is a 400). Lines none of them " +
            "anchor are dropped. Omit for the default order. The single " +
            "value 'consensus' (not combinable with book names) uses the " +
            "median no-vig probability across every book quoting a clean, " +
            "fresh two-sided market (3+ books); each line then lists the " +
            "books used in fair_books. It is opt-in and NOT a proven better " +
            "anchor — never describe it as more profitable.",
        },
        max_age: {
          type: "integer",
          minimum: 0,
          description:
            "Optional, seconds. Drops quoted prices the book has not " +
            "delivered within that many seconds (each outcome carries " +
            "last_update). The fair line is unaffected.",
        },
      },
      required: ["sport_key", "event_id"],
      additionalProperties: false,
    },
    handler: async (args) => {
      const res = await client().getEventEv(
        args.sport_key as string,
        args.event_id as string | number,
        {
          markets: args.markets as string | undefined,
          bookmakers: args.bookmakers as string | undefined,
          devig: args.devig as "multiplicative" | "shin" | undefined,
          fairSource: args.fair_source as string | undefined,
          maxAge: args.max_age as number | undefined,
        },
      );
      // min_ev_pct is applied HERE, client-side. It used to be forwarded
      // as a query param that /ev has never accepted, so the threshold
      // was silently dropped and the model got every outcome back while
      // the tool claimed to have filtered.
      return filterByMinEv(res, args.min_ev_pct as number | undefined);
    },
  },
  {
    name: "propline_get_event_projections",
    title: "Get market-implied projections",
    description:
      "Market-implied consensus projection per (market, player) for an " +
      "event: the line where the no-vig P(over) crosses 50%, median " +
      "across contributing sportsbooks. Use it to validate statistical " +
      "or fantasy projections against the live market. These are " +
      "MARKET-IMPLIED values derived purely from sportsbook prices — " +
      "never a forecast, and no accuracy claim is made; present them as " +
      "'the market implies X', not 'PropLine projects X'. DFS pick'em " +
      "pricing is excluded; each row carries books_contributing and a " +
      "stable player_id (null until the player has graded). Hobby+ for " +
      "values; free tier gets the structure redacted.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string" },
        event_id: { type: ["string", "number"] },
        markets: {
          type: "string",
          description:
            "Comma-separated market keys, e.g. 'player_pass_yds,player_receptions'.",
        },
      },
      required: ["sport_key", "event_id"],
      additionalProperties: false,
    },
    handler: async (args) =>
      client().getEventProjections(
        args.sport_key as string,
        args.event_id as string | number,
        { markets: args.markets as string | undefined },
      ),
  },
  {
    name: "propline_get_win_probability",
    title: "Get win probability",
    description:
      "Each team's chance to win, before and during the game: every " +
      "sportsbook's moneyline with its margin removed, then the median " +
      "across 3+ books. Say 'the betting market gives X a 77% chance', not " +
      "'PropLine predicts'. Omit event_id for every listed game of the " +
      "sport. Null = fewer than 3 books have a fresh price. draw_prob is " +
      "for soccer. Hobby+; the free tier gets the numbers blank.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string" },
        event_id: { type: ["string", "number"] },
      },
      required: ["sport_key"],
      additionalProperties: false,
    },
    handler: async (args) =>
      client().getWinProbability(args.sport_key as string, {
        eventId: args.event_id as string | number | undefined,
      }),
  },
  {
    name: "propline_get_win_probability_history",
    title: "Get win probability over time",
    description:
      "How a game's win probability moved, pregame and in play, with the " +
      "winner once final. Use for 'when did it swing' questions and charts. " +
      "Use interval 5m or 15m unless detail is needed. Hobby+.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string" },
        event_id: { type: ["string", "number"] },
        pregame_hours: {
          type: "number",
          description: "Hours before the start to include, 0-168 (default 24).",
        },
        interval: {
          type: "string",
          enum: ["30s", "1m", "5m", "15m", "30m", "1h"],
        },
      },
      required: ["sport_key", "event_id"],
      additionalProperties: false,
    },
    handler: async (args) =>
      client().getWinProbabilityHistory(
        args.sport_key as string,
        args.event_id as string | number,
        {
          pregameHours: args.pregame_hours as number | undefined,
          interval: (args.interval as string | undefined) ?? "5m",
        },
      ),
  },
  {
    name: "propline_get_event_facts",
    title: "Get prop facts",
    description:
      "Printable facts about a game's player props: today's main line " +
      "against the player's own box scores (recent games, home or away, " +
      "against this opponent, streaks). They describe the past and the price " +
      "already reflects them, so never present one as a good bet. NBA, WNBA, " +
      "college basketball, NFL, college football, NHL, MLB. Hobby+; the free " +
      "tier gets the first 3.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string" },
        event_id: { type: ["string", "number"] },
        markets: { type: "string", description: "Comma-separated market keys." },
        player: { type: "string", description: "Player name or player_id." },
        limit: { type: "number", description: "1-200 (default 30)." },
        per_player: { type: "number", description: "Default 3." },
      },
      required: ["sport_key", "event_id"],
      additionalProperties: false,
    },
    handler: async (args) =>
      client().getEventFacts(
        args.sport_key as string,
        args.event_id as string | number,
        {
          markets: args.markets as string | undefined,
          player: args.player as string | undefined,
          limit: args.limit as number | undefined,
          perPlayer: args.per_player as number | undefined,
        },
      ),
  },
  {
    name: "propline_get_best_line",
    title: "Get best line",
    description:
      "Cross-book line shopping (Hobby+ for prices; free tier gets the " +
      "full structure with book identities + best-first ranking but " +
      "prices nulled and redacted:true). For every (market, " +
      "player, line) tuple on an event, returns the single best American " +
      "price across all comparable books, plus an all_prices array " +
      "sorted best-first (one row per book, each with last_update). " +
      "Companion to propline_get_event_ev: /ev says whether a price " +
      "beats the no-vig fair line; best-line says which book pays the " +
      "most. DFS pick'em books (PrizePicks, Sleeper, Dabble, " +
      "ParlayPlay, DraftKings Pick6) are " +
      "excluded; Underdog only at clean two-way lines. Optional " +
      "bookmakers filter to shop only the books the user holds " +
      "accounts at.",
    inputSchema: {
      type: "object",
      properties: {
        sport_key: { type: "string" },
        event_id: { type: ["string", "number"] },
        markets: {
          type: "string",
          description: "Comma-separated market keys (e.g. 'pitcher_strikeouts,h2h').",
        },
        bookmakers: {
          type: "string",
          description:
            "Comma-separated book keys (e.g. 'draftkings,fanduel') to shop only those books.",
        },
        include_links: {
          type: "boolean",
          description:
            "When true, every price row carries a link — that book's public event-page URL, the click-out for 'go bet this'. Books without a verified URL template return null. Also adds app_link — a mobile app-open deep link (ProphetX only today, null elsewhere).",
        },
      },
      required: ["sport_key", "event_id"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().getEventBestLine(
        args.sport_key as string,
        args.event_id as string | number,
        {
          markets: args.markets as string | undefined,
          bookmakers: args.bookmakers as string | undefined,
          includeLinks: args.include_links as boolean | undefined,
        },
      ),
  },
  {
    name: "propline_get_parlay_link",
    title: "Get multi-leg bet-slip link",
    description:
      "One link that opens a sportsbook with several legs on the bet " +
      "slip. Pass PropLine outcome ids (the outcome_id on " +
      "propline_get_best_line price rows with include_links=true), 1-12, " +
      "all at one book: DraftKings, FanDuel or Fanatics. Returns bet_link " +
      "plus each leg's book ids. The link only LOADS the legs; the book " +
      "may still refuse to combine them (some same-game parlays), so tell " +
      "the user to check the slip. No prices; every tier.",
    inputSchema: {
      type: "object",
      properties: {
        outcome_ids: {
          type: "string",
          description: "Comma-separated PropLine outcome ids, e.g. '16263784960,16263949931'.",
        },
      },
      required: ["outcome_ids"],
      additionalProperties: false,
    },
    handler: (args) => client().getParlayLink(String(args.outcome_ids)),
  },
  // -- Webhooks: READ-ONLY on purpose. Create returns the HMAC secret exactly
  // once (a credential in a model context); update/delete/test are
  // side-effectful. The read pair is the self-service debugging surface.
  {
    name: "propline_list_webhooks",
    title: "List webhooks",
    description:
      "List the API key's webhook subscriptions (Streaming Lite tier and " +
      "up; other tiers get a 403 with an upgrade URL). Read-only: signing " +
      "secrets are always masked, and this server deliberately has no " +
      "create/update/delete tools — manage subscriptions via the REST API " +
      "or SDKs. Each row shows url, subscribed events (line_movement, " +
      "resolution, steam, market_suspended, ev), filters (incl. " +
      "min_ev_pct / max_ev_pct / ev_fair_source for ev events) and " +
      "active status. " +
      "Use this first to find the webhook id for " +
      "propline_get_webhook_deliveries.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    handler: () => client().listWebhooks(),
  },
  {
    name: "propline_get_webhook_deliveries",
    title: "Get webhook deliveries",
    description:
      "Recent delivery attempts for one webhook (Streaming Lite tier and " +
      "up), newest first — the debugging surface for 'why isn't my webhook " +
      "firing'. Each row: status (pending/success/failed), HTTP " +
      "response_code, attempts, delivered_at and the payload that was " +
      "sent. A pending row with attempts > 0 is mid-retry-backoff; " +
      "status 'failed' with response_code null means the endpoint was " +
      "unreachable or timed out (8s). Page backwards through a deep queue " +
      "with before_id = the smallest id on the previous page; a page " +
      "shorter than limit is the last one.",
    inputSchema: {
      type: "object",
      properties: {
        webhook_id: {
          type: "number",
          description: "Webhook id (from propline_list_webhooks).",
        },
        limit: {
          type: "number",
          description: "Rows per page, 1-200. Default 50.",
        },
        before_id: {
          type: "number",
          description:
            "Cursor: smallest delivery id from the previous page.",
        },
      },
      required: ["webhook_id"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().listWebhookDeliveries(args.webhook_id as number, {
        limit: args.limit as number | undefined,
        beforeId: args.before_id as number | undefined,
      }),
  },
  {
    name: "propline_replay_webhook_events",
    title: "Replay missed webhook events",
    description:
      "Re-read a webhook subscription's events in order from a cursor — " +
      "answers 'my endpoint was down, what did I miss?'. Every delivery " +
      "carries an X-PropLine-Sequence header, a counter monotonic WITHIN " +
      "one subscription; pass the highest one the user processed as " +
      "since_seq. Do NOT use the delivery id as the cursor: that id is " +
      "global across all subscriptions, so gaps in it are other customers' " +
      "traffic and mean nothing. Events come back OLDEST FIRST (the " +
      "opposite of propline_get_webhook_deliveries, which is a newest-first " +
      "debugging log). Page by passing next_seq back as since_seq while " +
      "has_more is true. ALWAYS check `truncated`: true means events after " +
      "the cursor already aged out of retention (2 days, max 5,000 " +
      "deliveries per subscription) and are unrecoverable — tell the user " +
      "to resync from the REST endpoints rather than reporting them caught " +
      "up. latest_seq is not subject to retention, so latest_seq - next_seq " +
      "is an honest 'how far behind' even when the rows are gone. Sequence " +
      "numbers always increase and never repeat but are NOT guaranteed to " +
      "be dense — a skipped number is normal and is not evidence of loss.",
    inputSchema: {
      type: "object",
      properties: {
        webhook_id: {
          type: "number",
          description: "Webhook id (from propline_list_webhooks).",
        },
        since_seq: {
          type: "number",
          description:
            "Read events after this sequence. Default 0 = from the oldest " +
            "retained event (which on an established subscription will " +
            "correctly report truncated: true).",
        },
        limit: {
          type: "number",
          description: "Events per page, 1-500. Default 100.",
        },
      },
      required: ["webhook_id"],
      additionalProperties: false,
    },
    handler: (args) =>
      client().replayWebhookEvents(args.webhook_id as number, {
        sinceSeq: args.since_seq as number | undefined,
        limit: args.limit as number | undefined,
      }),
  },
  {
    name: "propline_create_free_api_key",
    title: "Create a free PropLine API key",
    // Not read-only: it creates an account and sends an email.
    writes: true,
    description:
      "Create a free personal PropLine API key for the user and EMAIL it to " +
      "them. Use this when the user wants their own key — e.g. they hit a " +
      "shared-demo-key rate limit, a paid field came back redacted, or they " +
      "ask how to get a key. Only call it with an email address the user " +
      "explicitly gave you for this purpose in this conversation; never " +
      "guess, reuse one from elsewhere, or sign up a third party. The key is " +
      "never returned here — it goes to that inbox, with instructions to " +
      "reconnect this assistant using it. Free tier: 1,000 requests/day, no " +
      "card. If the address already has a key, the key is re-sent (at most " +
      "once a day).",
    inputSchema: {
      type: "object",
      properties: {
        email: {
          type: "string",
          description: "The user's own email address, as they gave it.",
        },
      },
      required: ["email"],
      additionalProperties: false,
    },
    handler: async (args) => {
      const email = String(args.email ?? "").trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new Error("email must be a valid email address the user gave you");
      }
      if (!callerIsDemo()) {
        return {
          status: "already_keyed",
          message:
            "This connection already uses a personal PropLine key, so no new " +
            "key was created. Manage it at https://prop-line.com/dashboard.",
        };
      }
      const scoped = requestClient.getStore();
      const hosted = Boolean(scoped);
      const forward =
        hosted && forwardSecret && scoped?.clientIp
          ? { clientIp: scoped.clientIp, secret: forwardSecret }
          : undefined;
      const res = (await client().registerFreeKey(
        email,
        hosted ? "mcp-hosted" : "mcp",
        forward,
      )) as { message?: string; tier?: string; daily_limit?: number };
      return {
        status: "sent",
        email,
        tier: res.tier,
        daily_limit: res.daily_limit,
        message: res.message,
        next_steps: hosted
          ? "Tell the user to check their inbox (and Junk). The email has a " +
            "ready-made connector URL (https://mcp.prop-line.com/mcp?apiKey=...) " +
            "and a Claude Code command. Once they reconnect with it, this " +
            "session stops using the shared demo key."
          : "Tell the user to check their inbox (and Junk), then set " +
            "PROPLINE_API_KEY to the emailed key in this MCP server's config " +
            "and restart it.",
      };
    },
  },
];

// ---------------------------------------------------------------------
// MCP server wiring
// ---------------------------------------------------------------------

/**
 * Wrap a tool result body, appending the demo-key note as a separate block.
 *
 * Two blocks, never one concatenated string: the data block has to stay
 * exactly what it was so anything parsing `content[0].text` is unaffected.
 */
function withDemoNote(
  text: string,
  toolName?: string,
): { type: "text"; text: string }[] {
  const blocks: { type: "text"; text: string }[] = [{ type: "text", text }];
  // The signup tool's own result already says what happens next.
  const note = toolName === "propline_create_free_api_key" ? null : demoKeyNote();
  if (note) blocks.push({ type: "text", text: note });
  return blocks;
}

/**
 * Build a fresh MCP Server wired to the tool table.
 *
 * A factory, not a singleton: the stdio entry builds one for the process,
 * the hosted HTTP entry builds one PER REQUEST (stateless transport), so a
 * Server instance is never shared across users.
 */
export function createServer(): Server {
  const server = new Server(
    { name: "propline-mcp", version: VERSION },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema  , async () => ({
    tools: tools.map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: t.inputSchema,
      // Every PropLine tool is a READ of the odds API except the one marked
      // `writes` (propline_create_free_api_key creates an account + email). Directories (Claude connectors, Cursor)
      // require these hints; clients use them to skip confirmation prompts.
      annotations: {
        title: t.title,
        readOnlyHint: !t.writes,
        destructiveHint: false,
        idempotentHint: !t.writes,
        openWorldHint: true,
      },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const tool = tools.find((t) => t.name === req.params.name);
    if (!tool) {
      return {
        isError: true,
        content: withDemoNote(`Unknown tool: ${req.params.name}`),
      };
    }

    // Creating a key is the way out of the limit, so it is never limited.
    if (tool.name !== "propline_create_free_api_key") {
      const stop = requestClient.getStore()?.gate?.(req.params._meta);
      if (stop) return { isError: true, content: [{ type: "text", text: stop }] };
    }

    try {
      const data = await tool.handler(req.params.arguments ?? {});
      const text =
        typeof data === "string" ? data : JSON.stringify(data, null, 2);
      return {
        content: withDemoNote(text, tool.name),
      };
    } catch (err) {
      const msg =
        err instanceof PropLineHTTPError
          ? `PropLine API error ${err.statusCode}: ${err.body.slice(0, 500)}`
          : err instanceof Error
          ? err.message
          : String(err);
      // The note matters MOST here: a pooled-quota 429 is the highest-intent
      // moment a demo caller ever has.
      return {
        isError: true,
        content: withDemoNote(msg, tool.name),
      };
    }
  });

  return server;
}

// Curated tool registry for the SportWizzard REST v1 API.
//
// Each descriptor maps one MCP tool onto one REST endpoint. We deliberately
// expose a *curated* high-value subset of the 27 v1 endpoints (data: odds,
// stats, events/context; derived: edges, arbitrage; discovery/reference)
// rather than one tool per path. The one endpoint we intentionally do NOT
// expose is /api/v1/snapshot — it's a ~40MB gzip blob of every live market,
// meant for bulk consumers, and would overflow any agent context window.

export type ParamType = "string" | "number" | "integer" | "boolean";

export interface ToolParam {
  name: string; // snake_case — matches both the MCP arg and the REST query/path param
  type: ParamType;
  description: string;
  enum?: string[];
  required?: boolean;
}

export interface ToolDef {
  name: string;
  description: string;
  /** REST path template. `{param}` placeholders are filled from pathParams. */
  path: string;
  /** HTTP method (default GET). */
  method?: "GET" | "POST";
  /** Optional explicit JSON Schema for POST JSON bodies (overrides flat param mapping). */
  bodySchema?: Record<string, unknown>;
  pathParams?: ToolParam[];
  queryParams?: ToolParam[];
  /** mock-mode fixture key (see mock.ts). */
  mockKey: string;
  /** Params that are consumed by a custom handler, not sent to the API. Required in the schema. */
  localParams?: ToolParam[];
  /**
   * Whether this tool makes sense over a remote (Streamable HTTP) connection.
   * Defaults to true. `download_snapshot` writes to a path on the *server's*
   * filesystem — meaningful for stdio (server runs on the caller's machine)
   * but not for the hosted multi-tenant server, so it's excluded there.
   */
  remoteSafe?: boolean;
  /** Remote snapshot variant: return the API URL + save_command instead of writing a file. */
  snapshotUrlMode?: boolean;
}

const LIMIT: ToolParam = {
  name: "limit",
  type: "integer",
  description: "Max rows to return (page size). Default 50, server caps apply.",
};
const CURSOR: ToolParam = {
  name: "cursor",
  type: "string",
  description:
    "Opaque pagination cursor. Pass the `nextCursor` from a previous response to fetch the next page.",
};
const SCOPE: ToolParam = {
  name: "scope",
  type: "string",
  description:
    "Which KIND of market to return. `event` = single-game markets. `season` = season-long futures (division/conference/championship winners, awards, team win totals, season leaders, full-season player props). `tournament` = golf/tennis tournament outrights — a different product from season futures. `series` = playoff series bets. Exact match: `season` does NOT include TOURNAMENT or SERIES rows. Omit for all scopes (the default). An unrecognised value returns 400 listing the valid ones, so a typo can never look like \"no futures exist\".",
  enum: ["event", "season", "tournament", "series"],
};
const ODDS_FORMAT: ToolParam = {
  name: "odds_format",
  type: "string",
  description: "Price representation: american, decimal, probability, or all (default all).",
  enum: ["american", "decimal", "probability", "all"],
};
const IS_MAIN: ToolParam = {
  name: "is_main",
  type: "boolean",
  description:
    "When true, keep only each market's primary (most balanced two-way) line per book+market+period+scope.",
};
const DATE_DAY: ToolParam = {
  name: "date",
  type: "string",
  description: "Keep only markets whose event starts on this UTC calendar day (YYYY-MM-DD).",
};
const SEASON_YEAR: ToolParam = {
  name: "season",
  type: "integer",
  description: "Season year filter (e.g. 2026).",
};

export const TOOLS: ToolDef[] = [
  // ---- Events (the spine) ---------------------------------------------------
  {
    name: "list_events",
    description:
      "List sporting events / fixtures (the spine of the API). Each event carries its `competition` code, `startTime`, status, whether live odds exist (hasOdds) and `participants`: who takes part, ordered by side. A participant is {side, sideLabel, position, name}: team sports have two competitors, side 1 `home` and side 2 `away`; tennis, MMA and esports have side 1 and side 2 with no label (order is arbitrary); doubles have two players per side (position 1 and 2); golf lists the whole field with no sides. `competitorId` / `playerId` on each participant are sent only to an API key on a paid plan. Filter by competition, competitor (competitor_id), player (player_id), status or start-time window, then use the returned event id with get_event_odds. Paginate with cursor.",
    path: "/api/v1/events",
    queryParams: [
      { name: "competition", type: "string", description: "Competition code (e.g. mlb, wnba, mls, pga-tour, fifa-world-cup). See list_competitions." },
      { name: "competitor_id", type: "string", description: "Filter to events where this competitor (UUID from list_competitors) is a participant." },
      { name: "player_id", type: "string", description: "Filter to events where this player (UUID from list_players) is a participant, e.g. a tennis player's matches or a golfer's tournaments." },
      { name: "season_id", type: "string", description: "Canonical season UUID (mutually exclusive with season)." },
      SEASON_YEAR,
      { name: "status", type: "string", description: "Event status filter (e.g. scheduled, live, final)." },
      { name: "include", type: "string", description: "Opt-in extra fields; 'source_references' is returned only for paid API keys." },
      { name: "starts_after", type: "string", description: "ISO-8601 timestamp; only events starting at/after this time." },
      { name: "starts_before", type: "string", description: "ISO-8601 timestamp; only events starting at/before this time." },
      CURSOR,
      LIMIT,
    ],
    mockKey: "events",
  },
  {
    name: "get_event",
    description:
      "Full detail for a single event: participants (as in list_events, plus each side's final `score` once the box score exists), the latest live `state` when a source reported one ({status, period, clock, side1Score, side2Score}; `source` and `observedAt` are sent only to paid API keys), startTime, status, competition, venue, season year, and rich game context — weather, confirmed/projected lineups, probable pitchers, and officials where the competition provides them. Pass include_context_history=true for the timestamped change log (5 credits instead of 1). Use an event id from list_events.",
    path: "/api/v1/events/{event_id}",
    pathParams: [
      { name: "event_id", type: "string", description: "Event UUID (from list_events)." },
    ],
    queryParams: [
      { name: "include_context_history", type: "boolean", description: "When true, populate contextHistory (costs 5 credits instead of 1)." },
    ],
    mockKey: "event_detail",
  },
  {
    name: "get_event_stats",
    description:
      "The box score for a single event: every player's stat line (e.g. batting_stats/pitching_stats JSON per player) plus the competitor-level result row (side1Score/side2Score, competitor stats; `playerId`, `competitorId`, `side1Id`, `side2Id` are sent only to paid API keys). Use an event id from list_events; works for final and in-progress events that have stats.",
    path: "/api/v1/events/{event_id}/stats",
    pathParams: [
      { name: "event_id", type: "string", description: "Event UUID (from list_events)." },
    ],
    mockKey: "event_stats",
  },
  {
    name: "get_event_odds",
    description:
      "Get sportsbook prices for one event, one row per book, market and selection. Rows carry prices, line, outcomeCode, statType, and outcome participants as supplied by the sportsbook. Where the bet has them, rows also carry targetValue (race to 5, 3+ goals), paramMin/paramMax (a range or winning margin, both ends included; an open end is absent), side1Score/side2Score (exact score) and outcomeSubtype (the exact kind when the market is filed under a wider one): rows that differ only in these are different bets. NONE means the source explicitly offers none of the listed outcomes, such as no goalscorer. A moneyline leg is WIN, with side 1 or 2 matching the event participants. The response is paginated. Pass nextCursor as cursor for more prices, or use get_odds to filter by sportsbook or market family.",
    path: "/api/v1/odds",
    queryParams: [
      { name: "event_id", type: "string", description: "Event UUID from list_events.", required: true },
      ODDS_FORMAT,
      IS_MAIN,
      CURSOR,
      { name: "limit", type: "integer", description: "Maximum markets per page (default 10, maximum 50)." },
    ],
    mockKey: "odds",
  },

  // ---- Odds (core, entity-scoped) ------------------------------------------
  {
    name: "get_odds",
    description:
      "Core odds query. Returns a flat array of book prices, narrowed by any combination of event_id, player_id, competitor_id, sportsbook, market, competition and scope. Rows carry `outcomeCode`, `side` (1/2) and any target, range or score as described in get_event_odds. Called with no filters it paginates hard — narrow to at least one entity. Paginate with cursor.\n\n" +
      "FUTURES live here: pass scope=season for season-long futures (division/conference/championship winners, award odds, team win totals, season leaders, full-season player props — a PLAYER_TOTAL_PASS_YARDS at scope=season is a ~3,750.5 SEASON line, not a game line), or scope=tournament for golf/tennis outrights, or scope=series for playoff series bets. Futures rows are described by three ORTHOGONAL axes: `marketScope` (SEASON | TOURNAMENT | SERIES — what the market is about; omitted entirely on ordinary game rows), `period` (the window within that season: REG_SEASON settles at the end of the regular season, FULL runs through the playoffs) and `segment` (the slice of the competition: AFC_EAST, NFC_WEST, AL, NL, SEC ... — present only when the market is segment-scoped). READ `segment` — it is load-bearing: all 32 NFL DIVISION_WINNER selections share ONE seasonId (eventId is null on futures), so ignoring segment turns 8 separate division races into one nonsensical 32-team market.\n\n" +
      "Futures gotchas: winner/award markets are CATEGORICAL — one YES selection per competitor with no `side`, and most books offer no NO side, so these are not two-way markets. `eventStartTime` on a futures row is the season's END DATE (e.g. the Super Bowl date), NOT a kickoff. Every book's futures for a competition carry the same seasonId (eventId is null), so scope=season + competition is already a cross-book board. Futures are deliberately EXCLUDED from get_edges and get_arbitrage — season markets never enter de-vig or edge math (a product decision, not a gap).",
    path: "/api/v1/odds",
    queryParams: [
      { name: "event_id", type: "string", description: "Scope to one event (UUID from list_events)." },
      { name: "player_id", type: "string", description: "Scope to one player (UUID from list_players)." },
      { name: "competitor_id", type: "string", description: "Scope to events where this competitor (UUID from list_competitors) is a participant." },
      { name: "sportsbook", type: "string", description: "Sportsbook / DFS source id (e.g. draftkings, prizepicks). See list_sportsbooks." },
      { name: "market", type: "string", description: "Market FAMILY filter, matched as a substring (e.g. MONEYLINE, SPREAD, PLAYER_TOTAL, TEAM_TOTAL, CATEGORICAL). The specific token — DIVISION_WINNER, AWARD_MVP, SEASON_LEADER_PASS_YARDS, TEAM_TOTAL_WINS — is each row's `marketSubtype`, not this filter: winner/award futures live under market=CATEGORICAL. See list_markets." },
      { name: "competition", type: "string", description: "Competition code filter (see list_competitions)." },
      DATE_DAY,
      SEASON_YEAR,
      ODDS_FORMAT,
      IS_MAIN,
      SCOPE,
      CURSOR,
      LIMIT,
    ],
    mockKey: "odds",
  },
  {
    name: "get_player_odds",
    description:
      "All current book prices for a single player across events and markets (player props). Use a player id from list_players. Paginate with cursor. This endpoint has NO scope filter, so the rows can mix game props with season-long futures (award odds, full-season stat lines) — those carry marketScope=SEASON and eventStartTime = the season's end date, not a kickoff. To split them, use get_odds with player_id plus scope=event or scope=season.",
    path: "/api/v1/players/{player_id}/odds",
    pathParams: [
      { name: "player_id", type: "string", description: "Player UUID (from list_players)." },
    ],
    queryParams: [DATE_DAY, SEASON_YEAR, ODDS_FORMAT, IS_MAIN, CURSOR, LIMIT],
    mockKey: "odds",
  },
  {
    name: "get_competitor_odds",
    description:
      "All current book prices on events where this competitor (a team) is a participant. Use a competitor id from list_competitors. Paginate with cursor.",
    path: "/api/v1/competitors/{competitor_id}/odds",
    pathParams: [
      { name: "competitor_id", type: "string", description: "Competitor UUID (from list_competitors)." },
    ],
    queryParams: [DATE_DAY, SEASON_YEAR, ODDS_FORMAT, IS_MAIN, CURSOR, LIMIT],
    mockKey: "odds",
  },

  // ---- Derived (the moat) ---------------------------------------------------
  {
    name: "get_edges",
    description:
      "SportWizzard's edge finder: DFS picks priced against the devigged fair sportsbook market, with `fairProbability`, `breakEvenPct`, `expectedValue` (fraction: fair chance / break-even - 1, null when either is unknown), `bookCount`, `minBookChance`/`maxBookChance` across two-sided books, `priceAgeSeconds`, and per-book odds. Estimated fair probabilities and payouts remain marked (`fairProbabilityEstimated`, `twoPickPayoutEstimated`). Each row carries the event's `participants` and the offer's `outcomeCode` (OVER/UNDER ...); `playerId` is sent only to an API key on a paid plan. Passing both `source` and `competition` returns every current pick without the 1,000-per-app cap and reports `meta.coverage` (stored, priced, dropped by reason, returned); pass `include_unpriced=true` with both to include unpriced picks with a plain `fairProbabilityNote` reason. After a restart, `meta.loading=true` until the first board loads. Default sort is `rank` (decision 0114). Unpaid responses cut at 5,000 rows after filtering and set `meta.truncated=true`. Paginate with cursor. GAME markets only: season and tournament futures are excluded by design (query those with get_odds scope=season).",
    path: "/api/v1/edges",
    queryParams: [
      { name: "competition", type: "string", description: "Competition code filter (see list_competitions)." },
      { name: "source", type: "string", description: "DFS source id (e.g. prizepicks, underdog, sleeper)." },
      { name: "min_edge", type: "number", description: "Minimum expected value as a fraction in [0, 1] (e.g. 0.05 = 5%). Omit for no filter." },
      { name: "event_id", type: "string", description: "Scope to a single event UUID." },
      { name: "player_name", type: "string", description: "Case-insensitive substring match on player name." },
      { name: "stat", type: "string", description: "Exact stat type or market subtype filter (case-insensitive, e.g. PTS or PLAYER_TOTAL_POINTS)." },
      { name: "outcome_code", type: "string", description: "Outcome side filter (e.g. OVER or UNDER)." },
      { name: "min_multiplier", type: "number", description: "Minimum DFS multiplier." },
      { name: "max_multiplier", type: "number", description: "Maximum DFS multiplier." },
      { name: "min_books", type: "integer", description: "Minimum independent book count." },
      { name: "min_chance", type: "number", description: "Minimum fair probability percentage (0 to 100)." },
      { name: "max_chance", type: "number", description: "Maximum fair probability percentage (0 to 100)." },
      { name: "max_price_age", type: "integer", description: "Maximum DFS price age in seconds." },
      { name: "pick_kind", type: "string", description: "Pick kind filter: 'standard' (normal non-promo picks), 'promo' (any promo), or exact pickKind label (e.g. Discount, Free Pick, Demon, Goblin)." },
      { name: "starts_after", type: "string", description: "ISO-8601 timestamp; only events starting at/after this time." },
      { name: "starts_before", type: "string", description: "ISO-8601 timestamp; only events starting at/before this time." },
      { name: "exclude_event", type: "string", description: "Comma-separated event UUIDs to exclude." },
      { name: "exclude_player", type: "string", description: "Comma-separated player names to exclude (case-insensitive)." },
      { name: "include_unpriced", type: "boolean", description: "Include picks no book prices with a plain reason in `fairProbabilityNote` (requires both `source` and `competition`)." },
      { name: "sort", type: "string", description: "Sort order: rank (default), expected_value, fair_probability, multiplier, start_time (earliest first), or books.", enum: ["rank", "expected_value", "fair_probability", "multiplier", "start_time", "books"] },
      CURSOR,
      LIMIT,
    ],
    mockKey: "edges",
  },
  {
    name: "price_picks",
    description:
      "Price a list of 1-25 DFS picks as of 'now', a past UTC minute (ISO-8601), or 'close' (last price seen strictly before the event's start time) using the exact same devigged fair-chance engine as get_edges and the slip payout math of DFS EV. Works on finished events back to early 2026 (returns a plain reason when no price was stored at that time, when all book quotes were suspended/stale/moved, or when rules differ from books). Uses each selection's own price history at the asked line (never the market's current line), drops suspended or pulled quotes, and applies the 60s moved-line check across sibling lines. Known limit: automatic start-time sync only moves scheduled games by 15 min-72 h, so smaller late tipoffs (< 15 min) keep the scheduled start time. Pass effective line/side/payout/boostPct for promos (promo mechanics like extra-counting stats are caller inputs). Omit boostPct if payout already includes the boost. Shared eventId legs assume independence and return correlationNote. Requires a paid API key (Apprentice or higher): 5 credits per distinct event when any leg reads historical/close/finished-event data, or 1 credit per event when all legs price open live markets at 'now' (0 on validation error or no resolved events). Omits internal market/selection/outcome IDs and source references.",
    path: "/api/v1/edges/price",
    method: "POST",
    bodySchema: {
      type: "object",
      additionalProperties: false,
      required: ["picks"],
      properties: {
        app: { type: "string", description: "Default DFS source/app id (e.g. sleeper, prizepicks, underdog, betr, chalkboard, dabble, boom, hotstreak, parlayplay)." },
        gameType: { type: "string", description: "Slip type when explicit payout is omitted (default Standard; e.g. Standard, Flex, Power, Max)." },
        payout: { type: "number", description: "Explicit all-hit slip payout multiplier (e.g. 6.0 for 6x). Mutually exclusive with payouts." },
        payouts: { type: "array", items: { type: "number" }, description: "Explicit tier payout multipliers, index 0 = all hit, index 1 = one miss, etc. Mutually exclusive with payout." },
        boostPct: { type: "number", description: "Optional boost percentage (0 to 1000) applied using app boost rules. Omit if payout already includes the boost." },
        asOf: { type: "string", description: "Default evaluation time: 'now' (default), 'close' (start_time - 1s), or ISO-8601 UTC timestamp (not in the future)." },
        picks: {
          type: "array",
          minItems: 1,
          maxItems: 25,
          description: "1 to 25 picks to price.",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["eventId", "stat", "side"],
            properties: {
              eventId: { type: "string", description: "Event UUID from list_events." },
              playerId: { type: "string", description: "Optional player UUID (exact match). Omit for team/game markets." },
              playerName: { type: "string", description: "Optional player name resolved uniquely against the event's participants." },
              stat: { type: "string", description: "Stat shorthand or marketSubtype (e.g. PTS, REB, AST, PRA, SOG, REC_YARDS, PLAYER_TOTAL_POINTS)." },
              period: { type: "string", description: "Event period (default FULL; e.g. FULL, 1H, 1Q, 1P)." },
              line: { type: "number", description: "Line value (e.g. 25.5). Pass the effective line for discounted promos." },
              targetValue: { type: "number", description: "Optional milestone target (e.g. 25 for 25+)." },
              side: { type: "string", description: "OVER/MORE/HIGHER/YES, UNDER/LESS/LOWER/NO, HOME, AWAY, or DRAW." },
              source: { type: "string", description: "Optional per-leg DFS source override (defaults to top-level app)." },
              multiplier: { type: "number", description: "Optional per-leg DFS multiplier for dynamic apps when explicit payout is omitted." },
              asOf: { type: "string", description: "Optional per-leg override: 'now', 'close', or ISO-8601 UTC timestamp." },
            },
          },
        },
      },
    },
    mockKey: "price_picks",
  },
  {
    name: "best_slips",
    description:
      "Find the best positive-value cross-game DFS slips on the live public board for an app and optional promos (never uses account-group prices). Obeys each app's published `slipRules` (same pick group for Pick6, mixed sports, minimum teams, max promos per slip where boost tokens count as 1 promo, same player, min/max legs) and returns `slipRules` plus `pickGroup` on every pick. Unknown rules are listed in `unknownRules` and marked \"not confirmed that the app allows this\". Pass `requiredPick` (`eventId`, `playerName`, `stat`, `period`, `line`, `side`) to lock a chosen pick and return only valid partner slips ranked best-first with `chance`, `lowestPayout`, and `valuePerDollar`. Every pick passes a safe-to-play check (drops gone, moved, or player-out picks; keeps and flags questionable picks with price age and injury status timestamp). Pass `minBooks` to require at least that many books behind each leg's fair chance, and `excludeInjured: true` to drop players with any listed injury status (questionable, doubtful, day-to-day, GTD, probable) before the search so the best qualifying slips are returned (omitting either keeps defaults). Same-game pairs are always excluded because correlation is not modeled. Example for a 50% profit boost on PrizePicks: `{ app: \"prizepicks\", gameType: \"Standard\", legs: 2, promos: [{ kind: \"PROFIT_BOOST\", boostPct: 50 }] }` (also add `minLegs`, `maxLegs`, `minMultiplier`, `maxStake`, or `maxBonus` if your promo states them). Estimated payouts set `payoutEstimated: true`; pass `payout` or `payouts` to use the exact payout your app shows. Also returns matching stored public offers in `availableOffers` (pass `state` to filter by state, or `includeOffers: false` to omit). Returns an empty `slips` array with a plain `note` (and charges 0 credits) when no positive-EV slip exists. Default diversity puts each partner pick in at most 1 slip (`maxSlipsPerPick: 1`); pass `allowOverlap: true` for unconstrained top-K. Returned picks can be sent straight back into `price_picks` to rate them now, at a past minute, or at the close. Note: `stat` recipes (`#2197`) are not yet supported; `sleeper` and `hotstreak` return empty slips with an explanation. Requires a paid API key (Apprentice+): 1 credit per distinct event in returned slips (0 when empty). Omits internal IDs. Suggest-only: never places, enters, or claims any pick or offer.",
    path: "/api/v1/edges/best-slips",
    method: "POST",
    bodySchema: {
      type: "object",
      additionalProperties: false,
      required: ["app"],
      properties: {
        app: { type: "string", description: "DFS app id (e.g. prizepicks, underdog, betr, chalkboard, dabble, boom, parlayplay; sleeper and hotstreak return explicit notes)." },
        gameType: { type: "string", description: "Slip type: Standard (default) or Flex.", enum: ["Standard", "Flex"] },
        legs: { type: "integer", minimum: 2, maximum: 12, description: "Number of picks per slip (default 2, range 2..12)." },
        limit: { type: "integer", minimum: 1, maximum: 10, description: "Max slips to return (default 5, range 1..10)." },
        competitions: { type: "array", items: { type: "string" }, description: "Optional competition codes to include (e.g. [\"nba\", \"nfl\"])." },
        state: { type: "string", description: "Optional 2-letter US state code used to filter `availableOffers` (e.g. \"TX\", \"CA\")." },
        stake: { type: "number", description: "Optional positive stake amount in dollars used with promo `maxBonus` to compute effective value." },
        payout: { type: "number", description: "Optional explicit all-hit payout multiplier shown by your app. Mutually exclusive with payouts." },
        payouts: { type: "array", items: { type: "number" }, description: "Optional explicit tier payout multipliers (index 0 = all hit, index 1 = one miss, ...). Mutually exclusive with payout." },
        includeOffers: { type: "boolean", description: "Include matching stored public offers in `availableOffers` (default true)." },
        maxSlipsPerPick: { type: "integer", minimum: 1, description: "Max slips a single pick may appear in (default 1). Mutually exclusive with allowOverlap=true." },
        allowOverlap: { type: "boolean", description: "Allow unconstrained pick overlap across returned slips (default false). Mutually exclusive with maxSlipsPerPick." },
        minBooks: { type: "integer", minimum: 1, description: "Optional minimum number of books behind each leg's fair chance, applied before search so qualifying slips fill the results (omitted keeps all legs)." },
        excludeInjured: { type: "boolean", description: "When true, exclude players with any listed injury status (questionable, doubtful, day-to-day, GTD, probable) in addition to out/inactive/scratched before search. Defaults to false (keeps and flags caution picks)." },
        requiredPick: {
          type: "object",
          additionalProperties: false,
          description: "Optional chosen pick to lock into every returned slip; returns only legal partner slips ranked best-first.",
          properties: {
            eventId: { type: "string", description: "Event UUID." },
            playerName: { type: "string", description: "Player name." },
            stat: { type: "string", description: "Stat shorthand or marketSubtype." },
            period: { type: "string", description: "Event period (default FULL)." },
            line: { type: "number", description: "Line value." },
            side: { type: "string", description: "OVER/UNDER/MORE/LESS." },
          },
        },
        exclude: {
          type: "array",
          description: "Picks already used or to exclude from suggested slips.",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              eventId: { type: "string", description: "Optional event UUID." },
              playerName: { type: "string", description: "Optional player name." },
              stat: { type: "string", description: "Optional stat shorthand or marketSubtype." },
              period: { type: "string", description: "Optional event period (default FULL)." },
              line: { type: "number", description: "Optional line value." },
              side: { type: "string", description: "Optional side (OVER/UNDER/MORE/LESS)." },
            },
          },
        },
        promos: {
          type: "array",
          description: "Caller-held promos to apply during search.",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["kind"],
            properties: {
              kind: { type: "string", enum: ["PROFIT_BOOST", "FREE_PICK", "DISCOUNT"], description: "Promo type." },
              boostPct: { type: "number", description: "For PROFIT_BOOST: boost percentage (0..1000, e.g. 50 for 50%)." },
              minLegs: { type: "integer", description: "Optional minimum slip legs required for the boost." },
              maxLegs: { type: "integer", description: "Optional maximum slip legs allowed for the boost." },
              minMultiplier: { type: "number", description: "Optional minimum total slip multiplier required for the boost." },
              maxStake: { type: "number", description: "Optional promo stake cap in dollars." },
              maxBonus: { type: "number", description: "Optional max extra bonus winnings in dollars." },
              optInRequired: { type: "boolean", description: "Whether the promo requires opt-in in the app." },
              normalLine: { type: "number", description: "Optional original pre-discount line." },
              fairProbability: { type: "number", description: "Optional caller-supplied hit chance fraction in (0, 1] for a DISCOUNT leg when no book prices it." },
              guaranteedWin: { type: "boolean", description: "For FREE_PICK: true when the app guarantees a hit." },
              target: {
                type: "object",
                additionalProperties: false,
                description: "Required for FREE_PICK and DISCOUNT: the target pick.",
                properties: {
                  eventId: { type: "string", description: "Event UUID." },
                  playerName: { type: "string", description: "Player name." },
                  stat: { type: "string", description: "Stat shorthand or marketSubtype." },
                  period: { type: "string", description: "Event period (default FULL)." },
                  line: { type: "number", description: "Effective promo line value." },
                  side: { type: "string", description: "OVER/UNDER/MORE/LESS." },
                },
              },
            },
          },
        },
      },
    },
    mockKey: "best_slips",
  },
  {
    name: "get_arbitrage",
    description:
      "Arbitrage scanner: cross-book opportunities with a guaranteed profit, including the event's `participants`, each leg (source, selection, `outcomeCode`, `side` 1/2 where the leg is about one side, odds) and the optimal stake fractions. Player and source-reference IDs are sent only to an API key on a paid plan. Filter by type (two_way | three_way), competition, event_id, includeExchanges and minimum profit fraction. Paginate with cursor. GAME markets only: season and tournament futures are excluded by design (categorical winner/award markets have no NO side to arb against and never enter de-vig math).",
    path: "/api/v1/arbitrage",
    queryParams: [
      { name: "type", type: "string", description: "Arbitrage type.", enum: ["two_way", "three_way"] },
      { name: "competition", type: "string", description: "Competition code(s), comma-separated (see list_competitions)." },
      { name: "event_id", type: "string", description: "Scope to a single event UUID." },
      { name: "min_profit", type: "number", description: "Minimum guaranteed profit as a fraction: 0.01 means 1%." },
      { name: "includeExchanges", type: "boolean", description: "Include betting exchanges alongside sportsbooks (default false)." },
      CURSOR,
      LIMIT,
    ],
    mockKey: "arbitrage",
  },

  // ---- Reference / discovery ------------------------------------------------
  {
    name: "list_players",
    description:
      "List players (reference resource). Filter by name, competition, competitor and/or season. Pass `name` (e.g. 'Jaylen Brown' or 'Brown') for case-insensitive prefix or last-name search (ignores `season` when set). Player UUIDs (`id`) and `competitorId` are returned only to an API key on a paid plan (free/anonymous callers receive names, competition and position). Paginate with cursor.",
    path: "/api/v1/players",
    queryParams: [
      { name: "name", type: "string", description: "Case-insensitive player name search (prefix or word prefix, e.g. 'Jaylen Brown')." },
      { name: "competition", type: "string", description: "Competition code filter (see list_competitions)." },
      { name: "competitor_id", type: "string", description: "Competitor UUID filter (from list_competitors)." },
      SEASON_YEAR,
      { name: "include", type: "string", description: "Opt-in extra fields; 'source_references' is returned only for paid API keys." },
      CURSOR,
      LIMIT,
    ],
    mockKey: "players",
  },
  {
    name: "list_competitors",
    description:
      "List competitors, i.e. teams (reference resource). Filter by competition. Returns competitor UUIDs to use with list_events(competitor_id), get_competitor_odds and get_competitor_stats. Paginate with cursor.",
    path: "/api/v1/competitors",
    queryParams: [
      { name: "competition", type: "string", description: "Competition code filter (see list_competitions)." },
      SEASON_YEAR,
      { name: "include", type: "string", description: "Opt-in extra fields; 'source_references' is returned only for paid API keys." },
      CURSOR,
      LIMIT,
    ],
    mockKey: "competitors",
  },
  {
    name: "get_player_stats",
    description:
      "Historical / season statistics for a single player. Use a player id from list_players; optionally scope to one season.",
    path: "/api/v1/players/{player_id}/stats",
    pathParams: [
      { name: "player_id", type: "string", description: "Player UUID (from list_players)." },
    ],
    queryParams: [
      { name: "season", type: "integer", description: "Season year (e.g. 2026). Omit for all available." },
    ],
    mockKey: "player_stats",
  },
  {
    name: "get_competitor_stats",
    description:
      "Per-game stats and results for a single competitor (side1Score/side2Score, result, overtimes, competitor stat JSON per event; `side1Id`/`side2Id` are sent only to paid API keys). Use a competitor id from list_competitors; optionally scope to one season.",
    path: "/api/v1/competitors/{competitor_id}/stats",
    pathParams: [
      { name: "competitor_id", type: "string", description: "Competitor UUID (from list_competitors)." },
    ],
    queryParams: [
      { name: "season", type: "integer", description: "Season year (e.g. 2026). Omit for all available." },
    ],
    mockKey: "competitor_stats",
  },
  {
    name: "get_player_game_logs",
    description:
      "Bulk per-game player stat rows (game logs) filtered by player, competitor, or event — the model-training data feed. At least one of player_id / competitor_id / event_id is required. Each row is one player-game with the raw stat JSON. Paginate with cursor.",
    path: "/api/v1/stats/players",
    queryParams: [
      { name: "player_id", type: "string", description: "Player UUID (from list_players)." },
      { name: "competitor_id", type: "string", description: "Competitor UUID (from list_competitors)." },
      { name: "event_id", type: "string", description: "Event UUID (from list_events)." },
      CURSOR,
      LIMIT,
    ],
    mockKey: "player_game_logs",
  },
  {
    name: "download_snapshot",
    description:
      "Download the full live odds board to a file on disk instead of returning it (it is too large for a context window). Needs an API key on the Wizard or Archmage plan. Provide an absolute save_path: a path ending in .gz keeps the gzip; any other path writes decompressed JSON. Pass include_history=true to include each selection's selectionPrice (line movement: each row {observedAt, lastObservedAt, priceAmerican, priceDecimal, dfsMultiplier, suspended (only when true), liquidityTier (exchanges)}, oldest first, one row per run of an unchanged price; costs 5 credits flat instead of 1 — selectionPrice is null without it). Markets carry `phase` (PRE or LIVE) and exchange selections their current `liquidityTier`. Returns the saved path, byte count and ETag. Re-poll cheaply by passing the returned etag: unchanged data returns not_modified without downloading (each variant has its own etag).",
    path: "/api/v1/snapshot",
    localParams: [
      { name: "save_path", type: "string", description: "Absolute file path to write the snapshot to. `.gz` suffix keeps it gzip-compressed; otherwise decompressed JSON is written." },
      { name: "etag", type: "string", description: "Optional: the etag from a previous download. If the board hasn't changed the server returns 304 and nothing is downloaded." },
      { name: "include_history", type: "boolean", description: "true = populate every selection's selectionPrice entries (5 credits flat vs 1). Identical schema either way — selectionPrice is null when false." },
    ],
    mockKey: "snapshot_file",
    remoteSafe: false,
  },
  {
    name: "get_account_usage",
    description:
      "Your API plan and usage: plan tier, per-minute rate limit, monthly usage/cap where metered. Works without a key (shows the effective anonymous plan).",
    path: "/api/v1/account/usage",
    mockKey: "usage",
  },
  {
    name: "list_sportsbooks",
    description:
      "List the sportsbook and DFS source IDs used by SportWizzard. Reference/discovery — call this to learn valid `sportsbook` filter values.",
    path: "/api/v1/sportsbooks",
    mockKey: "sportsbooks",
  },
  {
    name: "list_competitions",
    description:
      "List the competitions currently covered with live markets. Reference/discovery — call this to learn valid `competition` filter values.",
    path: "/api/v1/competitions",
    mockKey: "competitions",
  },
  {
    name: "list_markets",
    description:
      "List the market types SportWizzard supports. Reference/discovery — call this to learn valid `market` filter values.",
    path: "/api/v1/markets",
    mockKey: "markets",
  },
  {
    name: "status",
    description:
      "Check whether the customer data API is responding. This does not report global cache inventory.",
    path: "/api/v1/status",
    mockKey: "status",
  },
];

/**
 * Remote (hosted) variant of download_snapshot: the hosted server cannot write
 * to the CUSTOMER's filesystem, but the customer's agent can. So this variant
 * returns a ready-to-run command templated with the agent's save_path, which
 * calls the keyed snapshot route with the customer's own API key. The bytes
 * never pass through this MCP server or enter the context window.
 */
const REMOTE_SNAPSHOT_TOOL: ToolDef = {
  name: "download_snapshot",
  description:
    "Get a ready-to-run save_command that downloads the full live odds board to the save_path you provide with your own API key (GET /api/v1/snapshot; needs the Wizard or Archmage plan). Run it in your own shell; the file does not pass through this server. Pass include_history=true for the variant with each selection's selectionPrice populated (line movement: each row {observedAt, lastObservedAt, priceAmerican, priceDecimal, dfsMultiplier, suspended (only when true), liquidityTier (exchanges)}, oldest first, one row per run of an unchanged price; selectionPrice is null without it).",
  path: "/api/v1/snapshot",
  localParams: [
    { name: "save_path", type: "string", description: "Absolute file path ON YOUR MACHINE where you intend to save it; used to template save_command. `.gz` suffix keeps gzip; otherwise the command decompresses to JSON." },
    { name: "include_history", type: "boolean", description: "true = populate every selection's selectionPrice. Identical schema either way." },
  ],
  mockKey: "snapshot_file",
  snapshotUrlMode: true,
};

/** The subset of TOOLS exposed over the remote Streamable HTTP transport. */
export const REMOTE_TOOLS: ToolDef[] = TOOLS.filter((t) => t.remoteSafe !== false).concat([
  REMOTE_SNAPSHOT_TOOL,
]);

import { GAME_LIST, GAME_NAMES, type GameName } from "@/lib/games";
import { recordedStatNames } from "@/lib/stat-configs";
import { StatName } from "@/lib/stat-names";
import { isYouTubeThumbnailUrl } from "@/lib/youtube";
import { z } from "zod/v4";

// Marvel Rivals optional stats (expandable stats that can be left empty)
const MARVEL_RIVALS_OPTIONAL_STATS = [
  StatName.MR_TRIPLE_KILL,
  StatName.MR_QUADRA_KILL,
  StatName.MR_PENTA_KILL,
  StatName.MR_HEXA_KILL,
  StatName.MR_HIGHEST_DMG,
  StatName.MR_HIGHEST_DMG_BLOCKED,
  StatName.MR_MOST_HEALING,
  StatName.MR_MOST_ASSISTS,
] as const;

// Session Schema Definitions
const sessionIdSchema = z.number().optional();
const sessionNameSchema = z
  .string()
  .trim()
  .min(1, "Session name is required")
  .max(100)
  .readonly();
// TODO Add logic to surface error since other fields aren't being shown
const YOUTUBE_WATCH_HOSTS = new Set(["www.youtube.com", "youtube.com"]);

/**
 * YouTube video IDs are case-sensitive. Validate the host without
 * lowercasing the URL, or stored session links point at the wrong video.
 */
const sessionUrlSchema = z
  .url("Session URL must be a valid URL")
  .trim()
  .min(1, "Session URL is required")
  .max(100)
  .check((ctx) => {
    try {
      const parsed = new URL(ctx.value);
      const host = parsed.hostname.toLowerCase();
      if (parsed.protocol !== "https:" || !YOUTUBE_WATCH_HOSTS.has(host))
        ctx.issues.push({
          code: "custom",
          input: ctx.value,
          message: "Please paste in a valid youtube url.",
        });
    } catch {
      ctx.issues.push({
        code: "custom",
        input: ctx.value,
        message: "Please paste in a valid youtube url.",
      });
    }
  });
const videoIdSchema = z.string().trim().min(1).readonly();
const dateSchema = z.date({ error: "Date is required" }).readonly();
// Pages render the thumbnail with next/image, which throws for any host that
// isn't allowed in next.config.ts. Only YouTube's image host is.
const thumbnailSchema = z
  .string()
  .trim()
  .min(1)
  .refine(isYouTubeThumbnailUrl, "Thumbnail must be a YouTube image.")
  .readonly();

// ! End of Session Schema Definitions

/**
 * A reference to a player. Identity is the `playerId`; the name is carried
 * for display. Whether a reference is allowed is decided against the
 * session's own `players` (see `formSchema`), not a fixed list of members, so
 * a player added from the admin page works as soon as they exist.
 */
export const playerSchema = z.object({
  playerId: z.int().positive(),
  playerName: z.string().trim().min(1, "Player name is required"),
});
const playersSchema = z
  .array(playerSchema)
  .nonempty("At least one player is required");

// Stat Schema Definitions

// Prisma ids are numbers; the edit/approve pages (and some restored drafts)
// historically stringified them. Coerce so neither path fails validation.
const statIdSchema = z.coerce.number().int().min(1, "StatId is required");

/** A whole-number stat value, stored as its canonical string ("007" -> "7"). */
const numericStatValueSchema = z
  .string()
  .trim()
  .min(1, "Required")
  .regex(/^\d+$/, "Stat value must be a number")
  .transform((val) => String(parseInt(val) || 0));

/**
 * The stats each game's sessions record, by game name. Derived from the stat
 * configs, so a stat added there is accepted here; a session only accepts its
 * own game's stats (see `gameSessionSchema`).
 */
export const GAME_STATS = Object.fromEntries(
  GAME_LIST.map((game) => [game.name, recordedStatNames(game.gameId)]),
) as Record<GameName, StatName[]>;

/** Narrows a stat list to the non-empty tuple `z.literal` asks for. */
const literalOf = (stats: StatName[]) =>
  z.literal(stats as [StatName, ...StatName[]]);

/** A stat line with a whole-number value: every game's except Marvel Rivals'. */
const numericStats = z.object({
  statId: statIdSchema,
  stat: literalOf(
    GAME_NAMES.filter((game) => game !== "Marvel Rivals").flatMap(
      (game) => GAME_STATS[game],
    ),
  ),
  statValue: numericStatValueSchema,
});

/** Like `numericStats`, but the medal stats may be left empty (stored as 0). */
const marvelRivalsStats = z
  .object({
    statId: statIdSchema,
    stat: literalOf(GAME_STATS["Marvel Rivals"]),
    statValue: z.string().trim(),
  })
  .superRefine((data, ctx) => {
    const isOptionalStat = MARVEL_RIVALS_OPTIONAL_STATS.includes(
      data.stat as (typeof MARVEL_RIVALS_OPTIONAL_STATS)[number],
    );

    // If the stat is optional and empty, that's fine - just set to "0"
    if (isOptionalStat && data.statValue === "") {
      return;
    }

    // For required stats or non-empty optional stats, validate
    if (!isOptionalStat && data.statValue === "") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Required",
        path: ["statValue"],
      });
      return;
    }

    // Validate that it's a number
    if (!/^\d+$/.test(data.statValue)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Stat value must be a number",
        path: ["statValue"],
      });
    }
  })
  .transform((data) => ({
    ...data,
    statValue: String(parseInt(data.statValue) || 0),
  }));

// Every stat line the form knows. Which of them a session may use depends on
// its game and is checked in `gameSessionSchema`.
const statSchema = z.discriminatedUnion("stat", [
  numericStats,
  marvelRivalsStats,
]);

// ! End of Stat Schema Definitions

const playerSessionSchema = z.object({
  playerId: z.int(),
  playerSessionName: z.string().trim().min(1),
  playerStats: z
    .array(statSchema)
    .nonempty("At least one player stat is required"),
});

/**
 * A field a vision import read with low confidence. Carried on the match so
 * the server can save it for the admin review queue when the session is
 * created. It is a warning only and never fails validation.
 */
export const visionFlagSchema = z.object({
  playerId: z.int(),
  /** A StatName, or PLAYER_NAME_FIELD for the row's name. */
  field: z.string().min(1),
  /** The value as imported, so a field the admin already fixed is dropped. */
  value: z.string(),
  confidence: z.number().min(0).max(1),
});

export type VisionFlag = z.infer<typeof visionFlagSchema>;

const matchSchema = z.object({
  /**
   * The stored match this one edits; absent for a match added in the form.
   * An edit recreates match rows, so this is how open vision flags follow
   * their match to its new id (see `reconcileVisionFlags`).
   */
  matchId: z.int().positive().optional(),
  visionFlags: z.array(visionFlagSchema).optional(),
  matchWinners: z
    .array(playerSchema)
    .nonempty("At least one match winner is required"),
  playerSessions: z
    .array(playerSessionSchema)
    .nonempty("At least one player session is required"),
});

// `matches` is added per game by `gameSessionSchema`.
const setSchema = z.object({
  setId: z.int(),
  setWinners: z
    .array(playerSchema)
    .nonempty("At least one set winner is required"),
});

// Fields every game shares; `game` and `sets` come from `gameSessionSchema`.
const baseSessionSchema = z.object({
  sessionId: sessionIdSchema,
  sessionName: sessionNameSchema,
  sessionUrl: sessionUrlSchema,
  videoId: videoIdSchema,
  date: dateSchema,
  thumbnail: thumbnailSchema,
  players: playersSchema,
  // Entered manually by admins; may be empty (a day with no recorded winner).
  dayWinners: z.array(playerSchema),
});

// Game specific rules

type MatchValues = z.infer<typeof matchSchema>;
type MatchIssue = { message: string; path?: PropertyKey[] };

/** What is wrong with a match under one game's rules; empty when it is valid. */
type MatchRule = (match: MatchValues) => MatchIssue[];

/** Every value a match records for `stat`, with the player it belongs to. */
const statValues = (match: MatchValues, stat: StatName) =>
  match.playerSessions.flatMap((ps) =>
    ps.playerStats
      .filter((playerStat) => playerStat.stat === stat)
      .map((playerStat) => ({
        playerId: ps.playerId,
        value: playerStat.statValue,
      })),
  );

const rocketLeagueMatchRule: MatchRule = (match) => {
  let winningTeam = 0;
  let losingTeam = 0;
  for (const { playerId, value } of statValues(match, StatName.RL_GOALS)) {
    const goals = Number(value) || 0;
    if (match.matchWinners.some((mw) => mw.playerId === playerId))
      winningTeam += goals;
    else losingTeam += goals;
  }

  return winningTeam <= losingTeam
    ? [{ message: "Winning team must have more goals than losing team." }]
    : [];
};

const marioKart8MatchRule: MatchRule = (match) => {
  const issues: MatchIssue[] = [];
  if (match.matchWinners.length !== 1)
    issues.push({ message: "A match must have exactly one winner." });

  const positions = statValues(match, StatName.MK8_POS).map((stat) => ({
    playerId: stat.playerId,
    position: parseInt(stat.value),
  }));
  const firstPlace = positions.filter((p) => p.position === 1);
  // Unreadable places are stored as "0" for the admin to fill in. 0 is below
  // MK8_POS min (1) and would beat 1st on a lowest-wins comparison, so it
  // sits out — same rule as pickWinners / canWin.
  const readable = positions.filter(
    (p) => Number.isFinite(p.position) && p.position >= 1,
  );
  const best = readable.reduce(
    (best, current) => (current.position < best.position ? current : best),
    { playerId: 0, position: Infinity },
  );

  if (firstPlace.length > 1)
    issues.push({ message: "There can be only one 1st place player." });
  if (
    readable.length > 0 &&
    best.playerId !== match.matchWinners.at(0)?.playerId
  )
    issues.push({
      message:
        "The 1st place player and match winner must have the highest position.",
    });
  return issues;
};

const codMatchRule: MatchRule = (match) => {
  const issues: MatchIssue[] = [];
  const path = ["matchWinners"];
  if (match.matchWinners.length !== 1)
    issues.push({ message: "A match must have exactly one winner.", path });

  const winnerId = match.matchWinners.at(0)?.playerId;
  const scores = statValues(match, StatName.COD_SCORE).map((stat) => ({
    playerId: stat.playerId,
    score: parseInt(stat.value) || 0,
  }));
  const highestScore = Math.max(0, ...scores.map((s) => s.score));
  const winnerScore = scores.findLast((s) => s.playerId === winnerId)?.score;
  const firstPlace = statValues(match, StatName.COD_POS)
    .filter((stat) => parseInt(stat.value) === 1)
    .map((stat) => stat.playerId);

  if (firstPlace.length > 1)
    issues.push({ message: "There can be only one 1st place player." });
  if ((winnerScore ?? 0) < highestScore)
    issues.push({
      message: "The match winner must have the highest score.",
      path,
    });
  if (!firstPlace.includes(winnerId || Infinity))
    issues.push({ message: "The match winner must be in first place.", path });
  return issues;
};

type GameRules = {
  /** Checks each match once its fields are valid. */
  matchRule?: MatchRule;
  /** A match may be recorded with no winner. */
  matchWinnersOptional?: boolean;
};

/**
 * What each game requires of a match. Games are keyed by their name in the
 * database (see the game registry), and every game needs an entry.
 */
const GAME_RULES: Record<GameName, GameRules> = {
  "Call of Duty": { matchRule: codMatchRule },
  "Rocket League": { matchRule: rocketLeagueMatchRule },
  "Mario Kart 8": { matchRule: marioKart8MatchRule },
  "Lethal Company": {},
  SpeedRunners: {},
  "Marvel Rivals": { matchWinnersOptional: true },
};

/** Flags every stat line that belongs to a different game. */
const foreignStats = (game: GameName, match: MatchValues): MatchIssue[] => {
  const allowed = GAME_STATS[game];
  return match.playerSessions.flatMap((ps, playerIndex) =>
    ps.playerStats.flatMap(({ stat }, statIndex) =>
      allowed.includes(stat)
        ? []
        : [
            {
              message: `${stat} is not a ${game} stat.`,
              path: ["playerSessions", playerIndex, "playerStats", statIndex],
            },
          ],
    ),
  );
};

/** The session schema for one game: the base fields plus that game's rules. */
const gameSessionSchema = <Game extends GameName>(game: Game) => {
  const { matchRule, matchWinnersOptional } = GAME_RULES[game];

  const match = matchWinnersOptional
    ? matchSchema.extend({ matchWinners: z.array(playerSchema) })
    : matchSchema;
  const checkedMatch = match.check((ctx) => {
    const issues = [
      ...foreignStats(game, ctx.value),
      ...(matchRule?.(ctx.value) ?? []),
    ];
    // Zod prepends the parent path in place, so each issue gets its own.
    for (const { message, path } of issues)
      ctx.issues.push({
        code: "custom",
        input: ctx.value,
        message,
        ...(path && { path: [...path] }),
      });
  });

  return baseSessionSchema.extend({
    game: z.literal(game),
    sets: z
      .array(
        setSchema.extend({
          matches: z
            .array(checkedMatch)
            .nonempty("At least one match is required"),
        }),
      )
      .nonempty("At least one set is required"),
  });
};

// ! End of Game specific schemas

// Combined schema with discriminated union
// One schema per game in the registry, told apart by `game`.
const [firstGame, ...otherGames] = GAME_NAMES.map(gameSessionSchema);

export const formSchema = z
  .discriminatedUnion("game", [firstGame, ...otherGames])
  // Everyone the session mentions must be one of its players, by playerId.
  .check((ctx) => {
    const { players, dayWinners, sets } = ctx.value;
    const sessionPlayers = new Map(
      players.map((player) => [player.playerId, player.playerName]),
    );
    const notASessionPlayer = (name: string, path: PropertyKey[]) =>
      ctx.issues.push({
        code: "custom",
        message: `${name} is not a session player`,
        input: ctx.value,
        path,
      });
    // A winner must also carry the name the session knows that player by.
    const checkWinners = (
      winners: z.infer<typeof playerSchema>[],
      path: PropertyKey[],
    ) =>
      winners.forEach((winner, index) => {
        if (sessionPlayers.get(winner.playerId) !== winner.playerName)
          notASessionPlayer(winner.playerName, [...path, index]);
      });

    checkWinners(dayWinners, ["dayWinners"]);
    sets.forEach((set, setIndex) => {
      const setPath = ["sets", setIndex];
      checkWinners(set.setWinners, [...setPath, "setWinners"]);

      set.matches.forEach((match, matchIndex) => {
        const matchPath = [...setPath, "matches", matchIndex];
        checkWinners(match.matchWinners, [...matchPath, "matchWinners"]);

        match.playerSessions.forEach((playerSession, index) => {
          if (!sessionPlayers.has(playerSession.playerId))
            notASessionPlayer(playerSession.playerSessionName, [
              ...matchPath,
              "playerSessions",
              index,
            ]);
        });
      });
    });
  });

// Define types based on the Zod schema
export type FormValues = z.infer<typeof formSchema>;

export type Match = FormValues["sets"][number]["matches"][number];

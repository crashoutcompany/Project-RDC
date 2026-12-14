import type { Prisma } from "@/generated/prisma/client";
import { handlePrismaOperation } from "prisma/db";
import { stillHoldsRead } from "@/lib/vision/import-flags";

/** Open and rejected vision flags on one session, for the approve page warning. */
export const getVisionFlagCounts = async (sessionId: number) => {
  const res = await handlePrismaOperation((prisma) =>
    prisma.visionImportFlag.findMany({
      where: { sessionId, status: { in: ["PENDING", "REJECTED"] } },
      select: { status: true },
    }),
  );
  const flags = res.success ? res.data : [];
  return {
    pending: flags.filter((flag) => flag.status === "PENDING").length,
    rejected: flags.filter((flag) => flag.status === "REJECTED").length,
  };
};

/** What a flag check needs of a match: its winners and each player's stats. */
export const flagMatchSelect = {
  matchId: true,
  matchWinners: { select: { playerId: true } },
  playerSessions: {
    select: {
      playerSessionId: true,
      playerId: true,
      playerStats: {
        select: { value: true, gameStat: { select: { statName: true } } },
      },
    },
  },
} satisfies Prisma.MatchSelect;

export type FlagMatch = Prisma.MatchGetPayload<{
  select: typeof flagMatchSelect;
}>;

/** A player's stats in a match, or undefined when they aren't in it. */
export const statsIn = (match: FlagMatch | undefined, playerId: number) =>
  match?.playerSessions
    .find((ps) => ps.playerId === playerId)
    ?.playerStats.map((stat) => ({
      statName: stat.gameStat.statName,
      value: stat.value,
    }));

/**
 * Run after an edit recreates a session's matches. Each open or rejected flag
 * follows its match: it keeps its id if the match wasn't rewritten, moves to
 * the new id in `remap` (old id -> new id, from the edit form's match ids)
 * if it was, and is deleted if its match is gone. A flag whose field no longer
 * holds the value vision read is deleted too: the edit changed it, so a
 * rejected field is fixed and an open one has nothing left to review.
 * Confirmed and corrected flags are history and stay as they are.
 */
export async function reconcileVisionFlags(
  tx: Prisma.TransactionClient,
  sessionId: number,
  remap: Map<number, number>,
) {
  const flags = await tx.visionImportFlag.findMany({
    where: { sessionId, status: { in: ["PENDING", "REJECTED"] } },
    select: {
      id: true,
      matchId: true,
      playerId: true,
      field: true,
      readValue: true,
    },
  });
  if (flags.length === 0) return;

  const matches = new Map(
    (
      await tx.match.findMany({
        where: { set: { sessionId } },
        select: flagMatchSelect,
      })
    ).map((match) => [match.matchId, match]),
  );

  const stale: number[] = [];
  const moves = new Map<number, number[]>();
  for (const flag of flags) {
    // An id still in the session is a match the edit left alone. Only a
    // deleted id is remapped, so a proposal can't move a flag off a live match.
    const matchId = matches.has(flag.matchId)
      ? flag.matchId
      : remap.get(flag.matchId);
    const match = matchId === undefined ? undefined : matches.get(matchId);
    if (!match || !stillHoldsRead(flag, statsIn(match, flag.playerId)))
      stale.push(flag.id);
    else if (matchId !== flag.matchId)
      moves.set(match.matchId, [...(moves.get(match.matchId) ?? []), flag.id]);
  }

  if (stale.length > 0)
    await tx.visionImportFlag.deleteMany({ where: { id: { in: stale } } });
  // One update per new match; they touch disjoint rows, so order doesn't matter.
  await Promise.all(
    [...moves].map(([matchId, ids]) =>
      tx.visionImportFlag.updateMany({
        where: { id: { in: ids } },
        data: { matchId },
      }),
    ),
  );
}

/**
 * "Set 2, match 1" for each match id of the given sessions, numbered the way
 * the session form shows them (sets by setId, matches by matchId).
 */
export async function matchPositions(
  prisma: Prisma.TransactionClient,
  sessionIds: number[],
) {
  const sets = await prisma.gameSet.findMany({
    where: { sessionId: { in: sessionIds } },
    orderBy: { setId: "asc" },
    select: {
      sessionId: true,
      matches: { orderBy: { matchId: "asc" }, select: { matchId: true } },
    },
  });
  const positions = new Map<number, string>();
  const setCount = new Map<number, number>();
  for (const set of sets) {
    const setNumber = (setCount.get(set.sessionId) ?? 0) + 1;
    setCount.set(set.sessionId, setNumber);
    set.matches.forEach(({ matchId }, index) =>
      positions.set(matchId, `Set ${setNumber}, match ${index + 1}`),
    );
  }
  return positions;
}

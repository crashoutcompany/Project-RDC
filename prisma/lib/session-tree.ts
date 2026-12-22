import type { Prisma } from "@/generated/prisma/client";
import { reconcileVisionFlags } from "./vision-flags";

type PlayerRef = { playerId: number };

/** A submitted stat row. Stored edit proposals may carry a stringified id. */
export type StatInput = {
  statId?: number | string;
  stat?: string;
  statValue: string;
};

export type MatchInput = {
  /** The stored match an edit is replacing; lets vision flags follow it. */
  matchId?: number;
  matchWinners?: PlayerRef[];
  playerSessions?: { playerId: number; playerStats?: StatInput[] }[];
};

export type SetInput = {
  setId: number;
  setWinners?: PlayerRef[];
  matches?: MatchInput[];
};

/** The session the tree hangs off. `date` is stamped on every player stat. */
export type SessionRef = { sessionId: number; gameId: number; date: Date };

type GameStatRef = { statId: number; statName: string };

/** Large sessions outlast Prisma's default 5s interactive transaction timeout. */
export const SESSION_TX_OPTIONS = { timeout: 30_000, maxWait: 10_000 };

const toRefs = (players: PlayerRef[] = []) =>
  players.map(({ playerId }) => ({ playerId }));

/**
 * The one rule for turning a submitted stat into a `GameStat` id.
 *
 * A stat id is used only when it belongs to this game and agrees with the
 * submitted stat name; otherwise the name is looked up among the game's
 * stats. Ids from another game, stale ids, and ids the vision import took
 * from the static stat table are therefore never written as-is.
 */
export function resolveStatId(
  gameStats: GameStatRef[],
  { statId, stat }: Pick<StatInput, "statId" | "stat">,
): number {
  const byId = gameStats.find((gs) => gs.statId === Number(statId));
  if (byId && (!stat || byId.statName === stat)) return byId.statId;

  const byName = stat && gameStats.find((gs) => gs.statName === stat);
  if (byName) return byName.statId;

  throw new Error(`GameStat not found: ${stat ?? statId}`);
}

/**
 * Checks everything the tree references before any row is written, so a bad
 * submission fails with a clear message instead of midway through the write.
 */
async function loadGameStats(
  tx: Prisma.TransactionClient,
  session: SessionRef,
  sets: SetInput[],
): Promise<GameStatRef[]> {
  const matches = sets.flatMap((set) => set.matches ?? []);
  const playerSessions = matches.flatMap((m) => m.playerSessions ?? []);

  const gameStats = await tx.gameStat.findMany({
    where: { gameId: session.gameId },
    select: { statId: true, statName: true },
  });
  for (const ps of playerSessions)
    for (const stat of ps.playerStats ?? []) resolveStatId(gameStats, stat);

  const playerIds = new Set([
    ...playerSessions.map((ps) => ps.playerId),
    ...sets.flatMap((set) => set.setWinners ?? []).map((p) => p.playerId),
    ...matches.flatMap((m) => m.matchWinners ?? []).map((p) => p.playerId),
  ]);
  const known = new Set(
    (
      await tx.player.findMany({
        where: { playerId: { in: [...playerIds] } },
        select: { playerId: true },
      })
    ).map((p) => p.playerId),
  );
  for (const playerId of playerIds)
    if (!known.has(playerId)) throw new Error(`Player not found: ${playerId}`);

  return gameStats;
}

/**
 * Creates a set's matches and player sessions. Returns their stat rows for
 * the caller to insert in one batch, and the new match ids in input order.
 */
async function createMatches(
  tx: Prisma.TransactionClient,
  session: SessionRef,
  setId: number,
  matches: MatchInput[],
  gameStats: GameStatRef[],
) {
  const stats: Prisma.PlayerStatCreateManyInput[] = [];
  const matchIds: number[] = [];
  for (const match of matches) {
    const { matchId } = await tx.match.create({
      data: { setId, matchWinners: { connect: toRefs(match.matchWinners) } },
    });
    matchIds.push(matchId);

    for (const ps of match.playerSessions ?? []) {
      const { playerSessionId } = await tx.playerSession.create({
        data: {
          playerId: ps.playerId,
          sessionId: session.sessionId,
          matchId,
          setId,
        },
      });

      for (const stat of ps.playerStats ?? [])
        stats.push({
          playerId: ps.playerId,
          gameId: session.gameId,
          playerSessionId,
          statId: resolveStatId(gameStats, stat),
          value: stat.statValue,
          date: session.date,
        });
    }
  }
  return { stats, matchIds };
}

/** True when the proposal maps 1:1 onto the session's existing sets. */
function matchesExistingSets(existingSetIds: number[], sets: SetInput[]) {
  const existing = new Set(existingSetIds);
  const proposed = new Set(sets.map((set) => set.setId));
  return (
    sets.length === existingSetIds.length &&
    proposed.size === sets.length &&
    [...proposed].every((id) => existing.has(id))
  );
}

/**
 * Writes a session's set > match > playerSession > playerStat tree. Must run
 * inside a transaction: the tree is validated first, then written in order.
 *
 * New sessions pass no options and every set is created. Edits pass the
 * session's current set ids as `replacingSetIds`: a proposal that maps 1:1
 * onto them keeps the sets and rebuilds their winners and matches; a bare
 * structural change (sets added, removed or swapped, with no `onlySetIds`)
 * deletes every set and recreates them, so no proposed set is silently skipped.
 *
 * Edits also move open vision flags to their match's new id, or drop the
 * ones whose match or field changed (see `reconcileVisionFlags`). Returns the
 * new match ids by position in `sets`, so a new session can place its flags.
 *
 * `onlySetIds` is the sets an edit actually changed. Those are patched (or
 * created, if the id is new) and every other live set is left untouched, even
 * when the live session has gained or lost sets since the proposal was stored.
 * A stale one-set edit therefore cannot delete a set a newer approved edit added.
 *
 * `removedSetIds` is the sets this edit dropped — ids the form loaded that
 * are no longer in the proposal. Those are deleted if they still exist. A set
 * added by a newer edit is not in this list, so it survives. Without it, a
 * field-array remove never produces `dirtyFields.sets === true`, `onlySetIds`
 * names only the sets that shifted into a dirty index, and the removed set
 * would stay.
 *
 * A named id that appears twice in the proposal is an add that reused a live
 * set id (the form used the set count instead of max+1). The last copy is the
 * added set and is created; updating the live row would replace its matches.
 */
export async function writeSessionTree(
  tx: Prisma.TransactionClient,
  session: SessionRef,
  sets: SetInput[],
  {
    replacingSetIds,
    onlySetIds,
    removedSetIds,
  }: {
    replacingSetIds?: number[];
    onlySetIds?: number[];
    removedSetIds?: number[];
  } = {},
) {
  const existing = new Set(replacingSetIds ?? []);
  const toUpdate: SetInput[] = [];
  const toCreate: SetInput[] = [];
  let deleteAll = false;

  if (!replacingSetIds) toCreate.push(...sets);
  else if (onlySetIds) {
    const idCount = new Map<number, number>();
    for (const set of sets)
      idCount.set(set.setId, (idCount.get(set.setId) ?? 0) + 1);

    const named: SetInput[] = [];
    for (const id of new Set(onlySetIds)) {
      const added = sets.filter((set) => set.setId === id).at(-1);
      if (added) named.push(added);
    }

    for (const set of named)
      if (existing.has(set.setId) && idCount.get(set.setId) === 1)
        toUpdate.push(set);
      else toCreate.push(set);
  } else if (matchesExistingSets(replacingSetIds, sets)) toUpdate.push(...sets);
  else {
    deleteAll = true;
    toCreate.push(...sets);
  }

  const toWrite = [...toUpdate, ...toCreate];
  const gameStats = await loadGameStats(tx, session, toWrite);
  // Every stat of the session goes in with one insert at the end, instead of
  // one round trip per player per match.
  const stats: Prisma.PlayerStatCreateManyInput[] = [];
  // New match ids by position in `sets`; undefined for a set left untouched.
  const matchIds: (number[] | undefined)[] = sets.map(() => undefined);
  // Each replaced match's old id -> its new id, for moving vision flags.
  const remap = new Map<number, number>();
  const createMatchesOf = async (set: SetInput, setId: number) => {
    const matches = set.matches ?? [];
    const created = await createMatches(tx, session, setId, matches, gameStats);
    stats.push(...created.stats);
    matchIds[sets.indexOf(set)] = created.matchIds;
    matches.forEach((match, index) => {
      if (match.matchId) remap.set(match.matchId, created.matchIds[index]);
    });
  };

  if (deleteAll)
    await tx.gameSet.deleteMany({ where: { sessionId: session.sessionId } });
  else if (removedSetIds?.length) {
    const gone = removedSetIds.filter((id) => existing.has(id));
    if (gone.length > 0)
      await tx.gameSet.deleteMany({
        where: { sessionId: session.sessionId, setId: { in: gone } },
      });
  }

  for (const set of toUpdate) {
    await tx.gameSet.update({
      where: { setId: set.setId },
      data: { setWinners: { set: toRefs(set.setWinners) } },
    });
    await tx.match.deleteMany({ where: { setId: set.setId } });
    await createMatchesOf(set, set.setId);
  }

  for (const set of toCreate) {
    const { setId } = await tx.gameSet.create({
      data: { sessionId: session.sessionId },
    });
    const setWinners = toRefs(set.setWinners);
    if (setWinners.length > 0)
      await tx.gameSet.update({
        where: { setId },
        data: { setWinners: { connect: setWinners } },
      });
    await createMatchesOf(set, setId);
  }

  if (stats.length > 0) await tx.playerStat.createMany({ data: stats });

  // An edit recreated this session's matches: move open vision flags to
  // their match's new id, or drop them. New sessions save their flags after.
  if (replacingSetIds) await reconcileVisionFlags(tx, session.sessionId, remap);
  return { matchIds };
}

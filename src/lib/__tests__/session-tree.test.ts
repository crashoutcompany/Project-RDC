import { vi } from "vitest";
import prisma from "prisma/db";
import type { Prisma } from "@/generated/prisma/client";
import {
  resolveStatId,
  writeSessionTree,
  type SetInput,
} from "prisma/lib/session-tree";

const db = vi.mocked(prisma, { deep: true });
const tx = prisma as unknown as Prisma.TransactionClient;

const GAME_STATS = [
  { statId: 101, statName: "RL_GOALS" },
  { statId: 102, statName: "RL_SAVES" },
];
const SESSION = { sessionId: 10, gameId: 3, date: new Date("2025-03-01") };

const player = (playerId: number, goals: string, saves: string) => ({
  playerId,
  playerStats: [
    { statId: 101, stat: "RL_GOALS", statValue: goals },
    { statId: 102, stat: "RL_SAVES", statValue: saves },
  ],
});

const set = (setId: number, winnerId = 1): SetInput => ({
  setId,
  setWinners: [{ playerId: winnerId }],
  matches: [
    {
      matchWinners: [{ playerId: winnerId }],
      playerSessions: [player(1, "3", "1"), player(2, "1", "4")],
    },
  ],
});

/** Hands out increasing ids so parent/child links can be asserted. */
const sequence = (key: string, start: number) => {
  let next = start;
  return (() => Promise.resolve({ [key]: next++ })) as never;
};

beforeEach(() => {
  db.gameStat.findMany.mockResolvedValue(GAME_STATS as never);
  db.player.findMany.mockResolvedValue([{ playerId: 1 }, { playerId: 2 }] as never);
  db.gameSet.create.mockImplementation(sequence("setId", 20));
  db.match.create.mockImplementation(sequence("matchId", 30));
  db.playerSession.create.mockImplementation(sequence("playerSessionId", 40));
});

describe("resolveStatId", () => {
  it("uses the submitted id when it is the game's stat of that name", () => {
    expect(resolveStatId(GAME_STATS, { statId: 102, stat: "RL_SAVES" })).toBe(102);
  });

  it("accepts the stringified ids stored by older edit proposals", () => {
    expect(resolveStatId(GAME_STATS, { statId: "101", stat: "RL_GOALS" })).toBe(101);
  });

  it("looks the stat up by name when the id is not one of the game's stats", () => {
    expect(resolveStatId(GAME_STATS, { statId: 7, stat: "RL_SAVES" })).toBe(102);
  });

  it("lets the name win when the id points at a different stat of the game", () => {
    expect(resolveStatId(GAME_STATS, { statId: 101, stat: "RL_SAVES" })).toBe(102);
  });

  it("accepts a valid id on its own when no name was stored", () => {
    expect(resolveStatId(GAME_STATS, { statId: 101 })).toBe(101);
  });

  it.each([
    ["an unknown name", { statId: 101, stat: "COD_KILLS" }],
    ["an unknown id with no name", { statId: 7 }],
    ["neither", {}],
  ])("throws for %s", (_label, stat) => {
    expect(() => resolveStatId(GAME_STATS, stat)).toThrow("GameStat not found");
  });
});

describe("writeSessionTree", () => {
  it("creates every set, match, player session and stat under its parent", async () => {
    await writeSessionTree(tx, SESSION, [set(1), set(2, 2)]);

    expect(db.gameStat.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { gameId: 3 } }),
    );
    expect(db.gameSet.create.mock.calls).toEqual([
      [{ data: { sessionId: 10 } }],
      [{ data: { sessionId: 10 } }],
    ]);
    expect(db.gameSet.update.mock.calls).toEqual([
      [{ where: { setId: 20 }, data: { setWinners: { connect: [{ playerId: 1 }] } } }],
      [{ where: { setId: 21 }, data: { setWinners: { connect: [{ playerId: 2 }] } } }],
    ]);
    expect(db.match.create.mock.calls).toEqual([
      [{ data: { setId: 20, matchWinners: { connect: [{ playerId: 1 }] } } }],
      [{ data: { setId: 21, matchWinners: { connect: [{ playerId: 2 }] } } }],
    ]);
    expect(db.playerSession.create.mock.calls.map(([arg]) => arg.data)).toEqual([
      { playerId: 1, sessionId: 10, matchId: 30, setId: 20 },
      { playerId: 2, sessionId: 10, matchId: 30, setId: 20 },
      { playerId: 1, sessionId: 10, matchId: 31, setId: 21 },
      { playerId: 2, sessionId: 10, matchId: 31, setId: 21 },
    ]);

    const stat = (playerId: number, playerSessionId: number, statId: number, value: string) => ({
      playerId,
      gameId: 3,
      playerSessionId,
      statId,
      value,
      date: SESSION.date,
    });
    // Every stat of the session goes in with a single insert.
    expect(db.playerStat.createMany.mock.calls.map(([arg]) => arg?.data)).toEqual([
      [
        stat(1, 40, 101, "3"),
        stat(1, 40, 102, "1"),
        stat(2, 41, 101, "1"),
        stat(2, 41, 102, "4"),
        stat(1, 42, 101, "3"),
        stat(1, 42, 102, "1"),
        stat(2, 43, 101, "1"),
        stat(2, 43, 102, "4"),
      ],
    ]);
    expect(db.gameSet.deleteMany).not.toHaveBeenCalled();
    expect(db.match.deleteMany).not.toHaveBeenCalled();
  });

  it("resolves stale stat ids by name before writing them", async () => {
    const stale = set(1);
    stale.matches![0].playerSessions = [
      { playerId: 1, playerStats: [{ statId: 1, stat: "RL_SAVES", statValue: "9" }] },
    ];

    await writeSessionTree(tx, SESSION, [stale]);

    expect(db.playerStat.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ statId: 102, value: "9" })],
    });
  });

  it("writes nothing when any stat is not defined for the game", async () => {
    const bad = set(2);
    bad.matches![0].playerSessions![1].playerStats![0].stat = "COD_KILLS";

    await expect(writeSessionTree(tx, SESSION, [set(1), bad])).rejects.toThrow(
      "GameStat not found: COD_KILLS",
    );

    expect(db.gameSet.create).not.toHaveBeenCalled();
    expect(db.playerStat.createMany).not.toHaveBeenCalled();
  });

  it.each([
    ["player session", (s: SetInput) => (s.matches![0].playerSessions![0].playerId = 9)],
    ["set winner", (s: SetInput) => (s.setWinners = [{ playerId: 9 }])],
    ["match winner", (s: SetInput) => (s.matches![0].matchWinners = [{ playerId: 9 }])],
  ])("writes nothing when a %s references an unknown player", async (_label, mutate) => {
    const bad = set(1);
    mutate(bad);

    await expect(writeSessionTree(tx, SESSION, [bad])).rejects.toThrow("Player not found: 9");

    expect(db.gameSet.create).not.toHaveBeenCalled();
    expect(db.gameSet.update).not.toHaveBeenCalled();
  });

  it("tolerates matches with no winners and players with no stats", async () => {
    await writeSessionTree(tx, SESSION, [
      { setId: 1, matches: [{ playerSessions: [{ playerId: 1 }] }] },
    ]);

    expect(db.gameSet.update).not.toHaveBeenCalled();
    expect(db.match.create).toHaveBeenCalledWith({
      data: { setId: 20, matchWinners: { connect: [] } },
    });
    expect(db.playerSession.create).toHaveBeenCalledTimes(1);
    expect(db.playerStat.createMany).not.toHaveBeenCalled();
  });

  describe("replacing an existing tree", () => {
    it("keeps the sets and rebuilds their winners and matches when the proposal maps 1:1", async () => {
      await writeSessionTree(tx, SESSION, [set(5, 2), set(6)], { replacingSetIds: [6, 5] });

      expect(db.gameSet.deleteMany).not.toHaveBeenCalled();
      expect(db.gameSet.create).not.toHaveBeenCalled();
      expect(db.gameSet.update.mock.calls).toEqual([
        [{ where: { setId: 5 }, data: { setWinners: { set: [{ playerId: 2 }] } } }],
        [{ where: { setId: 6 }, data: { setWinners: { set: [{ playerId: 1 }] } } }],
      ]);
      expect(db.match.deleteMany.mock.calls).toEqual([
        [{ where: { setId: 5 } }],
        [{ where: { setId: 6 } }],
      ]);
      expect(db.match.create.mock.calls.map(([arg]) => arg.data.setId)).toEqual([5, 6]);
      expect(db.playerStat.createMany).toHaveBeenCalledTimes(1);
      expect(db.playerStat.createMany.mock.calls[0][0]?.data).toHaveLength(8);
    });

    it("rewrites only the named sets when the proposal maps 1:1", async () => {
      await writeSessionTree(tx, SESSION, [set(5, 2), set(6, 2)], {
        replacingSetIds: [5, 6],
        onlySetIds: [6],
      });

      expect(db.gameSet.update.mock.calls).toEqual([
        [{ where: { setId: 6 }, data: { setWinners: { set: [{ playerId: 2 }] } } }],
      ]);
      expect(db.match.deleteMany.mock.calls).toEqual([[{ where: { setId: 6 } }]]);
      expect(db.match.create.mock.calls.map(([arg]) => arg.data.setId)).toEqual([6]);
      expect(db.playerStat.createMany.mock.calls[0][0]?.data).toHaveLength(4);
    });

    it("writes nothing when no set is named", async () => {
      await writeSessionTree(tx, SESSION, [set(5), set(6)], {
        replacingSetIds: [5, 6],
        onlySetIds: [],
      });

      expect(db.gameSet.update).not.toHaveBeenCalled();
      expect(db.match.deleteMany).not.toHaveBeenCalled();
      expect(db.playerStat.createMany).not.toHaveBeenCalled();
    });

    it("does not validate sets it leaves alone", async () => {
      // Player 2 no longer exists, but only set 6 (player 1 only) is rewritten.
      db.player.findMany.mockResolvedValue([{ playerId: 1 }] as never);
      const onlyMark: SetInput = {
        setId: 6,
        setWinners: [{ playerId: 1 }],
        matches: [{ matchWinners: [{ playerId: 1 }], playerSessions: [player(1, "3", "1")] }],
      };

      await writeSessionTree(tx, SESSION, [set(5), onlyMark], {
        replacingSetIds: [5, 6],
        onlySetIds: [6],
      });

      expect(db.match.deleteMany.mock.calls).toEqual([[{ where: { setId: 6 } }]]);
    });

    it("patches only the named set when the proposal also carries an unnamed set", async () => {
      // onlySetIds wins over a structural mismatch: set 6 is in the proposal
      // but not named, so it is neither created nor a reason to replace set 5.
      await writeSessionTree(tx, SESSION, [set(5), set(6)], {
        replacingSetIds: [5],
        onlySetIds: [5],
      });

      expect(db.gameSet.deleteMany).not.toHaveBeenCalled();
      expect(db.gameSet.create).not.toHaveBeenCalled();
      expect(db.gameSet.update.mock.calls).toEqual([
        [{ where: { setId: 5 }, data: { setWinners: { set: [{ playerId: 1 }] } } }],
      ]);
      expect(db.match.deleteMany.mock.calls).toEqual([[{ where: { setId: 5 } }]]);
    });

    it("rewrites only the named set when the live session has gained extra sets", async () => {
      // A stale one-set edit must not delete a set a newer approved edit added.
      await writeSessionTree(tx, SESSION, [set(5, 2), set(6)], {
        replacingSetIds: [5, 6, 7],
        onlySetIds: [5],
      });

      expect(db.gameSet.deleteMany).not.toHaveBeenCalled();
      expect(db.gameSet.create).not.toHaveBeenCalled();
      expect(db.gameSet.update.mock.calls).toEqual([
        [{ where: { setId: 5 }, data: { setWinners: { set: [{ playerId: 2 }] } } }],
      ]);
      expect(db.match.deleteMany.mock.calls).toEqual([[{ where: { setId: 5 } }]]);
    });

    it("deletes removed sets without touching extra live sets", async () => {
      // RHF reports the set that shifted into the removed index as dirty, so
      // onlySetIds names 7; 6 is the one the editor dropped; 8 was added later.
      await writeSessionTree(tx, SESSION, [set(5), set(7)], {
        replacingSetIds: [5, 6, 7, 8],
        onlySetIds: [7],
        removedSetIds: [6],
      });

      expect(db.gameSet.deleteMany).toHaveBeenCalledWith({
        where: { sessionId: 10, setId: { in: [6] } },
      });
      expect(db.gameSet.update.mock.calls).toEqual([
        [{ where: { setId: 7 }, data: { setWinners: { set: [{ playerId: 1 }] } } }],
      ]);
      expect(db.match.deleteMany.mock.calls).toEqual([[{ where: { setId: 7 } }]]);
    });

    it("deletes a removed last set when no remaining set is named", async () => {
      await writeSessionTree(tx, SESSION, [set(5), set(6)], {
        replacingSetIds: [5, 6, 7],
        onlySetIds: [],
        removedSetIds: [7],
      });

      expect(db.gameSet.deleteMany).toHaveBeenCalledWith({
        where: { sessionId: 10, setId: { in: [7] } },
      });
      expect(db.gameSet.update).not.toHaveBeenCalled();
      expect(db.match.deleteMany).not.toHaveBeenCalled();
    });

    it("does not delete a removed id that is no longer live", async () => {
      await writeSessionTree(tx, SESSION, [set(5)], {
        replacingSetIds: [5],
        onlySetIds: [],
        removedSetIds: [6],
      });

      expect(db.gameSet.deleteMany).not.toHaveBeenCalled();
    });

    it("creates a newly named set without deleting the others", async () => {
      await writeSessionTree(tx, SESSION, [set(5), set(99, 2)], {
        replacingSetIds: [5],
        onlySetIds: [99],
      });

      expect(db.gameSet.deleteMany).not.toHaveBeenCalled();
      expect(db.gameSet.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ where: { setId: 5 } }),
      );
      expect(db.gameSet.create).toHaveBeenCalledTimes(1);
      expect(db.match.create.mock.calls.map(([arg]) => arg.data.setId)).toEqual([20]);
    });

    it("creates an added set that reused a live id instead of overwriting that set", async () => {
      // Form used set count+1, so the new set collided with live set 3.
      const added = set(3, 2);
      await writeSessionTree(tx, SESSION, [set(3), set(4), added], {
        replacingSetIds: [3, 4],
        onlySetIds: [3],
      });

      expect(db.gameSet.deleteMany).not.toHaveBeenCalled();
      expect(db.match.deleteMany).not.toHaveBeenCalled();
      expect(db.gameSet.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ where: { setId: 3 } }),
      );
      expect(db.gameSet.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ where: { setId: 4 } }),
      );
      expect(db.gameSet.create).toHaveBeenCalledTimes(1);
      expect(db.match.create.mock.calls.map(([arg]) => arg.data.setId)).toEqual([20]);
      expect(db.playerStat.createMany.mock.calls[0][0]?.data).toHaveLength(4);
    });

    it.each([
      ["a set was added", [set(5), set(6)], [5]],
      ["a set was removed", [set(5)], [5, 6]],
      ["a set id is unknown", [set(5), set(99)], [5, 6]],
      ["a set id is repeated", [set(5), set(5)], [5, 6]],
    ])("deletes and recreates every set when %s", async (_label, sets, replacingSetIds) => {
      await writeSessionTree(tx, SESSION, sets, { replacingSetIds });

      expect(db.gameSet.deleteMany).toHaveBeenCalledWith({ where: { sessionId: 10 } });
      expect(db.match.deleteMany).not.toHaveBeenCalled();
      expect(db.gameSet.create).toHaveBeenCalledTimes(sets.length);
    });

    it("leaves the existing tree alone when the proposal is invalid", async () => {
      db.player.findMany.mockResolvedValue([{ playerId: 1 }] as never);

      await expect(
        writeSessionTree(tx, SESSION, [set(5)], { replacingSetIds: [5] }),
      ).rejects.toThrow("Player not found: 2");

      expect(db.gameSet.update).not.toHaveBeenCalled();
      expect(db.match.deleteMany).not.toHaveBeenCalled();
      expect(db.gameSet.deleteMany).not.toHaveBeenCalled();
    });
  });
});

describe("vision flags after an edit", () => {
  const goals = (value: string) => [{ value, gameStat: { statName: "RL_GOALS" } }];
  const savedFlag = (id: number, matchId: number, overrides: Record<string, unknown> = {}) => ({
    id,
    matchId,
    playerId: 1,
    field: "RL_GOALS",
    readValue: "3",
    ...overrides,
  });
  /** A stored match as the reconcile step reads it back. */
  const stored = (matchId: number, markGoals = "3") => ({
    matchId,
    matchWinners: [],
    playerSessions: [
      { playerSessionId: 40, playerId: 1, playerStats: goals(markGoals) },
      { playerSessionId: 41, playerId: 2, playerStats: goals("1") },
    ],
  });
  /** set(5), with its one match marked as the edit of stored match `matchId`. */
  const editing = (matchId?: number): SetInput => {
    const base = set(5);
    return { ...base, matches: [{ ...base.matches![0], matchId }] };
  };

  it("follows each flag's own match, not its old position, when an edit removes a match", async () => {
    // Before: match 7 then match 8, Mark scoring 3 in both. The edit removes
    // match 7 and keeps match 8, which is recreated as match 30 and now sits
    // where match 7 was, with the same player and the same value.
    db.visionImportFlag.findMany.mockResolvedValue([
      savedFlag(1, 7), // match removed: dropped, although the new first match still reads 3
      savedFlag(2, 7, { field: "PLAYER_NAME", readValue: "Mark" }), // same: dropped
      savedFlag(3, 8), // follows its match to 30
      savedFlag(4, 8, { readValue: "5" }), // the edit changed it: dropped
      savedFlag(5, 8, { field: "PLAYER_NAME", playerId: 2, readValue: "Dylan" }), // follows to 30
    ] as never);
    db.match.findMany.mockResolvedValue([stored(30)] as never);

    await writeSessionTree(tx, SESSION, [editing(8)], { replacingSetIds: [5] });

    expect(db.visionImportFlag.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { sessionId: 10, status: { in: ["PENDING", "REJECTED"] } },
      }),
    );
    expect(db.match.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { set: { sessionId: 10 } } }),
    );
    expect(db.visionImportFlag.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: [1, 2, 4] } },
    });
    expect(db.visionImportFlag.updateMany).toHaveBeenCalledTimes(1);
    expect(db.visionImportFlag.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [3, 5] } },
      data: { matchId: 30 },
    });
  });

  it("drops flags in a rewritten set when the edit form didn't say which match was which", async () => {
    // An older proposal with no match ids: the flag can't be placed.
    db.visionImportFlag.findMany.mockResolvedValue([savedFlag(1, 8)] as never);
    db.match.findMany.mockResolvedValue([stored(30)] as never);

    await writeSessionTree(tx, SESSION, [editing()], { replacingSetIds: [5] });

    expect(db.visionImportFlag.deleteMany).toHaveBeenCalledWith({ where: { id: { in: [1] } } });
    expect(db.visionImportFlag.updateMany).not.toHaveBeenCalled();
  });

  it("leaves a flag on a match the edit didn't touch, even if a proposal names it", async () => {
    db.visionImportFlag.findMany.mockResolvedValue([savedFlag(1, 50)] as never);
    db.match.findMany.mockResolvedValue([stored(30), stored(50)] as never);

    await writeSessionTree(tx, SESSION, [editing(50)], { replacingSetIds: [5] });

    expect(db.visionImportFlag.deleteMany).not.toHaveBeenCalled();
    expect(db.visionImportFlag.updateMany).not.toHaveBeenCalled();
  });

  it("returns the new match ids by position, so a new session can place its flags", async () => {
    const { matchIds } = await writeSessionTree(tx, SESSION, [set(1), set(2, 2)]);

    expect(matchIds).toEqual([[30], [31]]);
    expect(db.visionImportFlag.findMany).not.toHaveBeenCalled();
  });
});

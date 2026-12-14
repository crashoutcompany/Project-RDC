import { vi } from "vitest";
import prisma from "prisma/db";
import { signInAs, TEST_USERS } from "@/test/session";
import { listFlaggedImports, resolveVisionFlag } from "../visionFlags";

const db = vi.mocked(prisma, { deep: true });

/** Mark's place in match 31 was read as 2nd with low confidence. */
const flag = (overrides: Record<string, unknown> = {}) => ({
  id: 5,
  sessionId: 10,
  matchId: 31,
  playerId: 1,
  field: "MK8_POS",
  readValue: "2",
  status: "PENDING",
  session: { isApproved: false },
  ...overrides,
});

const place = (value: string) => [{ value, gameStat: { statName: "MK8_POS" } }];

/** Match 31: Mark (1, the winner, 2nd as read) and Dylan (2). */
const match31 = () => ({
  matchId: 31,
  matchWinners: [{ playerId: 1 }],
  playerSessions: [
    { playerSessionId: 40, playerId: 1, playerStats: place("2") },
    { playerSessionId: 41, playerId: 2, playerStats: place("1") },
  ],
});

const ACTIONS = [
  ["Confirm", { action: "confirm" }],
  ["Reject", { action: "reject" }],
  ["Correct", { action: "correct", value: "1" }],
] as const;

/** Nothing about any match, stat or flag was written. */
const expectNoWrites = () => {
  expect(db.playerStat.updateMany).not.toHaveBeenCalled();
  expect(db.playerSession.update).not.toHaveBeenCalled();
  expect(db.match.update).not.toHaveBeenCalled();
  expect(db.visionImportFlag.updateMany).not.toHaveBeenCalled();
};

beforeEach(() => {
  signInAs("admin");
  db.visionImportFlag.updateMany.mockResolvedValue({ count: 1 } as never);
  db.visionImportFlag.findUnique.mockResolvedValue(flag() as never);
  db.match.findFirst.mockResolvedValue(match31() as never);
});

describe("listFlaggedImports", () => {
  it("lists open flags on sessions not yet approved, with each match's place in the session", async () => {
    db.visionImportFlag.findMany.mockResolvedValue([{ id: 5, sessionId: 10, matchId: 31 }] as never);
    db.gameSet.findMany.mockResolvedValue([
      { sessionId: 10, matches: [{ matchId: 30 }] },
      { sessionId: 10, matches: [{ matchId: 31 }, { matchId: 32 }] },
    ] as never);

    const result = await listFlaggedImports();

    expect(result.error).toBeNull();
    expect(result.data?.flags).toEqual([
      expect.objectContaining({ id: 5, position: "Set 2, match 1" }),
    ]);
    expect(db.visionImportFlag.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { status: "PENDING", session: { isApproved: false } },
      }),
    );
    expect(db.playerSession.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { sessionId: { in: [10] } } }),
    );
  });
});

describe("resolveVisionFlag", () => {
  it("looks the flag's match up by id within its own session", async () => {
    await resolveVisionFlag(5, { action: "confirm" });

    expect(db.match.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { matchId: 31, set: { sessionId: 10 } } }),
    );
  });

  it("confirms a flag without touching the stats", async () => {
    expect(await resolveVisionFlag(5, { action: "confirm" })).toEqual({ error: null });

    expect(db.visionImportFlag.updateMany).toHaveBeenCalledWith({
      where: { id: 5, status: "PENDING" },
      data: expect.objectContaining({
        status: "CONFIRMED",
        reviewedBy: TEST_USERS.admin.email,
      }),
    });
    expect(db.playerStat.updateMany).not.toHaveBeenCalled();
  });

  it("rejects a flag without touching the stats", async () => {
    expect(await resolveVisionFlag(5, { action: "reject" })).toEqual({ error: null });

    expect(db.visionImportFlag.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "REJECTED" }) }),
    );
    expect(db.playerStat.updateMany).not.toHaveBeenCalled();
  });

  it("corrects a misread place on the flagged match's player", async () => {
    db.playerStat.updateMany.mockResolvedValue({ count: 1 } as never);

    expect(await resolveVisionFlag(5, { action: "correct", value: " 01 " })).toEqual({ error: null });

    expect(db.playerStat.updateMany).toHaveBeenCalledWith({
      where: { playerSessionId: 40, gameStat: { statName: "MK8_POS" } },
      data: { value: "1" },
    });
    expect(db.visionImportFlag.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "CORRECTED", correctedValue: "1" }),
      }),
    );
  });

  it("refuses a correction that isn't a whole number", async () => {
    expect(await resolveVisionFlag(5, { action: "correct", value: "1st" })).toEqual({
      error: "Enter a whole number.",
    });
    expect(db.playerStat.updateMany).not.toHaveBeenCalled();
  });

  it("moves a misread name's row, stats, match win and the match's other flags to the right player", async () => {
    db.visionImportFlag.findUnique.mockResolvedValue(
      flag({ field: "PLAYER_NAME", readValue: "Mark" }) as never,
    );
    db.playerSession.findFirst.mockResolvedValue({ player: { playerName: "Ben" } } as never);

    expect(await resolveVisionFlag(5, { action: "correct", value: "3" })).toEqual({ error: null });

    expect(db.playerSession.update).toHaveBeenCalledWith({
      where: { playerSessionId: 40 },
      data: { playerId: 3 },
    });
    expect(db.playerStat.updateMany).toHaveBeenCalledWith({
      where: { playerSessionId: 40 },
      data: { playerId: 3 },
    });
    expect(db.match.update).toHaveBeenCalledWith({
      where: { matchId: 31 },
      data: {
        matchWinners: { disconnect: { playerId: 1 }, connect: { playerId: 3 } },
      },
    });
    expect(db.visionImportFlag.updateMany).toHaveBeenCalledWith({
      where: { sessionId: 10, matchId: 31, playerId: 1, id: { not: 5 } },
      data: { playerId: 3 },
    });
    expect(db.visionImportFlag.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "CORRECTED", correctedValue: "Ben" }),
      }),
    );
  });

  it("looks for the corrected player among this session's players only", async () => {
    db.visionImportFlag.findUnique.mockResolvedValue(
      flag({ field: "PLAYER_NAME", readValue: "Mark" }) as never,
    );
    db.playerSession.findFirst.mockResolvedValue(null);

    expect(await resolveVisionFlag(5, { action: "correct", value: "99" })).toEqual({
      error: "That player isn't in this session.",
    });
    expect(db.playerSession.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { sessionId: 10, playerId: 99 } }),
    );
    expectNoWrites();
  });

  it("won't move a row onto a player already in the match", async () => {
    db.visionImportFlag.findUnique.mockResolvedValue(
      flag({ field: "PLAYER_NAME", readValue: "Mark" }) as never,
    );

    expect(await resolveVisionFlag(5, { action: "correct", value: "2" })).toEqual({
      error: "That player is already in this match.",
    });
    expectNoWrites();
  });

  describe("after an edit removed the flagged match", () => {
    // Match 31 was deleted. The match now in its old spot still has Mark,
    // 2nd, exactly as read, so a position-based lookup would act on it.
    beforeEach(() => db.match.findFirst.mockResolvedValue(null));

    it.each(ACTIONS)("%s touches no other match", async (_label, resolution) => {
      for (const field of ["MK8_POS", "PLAYER_NAME"]) {
        db.visionImportFlag.findUnique.mockResolvedValue(
          flag({ field, readValue: field === "PLAYER_NAME" ? "Mark" : "2" }) as never,
        );

        expect(await resolveVisionFlag(5, resolution)).toEqual({
          error: "This match changed since import. Review it from Edit.",
        });
      }
      expectNoWrites();
    });
  });

  describe("after an edit changed the flagged field", () => {
    beforeEach(() =>
      db.visionImportFlag.findUnique.mockResolvedValue(flag({ readValue: "7" }) as never),
    );

    it.each(ACTIONS)("%s changes nothing", async (_label, resolution) => {
      expect(await resolveVisionFlag(5, resolution)).toEqual({
        error: "This field changed since import. Review it from Edit.",
      });
      expectNoWrites();
    });
  });

  it.each([
    ["a missing flag", null, "Flag not found."],
    ["a reviewed flag", flag({ status: "CONFIRMED" }), "This flag was already reviewed."],
    [
      "an approved session",
      flag({ session: { isApproved: true } }),
      "This session is already approved. Use an edit request to change it.",
    ],
  ])("changes nothing for %s", async (_label, found, error) => {
    db.visionImportFlag.findUnique.mockResolvedValue(found as never);

    expect(await resolveVisionFlag(5, { action: "correct", value: "1" })).toEqual({ error });
    expectNoWrites();
  });

  it("loses a race with another reviewer instead of applying twice", async () => {
    db.visionImportFlag.updateMany.mockResolvedValue({ count: 0 } as never);

    expect(await resolveVisionFlag(5, { action: "confirm" })).toEqual({
      error: "This flag was already reviewed.",
    });
  });
});

import { vi } from "vitest";
import { revalidateTag } from "next/cache";
import prisma from "prisma/db";
import { signInAs, TEST_USERS } from "@/test/session";
import { mk8Set, mk8SessionForm } from "@/test/fixtures";
import type { FormValues } from "@/app/(routes)/admin/_utils/form-helpers";
import type { ProposedData } from "../editSession";
import {
  approveEditRequest,
  createSessionEditRequest,
  rejectEditRequest,
} from "../editSession";

const db = vi.mocked(prisma, { deep: true });

const MARK = { playerId: 1, playerName: "Mark" } as const;
const DES = { playerId: 2, playerName: "Des" } as const;

beforeEach(() => signInAs("admin"));

describe("createSessionEditRequest", () => {
  it("stores the validated proposal and dirty fields as a pending request", async () => {
    const proposal = mk8SessionForm();

    expect(
      await createSessionEditRequest(1, proposal, { sessionName: true }, [1, 2]),
    ).toEqual({
      error: null,
    });

    const { data } = db.sessionEditRequest.create.mock.calls[0][0];
    expect(data).toMatchObject({ sessionId: 1, proposerId: TEST_USERS.admin.id });
    expect(data.proposedData).toMatchObject({
      proposedData: { sessionName: "MK8 Night" },
      dirtyFields: { sessionName: true },
      baseSetIds: [1, 2],
    });
  });

  it("rejects a request with no changes", async () => {
    expect(await createSessionEditRequest(1, mk8SessionForm(), {})).toEqual({
      error: "No changes detected to submit.",
    });
    expect(db.sessionEditRequest.create).not.toHaveBeenCalled();
  });

  it("accepts an MK8 proposal whose stat ids were stringified by the edit form", async () => {
    const proposal = mk8SessionForm();
    proposal.sets[0].matches[0].playerSessions[0].playerStats[0].statId =
      "1" as never;

    expect(
      await createSessionEditRequest(1, proposal, { sessionName: true }),
    ).toEqual({ error: null });

    const { data } = db.sessionEditRequest.create.mock.calls[0][0];
    const stored = data.proposedData as unknown as ProposedData;
    expect(
      stored.proposedData.sets[0].matches[0].playerSessions[0].playerStats[0]
        .statId,
    ).toBe(1);
  });

  it("rejects a request whose fields are all reported as untouched", async () => {
    // After a field-array operation the form sends the whole tree with false leaves.
    const untouched = { sessionName: false, sets: [{ setId: false }] };

    expect(await createSessionEditRequest(1, mk8SessionForm(), untouched as never)).toEqual({
      error: "No changes detected to submit.",
    });
    expect(db.sessionEditRequest.create).not.toHaveBeenCalled();
  });

  it.each([[[0]], [[-1]], [[1.5]], [["1"]]])(
    "rejects malformed baseSetIds %j without storing anything",
    async (baseSetIds) => {
      expect(
        await createSessionEditRequest(
          1,
          mk8SessionForm(),
          { sessionName: true },
          baseSetIds as never,
        ),
      ).toEqual({ error: "Invalid session data. Please review the form." });
      expect(db.sessionEditRequest.create).not.toHaveBeenCalled();
    },
  );

  it("rejects a proposal that fails the form schema", async () => {
    // Mario Kart matches must have exactly one winner.
    const invalid = mk8SessionForm();
    invalid.sets[0].matches[0].matchWinners = [MARK, DES] as never;

    expect(await createSessionEditRequest(1, invalid, { sets: true } as never)).toEqual({
      error: "Invalid session data. Please review the form.",
    });
    expect(db.sessionEditRequest.create).not.toHaveBeenCalled();
  });
});

describe("approveEditRequest", () => {
  const existingSet = { setId: 1, sessionId: 1, createdAt: new Date(), updatedAt: new Date() };

  const givenPendingEdit = (
    proposedData: FormValues,
    dirtyFields: Record<string, unknown>,
    status = "PENDING",
  ) => {
    db.session.findUnique.mockResolvedValue({
      sessionId: 1,
      gameId: 1,
      date: new Date("2025-01-01"),
      sets: [existingSet],
    } as never);
    db.sessionEditRequest.findUnique.mockResolvedValue({
      id: 5,
      sessionId: 1,
      status,
      proposedData: JSON.stringify({ proposedData, dirtyFields }),
    } as never);
    // The shared writer checks stats and players against the database.
    db.gameStat.findMany.mockResolvedValue([{ statId: 1, statName: "MK8_POS" }] as never);
    db.player.findMany.mockResolvedValue([{ playerId: 1 }, { playerId: 2 }] as never);
  };

  it("snapshots the session, records the reviewer, and applies only dirty top-level fields", async () => {
    givenPendingEdit({ ...mk8SessionForm(), sessionName: "Renamed" }, { sessionName: true });

    expect(await approveEditRequest(5, "Looks good")).toEqual({ error: null });

    expect(db.sessionRevision.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ sessionId: 1, snapshot: expect.any(String) }),
    });
    expect(db.sessionEditRequest.updateMany).toHaveBeenCalledWith({
      where: { id: 5, status: "PENDING" },
      data: expect.objectContaining({
        status: "APPROVED",
        reviewerId: TEST_USERS.admin.id,
        reviewNote: "Looks good",
      }),
    });
    expect(db.session.update).toHaveBeenCalledWith({
      where: { sessionId: 1 },
      data: { sessionName: "Renamed" },
    });
    expect(revalidateTag).toHaveBeenCalledWith("getAllSessions", "max");
  });

  it.each([
    ["only a top-level field changed", { sessionName: true }],
    ["the form reports the sets as untouched", { sessionName: true, sets: [{ setId: false, matches: [{ matchWinners: [{ playerId: false }] }] }] }],
  ])("leaves the sets alone when %s", async (_label, dirtyFields) => {
    // A stale rename must not undo a newer edit to the matches.
    givenPendingEdit({ ...mk8SessionForm([mk8Set(1, DES)]), sessionName: "Renamed" }, dirtyFields);

    expect(await approveEditRequest(5)).toEqual({ error: null });

    expect(db.session.update).toHaveBeenCalledWith({
      where: { sessionId: 1 },
      data: { sessionName: "Renamed" },
    });
    expect(db.gameSet.update).not.toHaveBeenCalled();
    expect(db.gameSet.deleteMany).not.toHaveBeenCalled();
    expect(db.match.deleteMany).not.toHaveBeenCalled();
    expect(db.playerStat.createMany).not.toHaveBeenCalled();
    expect(db.playerStat.updateMany).not.toHaveBeenCalled();
  });

  it("rewrites the sets when one stat deep inside them changed", async () => {
    const oneStat = { sets: [{ setId: false, matches: [{ playerSessions: [{ playerStats: [{ statValue: true }] }] }] }] };
    givenPendingEdit(mk8SessionForm([mk8Set(1, DES)]), oneStat);

    expect(await approveEditRequest(5)).toEqual({ error: null });

    expect(db.match.deleteMany).toHaveBeenCalledWith({ where: { setId: 1 } });
    expect(db.playerStat.createMany).toHaveBeenCalledTimes(1);
  });

  describe("a proposal that changed one of several sets", () => {
    const twoSets = [
      { ...existingSet, setId: 1 },
      { ...existingSet, setId: 2 },
    ];
    const oneStat = { statValue: true };
    // Set 2 (index 1) is the only one with a real change; set 1 is reported with false leaves.
    const onlySecondSet = {
      sets: [
        { setId: false, matches: [{ playerSessions: [{ playerStats: [{ statValue: false }] }] }] },
        { setId: false, matches: [{ playerSessions: [{ playerStats: [oneStat] }] }] },
      ],
    };

    beforeEach(() => {
      db.session.findUnique.mockResolvedValue({
        sessionId: 1,
        gameId: 1,
        date: new Date("2025-01-01"),
        sets: twoSets,
      } as never);
      db.gameStat.findMany.mockResolvedValue([{ statId: 1, statName: "MK8_POS" }] as never);
      db.player.findMany.mockResolvedValue([{ playerId: 1 }, { playerId: 2 }] as never);
    });

    const givenProposal = (
      dirtyFields: Record<string, unknown>,
      baseSetIds?: number[],
    ) => {
      db.sessionEditRequest.findUnique.mockResolvedValue({
        id: 5,
        sessionId: 1,
        status: "PENDING",
        proposedData: {
          // Set 1 carries stale values; only set 2 was edited.
          proposedData: mk8SessionForm([mk8Set(1, MARK), mk8Set(2, DES)]),
          dirtyFields,
          ...(baseSetIds && { baseSetIds }),
        },
      } as never);
    };

    it("rewrites only that set and leaves newer edits to the others alone", async () => {
      givenProposal(onlySecondSet);

      expect(await approveEditRequest(5)).toEqual({ error: null });

      expect(db.gameSet.deleteMany).not.toHaveBeenCalled();
      expect(db.gameSet.update.mock.calls).toEqual([
        [{ where: { setId: 2 }, data: { setWinners: { set: [{ playerId: 2 }] } } }],
      ]);
      expect(db.match.deleteMany.mock.calls).toEqual([[{ where: { setId: 2 } }]]);
      expect(db.playerStat.createMany).toHaveBeenCalledTimes(1);
    });

    it("rewrites every set the proposal changed", async () => {
      givenProposal({ sets: [{ setWinners: [{ playerId: true }] }, { setWinners: [{ playerId: true }] }] });

      expect(await approveEditRequest(5)).toEqual({ error: null });

      expect(db.match.deleteMany.mock.calls).toEqual([
        [{ where: { setId: 1 } }],
        [{ where: { setId: 2 } }],
      ]);
    });

    it("rewrites every set when the form flagged the whole array as changed", async () => {
      givenProposal({ sets: true });

      expect(await approveEditRequest(5)).toEqual({ error: null });

      expect(db.match.deleteMany).toHaveBeenCalledTimes(2);
    });

    it("deletes a set the editor removed even when dirtyFields only names a shifted neighbor", async () => {
      // Removing the middle set leaves [1, 3]; RHF marks index 1 dirty because
      // set 3 now sits where set 2 was. Without baseSetIds, only set 3 would
      // be rewritten and set 2 would stay.
      db.session.findUnique.mockResolvedValue({
        sessionId: 1,
        gameId: 1,
        date: new Date("2025-01-01"),
        sets: [
          { ...existingSet, setId: 1 },
          { ...existingSet, setId: 2 },
          { ...existingSet, setId: 3 },
        ],
      } as never);
      db.sessionEditRequest.findUnique.mockResolvedValue({
        id: 5,
        sessionId: 1,
        status: "PENDING",
        proposedData: {
          proposedData: mk8SessionForm([mk8Set(1, MARK), mk8Set(3, MARK)]),
          dirtyFields: {
            sets: [
              { setId: false },
              { setId: true, setWinners: [{ playerId: true }] },
            ],
          },
          baseSetIds: [1, 2, 3],
        },
      } as never);

      expect(await approveEditRequest(5)).toEqual({ error: null });

      expect(db.gameSet.deleteMany).toHaveBeenCalledWith({
        where: { sessionId: 1, setId: { in: [2] } },
      });
      expect(db.gameSet.update.mock.calls).toEqual([
        [{ where: { setId: 3 }, data: { setWinners: { set: [{ playerId: 1 }] } } }],
      ]);
      expect(db.match.deleteMany.mock.calls).toEqual([[{ where: { setId: 3 } }]]);
    });

    it("deletes a removed last set when remaining sets are reported untouched", async () => {
      db.session.findUnique.mockResolvedValue({
        sessionId: 1,
        gameId: 1,
        date: new Date("2025-01-01"),
        sets: [...twoSets, { ...existingSet, setId: 3 }],
      } as never);
      db.sessionEditRequest.findUnique.mockResolvedValue({
        id: 5,
        sessionId: 1,
        status: "PENDING",
        proposedData: {
          proposedData: mk8SessionForm([mk8Set(1, MARK), mk8Set(2, DES)]),
          // Index 2 is the removed slot; remaining indices are untouched.
          dirtyFields: { sets: [undefined, undefined, { setId: true }] },
          baseSetIds: [1, 2, 3],
        },
      } as never);

      expect(await approveEditRequest(5)).toEqual({ error: null });

      expect(db.gameSet.deleteMany).toHaveBeenCalledWith({
        where: { sessionId: 1, setId: { in: [3] } },
      });
      expect(db.gameSet.update).not.toHaveBeenCalled();
      expect(db.match.deleteMany).not.toHaveBeenCalled();
    });

    it("keeps a set added after a stale edit that recorded the sets it loaded", async () => {
      db.session.findUnique.mockResolvedValue({
        sessionId: 1,
        gameId: 1,
        date: new Date("2025-01-01"),
        sets: [...twoSets, { ...existingSet, setId: 3 }],
      } as never);
      givenProposal(onlySecondSet, [1, 2]);

      expect(await approveEditRequest(5)).toEqual({ error: null });

      expect(db.gameSet.deleteMany).not.toHaveBeenCalled();
      expect(db.gameSet.update.mock.calls).toEqual([
        [{ where: { setId: 2 }, data: { setWinners: { set: [{ playerId: 2 }] } } }],
      ]);
    });

    it("leaves a set a newer edit added alone when this proposal only changed one existing set", async () => {
      db.session.findUnique.mockResolvedValue({
        sessionId: 1,
        gameId: 1,
        date: new Date("2025-01-01"),
        sets: [...twoSets, { ...existingSet, setId: 3 }],
      } as never);
      givenProposal(onlySecondSet);

      expect(await approveEditRequest(5)).toEqual({ error: null });

      expect(db.gameSet.deleteMany).not.toHaveBeenCalled();
      expect(db.gameSet.create).not.toHaveBeenCalled();
      expect(db.gameSet.update.mock.calls).toEqual([
        [{ where: { setId: 2 }, data: { setWinners: { set: [{ playerId: 2 }] } } }],
      ]);
      expect(db.match.deleteMany.mock.calls).toEqual([[{ where: { setId: 2 } }]]);
    });

    it("stamps an edited date on the sets it does not rewrite", async () => {
      givenProposal({ date: true, ...onlySecondSet });

      expect(await approveEditRequest(5)).toEqual({ error: null });

      expect(db.playerStat.updateMany).toHaveBeenCalledWith({
        where: { playerSession: { sessionId: 1 } },
        data: { date: expect.any(Date) },
      });
      expect(db.match.deleteMany.mock.calls).toEqual([[{ where: { setId: 2 } }]]);
    });

    it("creates an added set without rewriting the existing ones", async () => {
      db.session.findUnique.mockResolvedValue({
        sessionId: 1,
        gameId: 1,
        date: new Date("2025-01-01"),
        sets: [
          { ...existingSet, setId: 3 },
          { ...existingSet, setId: 4 },
        ],
      } as never);
      db.sessionEditRequest.findUnique.mockResolvedValue({
        id: 5,
        sessionId: 1,
        status: "PENDING",
        proposedData: {
          proposedData: mk8SessionForm([
            mk8Set(3, MARK),
            mk8Set(4, MARK),
            mk8Set(5, DES),
          ]),
          dirtyFields: {
            sets: [{}, {}, { setWinners: [{ playerId: true }] }],
          },
        },
      } as never);

      expect(await approveEditRequest(5)).toEqual({ error: null });

      expect(db.gameSet.deleteMany).not.toHaveBeenCalled();
      expect(db.match.deleteMany).not.toHaveBeenCalled();
      expect(db.gameSet.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ where: { setId: 3 } }),
      );
      expect(db.gameSet.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ where: { setId: 4 } }),
      );
      expect(db.gameSet.create).toHaveBeenCalledTimes(1);
    });

    it("creates an added set that reused a live id instead of overwriting that set", async () => {
      db.session.findUnique.mockResolvedValue({
        sessionId: 1,
        gameId: 1,
        date: new Date("2025-01-01"),
        sets: [
          { ...existingSet, setId: 3 },
          { ...existingSet, setId: 4 },
        ],
      } as never);
      db.sessionEditRequest.findUnique.mockResolvedValue({
        id: 5,
        sessionId: 1,
        status: "PENDING",
        proposedData: {
          // The form counted two sets and gave the new one id 3.
          proposedData: mk8SessionForm([
            mk8Set(3, MARK),
            mk8Set(4, MARK),
            mk8Set(3, DES),
          ]),
          dirtyFields: {
            sets: [{}, {}, { setWinners: [{ playerId: true }] }],
          },
        },
      } as never);

      expect(await approveEditRequest(5)).toEqual({ error: null });

      expect(db.match.deleteMany).not.toHaveBeenCalled();
      expect(db.gameSet.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ where: { setId: 3 } }),
      );
      expect(db.gameSet.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ where: { setId: 4 } }),
      );
      expect(db.gameSet.create).toHaveBeenCalledTimes(1);
    });
  });

  it("moves the existing stats to an edited date without rewriting the sets", async () => {
    const newDate = new Date("2025-06-15T00:00:00.000Z");
    givenPendingEdit({ ...mk8SessionForm(), date: newDate }, { date: true });

    expect(await approveEditRequest(5)).toEqual({ error: null });

    expect(db.playerStat.updateMany).toHaveBeenCalledWith({
      where: { playerSession: { sessionId: 1 } },
      data: { date: newDate },
    });
    expect(db.match.deleteMany).not.toHaveBeenCalled();
    expect(db.playerStat.createMany).not.toHaveBeenCalled();
  });

  it("leaves day winners alone when the form reports them as untouched", async () => {
    givenPendingEdit(
      { ...mk8SessionForm(), dayWinners: [DES] },
      { sessionName: true, dayWinners: [{ playerId: false, playerName: false }] },
    );

    expect(await approveEditRequest(5)).toEqual({ error: null });

    expect(db.session.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ dayWinners: expect.anything() }) }),
    );
  });

  it("replaces the day winners with the proposed list", async () => {
    givenPendingEdit(
      { ...mk8SessionForm(), dayWinners: [DES] },
      { dayWinners: true },
    );

    expect(await approveEditRequest(5)).toEqual({ error: null });

    expect(db.session.update).toHaveBeenCalledWith({
      where: { sessionId: 1 },
      data: { dayWinners: { set: [{ playerId: 2 }] } },
    });
  });

  it("leaves day winners alone when the proposal did not change them", async () => {
    givenPendingEdit(
      { ...mk8SessionForm(), dayWinners: [DES] },
      { sessionName: true },
    );

    expect(await approveEditRequest(5)).toEqual({ error: null });

    expect(db.session.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ dayWinners: expect.anything() }) }),
    );
  });

  it("leaves day winners alone when the proposal predates the field", async () => {
    const legacy: Partial<FormValues> = mk8SessionForm();
    delete legacy.dayWinners;
    givenPendingEdit(legacy as FormValues, { sessionName: true });

    expect(await approveEditRequest(5)).toEqual({ error: null });

    expect(db.session.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ dayWinners: expect.anything() }) }),
    );
  });

  it("rebuilds matches in place when the set count is unchanged", async () => {
    givenPendingEdit(mk8SessionForm([mk8Set(1, DES)]), { sets: true });

    expect(await approveEditRequest(5)).toEqual({ error: null });

    expect(db.gameSet.deleteMany).not.toHaveBeenCalled();
    expect(db.gameSet.update).toHaveBeenCalledWith({
      where: { setId: 1 },
      data: { setWinners: { set: [{ playerId: 2 }] } },
    });
    expect(db.match.deleteMany).toHaveBeenCalledWith({ where: { setId: 1 } });
    expect(db.playerStat.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ statId: 1, value: "1", gameId: 1 })],
    });
  });

  it("replaces every set when the set count changes", async () => {
    givenPendingEdit(mk8SessionForm([mk8Set(1, MARK), mk8Set(2, DES)]), { sets: true });

    expect(await approveEditRequest(5)).toEqual({ error: null });

    expect(db.gameSet.deleteMany).toHaveBeenCalledWith({ where: { sessionId: 1 } });
    expect(db.gameSet.create).toHaveBeenCalledTimes(2);
  });

  it("loses cleanly when another reviewer claims the request first", async () => {
    givenPendingEdit({ ...mk8SessionForm(), sessionName: "Renamed" }, { sessionName: true });
    db.sessionEditRequest.updateMany.mockResolvedValueOnce({ count: 0 });

    expect(await approveEditRequest(5)).toEqual({ error: "Error: Edit request is not pending" });
    expect(db.session.update).not.toHaveBeenCalled();
    expect(db.sessionRevision.create).not.toHaveBeenCalled();
  });

  it("replaces every set when the count matches but the set ids do not", async () => {
    givenPendingEdit(mk8SessionForm([mk8Set(99, MARK)]), { sets: true });

    expect(await approveEditRequest(5)).toEqual({ error: null });

    expect(db.gameSet.deleteMany).toHaveBeenCalledWith({ where: { sessionId: 1 } });
    expect(db.match.deleteMany).not.toHaveBeenCalled();
  });

  it("applies an edited date to the session and the recreated stats", async () => {
    const newDate = new Date("2025-06-15T00:00:00.000Z");
    givenPendingEdit({ ...mk8SessionForm(), date: newDate }, { date: true, sets: true });

    expect(await approveEditRequest(5)).toEqual({ error: null });

    expect(db.session.update).toHaveBeenCalledWith({
      where: { sessionId: 1 },
      data: { date: newDate },
    });
    expect(db.playerStat.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ date: newDate })],
    });
  });

  it("refuses requests that are no longer pending", async () => {
    givenPendingEdit(mk8SessionForm(), { sessionName: true }, "APPROVED");

    expect(await approveEditRequest(5)).toEqual({
      error: "Error: Edit request is not pending",
    });
    expect(db.session.update).not.toHaveBeenCalled();
    expect(revalidateTag).not.toHaveBeenCalled();
  });

  it("reports a missing request", async () => {
    db.sessionEditRequest.findUnique.mockResolvedValue(null);

    expect(await approveEditRequest(404)).toEqual({ error: "Error: Edit request not found" });
  });
});

describe("rejectEditRequest", () => {
  it("marks a pending request rejected with the reviewer and note", async () => {
    expect(await rejectEditRequest(5, "Wrong video")).toEqual({ error: null });

    expect(db.sessionEditRequest.updateMany).toHaveBeenCalledWith({
      where: { id: 5, status: "PENDING" },
      data: expect.objectContaining({
        status: "REJECTED",
        reviewerId: TEST_USERS.admin.id,
        reviewNote: "Wrong video",
      }),
    });
  });

  it("refuses to reject a request that was already reviewed", async () => {
    db.sessionEditRequest.updateMany.mockResolvedValueOnce({ count: 0 });

    expect(await rejectEditRequest(5)).toEqual({
      error: "Edit request not found or is not pending",
    });
  });
});

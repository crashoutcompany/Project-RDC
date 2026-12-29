import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({
  cacheTag: vi.fn(),
  cacheLife: vi.fn(),
  revalidateTag: vi.fn(),
}));
vi.mock("prisma/lib/games", () => ({
  getAllGames: vi.fn(async () => ({
    success: true,
    data: [{ gameId: 1, gameName: "Mario Kart 8" }],
  })),
}));
vi.mock("prisma/lib/members", () => ({ getAllMembers: vi.fn() }));
vi.mock("prisma/lib/admin", () => ({
  getAllSessionsByGame: vi.fn(async () => ({
    success: true,
    data: [
      {
        date: new Date("2025-03-01T17:00:00Z"),
        dayWinners: [{ playerName: "Mark" }],
        sets: [
          {
            setWinners: [{ playerName: "Mark" }],
            matches: [
              { matchWinners: [{ playerName: "Mark" }], playerSessions: [] },
            ],
          },
        ],
      },
      {
        date: new Date("2024-03-01T17:00:00Z"),
        dayWinners: [{ playerName: "Ben" }],
        sets: [
          {
            setWinners: [{ playerName: "Ben" }],
            matches: [
              { matchWinners: [{ playerName: "Mark" }], playerSessions: [] },
              { matchWinners: [{ playerName: "Ben" }], playerSessions: [] },
            ],
          },
        ],
      },
    ],
  })),
}));

import {
  filterByYear,
  parseYear,
  yearLabel,
  yearOf,
  yearsOf,
} from "../year-filter";
import {
  bestSessions,
  memberForYear,
  memberYears,
  statBreakdown,
  trendByMonth,
} from "../member-profile";
import { dayWinStreaks, primesByGame } from "../streaks";
import { getArenasForYear, heroStats, type Fighter } from "../rdc-stats";

describe("parseYear", () => {
  const years = [2025, 2024];

  it("accepts a year that has sessions", () => {
    expect(parseYear("2025", years)).toBe(2025);
    expect(parseYear("2024", years)).toBe(2024);
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["non-numeric", "abc"],
    ["partly numeric", "2025abc"],
    ["not four digits", "25"],
    ["negative", "-2025"],
    ["a year with no sessions", "2019"],
    ["repeated", ["2025", "2024"]],
  ])("falls back to All time when %s", (_, raw) => {
    expect(parseYear(raw, years)).toBeNull();
  });

  it("falls back to All time when there are no sessions at all", () => {
    expect(parseYear("2025", [])).toBeNull();
  });
});

describe("yearsOf / yearOf", () => {
  it("lists each year once, newest first", () => {
    expect(
      yearsOf([
        new Date("2024-05-01T17:00:00Z"),
        "2026-01-02T17:00:00Z",
        new Date("2024-12-01T17:00:00Z"),
        new Date("2025-07-01T17:00:00Z"),
      ]),
    ).toEqual([2026, 2025, 2024]);
  });

  it("reads the year in the zone session dates are shown in", () => {
    // 03:00 UTC on Jan 1 is still New Year's Eve in New York.
    expect(yearOf(new Date("2025-01-01T03:00:00Z"))).toBe(2024);
    expect(yearOf(new Date("2025-01-01T12:00:00Z"))).toBe(2025);
  });

  it("labels the null year All time", () => {
    expect(yearLabel(null)).toBe("All time");
    expect(yearLabel(2025)).toBe("2025");
  });
});

describe("filterByYear", () => {
  const rows = [
    { id: 1, date: new Date("2025-02-01T17:00:00Z") },
    { id: 2, date: new Date("2024-02-01T17:00:00Z") },
  ];

  it("keeps everything for All time", () => {
    expect(filterByYear(rows, null)).toBe(rows);
  });

  it("keeps only the chosen year", () => {
    expect(filterByYear(rows, 2024).map((r) => r.id)).toEqual([2]);
  });

  it("reads a nested date", () => {
    const nested = rows.map((r) => ({ id: r.id, s: { when: r.date } }));
    expect(
      filterByYear(nested, 2025, (r) => r.s.when).map((r) => r.id),
    ).toEqual([1]);
  });
});

describe("member profile by year", () => {
  const session = (sessionId: number, date: string) => ({
    sessionId,
    sessionName: `Night ${sessionId}`,
    date: new Date(date),
    Game: { gameName: "Mario Kart 8" },
  });
  const s25 = session(1, "2025-04-10T17:00:00Z");
  const s24 = session(2, "2024-04-10T17:00:00Z");
  const match = (matchId: number, s: typeof s25) => ({
    matchId,
    set: { session: s },
  });
  const stat = (value: string, s: typeof s25) => ({
    value,
    game: { gameName: "Mario Kart 8" },
    gameStat: { statName: "MK8_POS" },
    playerSession: { set: { session: { date: s.date } } },
  });

  const member = {
    playerName: "Mark",
    matchWins: [match(1, s25), match(3, s24), match(4, s24)],
    setWins: [{ setId: 1, session: { date: s25.date } }],
    dayWins: [{ ...s24 }],
    mvpOf: [{ ...s24 }],
    playerStats: [stat("1", s25), stat("4", s24), stat("6", s24)],
    playerSessions: [
      match(1, s25),
      match(2, s25),
      match(3, s24),
      match(4, s24),
    ],
  };

  it("offers the years the member has sessions in", () => {
    expect(memberYears(member)).toEqual([2025, 2024]);
  });

  it("returns the member untouched for All time", () => {
    expect(memberForYear(member, null)).toBe(member);
  });

  it("filters the win summary", () => {
    const y25 = memberForYear(member, 2025);
    expect([
      y25.matchWins.length,
      y25.setWins.length,
      y25.dayWins.length,
    ]).toEqual([1, 1, 0]);
    const y24 = memberForYear(member, 2024);
    expect([
      y24.matchWins.length,
      y24.setWins.length,
      y24.dayWins.length,
    ]).toEqual([2, 0, 1]);
  });

  it("filters the stage breakdown", () => {
    const value = (year: number) =>
      statBreakdown(memberForYear(member, year).playerStats)[0]?.stats.find(
        (s) => s.statName === "MK8_POS",
      )?.value;
    expect(value(2025)).toBe(1);
    expect(value(2024)).toBe(5);
  });

  it("filters win rate by month and best sessions", () => {
    const y25 = memberForYear(member, 2025);
    expect(trendByMonth(y25.playerSessions, y25.matchWins)).toEqual([
      { month: "2025-04", matches: 2, wins: 1, winRate: 0.5 },
    ]);
    expect(
      bestSessions(y25.playerSessions, y25.matchWins).map((s) => s.sessionId),
    ).toEqual([1]);
  });

  it("filters MVP awards", () => {
    expect(memberForYear(member, 2025).mvpOf).toEqual([]);
    expect(memberForYear(member, 2024).mvpOf).toHaveLength(1);
  });

  it("filters streaks and primes", () => {
    const gameSessions = [
      { ...s24, dayWinners: [{ playerName: "Mark" }] },
      { ...s25, dayWinners: [{ playerName: "Mark" }] },
    ];
    const longest = (year: number | null) =>
      dayWinStreaks(filterByYear(gameSessions, year)).find(
        (s) => s.player === "Mark",
      )?.longest.length;
    expect(longest(null)).toBe(2);
    expect(longest(2025)).toBe(1);

    const y25 = memberForYear(member, 2025);
    // One session in 2025 is fewer than a prime window needs.
    expect(primesByGame(y25.playerSessions, y25.matchWins, 1)).toHaveLength(1);
    expect(primesByGame(y25.playerSessions, y25.matchWins, 2)).toEqual([]);
  });
});

describe("getArenasForYear (record by stage)", () => {
  it("counts every session for All time", async () => {
    const [arena] = await getArenasForYear(null);
    expect(arena.records.mark).toMatchObject({ matches: 2, sets: 1, days: 1 });
    expect(arena.records.ben).toMatchObject({ matches: 1, sets: 1, days: 1 });
  });

  it("counts only the chosen year's sessions", async () => {
    const [arena] = await getArenasForYear(2025);
    expect(arena.sessions).toBe(1);
    expect(arena.records.mark).toMatchObject({ matches: 1, sets: 1, days: 1 });
    expect(arena.records.ben).toBeUndefined();
  });
});

describe("heroStats (member profile hero)", () => {
  const roster = ["mark", "ben"].map((slug) => ({ slug }) as Fighter);

  it("shows all-time MK8 wins, health and sorry rank for All time", async () => {
    const arenas = await getArenasForYear(null);
    expect(heroStats(roster, arenas, "mark")).toEqual({
      wins: 2,
      hp: 1,
      sorryRank: 2,
      winsLabel: "2 MK8 wins",
    });
    expect(heroStats(roster, arenas, "ben")).toEqual({
      wins: 1,
      hp: 0.5,
      sorryRank: 1,
      winsLabel: "1 MK8 win",
    });
  });

  it("follows the chosen year", async () => {
    const arenas = await getArenasForYear(2025);
    expect(heroStats(roster, arenas, "mark", 2025)).toEqual({
      wins: 1,
      hp: 1,
      sorryRank: 1,
      winsLabel: "1 MK8 win in 2025",
    });
    // Ben has no 2025 wins: empty bar, no rank.
    expect(heroStats(roster, arenas, "ben", 2025)).toEqual({
      wins: null,
      hp: 0,
      sorryRank: null,
      winsLabel: "No wins in 2025",
    });
  });
});

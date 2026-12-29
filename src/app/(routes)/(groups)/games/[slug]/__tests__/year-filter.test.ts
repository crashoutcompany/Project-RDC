import { describe, expect, it } from "vitest";
import { assembleDashboardData, type Sessions } from "../_helpers/dashboard";
import { calcRecentForm, calcWinsPerPlayer } from "../_helpers/stats";
import { statTotalsFromSessions } from "../_helpers/stat-board";
import { dayWinStreaks, gameRecords } from "@/lib/streaks";
import { filterByYear, parseYear, yearsOf } from "@/lib/year-filter";

const MARK = { playerId: 1, playerName: "Mark" };
const BEN = { playerId: 2, playerName: "Ben" };
type Player = typeof MARK;

const kills = (player: Player, value: string) => ({
  value,
  player,
  gameStat: { statName: "MK8_POS", statId: 1, type: "INT" },
});

const session = (
  sessionId: number,
  date: string,
  winner: Player,
  mvp: Player,
  stats: ReturnType<typeof kills>[],
) => ({
  sessionId,
  sessionName: `Night ${sessionId}`,
  sessionUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  thumbnail: "",
  date: new Date(date),
  dayWinners: [winner],
  mvp,
  mvpDescription: `${mvp.playerName} carried`,
  mvpStats: [],
  Game: { gameName: "Mario Kart 8" },
  sets: [
    {
      setId: sessionId,
      setWinners: [winner],
      matches: [
        {
          matchId: sessionId,
          matchWinners: [winner],
          playerSessions: [{ playerStats: stats }],
        },
      ],
    },
  ],
});

// Two 2025 nights won by Mark (latest MVP Mark) and two 2024 nights won by
// Ben (MVP Ben).
const all = [
  session(1, "2024-03-01T17:00:00Z", BEN, BEN, [
    kills(BEN, "1"),
    kills(MARK, "3"),
  ]),
  session(2, "2024-03-08T17:00:00Z", BEN, BEN, [kills(BEN, "2")]),
  session(3, "2025-06-01T17:00:00Z", MARK, BEN, [kills(MARK, "1")]),
  session(4, "2025-06-08T17:00:00Z", MARK, MARK, [
    kills(MARK, "2"),
    kills(BEN, "x"),
  ]),
] as unknown as Sessions;

/** What the game page does with `?year=`. */
const pageFor = (raw: string | string[] | undefined) => {
  const years = yearsOf(all.map((s) => s.date));
  const year = parseYear(raw, years);
  const sessions = filterByYear(all, year);
  const wins = { sessions } as unknown as Parameters<typeof calcRecentForm>[0];
  return {
    years,
    year,
    dashboard: assembleDashboardData(
      sessions,
      "Mario Kart 8",
      "mario-kart-8",
      "",
    ),
    recentForm: calcRecentForm(wins),
    wins: calcWinsPerPlayer(wins),
    records: gameRecords(sessions),
    streaks: dayWinStreaks(sessions),
    statTotals: statTotalsFromSessions(sessions),
  };
};

describe("game dashboard year filter", () => {
  it("offers All time plus each year with sessions", () => {
    expect(pageFor(undefined).years).toEqual([2025, 2024]);
  });

  it.each([undefined, "", "1999", "twenty", ["2025", "2024"]])(
    "opens on All time for ?year=%j",
    (raw) => {
      const page = pageFor(raw);
      expect(page.year).toBeNull();
      expect(page.dashboard.bannerStats.totalMatches).toBe(4);
      expect(page.dashboard.sessions).toHaveLength(4);
    },
  );

  it("filters totals", () => {
    const { bannerStats } = pageFor("2024").dashboard;
    expect(bannerStats).toEqual({
      totalMatches: 2,
      totalSets: 2,
      lastPlayed: "Mar 8, 2024",
    });
  });

  it("filters recent form", () => {
    const { recentForm } = pageFor("2025");
    expect(recentForm.sessions.map((s) => s.sessionId)).toEqual([4, 3]);
    expect(recentForm.daysWon).toEqual([{ player: "Mark", days: 2 }]);
  });

  it("filters the MVP profile to the year's latest MVP", () => {
    expect(pageFor("2025").dashboard.mvpProfile?.playerName).toBe("Mark");
    expect(pageFor("2024").dashboard.mvpProfile?.playerName).toBe("Ben");
    expect(pageFor(undefined).dashboard.mvpProfile?.playerName).toBe("Mark");
  });

  it("filters the leaderboard and wins chart", () => {
    expect(pageFor("2025").dashboard.leaderboard).toEqual([
      { player: "Mark", matchWins: 2, setWins: 2 },
    ]);
    expect(pageFor("2024").wins).toEqual([
      { player: "Ben", matchWins: 2, setWins: 2, days: 2 },
    ]);
  });

  it("filters the replay library", () => {
    expect(pageFor("2024").dashboard.sessions.map((s) => s.sessionId)).toEqual([
      1, 2,
    ]);
  });

  it("filters records and streaks", () => {
    const y25 = pageFor("2025");
    expect(y25.streaks.map((s) => s.player)).toEqual(["Mark"]);
    expect(y25.records.find((r) => r.statName === "MATCH_WINS")).toMatchObject({
      player: "Mark",
    });
    expect(pageFor(undefined).streaks[0]).toMatchObject({
      longest: { length: 2 },
    });
  });

  it("filters stat board totals like the all-time query", () => {
    expect(pageFor("2024").statTotals).toEqual([
      { playerId: 2, statName: "MK8_POS", sum: 3, avg: 1.5 },
      { playerId: 1, statName: "MK8_POS", sum: 3, avg: 3 },
    ]);
    // Ben's only 2025 value isn't a whole number: no sum, as in the SQL.
    expect(pageFor("2025").statTotals).toEqual([
      { playerId: 1, statName: "MK8_POS", sum: 3, avg: 1.5 },
      { playerId: 2, statName: "MK8_POS", sum: null, avg: null },
    ]);
  });
});

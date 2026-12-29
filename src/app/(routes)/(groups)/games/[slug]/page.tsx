import type { Metadata } from "next";
import { H1 } from "@/components/headings";
import { Breadcrumbs } from "@/components/arcade/ui";
import { getAllGames, getWinsPerPlayer } from "prisma/lib/games";
import { getAllSessionsByGame } from "prisma/lib/admin";
import { StatBoard } from "./_components/stat-board";
import { statBoardFor, statTotalsFromSessions } from "./_helpers/stat-board";
import { gameImages, gameSlug, GamesEnum } from "@/lib/games";
import { getAllMembers } from "prisma/lib/members";
import { NoMembers } from "../../members/_components/members";
import { calcRecentForm, calcWinsPerPlayer } from "./_helpers/stats";
import { RecentFormStrip } from "./_components/dashboard/recent-form";
import { Suspense } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { GameDashboard } from "./_components/dashboard/game-dashboard";
import { assembleDashboardData } from "./_helpers/dashboard";
import { GameRecords } from "./_components/game-records";
import { YearSwitcher } from "@/components/year-switcher";
import { filterByYear, parseYear, yearsOf } from "@/lib/year-filter";

type Params = Promise<{ slug: string }>;
type SearchParams = Promise<{ year?: string | string[] }>;

export type Members = NonNullable<
  Awaited<ReturnType<typeof getAllMembers>>["data"]
>;

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  if (slug === "__placeholder__") return { title: "Games | RDC Stats Tracker" };

  const games = await getAllGames();
  if (!games.success || !games.data)
    return { title: "Games | RDC Stats Tracker" };

  const game = games.data.find((g) => gameSlug(g.gameName) === slug);
  if (!game) return { title: "Game not found | RDC Stats Tracker" };

  return {
    title: `${game.gameName} | RDC Stats Tracker`,
    description: `Session stats, wins, and timelines for ${game.gameName}.`,
  };
}

export async function generateStaticParams() {
  const games = await getAllGames();

  if (!games.success || !games.data || games.data.length === 0)
    return [{ slug: "__placeholder__" }];

  return games.data.map((game) => ({
    slug: gameSlug(game.gameName),
  }));
}

export default function Page({
  params,
  searchParams,
}: {
  params: Params;
  searchParams: SearchParams;
}) {
  return (
    <div className="mx-auto max-w-6xl px-4 py-8">
      <div data-testid="game-detail-shell-marker">
        <Breadcrumbs
          items={[
            { label: "Home", href: "/" },
            { label: "Games", href: "/games" },
            { label: "Dashboard" },
          ]}
        />
      </div>
      <Suspense fallback={<Skeleton className="h-72 w-full" />}>
        <GameDetailContent params={params} searchParams={searchParams} />
      </Suspense>
    </div>
  );
}

async function GameDetailContent({
  params,
  searchParams,
}: {
  params: Params;
  searchParams: SearchParams;
}) {
  await connection();
  const [{ slug }, { year: rawYear }, games] = await Promise.all([
    params,
    searchParams,
    getAllGames(),
  ]);

  if (!games.success || !games.data || slug === "__placeholder__")
    return <NoGames />;

  const game = games.data.find((g) => gameSlug(g.gameName) === slug);
  if (!game) notFound();

  const [{ years, year, sessionsData, winsData }, membersResult] =
    await Promise.all([loadGameYear(game.gameId, rawYear), getAllMembers()]);
  const winsPerPlayer = calcWinsPerPlayer(winsData);
  const recentForm = calcRecentForm(winsData);

  if (!membersResult.success || !membersResult.data) return <NoMembers />;

  const dashboardData = assembleDashboardData(
    sessionsData,
    game.gameName,
    slug,
    gameImageFor(slug),
  );

  // Games without a stat board (e.g. one just added by an admin) show none.
  const statBoard = statBoardFor(slug);
  const gameComponent = statBoard && (
    <StatBoard
      board={statBoard}
      game={game}
      members={membersResult.data}
      winsPerPlayer={winsPerPlayer}
      statTotals={
        year === null ? undefined : statTotalsFromSessions(sessionsData)
      }
      year={year}
    />
  );

  return (
    <div data-testid="game-detail-content">
      <YearSwitcher
        years={years}
        selected={year}
        pathname={`/games/${slug}`}
        className="mb-6"
      />
      {/* Keyed so a replay opened in one year doesn't carry into another. */}
      <GameDashboard
        key={year ?? "all"}
        data={dashboardData}
        year={year}
        recentForm={<RecentFormStrip form={recentForm} />}
      >
        {gameComponent}
      </GameDashboard>
      <div className="mt-12">
        <GameRecords sessions={sessionsData} />
      </div>
    </div>
  );
}

function gameImageFor(slug: string) {
  const path = Object.hasOwn(gameImages, slug)
    ? gameImages[slug as GamesEnum]
    : undefined;
  return path ? `/images/${path}` : "";
}

/**
 * A game's approved sessions and wins, filtered to `?year=`. Every dashboard
 * section reads only these, so filtering here filters the whole page.
 */
async function loadGameYear(
  gameId: number,
  rawYear: string | string[] | undefined,
) {
  const [sessionsResult, winsResult] = await Promise.all([
    getAllSessionsByGame(gameId),
    getWinsPerPlayer(gameId),
  ]);
  const allSessions =
    sessionsResult.success && sessionsResult.data ? sessionsResult.data : [];
  const allWins =
    winsResult.success && winsResult.data ? winsResult.data : { sessions: [] };

  const years = yearsOf(allSessions.map((s) => s.date));
  const year = parseYear(rawYear, years);
  return {
    years,
    year,
    sessionsData: filterByYear(allSessions, year),
    winsData: { sessions: filterByYear(allWins.sessions, year) },
  };
}

/**
 * Fallback component when no games are found.
 *
 * @returns JSX element showing a "no games found" message.
 */
const NoGames = () => (
  <div>
    <H1 className="my-0">No games found</H1>
    <p className="text-muted-foreground">
      No games found. Please check back later.
    </p>
  </div>
);

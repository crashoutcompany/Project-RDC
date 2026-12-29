import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import type { ChartConfig } from "@/components/ui/chart";
import { getStatTotalsByGame } from "prisma/lib/games";
import {
  buildStatBoard,
  type StatBoardConfig,
  type StatTotal,
} from "../_helpers/stat-board";
import type { Members } from "../page";
import type { YearFilter } from "@/lib/year-filter";
import { ChartGrid, CustomChart } from "./charts";
import { TabbedChart } from "./tabbed-chart";

/**
 * The stat charts for one game, driven by its `STAT_BOARDS` entry and a
 * single grouped query (all time), or by `statTotals` the page already
 * computed for a chosen year. If the query fails the wins chart still
 * renders, next to a notice instead of charts full of zeros.
 */
export async function StatBoard({
  board,
  game,
  members,
  winsPerPlayer,
  statTotals,
  year = null,
}: {
  board: StatBoardConfig;
  game: { gameId: number; gameName: string };
  members: Members;
  winsPerPlayer: unknown[];
  /** Year-filtered totals; omit for the all-time query. */
  statTotals?: StatTotal[];
  /** The year shown, for chart captions; null for all time. */
  year?: YearFilter;
}) {
  const totals = statTotals
    ? { success: true as const, data: statTotals }
    : await getStatTotalsByGame(game.gameId);

  const winsConfig = {
    player: { label: "Player" },
    matchWins: { label: board.matchWinsLabel ?? "Matches won" },
    setWins: { label: "Sets won" },
    days: { label: "Days won" },
  } satisfies ChartConfig;
  const winsChart = (
    <TabbedChart
      chartConfig={winsConfig}
      chartData={winsPerPlayer}
      gameName={game.gameName}
    />
  );

  if (!totals.success || !totals.data)
    return (
      <ChartGrid>
        <Card className="w-full" role="alert">
          <CardHeader>
            <CardTitle>Stats unavailable</CardTitle>
            <CardDescription>
              We couldn&apos;t load the {game.gameName} stat charts. Please try
              again in a moment.
            </CardDescription>
          </CardHeader>
        </Card>
        {winsChart}
      </ChartGrid>
    );

  const { rows, charts, config } = buildStatBoard(
    board,
    members,
    totals.data,
    year,
  );

  if (rows.length === 0 && board.emptyMessage)
    return (
      <p className="ac-title text-ac-cream text-xl">{board.emptyMessage}</p>
    );

  return (
    <ChartGrid>
      {charts.map((chart) => (
        <CustomChart
          key={chart.dataKey}
          data={rows}
          nameKey="playerName"
          dataKey={chart.dataKey}
          title={chart.title}
          description={chart.description}
          config={config}
          ignoreWarnings
        />
      ))}
      {winsChart}
    </ChartGrid>
  );
}

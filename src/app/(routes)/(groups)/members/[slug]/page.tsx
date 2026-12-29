import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { connection } from "next/server";
import { getMember } from "./data";
import { WinRateTrend } from "./_components/win-rate-trend";
import { getAllMembers } from "prisma/lib/members";
import { Skeleton } from "@/components/ui/skeleton";
import { ARENA_BAR } from "@/components/arcade/arena-colors";
import {
  Breadcrumbs,
  Eyebrow,
  HpBar,
  PixelPortrait,
  ArcadeButton,
  Heading,
} from "@/components/arcade/ui";
import {
  getArenas,
  getArenasForYear,
  getRoster,
  sorryRanks,
  sorryScale,
  type Arena,
} from "@/lib/rdc-stats";
import {
  bestSessions,
  memberForYear,
  memberYears,
  statBreakdown,
  trendByMonth,
  type BestSession,
  type GameBreakdown,
  type StatLine,
  type TrendPoint,
} from "@/lib/member-profile";
import { dayWinStreaks, primesByGame } from "@/lib/streaks";
import { getAllGameSessions } from "@/lib/streaks-data";
import {
  MemberStreaks,
  type GameStreakRow,
} from "./_components/member-streaks";
import { cn, formatSessionDate } from "@/lib/utils";
import { YearSwitcher } from "@/components/year-switcher";
import { filterByYear, parseYear, type YearFilter } from "@/lib/year-filter";

type Params = Promise<{ slug: string }>;
type SearchParams = Promise<{ year?: string | string[] }>;
type MvpAward = {
  sessionId: number;
  sessionName: string;
  date: Date;
  Game: { gameName: string };
};

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  if (slug === "__placeholder__")
    return { title: "Members | RDC Stats Tracker" };

  const member = await getMember(slug);
  if (!member.success || !member.data)
    return { title: "Member not found | RDC Stats Tracker" };

  const { playerName, matchWins, setWins, dayWins } = member.data;
  return {
    title: `${playerName} | RDC Stats Tracker`,
    description: `${playerName} has ${matchWins.length} match wins, ${setWins.length} set wins and ${dayWins.length} day wins across RDC sessions.`,
  };
}

export async function generateStaticParams() {
  const members = await getAllMembers();
  if (!members.success || !members.data || members.data.length === 0) {
    console.error("Failed to fetch members");
    return [{ slug: "__placeholder__" }];
  }
  return members.data.map((member) => ({
    slug: member.playerName.toLowerCase(),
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
    <>
      <div className="bg-ac-ink">
        <div
          className="mx-auto max-w-6xl px-4 pt-6"
          data-testid="member-detail-shell-marker"
        >
          <Breadcrumbs
            items={[
              { label: "Home", href: "/" },
              { label: "Members", href: "/members" },
              { label: "Fighter" },
            ]}
          />
        </div>
      </div>
      <Suspense fallback={<Skeleton className="mx-auto h-96 max-w-6xl" />}>
        <MemberDetailContent params={params} searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function MemberDetailContent({
  params,
  searchParams,
}: {
  params: Params;
  searchParams: SearchParams;
}) {
  await connection();
  const [{ slug }, { year: rawYear }] = await Promise.all([
    params,
    searchParams,
  ]);
  // Roster and record keys are lowercase; URLs may not be.
  const key = slug.toLowerCase();
  const [member, roster, arenas, gameSessions] = await Promise.all([
    getMember(slug),
    getRoster(),
    getArenas(),
    getAllGameSessions(),
  ]);

  if (!member.success || !member.data || slug === "__placeholder__") notFound();

  const index = roster.findIndex((f) => f.slug === key);
  const fighter = roster[index];
  if (!fighter) notFound();

  // The hero (sorry rank, health) stays all-time; every section below it
  // reads `data`, `stageArenas` and the year's sessions.
  const sorryRank = sorryRanks(sorryScale(roster, arenas)).get(key);
  const years = memberYears(member.data);
  const year = parseYear(rawYear, years);
  const data = memberForYear(member.data, year);
  const stageArenas = await getArenasForYear(year);
  const wins = {
    matches: data.matchWins.length,
    sets: data.setWins.length,
    days: data.dayWins.length,
  };
  const name = data.playerName;
  const breakdown = statBreakdown(data.playerStats);
  const trend = trendByMonth(data.playerSessions, data.matchWins);
  const best = bestSessions(data.playerSessions, data.matchWins);
  const mvps = data.mvpOf;
  const primes = new Map(
    primesByGame(data.playerSessions, data.matchWins).map(
      ({ gameName, prime }) => [gameName, prime],
    ),
  );
  const streakRows: GameStreakRow[] = gameSessions
    .map(({ gameName, sessions }) => ({
      gameName,
      streak:
        dayWinStreaks(filterByYear(sessions, year)).find(
          (s) => s.player === name,
        ) ?? null,
      prime: primes.get(gameName) ?? null,
    }))
    .filter((row) => row.streak || row.prime);

  return (
    <div data-testid="member-detail-content">
      <section className="ac-dusk relative overflow-hidden [--sun-x:80%]">
        <div className="mx-auto grid max-w-6xl items-end gap-8 px-4 pt-6 md:grid-cols-[18rem_1fr]">
          <PixelPortrait
            src={fighter.art.portrait}
            alt={name}
            sizes="300px"
            priority
            pixels={56}
            className="border-ac-red animate-rise-in aspect-[4/5] w-56 border-4 md:w-full"
          />
          <div className="pb-10">
            <Eyebrow>
              Fighter profile · No.{String(index + 1).padStart(2, "0")}
            </Eyebrow>
            <h1 className="ac-title text-ac-cream animate-slam-in mt-2 text-5xl md:text-6xl">
              {name}
            </h1>
            <p className="ac-label text-ac-cream mt-1 tracking-wider">
              Sorry rank{" "}
              <span className="text-ac-gold">
                #{sorryRank ?? "--"} / {roster.length}
              </span>
            </p>
            <div className="border-ac-cream bg-ac-ink/70 mt-4 max-w-md border-2 p-3">
              <div className="ac-label mb-2 flex justify-between">
                <span className="text-ac-gold">Health</span>
                <span className="text-ac-cream">
                  {fighter.wins ? `${fighter.wins} MK8 wins` : "No wins yet"}
                </span>
              </div>
              <HpBar
                value={fighter.hp}
                variant="p1"
                className="h-4"
                label={`${name} health`}
              />
            </div>
          </div>
        </div>
      </section>

      <WinSummary
        years={years}
        year={year}
        pathname={`/members/${key}`}
        wins={wins}
      />
      <StageBreakdown breakdown={breakdown} />
      <FormAndAwards trend={trend} mvps={mvps} best={best} />
      <RecordByStage arenas={stageArenas} playerKey={key} />

      <section className="ac-grid bg-ac-ink">
        <div className="mx-auto max-w-6xl px-4 py-12">
          <MemberStreaks rows={streakRows} />
        </div>
      </section>

      <section className="bg-ac-ink">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-4 py-12">
          <div>
            <p className="ac-title text-ac-gold text-sm">
              Think you can take {name}?
            </p>
            <p className="text-ac-cream/70">
              Put {name} up against anyone on the roster.
            </p>
          </div>
          <ArcadeButton href="/members" variant="red">
            Pick a challenger ▶
          </ArcadeButton>
        </div>
      </section>
    </div>
  );
}

function WinSummary({
  years,
  year,
  pathname,
  wins,
}: {
  years: number[];
  year: YearFilter;
  pathname: string;
  wins: { matches: number; sets: number; days: number };
}) {
  return (
    <section className="ac-grid bg-ac-ink">
      <div className="mx-auto max-w-6xl px-4 py-12">
        <YearSwitcher
          years={years}
          selected={year}
          pathname={pathname}
          className="mb-8"
        />
        <Heading lead="Win summary" className="text-ac-gold mb-6" />
        <dl className="grid gap-5 sm:grid-cols-3">
          <WinBox
            label="Matches won"
            value={wins.matches}
            tone="border-ac-gold text-ac-gold"
          />
          <WinBox
            label="Sets won"
            value={wins.sets}
            tone="border-[#6b8cff] text-[#6b8cff]"
          />
          <WinBox
            label="Days won"
            value={wins.days}
            tone="border-ac-red text-ac-red"
          />
        </dl>
        {wins.matches === 0 ? (
          <p className="text-ac-cream/70 mt-3">
            The first one is always the hardest.
          </p>
        ) : null}
      </div>
    </section>
  );
}

function StageBreakdown({ breakdown }: { breakdown: GameBreakdown[] }) {
  return (
    <section className="bg-black">
      <div className="mx-auto max-w-6xl px-4 py-12">
        <Heading lead="Stage breakdown" className="text-ac-gold mb-6" />
        {breakdown.length === 0 ? (
          <p className="text-ac-cream/70">No stage stats recorded yet.</p>
        ) : (
          breakdown.map((game) => (
            <div key={game.gameSlug} className="mb-8 last:mb-0">
              <Eyebrow>{game.gameName}</Eyebrow>
              <dl className="mt-3 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                {game.stats.map((stat) => (
                  <StatTile key={`${stat.statName}-${stat.kind}`} stat={stat} />
                ))}
              </dl>
            </div>
          ))
        )}
      </div>
    </section>
  );
}

function FormAndAwards({
  trend,
  mvps,
  best,
}: {
  trend: TrendPoint[];
  mvps: MvpAward[];
  best: BestSession[];
}) {
  return (
    <section className="ac-grid bg-ac-ink">
      <div className="mx-auto grid max-w-6xl gap-12 px-4 py-12 md:grid-cols-2">
        <div>
          <Heading lead="Win rate by month" className="text-ac-gold mb-6" />
          {trend.length === 0 ? (
            <p className="text-ac-cream/70">No matches played yet.</p>
          ) : (
            <WinRateTrend data={trend} />
          )}
        </div>
        <div className="grid gap-10">
          <div>
            <Heading lead="MVP awards" className="text-ac-gold mb-4" />
            <p className="ac-title text-ac-gold text-5xl">{mvps.length}</p>
            {mvps.length === 0 ? (
              <p className="text-ac-cream/70 mt-2">No MVP awards yet.</p>
            ) : (
              <ul className="mt-4 grid gap-2">
                {mvps.map((mvp) => (
                  <li key={mvp.sessionId}>
                    <Link
                      href={`/sessions/${mvp.sessionId}`}
                      className="ac-label text-ac-cream hover:text-ac-gold"
                    >
                      ▶ {mvp.sessionName}
                    </Link>
                    <span className="text-ac-cream/60 ml-3 text-sm">
                      {mvp.Game.gameName} · {formatSessionDate(mvp.date)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div>
            <Heading lead="Best sessions" className="text-ac-gold mb-4" />
            {best.length === 0 ? (
              <p className="text-ac-cream/70">No match wins yet.</p>
            ) : (
              <ol className="grid gap-2">
                {best.map((s) => (
                  <li key={s.sessionId}>
                    <Link
                      href={`/sessions/${s.sessionId}`}
                      className="ac-label text-ac-cream hover:text-ac-gold"
                    >
                      {s.sessionName}
                    </Link>
                    <span className="text-ac-gold ml-3 tabular-nums">
                      {s.wins}/{s.matches} wins ({Math.round(s.rate * 100)}%)
                    </span>
                    <span className="text-ac-cream/60 ml-3 text-sm">
                      {s.gameName} · {formatSessionDate(s.date)}
                    </span>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

function RecordByStage({
  arenas,
  playerKey,
}: {
  arenas: Arena[];
  playerKey: string;
}) {
  return (
    <section className="bg-black">
      <div className="mx-auto max-w-6xl px-4 py-12">
        <div className="mb-6 flex items-end justify-between">
          <Heading lead="Record by stage" />
          <p className="text-ac-cream/70 text-sm">Lower avg. rank is better.</p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] border-separate border-spacing-y-2">
            <thead>
              <tr className="ac-label text-ac-cream/70 text-left">
                <th className="px-4 font-bold">Stage</th>
                <th className="px-4 text-right font-bold">Avg rank</th>
                <th className="px-4 text-right font-bold">Matches</th>
                <th className="px-4 text-right font-bold">Sets</th>
                <th className="px-4 text-right font-bold">Days</th>
                <th className="sr-only">Link</th>
              </tr>
            </thead>
            <tbody>
              {arenas.map((arena) => {
                const r = arena.records[playerKey];
                return (
                  <tr key={arena.slug} className="bg-ac-ink">
                    <td className="relative py-3 pr-4 pl-6">
                      <span
                        className={cn(
                          "absolute inset-y-0 left-0 w-1.5",
                          ARENA_BAR[arena.slug],
                        )}
                      />
                      <span className="ac-label text-ac-cream/60 mr-3">
                        {String(arena.index).padStart(2, "0")}
                      </span>
                      <span className="ac-title text-ac-cream text-xs">
                        {arena.name}
                      </span>
                    </td>
                    <Num>{r?.avgPos ? r.avgPos.toFixed(1) : "--.-"}</Num>
                    <Num>{r?.matches ?? 0}</Num>
                    <Num>{r?.sets ?? 0}</Num>
                    <Num>{r?.days ?? 0}</Num>
                    <td className="px-4 text-right">
                      <Link
                        href={`/games/${arena.slug}`}
                        className="ac-label text-ac-gold hover:text-ac-cream"
                      >
                        ▶ Stage
                      </Link>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

function WinBox({
  label,
  value,
  tone,
}: {
  label: string;
  value: number;
  tone: string;
}) {
  return (
    <div className={cn("bg-ac-panel border-4 p-5", tone.split(" ")[0])}>
      <dt className="ac-label text-ac-cream/80">{label}</dt>
      <dd className={cn("ac-title text-5xl", tone.split(" ")[1])}>{value}</dd>
    </div>
  );
}

function StatTile({ stat }: { stat: StatLine }) {
  const label =
    stat.kind === "perMatch"
      ? `${stat.displayName} / match`
      : stat.kind === "average"
        ? `${stat.displayName} (avg)`
        : stat.displayName;
  const value =
    stat.kind === "average" || stat.kind === "perMatch"
      ? stat.value.toFixed(1)
      : String(Math.round(stat.value));
  return (
    <div className="bg-ac-panel border-ac-panel-2 border-2 p-4">
      <dt className="ac-label text-ac-cream/80">{label}</dt>
      <dd className="ac-title text-ac-cream mt-1 text-3xl tabular-nums">
        {value}
      </dd>
    </div>
  );
}

const Num = ({ children }: { children: React.ReactNode }) => (
  <td className="text-ac-cream px-4 text-right text-2xl tabular-nums">
    {children}
  </td>
);

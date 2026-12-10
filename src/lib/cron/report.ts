import posthog from "@/posthog/server-init";
import { PostHogEvents } from "@/posthog/events";

export type CronRun = {
  /** Cron name, e.g. "feedback". Becomes the PostHog distinctId `cron:<job>`. */
  job: string;
  /** Short machine-readable exit reason, e.g. "sent" or "unauthorized". */
  outcome: string;
  count: number;
  durationMs: number;
  /** Skip the PostHog event (e.g. unauthenticated hits, which anyone can trigger). */
  skipAnalytics?: boolean;
};

/**
 * Logs a cron run to the console and PostHog. Only the outcome, a count and a
 * duration are recorded: never pass user content, emails or error messages.
 * Telemetry failures are swallowed so they can't change the cron's response.
 */
export async function reportCronRun({
  job,
  outcome,
  count,
  durationMs,
  skipAnalytics,
}: CronRun) {
  console.info(`[cron:${job}]`, { outcome, count, durationMs });
  if (skipAnalytics) return;
  try {
    posthog.capture({
      event: PostHogEvents.CRON_COMPLETED,
      distinctId: `cron:${job}`,
      properties: { job, outcome, count, durationMs },
    });
    // Serverless functions freeze after responding; send before returning.
    await posthog.flush();
  } catch (error) {
    console.error(`[cron:${job}] analytics failed`, error);
  }
}

import config from "@/lib/config";
import { authorizeCronRequest } from "@/lib/cron/authorize";
import { reportCronRun } from "@/lib/cron/report";
import { NextRequest } from "next/server";
import { handlePrismaOperation } from "prisma/db";
import { Resend } from "resend";

const escapeHtml = (unsafe: string) => {
  return unsafe
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
};

type Outcome =
  | "missing_cron_secret"
  | "unauthorized"
  | "missing_resend_key"
  | "no_recipients"
  | "no_feedback"
  | "sent"
  | "error";

type Result = { outcome: Outcome; count: number; response: Response };

async function sendFeedbackDigest(req: NextRequest): Promise<Result> {
  // `count` is the number of feedback rows found, so it survives a later failure.
  let count = 0;
  const done = (outcome: Outcome, body: string, status: number): Result => ({
    outcome,
    count,
    response: new Response(body, { status }),
  });

  try {
    // Ensure only authorized cron jobs can access this route

    const cronSecret = config.CRON_SECRET;

    if (!cronSecret)
      return done("missing_cron_secret", "Missing cron secret", 500);

    if (!authorizeCronRequest(req, cronSecret))
      return done("unauthorized", "Unauthorized", 401);

    // Built per request: Resend throws on a missing key, which would fail the
    // build when the module is evaluated for page-data collection.
    if (!config.RESEND_API_KEY)
      return done("missing_resend_key", "Missing Resend API key", 500);
    const resend = new Resend(config.RESEND_API_KEY);

    const sendList =
      config.RESEND_JOB_SEND_LIST?.split(/[,;]/)
        .map((e) => e.trim())
        .filter(Boolean) || [];
    if (sendList.length === 0)
      return done("no_recipients", "No email recipients configured", 500);

    const feedBack = await handlePrismaOperation((prisma) =>
      prisma.feedback.findMany({
        where: {
          // when created in the past 7 days
          createdAt: {
            gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000),
          },
        },
      }),
    );
    if (!feedBack.success) throw new Error(feedBack.error);

    count = feedBack.data.length;
    if (count === 0) return done("no_feedback", "No feedback to send", 200);

    const feedback = feedBack.data
      .flatMap((fb) => [
        `<p>Type: ${escapeHtml(fb.type)}</p>`,
        `<p>Message: ${escapeHtml(fb.message)}</p>`,
        `<p>User Email: ${escapeHtml(fb.userEmail)}</p>`,
        `<p>Created At: ${fb.createdAt}</p>`,
        `<hr />`,
      ])
      .join("");

    const { error } = await resend.emails.send({
      // TODO configure domain
      from: "project-rdc@resend.dev",
      to: sendList,
      subject: "Project RDC Feedback Received",
      html: `<h1>Here is the feedback for the last 7 days.</h1><div>${feedback}</div>`,
    });
    if (error) throw error;
    else {
      const res = await handlePrismaOperation((prisma) =>
        prisma.feedback.deleteMany({
          where: {
            // when created in the past 7 days
            id: { in: feedBack.data.map((fb) => fb.id) },
          },
        }),
      );
      if (!res.success) throw new Error(res.error);
    }
    return done("sent", "Emails sent successfully", 200);
  } catch (error) {
    console.error("Error sending feedback emails", error);
    return done("error", "Failed to send emails", 500);
  }
}

export async function GET(req: NextRequest) {
  const startedAt = Date.now();
  const { outcome, count, response } = await sendFeedbackDigest(req);
  await reportCronRun({
    job: "feedback",
    outcome,
    count,
    durationMs: Date.now() - startedAt,
    // Anyone can hit the route unauthenticated; don't let that write analytics.
    skipAnalytics: outcome === "unauthorized",
  });
  return response;
}

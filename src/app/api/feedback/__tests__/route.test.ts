import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { send, capture, flush } = vi.hoisted(() => ({
  send: vi.fn(),
  capture: vi.fn(),
  flush: vi.fn(),
}));

vi.mock("resend", () => ({
  Resend: class {
    emails = { send };
  },
}));
vi.mock("@/posthog/server-init", () => ({
  default: { capture, flush, captureException: vi.fn() },
}));

import config from "@/lib/config";
import prisma from "prisma/db";
import { GET } from "../route";

const mockedConfig = config as unknown as Record<string, string | undefined>;
const SECRET = "cron-secret";

const call = (token: string | null = SECRET) =>
  GET(
    new NextRequest("http://localhost/api/feedback", {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    }),
  );

/** The single structured object passed to console.info. */
const logged = () => {
  const calls = vi.mocked(console.info).mock.calls;
  expect(calls).toHaveLength(1);
  return calls[0][1] as { outcome: string; count: number; durationMs: number };
};

const row = (id: number) => ({
  id,
  type: "BUG",
  message: "secret <b>message</b>",
  userEmail: "person@example.com",
  createdAt: new Date(),
});

beforeEach(() => {
  mockedConfig.CRON_SECRET = SECRET;
  mockedConfig.RESEND_API_KEY = "re_key";
  mockedConfig.RESEND_JOB_SEND_LIST = "a@example.com; b@example.com";
  flush.mockResolvedValue(undefined);
  send.mockResolvedValue({ error: null });
  // restoreAllMocks in vitest.setup.ts drops the global spy between tests
  vi.mocked(prisma.feedback.findMany).mockResolvedValue([]);
});

describe("GET /api/feedback logging", () => {
  it.each([
    ["missing_cron_secret", 500, () => (mockedConfig.CRON_SECRET = undefined)],
    [
      "missing_resend_key",
      500,
      () => (mockedConfig.RESEND_API_KEY = undefined),
    ],
    ["no_recipients", 500, () => (mockedConfig.RESEND_JOB_SEND_LIST = " , ")],
  ])("logs %s", async (outcome, status, arrange) => {
    arrange();
    const res = await call();
    expect(res.status).toBe(status);
    expect(logged()).toMatchObject({ outcome, count: 0 });
    expect(capture).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "cron_completed",
        distinctId: "cron:feedback",
        properties: expect.objectContaining({ outcome }),
      }),
    );
    expect(flush).toHaveBeenCalledOnce();
  });

  it("logs unauthorized without sending a PostHog event", async () => {
    const res = await call("wrong");
    expect(res.status).toBe(401);
    expect(logged()).toMatchObject({ outcome: "unauthorized", count: 0 });
    expect(capture).not.toHaveBeenCalled();
  });

  it("logs no_feedback", async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(logged()).toMatchObject({ outcome: "no_feedback", count: 0 });
    expect(send).not.toHaveBeenCalled();
  });

  it("logs sent with the feedback count and flushes after capturing", async () => {
    vi.mocked(prisma.feedback.findMany).mockResolvedValue([
      row(1),
      row(2),
    ] as never);
    const res = await call();
    expect(res.status).toBe(200);
    expect(prisma.feedback.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: [1, 2] } },
    });
    const entry = logged();
    expect(entry).toMatchObject({ outcome: "sent", count: 2 });
    expect(entry.durationMs).toEqual(expect.any(Number));
    expect(capture).toHaveBeenCalledWith({
      event: "cron_completed",
      distinctId: "cron:feedback",
      properties: {
        job: "feedback",
        outcome: "sent",
        count: 2,
        durationMs: entry.durationMs,
      },
    });
    expect(capture.mock.invocationCallOrder[0]).toBeLessThan(
      flush.mock.invocationCallOrder[0],
    );
  });

  it("logs error and keeps the count when the email fails", async () => {
    vi.mocked(prisma.feedback.findMany).mockResolvedValue([row(1)] as never);
    send.mockResolvedValue({ error: new Error("boom person@example.com") });
    const res = await call();
    expect(res.status).toBe(500);
    expect(logged()).toMatchObject({ outcome: "error", count: 1 });
    expect(prisma.feedback.deleteMany).not.toHaveBeenCalled();
  });

  it("logs error when the database read fails", async () => {
    vi.mocked(prisma.feedback.findMany).mockRejectedValue(new Error("db down"));
    const res = await call();
    expect(res.status).toBe(500);
    expect(logged()).toMatchObject({ outcome: "error", count: 0 });
  });

  it("never logs feedback content, emails or error text", async () => {
    vi.mocked(prisma.feedback.findMany).mockResolvedValue([row(1)] as never);
    send.mockResolvedValue({ error: new Error("boom person@example.com") });
    await call();
    const payloads = JSON.stringify([
      vi.mocked(console.info).mock.calls,
      capture.mock.calls,
    ]);
    expect(payloads).not.toMatch(
      /person@example\.com|secret|boom|a@example\.com/,
    );
  });

  it("still responds when PostHog flush fails", async () => {
    flush.mockRejectedValue(new Error("network"));
    const res = await call();
    expect(res.status).toBe(200);
    expect(logged().outcome).toBe("no_feedback");
  });
});

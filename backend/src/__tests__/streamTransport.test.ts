import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  INSTANCE_ID,
  MESSAGE_EVENTS_CHANNEL,
  configureMessageBus,
  messageEmitter,
  publishMessageEvent,
  resetMessageBusForTests,
} from "../lib/messageBus";
import {
  configureStreamTicketStore,
  consumeStreamTicket,
  issueStreamTicket,
  resetStreamTicketsForTests,
} from "../lib/streamTickets";
import { config } from "../config";

describe("messageBus cross-replica fan-out (#510)", () => {
  beforeEach(() => {
    resetMessageBusForTests();
    messageEmitter.removeAllListeners("message");
  });

  afterEach(() => {
    resetMessageBusForTests();
    messageEmitter.removeAllListeners("message");
  });

  it("delivers a published message to local stream listeners", () => {
    const listener = vi.fn();
    messageEmitter.on("message", listener);
    const message = { id: "m1", jobId: "job-1", content: "hello" };

    publishMessageEvent(message);

    expect(listener).toHaveBeenCalledWith(message);
  });

  it("also publishes an origin-tagged envelope when a Redis publisher is configured", async () => {
    const publisher = { publish: vi.fn().mockResolvedValue(1) };
    configureMessageBus(publisher);

    const message = { id: "m2", jobId: "job-1", content: "cross-replica" };
    publishMessageEvent(message);

    expect(publisher.publish).toHaveBeenCalledTimes(1);
    const [channel, raw] = publisher.publish.mock.calls[0];
    expect(channel).toBe(MESSAGE_EVENTS_CHANNEL);
    expect(JSON.parse(raw)).toEqual({ origin: INSTANCE_ID, message });
  });

  it("relays messages from other replicas and ignores its own origin", async () => {
    let onMessage: ((raw: string) => void) | null = null;
    const subscriber = {
      subscribe: vi.fn(async (_channel: string, listener: (raw: string) => void) => {
        onMessage = listener;
      }),
    };
    configureMessageBus(null, subscriber);
    expect(subscriber.subscribe).toHaveBeenCalledWith(MESSAGE_EVENTS_CHANNEL, expect.any(Function));
    expect(onMessage).toBeTypeOf("function");

    const listener = vi.fn();
    messageEmitter.on("message", listener);
    const remote = { id: "remote-1", jobId: "job-2", content: "from replica b" };

    onMessage!(JSON.stringify({ origin: "other-instance", message: remote }));
    onMessage!(JSON.stringify({ origin: INSTANCE_ID, message: remote }));
    onMessage!("not-json");
    onMessage!(JSON.stringify({ origin: "other-instance" }));

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(remote);
  });

  it("stops publishing to Redis after reset", () => {
    const publisher = { publish: vi.fn().mockResolvedValue(1) };
    configureMessageBus(publisher);
    resetMessageBusForTests();

    publishMessageEvent({ id: "m3" });

    expect(publisher.publish).not.toHaveBeenCalled();
  });

  it("swallows Redis publish failures without breaking local fan-out", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const publisher = { publish: vi.fn().mockRejectedValue(new Error("redis down")) };
    configureMessageBus(publisher);
    const listener = vi.fn();
    messageEmitter.on("message", listener);

    publishMessageEvent({ id: "m4" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(listener).toHaveBeenCalledWith({ id: "m4" });
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});

describe("streamTickets one-time ticket store (#510)", () => {
  const originalTtl = config.SSE_TICKET_TTL_SECONDS;

  beforeEach(() => {
    resetStreamTicketsForTests();
    config.SSE_TICKET_TTL_SECONDS = originalTtl;
  });

  afterEach(() => {
    vi.useRealTimers();
    resetStreamTicketsForTests();
    config.SSE_TICKET_TTL_SECONDS = originalTtl;
  });

  it("issues an opaque ticket bound to the job and address and consumes it once", async () => {
    const issued = await issueStreamTicket("job-1", "GADDRESS", "jwt-token");

    expect(issued.ticket.length).toBeGreaterThanOrEqual(32);
    expect(issued.ticket).not.toContain("jwt-token");
    expect(issued.expiresInSeconds).toBe(config.SSE_TICKET_TTL_SECONDS);

    const consumed = await consumeStreamTicket(issued.ticket);
    expect(consumed).toMatchObject({
      jobId: "job-1",
      address: "GADDRESS",
      token: "jwt-token",
    });
    expect(await consumeStreamTicket(issued.ticket)).toBeNull();
  });

  it("rejects tickets after their TTL", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const issued = await issueStreamTicket("job-1", "GADDRESS", "jwt-token");

    vi.setSystemTime(Date.now() + issued.expiresInSeconds * 1000 + 1);

    expect(await consumeStreamTicket(issued.ticket)).toBeNull();
  });

  it("rejects empty and oversized ticket values without touching storage", async () => {
    const evalMock = vi.fn();
    configureStreamTicketStore({ set: vi.fn(), eval: evalMock });

    expect(await consumeStreamTicket("")).toBeNull();
    expect(await consumeStreamTicket("x".repeat(257))).toBeNull();
    expect(evalMock).not.toHaveBeenCalled();
  });

  it("uses Redis with the TTL and an atomic GET+DEL when configured", async () => {
    let stored: string | null = null;
    const set = vi.fn(async (key: string, value: string) => {
      stored = value;
      return "OK";
    });
    const evalMock = vi.fn(async (script: string) => {
      expect(script).toContain("redis.call('GET'");
      expect(script).toContain("redis.call('DEL'");
      const value = stored;
      stored = null;
      return value;
    });
    configureStreamTicketStore({ set, eval: evalMock });

    const issued = await issueStreamTicket("job-1", "GADDRESS", "jwt-token");
    expect(set).toHaveBeenCalledWith(
      `dfp:sse:ticket:${issued.ticket}`,
      expect.any(String),
      { EX: config.SSE_TICKET_TTL_SECONDS },
    );

    const consumed = await consumeStreamTicket(issued.ticket);
    expect(consumed).toMatchObject({ jobId: "job-1", address: "GADDRESS", token: "jwt-token" });
    expect(await consumeStreamTicket(issued.ticket)).toBeNull();
    expect(evalMock).toHaveBeenCalledTimes(2);
  });

  it("returns null for expired or malformed Redis ticket payloads", async () => {
    const evalMock = vi
      .fn()
      .mockResolvedValueOnce(
        JSON.stringify({ jobId: "job-1", address: "G", token: "t", expiresAt: Date.now() - 1 }),
      )
      .mockResolvedValueOnce("{not-json");
    configureStreamTicketStore({ set: vi.fn(), eval: evalMock });

    expect(await consumeStreamTicket("ticket-expired")).toBeNull();
    expect(await consumeStreamTicket("ticket-corrupt")).toBeNull();
  });

  it("falls back to the in-memory store when the Redis write fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    configureStreamTicketStore({
      set: vi.fn().mockRejectedValue(new Error("redis unavailable")),
      eval: vi.fn(),
    });

    const issued = await issueStreamTicket("job-2", "GADDRESS", "jwt-token");
    const consumed = await consumeStreamTicket(issued.ticket);

    expect(consumed).toMatchObject({ jobId: "job-2", address: "GADDRESS", token: "jwt-token" });
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});

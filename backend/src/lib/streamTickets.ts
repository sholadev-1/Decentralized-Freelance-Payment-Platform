/**
 * streamTickets.ts
 *
 * Short-lived, single-use tickets for opening a job SSE stream (issue #510).
 * Native browser `EventSource` cannot send an Authorization header, so putting
 * the long-lived JWT in the query string leaked it into access logs, proxies,
 * and browser history. The client now exchanges its bearer token for an opaque
 * ticket that expires quickly, is bound to one job and address, and is consumed
 * atomically on first use. The ticket record keeps the underlying token
 * server-side so the stream can revalidate the session periodically.
 */

import { randomBytes } from "node:crypto";
import { config } from "../config";

export interface StreamTicketData {
  jobId: string;
  address: string;
  token: string;
  expiresAt: number;
}

interface TicketRedis {
  set(key: string, value: string, options: { EX: number }): Promise<unknown>;
  eval(
    script: string,
    options: { keys: string[]; arguments: string[] },
  ): Promise<unknown>;
}

const TICKET_PREFIX = "dfp:sse:ticket:";
const memoryTickets = new Map<string, StreamTicketData>();
let redisClient: TicketRedis | null = null;

export function configureStreamTicketStore(client: unknown): void {
  redisClient = (client as TicketRedis | null) ?? null;
}

export function resetStreamTicketsForTests(): void {
  memoryTickets.clear();
  redisClient = null;
}

function redisKey(ticket: string): string {
  return `${TICKET_PREFIX}${ticket}`;
}

function pruneExpired(now: number): void {
  for (const [ticket, data] of memoryTickets) {
    if (data.expiresAt <= now) memoryTickets.delete(ticket);
  }
}

export async function issueStreamTicket(
  jobId: string,
  address: string,
  token: string,
): Promise<{ ticket: string; expiresInSeconds: number }> {
  const ttlSeconds = config.SSE_TICKET_TTL_SECONDS;
  const now = Date.now();
  const ticket = randomBytes(32).toString("base64url");
  const data: StreamTicketData = {
    jobId,
    address,
    token,
    expiresAt: now + ttlSeconds * 1000,
  };

  if (redisClient) {
    try {
      await redisClient.set(redisKey(ticket), JSON.stringify(data), { EX: ttlSeconds });
      return { ticket, expiresInSeconds: ttlSeconds };
    } catch (err) {
      console.error("[streamTickets] Redis write failed, using memory fallback:", err);
    }
  }

  pruneExpired(now);
  memoryTickets.set(ticket, data);
  return { ticket, expiresInSeconds: ttlSeconds };
}

const CONSUME_SCRIPT =
  "local value = redis.call('GET', KEYS[1]); if value then redis.call('DEL', KEYS[1]) end; return value";

export async function consumeStreamTicket(ticket: string): Promise<StreamTicketData | null> {
  if (ticket.length === 0 || ticket.length > 256) return null;
  const now = Date.now();

  if (redisClient) {
    try {
      const raw = await redisClient.eval(CONSUME_SCRIPT, {
        keys: [redisKey(ticket)],
        arguments: [],
      });
      if (typeof raw === "string") {
        const parsed = parseTicket(raw, now);
        if (parsed) return parsed;
      }
    } catch (err) {
      console.error("[streamTickets] Redis consume failed, checking memory:", err);
    }
  }

  const stored = memoryTickets.get(ticket);
  memoryTickets.delete(ticket);
  if (!stored) return null;
  if (stored.expiresAt <= now) return null;
  return stored;
}

function parseTicket(raw: string, now: number): StreamTicketData | null {
  try {
    const data = JSON.parse(raw) as Partial<StreamTicketData>;
    if (
      typeof data.jobId !== "string" ||
      typeof data.address !== "string" ||
      typeof data.token !== "string" ||
      typeof data.expiresAt !== "number" ||
      data.expiresAt <= now
    ) {
      return null;
    }
    return {
      jobId: data.jobId,
      address: data.address,
      token: data.token,
      expiresAt: data.expiresAt,
    };
  } catch {
    return null;
  }
}

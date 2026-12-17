/**
 * messageBus.ts
 *
 * Fan-out of chat messages to connected SSE streams. A local EventEmitter
 * serves connections held by this process; when Redis is configured, each
 * published message is also sent over pub/sub so replicas behind a load
 * balancer deliver to clients connected to any instance.
 */

import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";

export const messageEmitter = new EventEmitter();
messageEmitter.setMaxListeners(0);

export const MESSAGE_EVENTS_CHANNEL = "dfp:messages:events";
export const INSTANCE_ID = randomUUID();

interface RedisPublisher {
  publish(channel: string, message: string): Promise<unknown>;
}

interface RedisSubscriber {
  subscribe(channel: string, listener: (message: string) => void): Promise<unknown>;
}

let publisher: RedisPublisher | null = null;

export function configureMessageBus(publisherClient: unknown, subscriberClient?: unknown): void {
  publisher = (publisherClient as RedisPublisher | null) ?? null;
  if (!subscriberClient) return;

  const subscriber = subscriberClient as RedisSubscriber;
  void subscriber
    .subscribe(MESSAGE_EVENTS_CHANNEL, (raw) => {
      try {
        const envelope = JSON.parse(raw) as { origin?: string; message?: unknown };
        if (!envelope || envelope.origin === INSTANCE_ID || !envelope.message) return;
        messageEmitter.emit("message", envelope.message);
      } catch {
        // Ignore malformed pub/sub payloads.
      }
    })
    .catch((err: unknown) => {
      console.error("[messageBus] Failed to subscribe to Redis channel:", err);
    });
}

export function resetMessageBusForTests(): void {
  publisher = null;
}

export function publishMessageEvent(message: unknown): void {
  messageEmitter.emit("message", message);
  if (!publisher) return;

  const envelope = JSON.stringify({ origin: INSTANCE_ID, message });
  void publisher.publish(MESSAGE_EVENTS_CHANNEL, envelope).catch((err: unknown) => {
    console.error("[messageBus] Failed to publish message event:", err);
  });
}

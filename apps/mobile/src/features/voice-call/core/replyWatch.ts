import { msg } from "gt-react-native";
import { m } from "../../../i18n/messages";
import { LiveContentChunker } from "./contentChunker";
import type { T3ThreadRef, T3ThreadSummary, T3ThreadWatchEvent } from "./types";

export interface ReplyWatchOptions {
  readonly now?: () => number;
  readonly readGraceMs?: number;
  readonly watchPendingRequests?: boolean;
}

export interface SpokenThreadUpdate {
  readonly kind: "request" | "update";
  readonly dedupKey: string;
  readonly requestId?: string;
  readonly thread: T3ThreadSummary;
  readonly text: string;
  readonly outcome: "completed" | "failed" | "approval" | "question";
}

const MAX_UNWATCHED_RESULTS = 64;
const RECENT_RESULT_MS = 10_000;
const MAX_NOTICE_KEYS = 512;

function threadKey(thread: T3ThreadRef): string {
  return JSON.stringify([thread.environmentId, thread.threadId]);
}

export function scopedRequestKey(thread: T3ThreadRef, requestId: string): string {
  return JSON.stringify([thread.environmentId, thread.threadId, requestId]);
}

function comparable(text: string): string {
  return text
    .trim()
    .replace(/\s+/gu, " ")
    .replace(/(?:…|\.\.\.)$/u, "");
}

export class ReplyWatch {
  private readonly watched = new Set<string>();
  private readonly pendingRequests = new Map<
    string,
    Extract<T3ThreadWatchEvent, { type: "request_pending" }>
  >();
  private readonly announced = new Set<string>();
  private readonly reads = new Map<string, { text: string; expiresAt: number }>();
  private readonly unwatched = new Map<string, { event: T3ThreadWatchEvent; receivedAt: number }>();
  private readonly now: () => number;
  private readonly grace: number;
  private readonly watchPendingRequests: boolean;

  constructor(options: ReplyWatchOptions = {}) {
    this.now = options.now ?? Date.now;
    this.grace = options.readGraceMs ?? 5_000;
    this.watchPendingRequests = options.watchPendingRequests ?? true;
  }

  touch(thread: T3ThreadRef): SpokenThreadUpdate | undefined {
    const key = threadKey(thread);
    this.watched.add(key);
    const pending = this.unwatched.get(key);
    this.unwatched.delete(key);
    if (pending && this.now() - pending.receivedAt <= RECENT_RESULT_MS) {
      return this.onEvent(pending.event);
    }
    return undefined;
  }

  pendingNotices(thread?: T3ThreadRef): SpokenThreadUpdate[] {
    return Array.from(this.pendingRequests.values()).flatMap((event) => {
      if (thread && threadKey(event.thread) !== threadKey(thread)) return [];
      if (!this.watched.has(threadKey(event.thread))) return [];
      const update = this.requestNotice(event);
      return this.shouldDeliver(update) ? [update] : [];
    });
  }

  noteRead(thread: T3ThreadRef, latestAssistantText: string): void {
    const text = comparable(latestAssistantText);
    if (text) this.reads.set(threadKey(thread), { text, expiresAt: this.now() + this.grace });
  }

  shouldDeliver(update: SpokenThreadUpdate): boolean {
    if (update.requestId) {
      return this.pendingRequests.has(update.requestId) && !this.announced.has(update.dedupKey);
    }
    if (update.outcome !== "completed") return true;
    const key = threadKey(update.thread);
    const read = this.reads.get(key);
    if (!read) return true;
    if (this.now() > read.expiresAt) {
      this.reads.delete(key);
      return true;
    }
    const text = comparable(update.text);
    return read.text !== text && !(read.text.length >= 40 && text.startsWith(read.text));
  }

  onEvent(event: T3ThreadWatchEvent): SpokenThreadUpdate | undefined {
    const key = threadKey(event.thread);
    if (event.type === "thread_started") {
      this.unwatched.delete(key);
      this.reads.delete(key);
      return undefined;
    }
    if (event.type === "request_resolved") {
      this.pendingRequests.delete(scopedRequestKey(event.thread, event.requestId));
      return undefined;
    }
    if (event.type === "request_pending") {
      this.pendingRequests.set(scopedRequestKey(event.thread, event.request.requestId), event);
      if (this.watchPendingRequests) this.watched.add(key);
      const update = this.requestNotice(event);
      return this.watched.has(key) && this.shouldDeliver(update) ? update : undefined;
    }

    if (!this.watched.has(key)) {
      this.unwatched.delete(key);
      this.unwatched.set(key, { event, receivedAt: this.now() });
      if (this.unwatched.size > MAX_UNWATCHED_RESULTS) {
        const oldest = this.unwatched.keys().next().value;
        if (oldest !== undefined) this.unwatched.delete(oldest);
      }
      return undefined;
    }

    const dedupKey = JSON.stringify([key, "run", event.runKey]);
    if (this.announced.has(dedupKey)) return undefined;
    const update: SpokenThreadUpdate = {
      kind: "update",
      dedupKey,
      thread: event.thread,
      outcome: event.type === "thread_failed" ? "failed" : "completed",
      text:
        event.type === "thread_failed"
          ? LiveContentChunker.clean(event.errorMessage)
          : event.latestAssistantText,
    };
    this.noteDelivered(update);
    return this.shouldDeliver(update) ? update : undefined;
  }

  private requestNotice(
    event: Extract<T3ThreadWatchEvent, { type: "request_pending" }>,
  ): SpokenThreadUpdate {
    const { request, thread } = event;
    const requestId = scopedRequestKey(thread, request.requestId);
    const detail = request.requiresScreenReview
      ? m(msg("Review the exact approval details in the thread on your phone."))
      : request.detail;
    return {
      kind: "request",
      dedupKey: requestId,
      requestId,
      thread,
      outcome: request.kind,
      text: [...new Set([request.title.trim(), detail.trim()].filter(Boolean))]
        .map((part) => (/[.!?]$/u.test(part) ? part : part + "."))
        .join(" "),
    };
  }

  noteDelivered(update: SpokenThreadUpdate): void {
    this.announced.add(update.dedupKey);
    if (this.announced.size > MAX_NOTICE_KEYS) {
      const oldest = this.announced.values().next().value;
      if (oldest !== undefined) this.announced.delete(oldest);
    }
  }
}

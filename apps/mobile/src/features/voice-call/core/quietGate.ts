export interface QuietDelivery {
  readonly kind: "answer" | "request" | "update";
  readonly dedupKey: string;
  readonly requestId?: string;
}

export interface QuietGateClock {
  now(): number;
  schedule(callback: () => void, delayMs: number): () => void;
}

export interface QuietGateOptions {
  readonly clock?: QuietGateClock;
  readonly answerDelayMs?: number;
  readonly updateDelayMs?: number;
  readonly userSpeechHoldMs?: number;
  readonly foregroundHoldMs?: number;
}

const realClock: QuietGateClock = {
  now: () => Date.now(),
  schedule: (callback, delayMs) => {
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  },
};
const priorities = { answer: 0, request: 1, update: 2 };
const MAX_RECENT_KEYS = 512;

export class QuietGate<Item extends QuietDelivery = QuietDelivery> {
  private readonly clock: QuietGateClock;
  private readonly answerDelay: number;
  private readonly updateDelay: number;
  private readonly speechHold: number;
  private readonly foregroundHold: number;
  private readonly pending = new Map<string, { item: Item; enqueuedAt: number }>();
  private readonly delivered = new Set<string>();
  private cancelTimer: (() => void) | undefined;
  private assistantSpeaking = false;
  private paused = false;
  private disposed = false;
  private foregroundSince: number | undefined;
  private quietSince: number;

  constructor(
    private readonly onDelivery: (item: Item) => unknown,
    options: QuietGateOptions = {},
  ) {
    this.clock = options.clock ?? realClock;
    this.quietSince = this.clock.now();
    this.answerDelay = options.answerDelayMs ?? 150;
    this.updateDelay = options.updateDelayMs ?? 900;
    this.speechHold = options.userSpeechHoldMs ?? 1_200;
    this.foregroundHold = options.foregroundHoldMs ?? 15_000;
  }

  noteUserSpeechStarted(): void {
    this.quietSince = this.clock.now() + this.speechHold;
    this.reschedule();
  }

  noteUserSpeechFinished(): void {
    this.quietSince = this.clock.now();
    this.reschedule();
  }

  setAssistantSpeaking(speaking: boolean): void {
    if (this.assistantSpeaking === speaking) return;
    this.assistantSpeaking = speaking;
    if (!speaking) this.quietSince = Math.max(this.quietSince, this.clock.now());
    this.reschedule();
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    if (!paused) this.quietSince = Math.max(this.quietSince, this.clock.now());
    this.reschedule();
  }

  setForegroundActive(active: boolean): void {
    this.foregroundSince = active ? (this.foregroundSince ?? this.clock.now()) : undefined;
    this.reschedule();
  }

  enqueue(item: Item): void {
    if (this.disposed || this.pending.has(item.dedupKey) || this.delivered.has(item.dedupKey))
      return;
    this.pending.set(item.dedupKey, { item, enqueuedAt: this.clock.now() });
    this.reschedule();
  }

  remove(dedupKey: string): void {
    if (this.pending.delete(dedupKey)) this.reschedule();
  }

  dispose(): void {
    this.disposed = true;
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    this.pending.clear();
    this.delivered.clear();
  }

  private reschedule(): void {
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    if (this.disposed || this.paused || this.assistantSpeaking) return;

    let next: { item: Item; enqueuedAt: number } | undefined;
    for (const entry of this.pending.values()) {
      if (!next || priorities[entry.item.kind] < priorities[next.item.kind]) next = entry;
    }
    if (!next) return;

    const { item, enqueuedAt } = next;
    const answer = item.kind === "answer";
    const settleUntil =
      Math.max(enqueuedAt, this.quietSince) + (answer ? this.answerDelay : this.updateDelay);
    const foregroundUntil =
      !answer && this.foregroundSince !== undefined
        ? this.foregroundSince + this.foregroundHold
        : settleUntil;
    const delay = Math.max(0, Math.max(settleUntil, foregroundUntil) - this.clock.now());
    this.cancelTimer = this.clock.schedule(() => {
      this.cancelTimer = undefined;
      this.pending.delete(item.dedupKey);
      this.quietSince = this.clock.now();
      try {
        if (this.onDelivery(item) === false || this.disposed) return;
        this.delivered.add(item.dedupKey);
        if (this.delivered.size > MAX_RECENT_KEYS) {
          const oldest = this.delivered.values().next().value;
          if (oldest !== undefined) this.delivered.delete(oldest);
        }
      } finally {
        this.reschedule();
      }
    }, delay);
  }
}

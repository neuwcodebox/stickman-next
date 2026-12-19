const maxDelayMs = 8_000;
const scoreScale = 100;
const triggerSeconds = 5;

type Gamer = { score: number; count: number };
type LastMessage = { user: string; at: number };

export type SpamPenalty = { seconds: number; count: number };

function roundEven(value: number) {
  const below = Math.floor(value);
  return value - below === 0.5 && below % 2 === 0 ? below : Math.round(value);
}

// The old JudgeService tracked the last author per channel and the gauge per user.
export class SpamDetector {
  private readonly lastByChannel = new Map<string, LastMessage>();
  private readonly user = new Map<string, Gamer>();
  constructor(private lastSunday?: string) {}

  restore(user: string, count: number) {
    this.user.set(user, { score: 0, count });
  }

  // Reset once on local Sunday, including a restart before that day's first reset.
  resetIfSunday(now: Date): string | null {
    if (now.getDay() !== 0) return null;
    const date = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
    if (date === this.lastSunday) return null;
    this.lastSunday = date;
    this.user.clear();
    return date;
  }

  private resetScore(user: string) {
    const previous = this.user.get(user);
    if (previous) previous.score = 0;
  }

  observe(channel: string, user: string, at: number): SpamPenalty | null {
    const last = this.lastByChannel.get(channel);
    if (!last || at > last.at) this.lastByChannel.set(channel, { user, at });
    if (!last) return null;
    if (last.user !== user) {
      this.resetScore(last.user);
      this.resetScore(user);
      return null;
    }
    const delay = at - last.at;
    if (delay >= maxDelayMs) {
      this.resetScore(user);
      return null;
    }

    const value = this.user.get(user) ?? { score: 0, count: 0 };
    value.score += roundEven((1 - (delay === 0 ? 10 : delay) / maxDelayMs) * scoreScale);
    const base = Math.trunc(value.score / scoreScale);
    if (base >= triggerSeconds) value.count++;
    this.user.set(user, value);
    return base >= triggerSeconds ? { seconds: base * value.count ** 2, count: value.count } : null;
  }
}

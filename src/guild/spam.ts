// Detection uses only authors, channels and timestamps, never message bodies.
const quietAfterMs = 8_000;
const scoreScale = 100;
const minimumSeconds = 5;
const maxSeconds = 15 * 60;
const weekMs = 7 * 24 * 60 * 60 * 1_000;
const sunday = Date.UTC(1970, 0, 4);

interface Burst {
  author: string;
  at: number;
  points: number;
}

export class SpamDetector {
  private readonly channels = new Map<string, Burst>();
  private readonly strikes = new Map<string, number>();
  private week = Number.NaN;

  observe(channel: string, author: string, at: number): number | null {
    const week = Math.floor((at - sunday) / weekMs);
    if (Number.isNaN(this.week) || week > this.week) {
      this.week = week;
      this.strikes.clear();
    }
    if (week < this.week) return null;

    const last = this.channels.get(channel);
    if (last && at < last.at) return null;
    if (!last || last.author !== author || at - last.at >= quietAfterMs) {
      this.channels.set(channel, { author, at, points: 0 });
      return null;
    }

    const points = last.points + Math.round((1 - (at - last.at) / quietAfterMs) * scoreScale);
    const seconds = Math.floor(points / scoreScale);
    this.channels.set(channel, { author, at, points: seconds >= minimumSeconds ? 0 : points });
    return seconds >= minimumSeconds ? seconds : null;
  }

  duration(author: string, baseSeconds: number) {
    return Math.min(maxSeconds, baseSeconds * ((this.strikes.get(author) ?? 0) + 1) ** 2);
  }

  record(author: string) {
    this.strikes.set(author, (this.strikes.get(author) ?? 0) + 1);
  }
}

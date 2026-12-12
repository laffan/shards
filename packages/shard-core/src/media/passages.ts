/**
 * When an item in `intermittent` playback plays: a seeded sequence of rests
 * and passages on the view's clock. The first passage of each item comes
 * after a short, seeded delay, so a shard's sounds and videos do not all
 * start together; after that, rests average `interval` seconds and passages
 * `length` seconds, each drawn a little longer or shorter.
 */
import { type Rng, createRng, mixSeed } from '../random';

export interface PassageSpan {
  /** Average seconds between passages. */
  interval: number;
  /** Average seconds a passage lasts. */
  length: number;
  /** The usable part of the clip, in seconds. */
  from: number;
  to: number;
}

export interface Passage {
  /** Clock time it started. */
  start: number;
  /** Seconds into the clip it plays from. */
  offset: number;
  length: number;
}

export class Passages {
  private readonly rng: Rng;
  private next: number;
  /** The next passage, drawn ahead (as shares of the span) so a player can be sent there early. */
  private ahead: { length: number; place: number };
  current: Passage | null = null;

  constructor(
    seed: number,
    public span: PassageSpan,
    now: number,
  ) {
    this.rng = createRng(mixSeed(seed, 'passages'));
    this.next = now + this.rng.range(1.5, Math.max(2, Math.min(10, span.interval)));
    this.ahead = this.draw();
  }

  private draw(): { length: number; place: number } {
    return { length: this.rng.range(0.65, 1.35), place: this.rng.next() };
  }

  /** The next passage's length and offset, for the span as it is now. */
  private planned(): { length: number; offset: number } {
    const { span, ahead } = this;
    const usable = Math.max(0.2, span.to - span.from);
    const length = Math.min(usable, Math.max(1, span.length * ahead.length));
    return { length, offset: span.from + ahead.place * Math.max(0, usable - length) };
  }

  /** Where in the clip the next passage will start, while resting; null during one. */
  get upcoming(): number | null {
    return this.current ? null : this.planned().offset;
  }

  /** Advance to `now`. Answers 'start' when a passage begins and 'end' when one ends. */
  update(now: number): 'start' | 'end' | null {
    const { span, rng } = this;
    if (this.current) {
      if (now < this.current.start + this.current.length) return null;
      this.current = null;
      this.next = now + span.interval * rng.range(0.55, 1.45);
      this.ahead = this.draw();
      return 'end';
    }
    if (now < this.next) return null;
    const { length, offset } = this.planned();
    this.current = { start: now, offset, length };
    return 'start';
  }

  /** Seconds into the clip at `now`, during a passage. */
  position(now: number): number {
    return this.current ? this.current.offset + Math.max(0, now - this.current.start) : this.span.from;
  }

  /** End the current passage now (its video got there first), and plan the next as usual. */
  finish(now: number): void {
    if (!this.current) return;
    this.current = null;
    this.next = now + this.span.interval * this.rng.range(0.55, 1.45);
    this.ahead = this.draw();
  }

  /** Stop the current passage and wait a little before the next. */
  rest(now: number): void {
    this.current = null;
    this.next = now + this.rng.range(1.5, Math.max(2, Math.min(8, this.span.interval)));
  }
}

/**
 * Sound for audio items (and video items' soundtracks, when the view is given
 * them). In `scrub` playback, which is the default, the camera plays the
 * sound: while the view turns, short grains are read from the clip at the
 * camera's playhead (the same `cameraTime` the shaders use, so the lit part
 * of the shape is what is heard), louder and denser the faster it turns. When
 * the camera stops, the sound stops. `loop` items play continuously.
 *
 * Browsers start audio only after a user gesture, so the engine starts
 * suspended: call `enable()` from a pointer or key handler.
 */
import { cameraTimeCPU } from './source';

export interface Voice {
  id: string;
  buffer: AudioBuffer;
  volume: number;
  /** Item response × the playhead offset, as the style uses them. */
  response: number;
  offset: number;
  loop: boolean;
  /** Fraction of the clip to play from and to. */
  span: [number, number];
}

interface LiveVoice extends Voice {
  pan: StereoPannerNode;
  gain: GainNode;
  due: number;
  looping: AudioBufferSourceNode | null;
}

const GRAIN = 0.11;

export class AudioEngine {
  private context: AudioContext | null = null;
  private master: GainNode | null = null;
  private voices = new Map<string, LiveVoice>();
  private pending: Voice[] = [];
  private muted = false;

  get enabled(): boolean {
    return this.context?.state === 'running';
  }

  /** Start audio (call from a user gesture). Safe to call repeatedly. */
  async enable(): Promise<void> {
    if (typeof AudioContext === 'undefined') return;
    if (!this.context) {
      this.context = new AudioContext();
      this.master = this.context.createGain();
      this.master.gain.value = this.muted ? 0 : 1;
      this.master.connect(this.context.destination);
      this.setVoices(this.pending);
    }
    if (this.context.state !== 'running') await this.context.resume();
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.master && this.context) this.master.gain.setTargetAtTime(muted ? 0 : 1, this.context.currentTime, 0.05);
  }

  /** Replace the set of voices (items with sound). */
  setVoices(voices: Voice[]): void {
    this.pending = voices;
    const context = this.context;
    if (!context || !this.master) return;
    const keep = new Set(voices.map((v) => v.id));
    for (const [id, v] of this.voices) {
      if (!keep.has(id) || voices.find((x) => x.id === id)?.buffer !== v.buffer) {
        v.looping?.stop();
        v.gain.disconnect();
        this.voices.delete(id);
      }
    }
    for (const voice of voices) {
      const live = this.voices.get(voice.id);
      if (live) {
        Object.assign(live, voice);
        continue;
      }
      const gain = context.createGain();
      gain.gain.value = voice.volume;
      const pan = context.createStereoPanner();
      gain.connect(pan).connect(this.master);
      this.voices.set(voice.id, { ...voice, gain, pan, due: 0, looping: null });
    }
  }

  /**
   * Advance by `dt` seconds. `phase` and `sensitivity` are the shared camera
   * uniforms; `speed` is the camera's angular speed; `pans` gives each
   * voice's stereo position (−1..1) as seen from the camera.
   */
  update(dt: number, phase: readonly number[], sensitivity: number, speed: number, pans: Map<string, number>): void {
    const context = this.context;
    if (!context || context.state !== 'running') return;
    const now = context.currentTime;
    for (const v of this.voices.values()) {
      v.pan.pan.setTargetAtTime(Math.max(-1, Math.min(1, pans.get(v.id) ?? 0)), now, 0.05);
      const duration = v.buffer.duration;
      const from = v.span[0] * duration;
      const to = Math.max(from + 0.05, v.span[1] * duration);
      if (v.loop) {
        if (!v.looping) {
          const src = context.createBufferSource();
          src.buffer = v.buffer;
          src.loop = true;
          src.loopStart = from;
          src.loopEnd = to;
          src.connect(v.gain);
          src.start(now, from);
          v.looping = src;
        }
        v.gain.gain.setTargetAtTime(v.volume, now, 0.05);
        continue;
      }
      if (v.looping) {
        v.looping.stop();
        v.looping = null;
      }
      // Scrub: grains while the camera moves, none while it is still.
      v.gain.gain.setTargetAtTime(v.volume, now, 0.05);
      if (speed < 0.02) {
        v.due = 0;
        continue;
      }
      const rate = Math.min(40, 6 + speed * 30);
      v.due += dt * rate;
      const level = Math.min(1, 0.25 + speed * 0.5);
      while (v.due >= 1) {
        v.due -= 1;
        const t = cameraTimeCPU(phase, v.response, sensitivity, 2, v.offset);
        const at = from + (to - from) * t;
        this.grain(context, v, Math.max(0, Math.min(duration - GRAIN, at)), level);
      }
    }
  }

  private grain(context: AudioContext, v: LiveVoice, offset: number, level: number): void {
    const src = context.createBufferSource();
    src.buffer = v.buffer;
    const env = context.createGain();
    const now = context.currentTime;
    env.gain.setValueAtTime(0, now);
    env.gain.linearRampToValueAtTime(level, now + GRAIN * 0.3);
    env.gain.linearRampToValueAtTime(0, now + GRAIN);
    src.connect(env).connect(v.gain);
    src.start(now, offset, GRAIN);
    src.onended = () => env.disconnect();
  }

  dispose(): void {
    for (const v of this.voices.values()) v.looping?.stop();
    this.voices.clear();
    void this.context?.close();
    this.context = null;
  }
}

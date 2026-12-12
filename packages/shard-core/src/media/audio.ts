/**
 * Sound for audio items, and for video items' soundtracks while they play.
 *
 * Each item plays one of three ways (`media.playback`):
 * - `intermittent` (the default): now and then the view asks for a passage
 *   (`phrase`), which fades in, plays for a few seconds and fades out;
 * - `scrub`: the camera plays the sound. While the view turns, short grains
 *   are read from the clip at the camera's playhead (the same `cameraTime`
 *   the shaders use, so the lit part of the shape is what is heard), louder
 *   and denser the faster it turns. When the camera stops, so does the sound;
 * - `loop`: plays all the time.
 *
 * A video's sound comes from its own playing <video>, routed through the same
 * mixer (`setElement`), so it is panned and muted with everything else.
 *
 * Browsers start audio only after a user gesture, so the engine starts
 * suspended: call `enable()` from a pointer or key handler.
 */
import type { Playback } from '../recipe/schema';
import { cameraTimeCPU } from './source';

export interface Voice {
  id: string;
  buffer: AudioBuffer;
  volume: number;
  /** Item response × the playhead offset, as the style uses them. */
  response: number;
  offset: number;
  mode: Playback;
  /** Fraction of the clip to play from and to. */
  span: [number, number];
}

interface LiveVoice extends Voice {
  pan: StereoPannerNode;
  gain: GainNode;
  due: number;
  looping: AudioBufferSourceNode | null;
  phrase: { source: AudioBufferSourceNode; env: GainNode } | null;
}

interface ElementVoice {
  element: HTMLMediaElement;
  volume: number;
  node: MediaElementAudioSourceNode | null;
  gain: GainNode | null;
  pan: StereoPannerNode | null;
}

const GRAIN = 0.11;
/** Seconds a passage takes to fade in and out. */
const FADE_IN = 0.35;
const FADE_OUT = 0.9;

export class AudioEngine {
  private context: AudioContext | null = null;
  /** Every voice meets here, at full level, before the mute. */
  private master: GainNode | null = null;
  /** The mute, between the mix and the speakers: a recording taps the mix. */
  private speaker: GainNode | null = null;
  private taps = new Set<MediaStreamAudioDestinationNode>();
  private voices = new Map<string, LiveVoice>();
  private elements = new Map<string, ElementVoice>();
  private pending: Voice[] = [];
  private muted = false;

  get enabled(): boolean {
    return this.context?.state === 'running';
  }

  get isMuted(): boolean {
    return this.muted;
  }

  /** Whether a video's sound can be heard now (it must play muted otherwise). */
  get audible(): boolean {
    return this.enabled && !this.muted;
  }

  /** Start audio (call from a user gesture). Safe to call repeatedly. */
  async enable(): Promise<void> {
    if (typeof AudioContext === 'undefined') return;
    if (!this.context) {
      this.context = new AudioContext();
      this.master = this.context.createGain();
      this.speaker = this.context.createGain();
      this.speaker.gain.value = this.muted ? 0 : 1;
      this.master.connect(this.speaker).connect(this.context.destination);
      this.setVoices(this.pending);
      for (const [id, v] of this.elements) this.connectElement(id, v);
    }
    if (this.context.state !== 'running') await this.context.resume();
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.speaker && this.context) this.speaker.gain.setTargetAtTime(muted ? 0 : 1, this.context.currentTime, 0.05);
  }

  /**
   * The shard's sound as a stream, for a recording: the mix before the mute,
   * so a muted editor still records it. Call `enable()` first (from a
   * gesture); null without audio. Stop it with `untap`.
   */
  tap(): MediaStreamTrack | null {
    if (!this.context || !this.master || typeof this.context.createMediaStreamDestination !== 'function') return null;
    const node = this.context.createMediaStreamDestination();
    this.master.connect(node);
    this.taps.add(node);
    return node.stream.getAudioTracks()[0] ?? null;
  }

  untap(track: MediaStreamTrack): void {
    for (const node of this.taps) {
      if (!node.stream.getAudioTracks().some((t) => t === track)) continue;
      this.master?.disconnect(node);
      this.taps.delete(node);
    }
    track.stop();
  }

  /** Replace the set of voices (items with sound). */
  setVoices(voices: Voice[]): void {
    this.pending = voices;
    const context = this.context;
    if (!context || !this.master) return;
    const keep = new Set(voices.map((v) => v.id));
    for (const [id, v] of this.voices) {
      if (!keep.has(id) || voices.find((x) => x.id === id)?.buffer !== v.buffer) {
        this.silence(v);
        v.gain.disconnect();
        this.voices.delete(id);
      }
    }
    for (const voice of voices) {
      const live = this.voices.get(voice.id);
      if (live) {
        if (live.mode !== voice.mode) this.silence(live);
        Object.assign(live, voice);
        continue;
      }
      const gain = context.createGain();
      gain.gain.value = voice.volume;
      const pan = context.createStereoPanner();
      gain.connect(pan).connect(this.master);
      this.voices.set(voice.id, { ...voice, gain, pan, due: 0, looping: null, phrase: null });
    }
  }

  /**
   * A video item's playing element, heard through the mixer. The element must
   * stay muted until `audible`; the view plays it muted before that.
   */
  setElement(id: string, element: HTMLMediaElement | null, volume = 0.8): void {
    const existing = this.elements.get(id);
    if (existing && existing.element !== element) {
      existing.gain?.disconnect();
      this.elements.delete(id);
    }
    if (!element) return;
    const v = this.elements.get(id) ?? { element, volume, node: null, gain: null, pan: null };
    v.volume = volume;
    this.elements.set(id, v);
    if (v.gain && this.context) v.gain.gain.setTargetAtTime(volume, this.context.currentTime, 0.05);
    this.connectElement(id, v);
  }

  private connectElement(_id: string, v: ElementVoice): void {
    const context = this.context;
    if (!context || !this.master || v.node) return;
    try {
      v.node = elementSource(context, v.element);
      v.gain = context.createGain();
      v.gain.gain.value = v.volume;
      v.pan = context.createStereoPanner();
      v.node.connect(v.gain).connect(v.pan).connect(this.master);
    } catch {
      v.node = null;
    }
  }

  /** Whether an element is routed through the mixer (and so may be unmuted). */
  routed(id: string): boolean {
    return !!this.elements.get(id)?.node;
  }

  /**
   * Play a passage of an intermittent voice: `from` seconds into the clip,
   * `length` seconds long, faded in and out. Returns false if nothing can be
   * heard (audio not started, muted, or no such voice).
   */
  phrase(id: string, from: number, length: number): boolean {
    const context = this.context;
    const v = this.voices.get(id);
    if (!context || context.state !== 'running' || !v || this.muted) return false;
    this.stopPhrase(v);
    const now = context.currentTime;
    const source = context.createBufferSource();
    source.buffer = v.buffer;
    const env = context.createGain();
    const len = Math.max(0.2, Math.min(length, v.buffer.duration - from));
    env.gain.setValueAtTime(0, now);
    env.gain.linearRampToValueAtTime(1, now + Math.min(FADE_IN, len / 3));
    env.gain.setValueAtTime(1, now + Math.max(len - FADE_OUT, len * 0.6));
    env.gain.linearRampToValueAtTime(0, now + len);
    source.connect(env).connect(v.gain);
    source.start(now, Math.max(0, from), len + 0.05);
    const phrase = { source, env };
    source.onended = () => {
      env.disconnect();
      if (v.phrase === phrase) v.phrase = null;
    };
    v.phrase = phrase;
    v.gain.gain.setTargetAtTime(v.volume, now, 0.05);
    return true;
  }

  private stopPhrase(v: LiveVoice): void {
    if (!v.phrase || !this.context) return;
    const { source, env } = v.phrase;
    const now = this.context.currentTime;
    env.gain.cancelScheduledValues(now);
    env.gain.setTargetAtTime(0, now, 0.08);
    source.stop(now + 0.4);
    v.phrase = null;
  }

  private silence(v: LiveVoice): void {
    v.looping?.stop();
    v.looping = null;
    this.stopPhrase(v);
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
    for (const [id, e] of this.elements) e.pan?.pan.setTargetAtTime(clampPan(pans.get(id)), now, 0.05);
    for (const v of this.voices.values()) {
      v.pan.pan.setTargetAtTime(clampPan(pans.get(v.id)), now, 0.05);
      const duration = v.buffer.duration;
      const from = v.span[0] * duration;
      const to = Math.max(from + 0.05, v.span[1] * duration);
      v.gain.gain.setTargetAtTime(v.volume, now, 0.05);
      if (v.mode === 'loop') {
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
        continue;
      }
      if (v.looping) {
        v.looping.stop();
        v.looping = null;
      }
      if (v.mode === 'intermittent') continue;
      // Scrub: grains while the camera moves, none while it is still.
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
    for (const v of this.voices.values()) this.silence(v);
    this.voices.clear();
    for (const e of this.elements.values()) e.gain?.disconnect();
    this.elements.clear();
    this.taps.clear();
    void this.context?.close();
    this.context = null;
  }
}

const clampPan = (p: number | undefined) => Math.max(-1, Math.min(1, p ?? 0));

/** An element can feed only one source node, ever: keep it with the element. */
const sources = new WeakMap<HTMLMediaElement, MediaElementAudioSourceNode>();
function elementSource(context: AudioContext, element: HTMLMediaElement): MediaElementAudioSourceNode {
  let node = sources.get(element);
  if (!node || node.context !== context) {
    node = context.createMediaElementSource(element);
    sources.set(element, node);
  }
  return node;
}

import type { GameEvent } from './game.ts';

export interface SoundVolume {
  se: number;
  voice: number;
}

const defaults: SoundVolume = { se: 75, voice: 100 };
const settingsKey = 'local-mahjong.sound';
const voiceFolders = ['player', 'cpu-1', 'cpu-2', 'cpu-3'];
const discardPath = 'se/discard.mp3';

function validVolume(value: unknown, fallback: number) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : fallback;
}

export function readSoundVolume(): SoundVolume {
  try {
    const saved = JSON.parse(localStorage.getItem(settingsKey) ?? 'null');
    return { se: validVolume(saved?.se, defaults.se), voice: validVolume(saved?.voice, defaults.voice) };
  } catch {
    return { ...defaults };
  }
}

export function writeSoundVolume(volume: SoundVolume) {
  try {
    localStorage.setItem(settingsKey, JSON.stringify(volume));
  } catch {
    // Volume controls still work when browser storage is unavailable.
  }
}

export function createGameAudio(initialVolume: SoundVolume) {
  let volume = initialVolume;
  let output: { context: AudioContext; gain: Record<keyof SoundVolume, GainNode> } | undefined;
  const clips = new Map<string, Promise<AudioBuffer | undefined>>();
  const active = new Set<AudioBufferSourceNode>();
  let session = 0;
  let voices = Promise.resolve();

  function load(context: AudioContext, path: string) {
    const cached = clips.get(path);
    if (cached) return cached;

    const clip = (async () => {
      try {
        const response = await fetch(import.meta.env.BASE_URL + 'audio/' + path);
        if (!response.ok || response.headers.get('content-type')?.includes('text/html')) return;
        return await context.decodeAudioData(await response.arrayBuffer());
      } catch {
        // An optional audio file may be absent or unreadable.
      }
    })();
    clips.set(path, clip);
    return clip;
  }

  function setVolume(next: SoundVolume) {
    volume = next;
    if (!output) return;
    output.gain.se.gain.value = volume.se / 100;
    output.gain.voice.gain.value = volume.voice / 100;
  }

  function activate() {
    try {
      if (!output) {
        const context = new AudioContext();
        const se = context.createGain();
        const voice = context.createGain();
        se.connect(context.destination);
        voice.connect(context.destination);
        output = { context, gain: { se, voice } };
        setVolume(volume);
      }
      if (output.context.state !== 'running') void output.context.resume().catch(() => {});
      if (volume.se) void load(output.context, discardPath);
    } catch {
      // Keep the match playable when audio is unavailable.
    }
  }

  async function playClip(channel: keyof SoundVolume, clip: AudioBuffer | undefined, startedIn: number) {
    if (session !== startedIn || !volume[channel] || !output || !clip || output.context.state !== 'running') return;
    const source = output.context.createBufferSource();
    source.buffer = clip;
    source.connect(output.gain[channel]);
    await new Promise<void>(resolve => {
      source.onended = () => {
        active.delete(source);
        source.disconnect();
        resolve();
      };
      source.start();
      active.add(source);
    });
  }

  function play(event: GameEvent) {
    if (!output) return;
    const { context } = output;
    const startedIn = session;
    if (event.type === 'discard') {
      if (volume.se) void load(context, discardPath).then(clip => playClip('se', clip, startedIn)).catch(() => {});
      return;
    }
    if (!volume.voice) return;
    const filename = event.type + '.mp3';
    voices = voices.then(async () => {
      if (session !== startedIn || !volume.voice) return;
      const folder = voiceFolders[event.seat];
      const preferred = folder ? await load(context, 'voice/' + folder + '/' + filename) : undefined;
      const clip = preferred ?? await load(context, 'voice/default/' + filename);
      await playClip('voice', clip, startedIn);
    }).catch(() => {});
  }

  function stop() {
    session++;
    voices = Promise.resolve();
    for (const source of active) source.stop();
    active.clear();
  }

  return { activate, play, setVolume, stop };
}

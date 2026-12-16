/**
 * Ecualizador y reverb con Web Audio.
 * La cadena solo se crea al activar alguno: hasta entonces el audio sale directo,
 * igual que siempre (importa para sonar con la pantalla apagada en Android).
 * Una vez creada se queda hasta cerrar la app: un <audio> no puede volver a salir directo.
 */

export const EQ_BANDS = [60, 230, 910, 3600, 14000];

export const EQ_PRESETS: Record<string, number[]> = {
  Normal: [0, 0, 0, 0, 0],
  Bajos: [6, 4, 0, 0, 0],
  Voces: [-2, 0, 3, 4, 1],
  Rock: [4, 2, -1, 2, 4],
  Pop: [-1, 2, 4, 2, -1],
  Electrónica: [5, 3, 0, 2, 4],
};

export interface SoundSettings {
  /** Ganancia en dB de cada banda de EQ_BANDS, de -12 a 12. */
  eq: number[];
  /** Reverb de 0 (nada) a 1 (sala grande). */
  reverb: number;
}

const KEY = "foyu.sound";
const FLAT: SoundSettings = { eq: EQ_PRESETS.Normal, reverb: 0 };

export function loadSound(): SoundSettings {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (Array.isArray(saved?.eq) && saved.eq.length === EQ_BANDS.length) {
      return { eq: saved.eq.map(Number), reverb: Number(saved.reverb) || 0 };
    }
  } catch {
    // Ajuste dañado: se vuelve al sonido normal.
  }
  return FLAT;
}

interface Engine {
  ctx: AudioContext;
  bus: GainNode;
  bands: BiquadFilterNode[];
  dry: GainNode;
  wet: GainNode;
}

const elements = new Set<HTMLAudioElement>();
const attached = new WeakSet<HTMLAudioElement>();
let engine: Engine | null = null;
let sound = loadSound();

const needed = () => sound.reverb > 0 || sound.eq.some((gain) => gain !== 0);

/** Llama al crear cada <audio>, antes de darle `src`. */
export function registerAudio(audio: HTMLAudioElement) {
  // Sin CORS, Web Audio recibe silencio de un audio de otro origen (el puente local lo permite).
  audio.crossOrigin = "anonymous";
  elements.add(audio);
  if (engine) attach(engine, audio);
  else if (needed()) build();
}

export function setSound(next: SoundSettings) {
  sound = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // Sin almacenamiento, el ajuste dura hasta cerrar la app.
  }
  if (!engine && needed()) build();
  apply();
}

function attach(target: Engine, audio: HTMLAudioElement) {
  if (attached.has(audio)) return;
  attached.add(audio);
  target.ctx.createMediaElementSource(audio).connect(target.bus);
}

/** Respuesta de una sala: ruido que se apaga en `seconds`. */
function impulse(ctx: AudioContext, seconds: number): AudioBuffer {
  const length = Math.floor(ctx.sampleRate * seconds);
  const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
  for (let channel = 0; channel < 2; channel += 1) {
    const data = buffer.getChannelData(channel);
    for (let i = 0; i < length; i += 1) {
      data[i] = (Math.random() * 2 - 1) * (1 - i / length) ** 3;
    }
  }
  return buffer;
}

function build() {
  const ctx = new AudioContext();
  const bus = ctx.createGain();
  const bands = EQ_BANDS.map((frequency, index) => {
    const filter = ctx.createBiquadFilter();
    filter.type = index === 0 ? "lowshelf" : index === EQ_BANDS.length - 1 ? "highshelf" : "peaking";
    filter.frequency.value = frequency;
    return filter;
  });
  bus.connect(bands[0]);
  bands.slice(1).forEach((band, index) => bands[index].connect(band));

  const last = bands[bands.length - 1];
  const dry = ctx.createGain();
  const wet = ctx.createGain();
  const room = ctx.createConvolver();
  room.buffer = impulse(ctx, 2.8);
  last.connect(dry).connect(ctx.destination);
  last.connect(room).connect(wet).connect(ctx.destination);

  engine = { ctx, bus, bands, dry, wet };
  for (const audio of elements) attach(engine, audio);
}

function apply() {
  if (!engine) return;
  const { ctx } = engine;
  void ctx.resume().catch(() => {});
  const now = ctx.currentTime;
  const glide = (param: AudioParam, value: number) => param.setTargetAtTime(value, now, 0.08);
  engine.bands.forEach((band, index) => glide(band.gain, sound.eq[index] ?? 0));
  glide(engine.wet.gain, sound.reverb * 0.9);
  glide(engine.dry.gain, 1 - sound.reverb * 0.35);
}

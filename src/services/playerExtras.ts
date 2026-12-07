import type { OfflineTrack, ShuffleMode, YoutubeTrack } from "../types/youtube";

// Lógica sin React ni navegador para "sigue donde lo dejaste", el temporizador
// para dormir y las descargas automáticas. Se prueba en playerExtras.test.ts.

/* ---------- Sigue donde lo dejaste ---------- */

export interface SavedSession {
  track: YoutubeTrack;
  /** Lista desde la que sonaba (recortada alrededor de la canción). */
  context: YoutubeTrack[];
  position: number;
  shuffle: ShuffleMode;
}

/** Canciones de la lista que se guardan como máximo. */
export const SESSION_CONTEXT_LIMIT = 300;

function isTrack(value: unknown): value is YoutubeTrack {
  const track = value as YoutubeTrack | null;
  return !!track && typeof track.videoId === "string" && track.videoId !== "";
}

/** Recorta la lista dejando la canción actual dentro, para no llenar el almacenamiento. */
export function trimContext(
  context: YoutubeTrack[],
  track: YoutubeTrack,
  limit = SESSION_CONTEXT_LIMIT,
): YoutubeTrack[] {
  if (context.length <= limit) return context;
  const index = Math.max(0, context.findIndex((item) => item.videoId === track.videoId));
  const start = Math.min(Math.max(0, index - Math.floor(limit / 3)), context.length - limit);
  return context.slice(start, start + limit);
}

export function serializeSession(session: SavedSession): string {
  return JSON.stringify({
    ...session,
    context: trimContext(session.context, session.track),
    position: Math.max(0, Math.floor(session.position)),
  });
}

/** Lee la sesión guardada; cualquier dato roto se descarta en vez de romper el arranque. */
export function parseSession(raw: string | null): SavedSession | null {
  if (!raw) return null;
  try {
    const data = JSON.parse(raw);
    if (!isTrack(data?.track)) return null;
    const context = Array.isArray(data.context) ? data.context.filter(isTrack) : [];
    const shuffle: ShuffleMode = ["off", "on", "smart"].includes(data.shuffle)
      ? data.shuffle
      : "off";
    const position = Number(data.position);
    return {
      track: data.track,
      context: context.length > 0 ? context : [data.track],
      position: Number.isFinite(position) && position > 0 ? position : 0,
      shuffle,
    };
  } catch {
    return null;
  }
}

/* ---------- Temporizador para dormir ---------- */

export type SleepTimer =
  | { kind: "minutes"; minutes: number; endsAt: number }
  | { kind: "tracks"; remaining: number };

/** El volumen baja poco a poco durante el último tramo. */
export const SLEEP_FADE_MS = 45_000;

/** Factor de volumen (1 = normal, 0 = hora de pausar) para un temporizador por minutos. */
export function sleepVolumeFactor(timer: SleepTimer | null, now: number): number {
  if (!timer || timer.kind !== "minutes") return 1;
  const left = timer.endsAt - now;
  if (left <= 0) return 0;
  return Math.min(1, left / SLEEP_FADE_MS);
}

/** Cuenta una canción terminada. Devuelve el temporizador nuevo y si hay que parar. */
export function sleepAfterTrack(timer: SleepTimer | null): {
  timer: SleepTimer | null;
  stop: boolean;
} {
  if (!timer || timer.kind !== "tracks") return { timer, stop: false };
  const remaining = timer.remaining - 1;
  return remaining <= 0
    ? { timer: null, stop: true }
    : { timer: { kind: "tracks", remaining }, stop: false };
}

/** Texto corto de lo que falta, para el botón del reproductor. */
export function sleepLabel(timer: SleepTimer | null, now: number): string {
  if (!timer) return "";
  if (timer.kind === "tracks") {
    return timer.remaining === 1 ? "Al terminar esta" : `${timer.remaining} canciones`;
  }
  const minutes = Math.max(0, Math.ceil((timer.endsAt - now) / 60_000));
  return `${minutes} min`;
}

/* ---------- Descargas automáticas ---------- */

export interface PlayCount {
  count: number;
  track: YoutubeTrack;
}
export type PlayCounts = Record<string, PlayCount>;

export const PLAY_COUNTS_LIMIT = 500;
/** Veces que debe sonar una canción para contar como de las que más escuchas. */
export const MOST_PLAYED_MIN = 3;
/** Tamaño supuesto de una canción mientras no haya descargas con qué medir. */
export const DEFAULT_TRACK_BYTES = 4 * 1024 * 1024;

export function bumpPlayCount(counts: PlayCounts, track: YoutubeTrack): PlayCounts {
  const next: PlayCounts = {
    ...counts,
    [track.videoId]: { count: (counts[track.videoId]?.count ?? 0) + 1, track },
  };
  const ids = Object.keys(next);
  if (ids.length <= PLAY_COUNTS_LIMIT) return next;
  // Se olvidan las menos escuchadas para no crecer sin límite.
  ids
    .sort((a, b) => next[a].count - next[b].count)
    .slice(0, ids.length - PLAY_COUNTS_LIMIT)
    .forEach((id) => delete next[id]);
  return next;
}

export function parsePlayCounts(raw: string | null): PlayCounts {
  try {
    const data = JSON.parse(raw ?? "{}");
    if (!data || typeof data !== "object" || Array.isArray(data)) return {};
    const clean: PlayCounts = {};
    for (const [id, value] of Object.entries(data as Record<string, PlayCount>)) {
      if (isTrack(value?.track) && Number(value.count) > 0) {
        clean[id] = { count: Number(value.count), track: value.track };
      }
    }
    return clean;
  } catch {
    return {};
  }
}

export function usedBytes(downloads: OfflineTrack[]): number {
  return downloads.reduce((sum, item) => sum + (item.sizeBytes || 0), 0);
}

/**
 * Qué descargar solo: primero tus Me gusta (los más recientes antes) y luego
 * las que más repites, sin pasar del espacio elegido.
 */
export function pickAutoDownloads(
  likes: YoutubeTrack[],
  counts: PlayCounts,
  downloads: OfflineTrack[],
  limitBytes: number,
): YoutubeTrack[] {
  const used = usedBytes(downloads);
  const measured = downloads.filter((item) => item.sizeBytes > 0);
  const perTrack =
    measured.length > 0 ? usedBytes(measured) / measured.length : DEFAULT_TRACK_BYTES;
  const room = Math.floor((limitBytes - used) / perTrack);
  if (room <= 0) return [];

  const taken = new Set(downloads.map((item) => item.videoId));
  const mostPlayed = Object.values(counts)
    .filter((item) => item.count >= MOST_PLAYED_MIN)
    .sort((a, b) => b.count - a.count)
    .map((item) => item.track);

  const picks: YoutubeTrack[] = [];
  for (const track of [...likes, ...mostPlayed]) {
    if (picks.length >= room) break;
    if (taken.has(track.videoId)) continue;
    taken.add(track.videoId);
    picks.push(track);
  }
  return picks;
}

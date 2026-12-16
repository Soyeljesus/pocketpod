import type { YoutubeTrack } from "../types/youtube";

export interface LyricLine {
  time: number;
  text: string;
}

export interface Lyrics {
  /** Líneas con tiempo; vacío si la letra no viene sincronizada. */
  lines: LyricLine[];
  plain: string | null;
}

/** Convierte una letra LRC (`[01:02.34] texto`) en líneas ordenadas por tiempo. */
export function parseLrc(lrc: string): LyricLine[] {
  const lines: LyricLine[] = [];
  for (const raw of lrc.split(/\r?\n/)) {
    const tags = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
    if (tags.length === 0) continue;
    const text = raw.replace(/\[[^\]]*\]/g, "").trim() || "♪";
    for (const tag of tags) lines.push({ time: Number(tag[1]) * 60 + Number(tag[2]), text });
  }
  return lines.sort((a, b) => a.time - b.time);
}

/** Índice de la línea que se canta en `seconds`, o -1 antes de la primera. */
export function activeLine(lines: LyricLine[], seconds: number): number {
  let index = -1;
  for (let i = 0; i < lines.length && lines[i].time <= seconds; i += 1) index = i;
  return index;
}

/** Título sin "(con …)", "(feat. …)" ni etiquetas entre corchetes, para buscar la letra. */
export function cleanTitle(title: string): string {
  return title
    .replace(/\s*[([](?:con|feat\.?|ft\.?|with|prod\.?)[^)\]]*[)\]]/gi, "")
    .replace(/\s*\[[^\]]*\]/g, "")
    .trim();
}

/** Primer artista de "A y B", "A, B" o "A & B". */
export function mainArtist(artist: string): string {
  return artist.split(/,| y | & | feat\.? | ft\.? /i)[0].trim();
}

const API = "https://lrclib.net/api";
const cache = new Map<string, Lyrics | null>();

interface LrclibItem {
  duration?: number;
  syncedLyrics?: string | null;
  plainLyrics?: string | null;
}

function toLyrics(item: LrclibItem | null | undefined): Lyrics | null {
  if (!item) return null;
  const lines = item.syncedLyrics ? parseLrc(item.syncedLyrics) : [];
  const plain = item.plainLyrics?.trim() || null;
  return lines.length > 0 || plain ? { lines, plain } : null;
}

/** Busca la letra en LRCLIB (gratis, sin cuenta). Prefiere la sincronizada. */
export async function fetchLyrics(track: YoutubeTrack): Promise<Lyrics | null> {
  if (cache.has(track.videoId)) return cache.get(track.videoId) ?? null;
  const title = cleanTitle(track.title);
  const artist = mainArtist(track.artist);
  const params = new URLSearchParams({ track_name: title, artist_name: artist });

  let result: Lyrics | null = null;
  try {
    const exact = new URLSearchParams(params);
    if (track.durationSec) exact.set("duration", String(Math.round(track.durationSec)));
    const response = await fetch(`${API}/get?${exact}`);
    if (response.ok) result = toLyrics(await response.json());

    if (!result || result.lines.length === 0) {
      const search = await fetch(`${API}/search?${params}`);
      const items: LrclibItem[] = search.ok ? await search.json() : [];
      const close = (item: LrclibItem) =>
        !track.durationSec || Math.abs((item.duration ?? 0) - track.durationSec) <= 6;
      const best =
        items.find((item) => item.syncedLyrics && close(item)) ??
        items.find((item) => item.syncedLyrics) ??
        items.find((item) => item.plainLyrics);
      result = toLyrics(best) ?? result;
    }
  } catch {
    // Sin internet no se guarda en caché, para reintentar luego.
    return null;
  }
  cache.set(track.videoId, result);
  return result;
}

/**
 * De unos resultados de búsqueda, las versiones instrumentales de `track`:
 * que lo diga en el título y dure casi lo mismo (así la letra sigue a tiempo).
 */
export function pickInstrumentals(track: YoutubeTrack, results: YoutubeTrack[]): YoutubeTrack[] {
  const artist = mainArtist(track.artist).toLowerCase();
  // Primero las del propio artista (la instrumental oficial suena igual que la canción);
  // las subidas por otros a veces quitan la voz con un programa y suenan robóticas.
  const official = (item: YoutubeTrack) => (item.artist.toLowerCase().includes(artist) ? 0 : 1);
  return results
    .filter(
      (item, index) =>
        item.videoId !== track.videoId &&
        results.findIndex((other) => other.videoId === item.videoId) === index &&
        /instrumental|karaoke/i.test(item.title) &&
        !/cover|remix|live|en vivo|slowed|sped|type beat/i.test(item.title) &&
        Math.abs((item.durationSec || 0) - (track.durationSec || 0)) <= 3,
    )
    .sort((a, b) => official(a) - official(b));
}

/**
 * Cuánto se ha cantado de la línea `index` (0 a 1). LRCLIB solo da cuándo
 * empieza cada línea: se estima cuánto dura cantarla por su largo, sin pasar
 * de la siguiente; si la nota se sostiene, la línea queda completa.
 */
export function lineProgress(lines: LyricLine[], index: number, seconds: number): number {
  const line = lines[index];
  if (!line) return 0;
  const gap = (lines[index + 1]?.time ?? line.time + 6) - line.time;
  const sung = Math.min(gap * 0.9, 0.4 + line.text.length * 0.07);
  return Math.min(1, Math.max(0, (seconds - line.time) / Math.max(sung, 0.3)));
}

import { registerAudio } from "../services/audioFx";
import { cleanTitle, mainArtist, pickInstrumentals } from "../services/lyrics";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MediaState } from "../types/media";
import type {
  MusicBridgeInfo,
  OfflineTrack,
  QueueItem,
  ShuffleMode,
  YoutubeTrack,
} from "../types/youtube";
import {
  downloadTrack as requestDownload,
  fetchRadio,
  getBridgeInfo,
  getOfflineStreamUrl,
  getStreamUrl,
  listDownloads,
  removeDownload as requestRemoveDownload,
  searchYoutubeMusic,
  suggestYoutubeMusic,
} from "../services/youtubeMusic";
import type { SearchSuggestions } from "../services/youtubeMusic";
import {
  bumpPlayCount,
  parsePlayCounts,
  parseSession,
  serializeSession,
  sleepAfterTrack,
  sleepVolumeFactor,
} from "../services/playerExtras";
import type { SleepTimer } from "../services/playerExtras";

type PlaybackStatus = "playing" | "paused" | "stopped";

const LIKES_KEY = "pocketpod.youtube.likes";
const LIKES_UPDATED_KEY = "pocketpod.youtube.likes.updatedAt";
/** En aleatorio inteligente suena una recomendación cada 3 canciones. */
const SMART_EVERY = 3;
const SMART_SEEDS = 4;
const VOLUME_KEY = "foyu.volume";
const HISTORY_KEY = "foyu.history";
const CROSSFADE_KEY = "foyu.crossfade";
/** Canción, lista y minuto en que ibas, para seguir al volver a abrir. */
export const SESSION_KEY = "foyu.session";
/** Cuántas veces sonó cada canción (para las descargas automáticas). */
export const PLAY_COUNTS_KEY = "foyu.playCounts";
/** Cada cuánto se guarda el minuto en que vas. */
const SESSION_SAVE_MS = 5000;

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Sin almacenamiento, el dato dura hasta cerrar la app.
  }
}
/** Segundos sin avanzar antes de reanudar el audio. */
const STALL_SECONDS = 8;
const MAX_RECOVERIES = 3;

function loadCrossfade(): number {
  try {
    const value = Number(localStorage.getItem(CROSSFADE_KEY) ?? 0);
    return [0, 3, 6, 9, 12].includes(value) ? value : 0;
  } catch {
    return 0;
  }
}

/** Interrumpir una reproducción (pausar o cambiar de canción) no es un error. */
function isInterruption(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}
/**
 * Con la pantalla apagada, Chromium aborta `play()` si todavía no sabe que la
 * pista tiene audio ("video-only background media was paused to save power").
 * Se reintenta en cuanto cargan los metadatos, que ya dicen que hay audio.
 */
async function playAudio(audio: HTMLAudioElement): Promise<void> {
  try {
    await audio.play();
  } catch (err) {
    if (!document.hidden || !isInterruption(err)) throw err;
    if (audio.readyState < HTMLMediaElement.HAVE_METADATA) {
      await new Promise((resolve) => {
        audio.addEventListener("loadedmetadata", resolve, { once: true });
        audio.addEventListener("error", resolve, { once: true });
      });
    }
    await audio.play();
  }
}
/**
 * Volumen mínimo de la canción que entra en un crossfade. Con volumen 0 exacto,
 * Chromium cierra la salida de audio y con la pantalla apagada no la vuelve a
 * abrir: la canción avanza en silencio. Un 1 % no se oye y lo evita.
 */
const FADE_FLOOR = 0.01;
const PLAYED_LIMIT = 60;

/** Lo último que escuchaste, solo en este dispositivo. */
function loadPlayed(): YoutubeTrack[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? "[]");
    return Array.isArray(parsed)
      ? parsed
          .filter((item) => item && typeof item.videoId === "string" && item.videoId)
          .slice(0, PLAYED_LIMIT)
      : [];
  } catch {
    return [];
  }
}
const UP_NEXT_LIMIT = 60;
const HISTORY_LIMIT = 100;
/** Canciones anteriores que se ven en el carrusel del iPod. */
const RECENT_LIMIT = 50;
const SUGGEST_DELAY_MS = 180;
const LIVE_SEARCH_DELAY_MS = 550;
const EMPTY_SUGGESTIONS: SearchSuggestions = { queries: [], tracks: [] };

function describeError(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return String(error);
}

function shuffled<T>(items: T[]): T[] {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = Math.floor(Math.random() * (index + 1));
    [copy[index], copy[other]] = [copy[other], copy[index]];
  }
  return copy;
}

/** Los "me gusta" se guardan en el dispositivo y, con cuenta, en la nube. */
function loadLikes(): YoutubeTrack[] {
  try {
    const raw = localStorage.getItem(LIKES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item) =>
          item && typeof item.videoId === "string" && item.videoId !== "",
      )
      .map((item) => ({
        videoId: String(item.videoId),
        title: String(item.title ?? ""),
        artist: String(item.artist ?? ""),
        album: String(item.album ?? ""),
        durationSec: Number(item.durationSec ?? 0) || 0,
        thumbnailUrl: item.thumbnailUrl ?? null,
      }));
  } catch {
    return [];
  }
}

function loadLikesUpdatedAt(): number {
  try {
    return Number(localStorage.getItem(LIKES_UPDATED_KEY) ?? 0) || 0;
  } catch {
    return 0;
  }
}

function saveLikes(likes: YoutubeTrack[], updatedAt: number) {
  try {
    localStorage.setItem(LIKES_KEY, JSON.stringify(likes));
    localStorage.setItem(LIKES_UPDATED_KEY, String(updatedAt));
  } catch {
    // Si localStorage no está disponible, los likes viven solo en memoria.
  }
}

export interface UseYoutubeMusicResult {
  /** Estado con la misma forma que el de Spotify/Apple Music. */
  state: MediaState;
  positionSec: number;
  current: YoutubeTrack | null;
  /** Lista desde la que se está reproduciendo. */
  queue: YoutubeTrack[];
  /** Lo que sonará después, en orden. */
  upNext: QueueItem[];
  results: YoutubeTrack[];
  suggestions: SearchSuggestions;
  query: string;
  searching: boolean;
  loading: boolean;
  error: string | null;
  available: boolean;
  unavailableReason: string | null;
  engine: string | null;
  likes: YoutubeTrack[];
  likesUpdatedAt: number;
  /** Lo último que sonó, más reciente primero. */
  played: YoutubeTrack[];
  downloads: OfflineTrack[];
  downloadsLoaded: boolean;
  downloadingId: string | null;
  downloadError: string | null;
  shuffleMode: ShuffleMode;
  smartLoading: boolean;
  repeat: boolean;
  cycleShuffle: () => void;
  setShuffleMode: (mode: ShuffleMode) => void;
  toggleRepeat: () => void;
  setQuery: (query: string) => void;
  search: (text?: string) => Promise<void>;
  playTrack: (track: YoutubeTrack, queue?: YoutubeTrack[]) => Promise<void>;
  /** Suena la canción y la cola sigue con su radio: mismo artista y parecidas. */
  playRadio: (track: YoutubeTrack) => void;
  playCollection: (list: YoutubeTrack[], mode: ShuffleMode) => void;
  addToQueue: (track: YoutubeTrack) => void;
  playNext: (track: YoutubeTrack) => void;
  removeFromQueue: (item: QueueItem) => void;
  jumpTo: (item: QueueItem) => void;
  playPause: () => void;
  next: () => void;
  previous: () => void;
  /** Últimas canciones que sonaron, la más reciente al final. */
  recent: YoutubeTrack[];
  /** Vuelve `steps` canciones atrás en el historial. */
  playBack: (steps: number) => void;
  /** Calcula más canciones de lo que viene (para el carrusel al llegar al final). */
  showMoreUpNext: () => void;
  seek: (seconds: number) => void;
  volume: number;
  setVolume: (volume: number) => void;
  /** Segundos de transición entre canciones (0 = sin crossfade). */
  crossfade: number;
  setCrossfade: (seconds: number) => void;
  pause: () => void;
  toggleLike: (track: YoutubeTrack) => void;
  addLikes: (tracks: YoutubeTrack[]) => void;
  replaceLikes: (tracks: YoutubeTrack[], updatedAt: number) => void;
  download: (track: YoutubeTrack) => void;
  /** Descarga varias canciones, una tras otra. `keepGoing` puede detener la tanda. */
  downloadMany: (tracks: YoutubeTrack[], keepGoing?: () => boolean | Promise<boolean>) => void;
  /** Avance de la tanda de descargas en curso. */
  downloadBatch: { done: number; total: number } | null;
  cancelDownloads: () => void;
  removeDownload: (videoId: string) => void;
  sleepTimer: SleepTimer | null;
  /** Karaoke: suena la versión instrumental de YouTube de la canción, si existe. */
  karaoke: KaraokeState;
  toggleKaraoke: () => void;
  setSleepTimer: (timer: SleepTimer | null) => void;
}

/**
 * Reproduce YouTube Music dentro del WebView usando un `<audio>` normal.
 *
 * El `src` no apunta a YouTube directamente: apunta al puente local
 * (`/stream/{videoId}`), que añade el token, reenvía el `Range` al CDN y evita
 * problemas de CORS o de URLs caducadas.
 *
 * La cola tiene tres partes: lo añadido a mano (suena primero), la lista
 * desde la que se pulsó (en orden o mezclada) y, en aleatorio inteligente,
 * una recomendación cada 3 canciones. Las recomendaciones se buscan siempre a
 * partir de la lista donde se activó, no de la última recomendación.
 */
export interface KaraokeState {
  mode: "off" | "searching" | "none" | "ready";
}

const KARAOKE_OFF: KaraokeState = { mode: "off" };

const instrumentals = new Map<string, YoutubeTrack[]>();

/** Instrumentales de YouTube que duran lo mismo, las oficiales primero. */
async function findInstrumentals(track: YoutubeTrack): Promise<YoutubeTrack[]> {
  if (!track.durationSec) return [];
  let found = instrumentals.get(track.videoId);
  if (!found) {
    const query = `${cleanTitle(track.title)} ${mainArtist(track.artist)} instrumental`;
    // El catálogo de canciones trae las instrumentales oficiales; los videos, las demás.
    const [songs, videos] = await Promise.all([
      searchYoutubeMusic(query, 10).catch(() => [] as YoutubeTrack[]),
      searchYoutubeMusic(query, 15, "video"),
    ]);
    found = pickInstrumentals(track, [...songs, ...videos]);
    instrumentals.set(track.videoId, found);
  }
  return found;
}

/** Lo que suena en lugar de una canción con el karaoke puesto. */
interface KaraokeSource {
  trackId: string;
  url: () => Promise<string>;
}

export function useYoutubeMusic(): UseYoutubeMusicResult {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const requestRef = useRef(0);
  const currentRef = useRef<YoutubeTrack | null>(null);
  const contextRef = useRef<YoutubeTrack[]>([]);
  const orderRef = useRef<YoutubeTrack[]>([]);
  const posRef = useRef(-1);
  const manualRef = useRef<YoutubeTrack[]>([]);
  const historyRef = useRef<YoutubeTrack[]>([]);
  const smartPoolRef = useRef<YoutubeTrack[]>([]);
  const smartPlayedRef = useRef<Set<string>>(new Set());
  const sinceSmartRef = useRef(0);
  const smartGenerationRef = useRef(0);
  const smartBusyRef = useRef(false);
  const resultsRef = useRef<YoutubeTrack[]>([]);
  const downloadsRef = useRef<OfflineTrack[]>([]);
  const nextRef = useRef<() => void>(() => {});
  const shuffleRef = useRef<ShuffleMode>("off");
  const repeatRef = useRef(false);
  const searchRequestRef = useRef(0);
  const lastSearchedRef = useRef("");

  const [shuffleMode, setShuffleState] = useState<ShuffleMode>("off");
  const [smartLoading, setSmartLoading] = useState(false);
  const [repeat, setRepeat] = useState(false);
  const [current, setCurrent] = useState<YoutubeTrack | null>(null);
  const [queue, setQueue] = useState<YoutubeTrack[]>([]);
  const [upNext, setUpNext] = useState<QueueItem[]>([]);
  const [recent, setRecent] = useState<YoutubeTrack[]>([]);
  const upNextLimitRef = useRef(UP_NEXT_LIMIT);
  const [results, setResults] = useState<YoutubeTrack[]>([]);
  const [suggestions, setSuggestions] =
    useState<SearchSuggestions>(EMPTY_SUGGESTIONS);
  const [query, setQueryState] = useState("");
  const [searching, setSearching] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<PlaybackStatus>("stopped");
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bridge, setBridge] = useState<MusicBridgeInfo | null>(null);
  const [likes, setLikes] = useState<YoutubeTrack[]>(loadLikes);
  const [likesUpdatedAt, setLikesUpdatedAt] = useState(loadLikesUpdatedAt);
  const likesRef = useRef(likes);
  const [played, setPlayed] = useState<YoutubeTrack[]>(loadPlayed);
  const [downloads, setDownloads] = useState<OfflineTrack[]>([]);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  /** Ya se leyó la lista de descargas del disco (antes no se sabe qué falta). */
  const [downloadsLoaded, setDownloadsLoaded] = useState(false);
  const [downloadBatch, setDownloadBatch] = useState<{ done: number; total: number } | null>(
    null,
  );
  const downloadQueueRef = useRef<Array<{ track: YoutubeTrack; keepGoing?: () => boolean | Promise<boolean> }>>(
    [],
  );
  const downloadBusyRef = useRef(false);
  const batchRef = useRef({ done: 0, total: 0 });
  const [sleepTimer, setSleepState] = useState<SleepTimer | null>(null);
  const [karaoke, setKaraoke] = useState<KaraokeState>(KARAOKE_OFF);
  const karaokeRef = useRef(false);
  /** Pista sin voz que suena ahora en lugar de la canción, o null. */
  const karaokeSourceRef = useRef<KaraokeSource | null>(null);
  /** Segundo al que volver tras cambiar de pista; sigue valiendo si se cambia dos veces seguidas. */
  const pendingSeekRef = useRef<number | null>(null);
  const sleepRef = useRef<SleepTimer | null>(null);
  /** Minuto donde retomar la canción restaurada al darle play. */
  const resumeRef = useRef<{ videoId: string; at: number } | null>(null);
  const sessionSavedRef = useRef(0);

  const [volume, setVolumeState] = useState(() => {
    try {
      const saved = Number(localStorage.getItem(VOLUME_KEY));
      return Number.isFinite(saved) && localStorage.getItem(VOLUME_KEY) !== null
        ? Math.min(1, Math.max(0, saved))
        : 1;
    } catch {
      return 1;
    }
  });
  const volumeRef = useRef(volume);
  const [crossfade, setCrossfadeState] = useState(loadCrossfade);
  const crossfadeRef = useRef(crossfade);
  /** Dos pistas: mientras una termina, la otra entra (crossfade). */
  const playersRef = useRef<HTMLAudioElement[]>([]);
  const activeRef = useRef(0);
  const fadeTimerRef = useRef<number | null>(null);
  const crossfadeNextRef = useRef(false);
  const fadeStartedRef = useRef(0);
  const recoverRef = useRef<(reason: "stall" | "error") => void>(() => {});
  const saveSessionRef = useRef<() => void>(() => {});
  /** Paso automático a la siguiente (fin de canción o crossfade); cuenta para el temporizador. */
  const advanceRef = useRef<() => void>(() => {});
  const watchRef = useRef({ time: -1, since: 0, retries: 0 });

  const getAudio = useCallback((): HTMLAudioElement => {
    if (playersRef.current.length === 0) {
      playersRef.current = [0, 1].map(() => {
        const audio = new Audio();
        registerAudio(audio);
        audio.preload = "auto";
        audio.volume = volumeRef.current;
        const isActive = () => playersRef.current[activeRef.current] === audio;

        audio.addEventListener("play", () => {
          if (isActive()) setStatus("playing");
        });
        audio.addEventListener("pause", () => {
          if (!isActive()) return;
          setStatus("paused");
          saveSessionRef.current();
        });
        audio.addEventListener("ended", () => {
          if (!isActive()) return;
          if (repeatRef.current) {
            audio.currentTime = 0;
            void audio.play().catch(() => advanceRef.current());
          } else {
            advanceRef.current();
          }
        });
        audio.addEventListener("loadedmetadata", () => {
          if (isActive() && Number.isFinite(audio.duration) && audio.duration > 0) {
            setDuration(audio.duration);
          }
        });
        audio.addEventListener("error", () => {
          // Si se corta la conexión con YouTube, se reanuda donde iba.
          if (isActive() && audio.currentSrc) recoverRef.current("error");
        });
        return audio;
      });
      audioRef.current = playersRef.current[0];
    }
    return playersRef.current[activeRef.current];
  }, []);

  const stopFade = useCallback(() => {
    if (fadeTimerRef.current !== null) window.clearInterval(fadeTimerRef.current);
    fadeTimerRef.current = null;
  }, []);

  /** Para la otra pista y deja la activa con el volumen normal. */
  const silenceOther = useCallback(() => {
    stopFade();
    const players = playersRef.current;
    const other = players[1 - activeRef.current];
    if (other) {
      other.pause();
      other.removeAttribute("src");
    }
    const active = players[activeRef.current];
    if (active) active.volume = volumeRef.current;
  }, [stopFade]);

  const setSleepTimer = useCallback((timer: SleepTimer | null) => {
    sleepRef.current = timer;
    setSleepState(timer);
    // Al cancelar a media bajada, el volumen vuelve a la normalidad.
    const active = playersRef.current[activeRef.current];
    if (!timer && active && fadeTimerRef.current === null) active.volume = volumeRef.current;
  }, []);

  // Guarda la canción, la lista y el minuto para seguir al volver a abrir.
  useEffect(() => {
    saveSessionRef.current = () => {
      const track = currentRef.current;
      if (!track) return;
      const audio = playersRef.current[activeRef.current];
      const resume = resumeRef.current;
      const position = audio?.currentSrc
        ? audio.currentTime
        : resume?.videoId === track.videoId
          ? resume.at
          : 0;
      sessionSavedRef.current = Date.now();
      writeStorage(
        SESSION_KEY,
        serializeSession({
          track,
          context: contextRef.current,
          position,
          shuffle: shuffleRef.current,
        }),
      );
    };
  });

  // Al salir de la app (o apagar la pantalla) se guarda el minuto exacto.
  useEffect(() => {
    const save = () => {
      if (document.hidden) saveSessionRef.current();
    };
    document.addEventListener("visibilitychange", save);
    return () => document.removeEventListener("visibilitychange", save);
  }, []);

  // Disponibilidad del puente local.
  useEffect(() => {
    let alive = true;
    getBridgeInfo()
      .then((info) => {
        if (alive) setBridge(info);
      })
      .catch((err) => {
        if (!alive) return;
        setBridge({
          baseUrl: "",
          token: "",
          engine: "none",
          available: false,
          message: describeError(err),
        });
      });
    return () => {
      alive = false;
    };
  }, []);

  // Mientras suena: barra de progreso, vigilante de atascos y crossfade.
  useEffect(() => {
    if (status !== "playing") return;
    const id = window.setInterval(() => {
      const audio = playersRef.current[activeRef.current];
      if (!audio) return;
      const time = audio.currentTime || 0;
      setPosition(time);

      // Si el audio "suena" pero no avanza, YouTube cortó la conexión.
      const watch = watchRef.current;
      if (!audio.paused && Math.abs(time - watch.time) < 0.05) {
        if (watch.since === 0) watch.since = Date.now();
        else if (Date.now() - watch.since > STALL_SECONDS * 1000) {
          watch.since = 0;
          recoverRef.current("stall");
        }
      } else {
        watch.time = time;
        watch.since = 0;
      }

      if (Date.now() - sessionSavedRef.current > SESSION_SAVE_MS) saveSessionRef.current();

      // Temporizador para dormir: baja el volumen al final y pausa.
      const sleep = sleepRef.current;
      if (sleep?.kind === "minutes") {
        const factor = sleepVolumeFactor(sleep, Date.now());
        if (factor <= 0) {
          setSleepTimer(null);
          silenceOther();
          audio.pause();
          audio.volume = volumeRef.current;
          return;
        }
        if (factor < 1 && fadeTimerRef.current === null) {
          // Nunca 0 exacto mientras suena: Chromium cerraría la salida de audio.
          audio.volume = volumeRef.current * Math.max(FADE_FLOOR, factor);
        }
      }

      // Crossfade: la siguiente canción empieza mientras esta se apaga.
      // Si el temporizador para al terminar esta canción, no hay siguiente.
      const fade = crossfadeRef.current;
      const length = audio.duration;
      if (
        fade > 0 &&
        !repeatRef.current &&
        !(sleep?.kind === "tracks" && sleep.remaining <= 1) &&
        Number.isFinite(length) &&
        length > fade + 10 &&
        length - time <= fade &&
        fadeStartedRef.current !== requestRef.current
      ) {
        fadeStartedRef.current = requestRef.current;
        crossfadeNextRef.current = true;
        advanceRef.current();
        crossfadeNextRef.current = false;
      }
    }, 250);
    return () => window.clearInterval(id);
  }, [status, silenceOther, setSleepTimer]);

  // Descargas persistidas en disco por Rust: se cargan al arrancar y cada vez
  // que se descarga o se borra una canción.
  const refreshDownloads = useCallback(async () => {
    try {
      const list = await listDownloads();
      downloadsRef.current = list;
      setDownloads(list);
      setDownloadsLoaded(true);
    } catch {
      // Sin puente (o sin carpeta de datos) la sección queda vacía.
    }
  }, []);

  useEffect(() => {
    void refreshDownloads();
  }, [refreshDownloads]);

  useEffect(() => {
    return () => {
      playersRef.current.forEach((audio) => audio.pause());
    };
  }, []);

  /** Recalcula lo que sonará después con las mismas reglas que `next`. */
  const refreshUpNext = useCallback(() => {
    const items: QueueItem[] = manualRef.current.map((track, index) => ({
      track,
      kind: "manual",
      index,
    }));
    const order = orderRef.current;
    const smart = shuffleRef.current === "smart";
    let since = sinceSmartRef.current;
    let smartIndex = 0;
    let pos = posRef.current;
    let steps = 0;

    while (items.length < upNextLimitRef.current && order.length > 0) {
      if (
        smart &&
        since >= SMART_EVERY &&
        smartIndex < smartPoolRef.current.length
      ) {
        items.push({
          track: smartPoolRef.current[smartIndex],
          kind: "smart",
          index: smartIndex,
        });
        smartIndex += 1;
        since = 0;
        continue;
      }
      // Al terminar, la lista vuelve a empezar: se muestra hasta una vuelta
      // completa (más las recomendaciones que caben entre medias).
      if (steps >= order.length) break;
      pos = (pos + 1) % order.length;
      items.push({ track: order[pos], kind: "context", index: pos });
      since += 1;
      steps += 1;
    }
    setUpNext(items);
    setRecent(historyRef.current.slice(-RECENT_LIMIT));
  }, []);

  const loadSmart = useCallback(() => {
    if (shuffleRef.current !== "smart" || smartBusyRef.current) return;
    const context = contextRef.current;
    if (context.length === 0) return;

    const generation = smartGenerationRef.current;
    const seeds = shuffled(context).slice(0, SMART_SEEDS);
    const known = new Set(context.map((track) => track.videoId));
    smartBusyRef.current = true;
    setSmartLoading(true);

    void Promise.all(seeds.map((seed) => fetchRadio(seed.videoId, 15).catch(() => [])))
      .then((lists) => {
        if (generation !== smartGenerationRef.current) return;
        const pool = smartPoolRef.current;
        const taken = new Set([
          ...known,
          ...pool.map((track) => track.videoId),
          ...smartPlayedRef.current,
        ]);
        // Se intercalan las radios para no encadenar un solo artista.
        const fresh: YoutubeTrack[] = [];
        const longest = Math.max(0, ...lists.map((list) => list.length));
        for (let index = 0; index < longest; index += 1) {
          for (const list of lists) {
            const track = list[index];
            if (track && !taken.has(track.videoId)) {
              taken.add(track.videoId);
              fresh.push(track);
            }
          }
        }
        smartPoolRef.current = [...pool, ...shuffled(fresh)];
        refreshUpNext();
      })
      .finally(() => {
        if (generation === smartGenerationRef.current) {
          smartBusyRef.current = false;
          setSmartLoading(false);
        }
      });
  }, [refreshUpNext]);

  const resetSmart = useCallback(() => {
    smartGenerationRef.current += 1;
    smartBusyRef.current = false;
    smartPoolRef.current = [];
    smartPlayedRef.current = new Set();
    sinceSmartRef.current = 0;
    setSmartLoading(false);
  }, []);

  /** Ordena la lista según el modo, con `first` al principio si se da. */
  const buildOrder = useCallback((list: YoutubeTrack[], first?: YoutubeTrack) => {
    if (shuffleRef.current === "off") {
      orderRef.current = list;
      posRef.current = first
        ? list.findIndex((track) => track.videoId === first.videoId)
        : -1;
      return;
    }
    const rest = first
      ? list.filter((track) => track.videoId !== first.videoId)
      : list;
    const inList = first && rest.length !== list.length;
    orderRef.current = inList ? [first, ...shuffled(rest)] : shuffled(rest);
    posRef.current = inList ? 0 : -1;
  }, []);

  /** URL normal de la canción: del disco si está descargada, si no de YouTube. */
  const normalSource = useCallback(
    (videoId: string) =>
      downloadsRef.current.some((item) => item.videoId === videoId)
        ? getOfflineStreamUrl(videoId)
        : getStreamUrl(videoId),
    [],
  );

  /** Cambia lo que suena (canción o su pista sin voz) sin moverse de segundo. */
  const swapSource = useCallback((source: Promise<string>) => {
    const audio = playersRef.current[activeRef.current];
    if (!audio) return;
    // Si la pista anterior aún cargaba, su `currentTime` vale 0: se usa el segundo pendiente.
    pendingSeekRef.current = pendingSeekRef.current ?? (audio.currentTime || 0);
    const wasPlaying = !audio.paused;
    const request = requestRef.current;
    void source
      .then((src) => {
        if (request !== requestRef.current) return;
        audio.src = src;
        audio.addEventListener(
          "loadedmetadata",
          () => {
            if (pendingSeekRef.current !== null) audio.currentTime = pendingSeekRef.current;
            pendingSeekRef.current = null;
          },
          { once: true },
        );
        audio.load();
        if (wasPlaying) return playAudio(audio);
      })
      .catch(() => {});
  }, []);

  /**
   * Prepara la pista sin voz de la canción que suena (la primera vez tarda unos
   * minutos; mientras, sigue sonando normal) y la pone en cuanto está lista.
   */
  const ensureKaraoke = useCallback(
    async (track: YoutubeTrack) => {
      const still = () => karaokeRef.current && currentRef.current === track;
      setKaraoke({ mode: "searching" });
      const audio = playersRef.current[activeRef.current];
      // Algunas canciones llegan sin duración: se usa la del audio para comparar.
      const durationSec = track.durationSec || Math.round(audio?.duration || 0);
      const [instrumental] = await findInstrumentals({ ...track, durationSec }).catch(
        () => [] as YoutubeTrack[],
      );
      if (!still()) return;
      if (!instrumental) {
        setKaraoke({ mode: "none" });
        return;
      }
      setKaraoke({ mode: "ready" });
      if (karaokeSourceRef.current?.trackId === track.videoId) return;
      karaokeSourceRef.current = { trackId: track.videoId, url: () => getStreamUrl(instrumental.videoId) };
      swapSource(karaokeSourceRef.current.url());
    },
    [swapSource],
  );

  const toggleKaraoke = useCallback(() => {
    const track = currentRef.current;
    if (karaokeRef.current) {
      karaokeRef.current = false;
      setKaraoke(KARAOKE_OFF);
      if (karaokeSourceRef.current && track) {
        karaokeSourceRef.current = null;
        swapSource(normalSource(track.videoId));
      }
      return;
    }
    karaokeRef.current = true;
    if (track) void ensureKaraoke(track);
  }, [ensureKaraoke, normalSource, swapSource]);

  /** Carga y reproduce una canción sin tocar la cola. */
  const startTrack = useCallback(
    async (track: YoutubeTrack) => {
      const request = ++requestRef.current;
      pendingSeekRef.current = null;
      const previous = currentRef.current;
      if (previous && previous.videoId !== track.videoId) {
        historyRef.current = [...historyRef.current.slice(-(HISTORY_LIMIT - 1)), previous];
      }

      setError(null);
      setCurrent(track);
      currentRef.current = track;
      setPlayed((list) => {
        const next = [track, ...list.filter((item) => item.videoId !== track.videoId)].slice(
          0,
          PLAYED_LIMIT,
        );
        try {
          localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
        } catch {
          // Sin almacenamiento, el historial dura hasta cerrar la app.
        }
        return next;
      });
      // Una canción restaurada sigue en su minuto y no cuenta como otra escucha.
      const resume = resumeRef.current;
      resumeRef.current = null;
      const resumeAt = resume?.videoId === track.videoId ? resume.at : 0;
      if (resumeAt === 0) {
        writeStorage(
          PLAY_COUNTS_KEY,
          JSON.stringify(bumpPlayCount(parsePlayCounts(readStorage(PLAY_COUNTS_KEY)), track)),
        );
      }
      setPosition(resumeAt);
      setDuration(track.durationSec || 0);
      setLoading(true);
      watchRef.current = { time: -1, since: 0, retries: 0 };
      refreshUpNext();

      // Con crossfade, la canción anterior sigue sonando en la otra pista.
      const outgoing = getAudio();
      const fade =
        crossfadeNextRef.current && crossfadeRef.current > 0 && !outgoing.paused;
      if (fade) {
        stopFade();
        activeRef.current = 1 - activeRef.current;
      } else {
        silenceOther();
        outgoing.pause();
        setStatus("stopped");
      }

      try {
        // Si la canción está descargada, se sirve desde el disco: así suena
        // igual sin conexión y no depende de que la URL de YouTube siga viva.
        karaokeSourceRef.current = null;
        const src = await normalSource(track.videoId);
        if (request !== requestRef.current) return;

        const audio = getAudio();
        audio.volume = volumeRef.current * (fade ? FADE_FLOOR : 1);
        audio.src = src;
        if (resumeAt > 0) {
          audio.addEventListener(
            "loadedmetadata",
            () => {
              if (request === requestRef.current) audio.currentTime = resumeAt;
            },
            { once: true },
          );
        }
        audio.load();
        await playAudio(audio);
        saveSessionRef.current();
        if (karaokeRef.current && request === requestRef.current) void ensureKaraoke(track);

        if (fade && request === requestRef.current) {
          const seconds = crossfadeRef.current;
          const started = Date.now();
          fadeTimerRef.current = window.setInterval(() => {
            const progress = Math.min(1, (Date.now() - started) / (seconds * 1000));
            audio.volume = volumeRef.current * Math.max(FADE_FLOOR, progress);
            outgoing.volume = volumeRef.current * (1 - progress);
            if (progress >= 1) {
              stopFade();
              outgoing.pause();
              outgoing.removeAttribute("src");
            }
          }, 80);
        }
      } catch (err) {
        if (request !== requestRef.current || isInterruption(err)) return;
        silenceOther();
        setError(describeError(err));
        setStatus("stopped");
      } finally {
        if (request === requestRef.current) setLoading(false);
      }
    },
    [ensureKaraoke, getAudio, normalSource, refreshUpNext, silenceOther, stopFade],
  );

  // Reanuda la canción donde iba con una conexión nueva a YouTube.
  useEffect(() => {
    recoverRef.current = (reason) => {
      const track = currentRef.current;
      const audio = playersRef.current[activeRef.current];
      if (!track || !audio) return;
      const watch = watchRef.current;
      if (watch.retries >= MAX_RECOVERIES) {
        if (reason === "error") {
          setError("Se perdió la conexión con la canción. Prueba de nuevo.");
          setStatus("stopped");
        } else {
          nextRef.current();
        }
        return;
      }
      watch.retries += 1;
      const request = requestRef.current;
      const resumeAt = audio.currentTime || 0;
      const offline = downloadsRef.current.some((item) => item.videoId === track.videoId);
      const karaokeSource = karaokeSourceRef.current;
      const source =
        karaokeSource?.trackId === track.videoId
          ? karaokeSource.url()
          : offline
            ? getOfflineStreamUrl(track.videoId)
            : getStreamUrl(track.videoId).then((url) => `${url}&fresh=${Date.now()}`);
      void source
        .then((src) => {
          if (request !== requestRef.current) return;
          audio.src = src;
          audio.addEventListener(
            "loadedmetadata",
            () => {
              if (resumeAt > 0) audio.currentTime = resumeAt;
            },
            { once: true },
          );
          audio.load();
          return playAudio(audio);
        })
        .catch(() => {});
    };
  });

  const playTrack = useCallback(
    async (track: YoutubeTrack, nextQueue?: YoutubeTrack[]) => {
      if (nextQueue) {
        const sameContext =
          nextQueue === contextRef.current ||
          (nextQueue.length === contextRef.current.length &&
            nextQueue.every(
              (item, index) => item.videoId === contextRef.current[index]?.videoId,
            ));
        contextRef.current = nextQueue;
        setQueue(nextQueue);
        if (!sameContext) {
          resetSmart();
          buildOrder(nextQueue, track);
          sinceSmartRef.current = 1;
          loadSmart();
        } else {
          const index = orderRef.current.findIndex(
            (item) => item.videoId === track.videoId,
          );
          if (index >= 0) posRef.current = index;
          else buildOrder(nextQueue, track);
        }
      }
      await startTrack(track);
    },
    [buildOrder, loadSmart, resetSmart, startTrack],
  );

  const playRadio = useCallback(
    (track: YoutubeTrack) => {
      const radio = fetchRadio(track.videoId, 50).catch(() => [] as YoutubeTrack[]);
      void playTrack(track, [track]);
      void radio.then((list) => {
        // Si ya cambiaste de canción, la radio llegó tarde y no se toca la cola.
        if (currentRef.current?.videoId !== track.videoId || list.length === 0) return;
        const context = [track, ...list.filter((item) => item.videoId !== track.videoId)];
        contextRef.current = context;
        setQueue(context);
        buildOrder(context, track);
        refreshUpNext();
      });
    },
    [buildOrder, playTrack, refreshUpNext],
  );

  /** Reproduce una lista entera con el modo indicado (normal, mezcla o inteligente). */
  const playCollection = useCallback(
    (list: YoutubeTrack[], mode: ShuffleMode) => {
      if (list.length === 0) return;
      shuffleRef.current = mode;
      setShuffleState(mode);
      contextRef.current = list;
      setQueue(list);
      resetSmart();
      buildOrder(list);
      posRef.current = 0;
      // La primera canción ya cuenta para las 3 antes de una recomendación.
      sinceSmartRef.current = 1;
      loadSmart();
      void startTrack(orderRef.current[0]);
    },
    [buildOrder, loadSmart, resetSmart, startTrack],
  );

  const next = useCallback(() => {
    const manual = manualRef.current;
    if (manual.length > 0) {
      const [first, ...rest] = manual;
      manualRef.current = rest;
      void startTrack(first);
      return;
    }

    const pool = smartPoolRef.current;
    if (
      shuffleRef.current === "smart" &&
      sinceSmartRef.current >= SMART_EVERY &&
      pool.length > 0
    ) {
      const [first, ...rest] = pool;
      smartPoolRef.current = rest;
      smartPlayedRef.current.add(first.videoId);
      sinceSmartRef.current = 0;
      if (rest.length < 2) loadSmart();
      void startTrack(first);
      return;
    }

    const order = orderRef.current;
    if (order.length === 0) return;
    let pos = posRef.current + 1;
    if (pos >= order.length) {
      // Al terminar la lista vuelve a empezar; en aleatorio, con otra mezcla.
      if (shuffleRef.current !== "off") {
        orderRef.current = shuffled(contextRef.current);
      }
      pos = 0;
    }
    posRef.current = pos;
    sinceSmartRef.current += 1;
    if (
      shuffleRef.current === "smart" &&
      sinceSmartRef.current >= SMART_EVERY &&
      smartPoolRef.current.length === 0
    ) {
      loadSmart();
    }
    void startTrack(orderRef.current[pos]);
  }, [loadSmart, startTrack]);

  useEffect(() => {
    nextRef.current = next;
    advanceRef.current = () => {
      const step = sleepAfterTrack(sleepRef.current);
      if (step.timer !== sleepRef.current) setSleepTimer(step.timer);
      if (step.stop) {
        // El temporizador terminó con esta canción: se queda en pausa.
        silenceOther();
        playersRef.current[activeRef.current]?.pause();
        return;
      }
      next();
    };
  }, [next, setSleepTimer, silenceOther]);

  // Al abrir la app: la última canción queda lista en su minuto, sin sonar.
  useEffect(() => {
    const session = parseSession(readStorage(SESSION_KEY));
    if (!session || currentRef.current) return;
    shuffleRef.current = session.shuffle;
    setShuffleState(session.shuffle);
    contextRef.current = session.context;
    setQueue(session.context);
    buildOrder(session.context, session.track);
    currentRef.current = session.track;
    setCurrent(session.track);
    setPosition(session.position);
    setDuration(session.track.durationSec || 0);
    resumeRef.current = { videoId: session.track.videoId, at: session.position };
    if (session.shuffle === "smart") {
      sinceSmartRef.current = 1;
      loadSmart();
    }
    refreshUpNext();
  }, [buildOrder, loadSmart, refreshUpNext]);

  const previous = useCallback(() => {
    const audio = playersRef.current[activeRef.current];
    if (audio && audio.currentTime > 3) {
      audio.currentTime = 0;
      setPosition(0);
      return;
    }

    const history = historyRef.current;
    const before = history[history.length - 1];
    if (before) {
      historyRef.current = history.slice(0, -1);
      const index = orderRef.current.findIndex(
        (item) => item.videoId === before.videoId,
      );
      if (index >= 0) posRef.current = index;
      // Se quita la actual del historial para no volver a ella al retroceder.
      currentRef.current = null;
      void startTrack(before);
      return;
    }

    const order = orderRef.current;
    if (order.length === 0) return;
    const pos = posRef.current > 0 ? posRef.current - 1 : order.length - 1;
    posRef.current = pos;
    currentRef.current = null;
    void startTrack(order[pos]);
  }, [startTrack]);

  const showMoreUpNext = useCallback(() => {
    upNextLimitRef.current += UP_NEXT_LIMIT;
    refreshUpNext();
  }, [refreshUpNext]);

  const playBack = useCallback(
    (steps: number) => {
      const history = historyRef.current;
      const before = history[history.length - steps];
      if (!before) return;
      historyRef.current = history.slice(0, history.length - steps);
      const index = orderRef.current.findIndex((item) => item.videoId === before.videoId);
      if (index >= 0) posRef.current = index;
      // Igual que `previous`: la actual no vuelve al historial.
      currentRef.current = null;
      void startTrack(before);
    },
    [startTrack],
  );

  const setShuffleMode = useCallback(
    (mode: ShuffleMode) => {
      if (shuffleRef.current === mode) return;
      const wasSmart = shuffleRef.current === "smart";
      shuffleRef.current = mode;
      setShuffleState(mode);

      const playing = currentRef.current;
      const context = contextRef.current;
      const inContext =
        playing && context.some((track) => track.videoId === playing.videoId)
          ? playing
          : undefined;
      buildOrder(context, inContext);

      if (mode === "smart") {
        resetSmart();
        if (inContext) sinceSmartRef.current = 1;
        loadSmart();
      } else if (wasSmart) {
        resetSmart();
      }
      refreshUpNext();
    },
    [buildOrder, loadSmart, refreshUpNext, resetSmart],
  );

  const cycleShuffle = useCallback(() => {
    const order: ShuffleMode[] = ["off", "on", "smart"];
    const index = order.indexOf(shuffleRef.current);
    setShuffleMode(order[(index + 1) % order.length]);
  }, [setShuffleMode]);

  const toggleRepeat = useCallback(() => {
    repeatRef.current = !repeatRef.current;
    setRepeat(repeatRef.current);
  }, []);

  /** Si la persona añade una canción, deja de estar entre las recomendadas. */
  const dropFromSmart = (videoId: string) => {
    smartPoolRef.current = smartPoolRef.current.filter(
      (item) => item.videoId !== videoId,
    );
  };

  const addToQueue = useCallback(
    (track: YoutubeTrack) => {
      dropFromSmart(track.videoId);
      manualRef.current = [...manualRef.current, track];
      if (!currentRef.current) {
        nextRef.current();
        return;
      }
      refreshUpNext();
    },
    [refreshUpNext],
  );

  const playNext = useCallback(
    (track: YoutubeTrack) => {
      dropFromSmart(track.videoId);
      manualRef.current = [track, ...manualRef.current];
      if (!currentRef.current) {
        nextRef.current();
        return;
      }
      refreshUpNext();
    },
    [refreshUpNext],
  );

  const removeFromQueue = useCallback(
    (item: QueueItem) => {
      if (item.kind === "manual") {
        manualRef.current = manualRef.current.filter((_, index) => index !== item.index);
      } else if (item.kind === "smart") {
        smartPoolRef.current = smartPoolRef.current.filter(
          (_, index) => index !== item.index,
        );
      } else {
        const order = [...orderRef.current];
        order.splice(item.index, 1);
        orderRef.current = order;
        if (item.index < posRef.current) posRef.current -= 1;
      }
      refreshUpNext();
    },
    [refreshUpNext],
  );

  const jumpTo = useCallback(
    (item: QueueItem) => {
      if (item.kind === "manual") {
        manualRef.current = manualRef.current.filter((_, index) => index !== item.index);
      } else if (item.kind === "smart") {
        smartPoolRef.current = smartPoolRef.current.filter(
          (_, index) => index !== item.index,
        );
        smartPlayedRef.current.add(item.track.videoId);
        sinceSmartRef.current = 0;
      } else {
        posRef.current = item.index;
        sinceSmartRef.current += 1;
      }
      void startTrack(item.track);
    },
    [startTrack],
  );

  const playPause = useCallback(() => {
    const audio = getAudio();

    if (!currentRef.current) {
      const first = resultsRef.current[0] ?? contextRef.current[0];
      if (first) {
        void playTrack(
          first,
          resultsRef.current.length > 0 ? resultsRef.current : contextRef.current,
        );
      }
      return;
    }

    if (audio.paused) {
      setError(null);
      if (!audio.currentSrc) {
        // La pista se vació (por ejemplo tras un crossfade cortado): se vuelve a cargar.
        void startTrack(currentRef.current);
        return;
      }
      void audio.play().catch((err) => {
        if (!isInterruption(err)) recoverRef.current("error");
      });
    } else {
      // Al pausar en medio de un crossfade, se quedan las dos pistas quietas.
      silenceOther();
      audio.pause();
      // Si pausas tú, el temporizador para dormir ya no hace falta.
      if (sleepRef.current) setSleepTimer(null);
    }
  }, [getAudio, playTrack, setSleepTimer, silenceOther, startTrack]);

  const pause = useCallback(() => {
    silenceOther();
    playersRef.current[activeRef.current]?.pause();
  }, [silenceOther]);

  const commitLikes = useCallback(
    (next: YoutubeTrack[], updatedAt = Date.now()) => {
      likesRef.current = next;
      setLikes(next);
      setLikesUpdatedAt(updatedAt);
      saveLikes(next, updatedAt);
    },
    [],
  );

  const toggleLike = useCallback(
    (track: YoutubeTrack) => {
      const previous = likesRef.current;
      const exists = previous.some((item) => item.videoId === track.videoId);
      commitLikes(
        exists
          ? previous.filter((item) => item.videoId !== track.videoId)
          : [track, ...previous],
      );
    },
    [commitLikes],
  );

  const addLikes = useCallback(
    (tracks: YoutubeTrack[]) => {
      const previous = likesRef.current;
      const known = new Set(previous.map((item) => item.videoId));
      const fresh = tracks.filter((track) => !known.has(track.videoId));
      if (fresh.length > 0) commitLikes([...previous, ...fresh]);
    },
    [commitLikes],
  );

  /** Baja la cola de descargas de una en una; una que falle no detiene las demás. */
  const runDownloads = useCallback(async () => {
    if (downloadBusyRef.current) return;
    downloadBusyRef.current = true;
    let failed = 0;
    let lastError = "";
    try {
      while (downloadQueueRef.current.length > 0) {
        const [item, ...rest] = downloadQueueRef.current;
        downloadQueueRef.current = rest;
        if (item.keepGoing && !(await item.keepGoing())) continue;
        if (downloadsRef.current.some((saved) => saved.videoId === item.track.videoId)) {
          batchRef.current.done += 1;
          setDownloadBatch({ ...batchRef.current });
          continue;
        }
        setDownloadingId(item.track.videoId);
        try {
          await requestDownload(item.track);
          await refreshDownloads();
        } catch (err) {
          // Las automáticas (con keepGoing) fallan en silencio: no las pediste tú.
          if (!item.keepGoing) {
            failed += 1;
            lastError = describeError(err);
          }
        }
        batchRef.current.done += 1;
        setDownloadBatch({ ...batchRef.current });
      }
    } finally {
      downloadBusyRef.current = false;
      setDownloadingId(null);
      batchRef.current = { done: 0, total: 0 };
      setDownloadBatch(null);
      if (failed === 1) setDownloadError(lastError);
      else if (failed > 1) setDownloadError(`No se pudieron descargar ${failed} canciones.`);
    }
  }, [refreshDownloads]);

  const downloadMany = useCallback(
    (tracks: YoutubeTrack[], keepGoing?: () => boolean | Promise<boolean>) => {
      const known = new Set([
        ...downloadsRef.current.map((item) => item.videoId),
        ...downloadQueueRef.current.map((item) => item.track.videoId),
      ]);
      const fresh = tracks.filter((track) => {
        if (known.has(track.videoId)) return false;
        known.add(track.videoId);
        return true;
      });
      if (fresh.length === 0) return;
      setDownloadError(null);
      downloadQueueRef.current = [
        ...downloadQueueRef.current,
        ...fresh.map((track) => ({ track, keepGoing })),
      ];
      batchRef.current.total += fresh.length;
      setDownloadBatch({ ...batchRef.current });
      void runDownloads();
    },
    [runDownloads],
  );

  const download = useCallback(
    (track: YoutubeTrack) => downloadMany([track]),
    [downloadMany],
  );

  /** Vacía lo pendiente; la canción que ya se está bajando termina. */
  const cancelDownloads = useCallback(() => {
    downloadQueueRef.current = [];
  }, []);

  const removeDownload = useCallback(
    (videoId: string) => {
      setDownloadError(null);
      requestRemoveDownload(videoId)
        .then(() => refreshDownloads())
        .catch((err) => setDownloadError(describeError(err)));
    },
    [refreshDownloads],
  );

  const setCrossfade = useCallback((seconds: number) => {
    crossfadeRef.current = seconds;
    setCrossfadeState(seconds);
    try {
      localStorage.setItem(CROSSFADE_KEY, String(seconds));
    } catch {
      // Sin almacenamiento, el ajuste dura hasta cerrar la app.
    }
  }, []);

  const setVolume = useCallback((value: number) => {
    const clean = Math.min(1, Math.max(0, value));
    volumeRef.current = clean;
    setVolumeState(clean);
    // Durante un crossfade, el propio fundido usa el volumen nuevo.
    if (fadeTimerRef.current === null) {
      const audio = playersRef.current[activeRef.current];
      if (audio) audio.volume = clean;
    }
    try {
      localStorage.setItem(VOLUME_KEY, String(clean));
    } catch {
      // Sin almacenamiento, el volumen dura hasta cerrar la app.
    }
  }, []);

  const seek = useCallback(
    (seconds: number) => {
      const audio = getAudio();
      const track = currentRef.current;
      if (!track || !Number.isFinite(seconds)) return;
      if (!audio.currentSrc) {
        // Canción restaurada que aún no suena: se recuerda dónde empezar.
        resumeRef.current = { videoId: track.videoId, at: Math.max(0, seconds) };
        setPosition(Math.max(0, seconds));
        return;
      }
      audio.currentTime = Math.max(0, seconds);
      setPosition(audio.currentTime);
    },
    [getAudio],
  );

  const runSearch = useCallback(async (text: string, live: boolean) => {
    const clean = text.trim();
    if (!clean) return;
    const request = ++searchRequestRef.current;
    lastSearchedRef.current = clean.toLowerCase();
    setSearching(true);
    setError(null);

    try {
      const tracks = await searchYoutubeMusic(clean, 20);
      if (request !== searchRequestRef.current) return;
      setResults(tracks);
      resultsRef.current = tracks;
      if (tracks.length === 0 && !live) setError("Sin resultados para esa búsqueda");
    } catch (err) {
      if (request !== searchRequestRef.current) return;
      // Mientras se escribe no se muestran errores de palabras a medias.
      if (!live) setError(describeError(err));
      if (!live) {
        setResults([]);
        resultsRef.current = [];
      }
    } finally {
      if (request === searchRequestRef.current) setSearching(false);
    }
  }, []);

  const search = useCallback(
    async (text?: string) => {
      const value = text ?? query;
      if (text !== undefined) setQueryState(text);
      setSuggestions(EMPTY_SUGGESTIONS);
      await runSearch(value, false);
    },
    [query, runSearch],
  );

  // Mientras se escribe: sugerencias casi al instante y resultados al parar.
  useEffect(() => {
    const text = query.trim();
    if (text.length < 2) {
      setSuggestions(EMPTY_SUGGESTIONS);
      return;
    }
    const controller = new AbortController();
    const suggestTimer = window.setTimeout(() => {
      suggestYoutubeMusic(text, controller.signal)
        .then(setSuggestions)
        .catch(() => {});
    }, SUGGEST_DELAY_MS);
    const searchTimer = window.setTimeout(() => {
      if (text.toLowerCase() !== lastSearchedRef.current) {
        void runSearch(text, true);
      }
    }, LIVE_SEARCH_DELAY_MS);
    return () => {
      controller.abort();
      window.clearTimeout(suggestTimer);
      window.clearTimeout(searchTimer);
    };
  }, [query, runSearch]);

  const setQuery = useCallback((value: string) => {
    setQueryState(value);
    if (!value.trim()) {
      lastSearchedRef.current = "";
      setSuggestions(EMPTY_SUGGESTIONS);
    }
  }, []);

  const state = useMemo<MediaState>(() => {
    const connected = current !== null;
    const effectiveStatus: MediaState["status"] = !current
      ? "unknown"
      : status === "playing"
        ? "playing"
        : status === "paused"
          ? "paused"
          : "stopped";

    return {
      title: current?.title ?? "",
      artist: current?.artist ?? "",
      album: current?.album || "YouTube Music",
      artworkDataUrl: current?.thumbnailUrl ?? null,
      status: effectiveStatus,
      positionSec: position,
      durationSec: duration || current?.durationSec || 0,
      canSeek: connected,
      connected,
      sourceAppId: "youtube-music",
    };
  }, [current, status, position, duration]);

  return {
    state,
    positionSec: position,
    current,
    queue,
    upNext,
    results,
    suggestions,
    query,
    searching,
    loading,
    error,
    available: bridge?.available ?? true,
    unavailableReason: bridge?.message ?? null,
    engine: bridge?.engine ?? null,
    likes,
    likesUpdatedAt,
    played,
    downloads,
    downloadsLoaded,
    downloadingId,
    downloadError,
    shuffleMode,
    smartLoading,
    repeat,
    cycleShuffle,
    setShuffleMode,
    toggleRepeat,
    setQuery,
    search,
    playTrack,
    playRadio,
    playCollection,
    addToQueue,
    playNext,
    removeFromQueue,
    jumpTo,
    playPause,
    next,
    previous,
    recent,
    playBack,
    showMoreUpNext,
    seek,
    volume,
    setVolume,
    crossfade,
    setCrossfade,
    pause,
    toggleLike,
    addLikes,
    replaceLikes: commitLikes,
    download,
    downloadMany,
    downloadBatch,
    cancelDownloads,
    removeDownload,
    sleepTimer,
    karaoke,
    toggleKaraoke,
    setSleepTimer,
  };
}

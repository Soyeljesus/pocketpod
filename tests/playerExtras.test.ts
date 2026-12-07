// Pruebas de la lógica del reproductor. Se ejecutan con: npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_TRACK_BYTES,
  PLAY_COUNTS_LIMIT,
  SLEEP_FADE_MS,
  bumpPlayCount,
  parsePlayCounts,
  parseSession,
  pickAutoDownloads,
  serializeSession,
  sleepAfterTrack,
  sleepLabel,
  sleepVolumeFactor,
  trimContext,
} from "../src/services/playerExtras.ts";
import type { OfflineTrack, YoutubeTrack } from "../src/types/youtube.ts";

const track = (id: string): YoutubeTrack => ({
  videoId: id,
  title: `Canción ${id}`,
  artist: "Artista",
  album: "",
  durationSec: 200,
  thumbnailUrl: null,
});
const offline = (id: string, sizeBytes: number): OfflineTrack => ({
  ...track(id),
  fileName: `${id}.m4a`,
  mimeType: "audio/mp4",
  sizeBytes,
  downloadedAt: 1,
});
const many = (count: number) => Array.from({ length: count }, (_, index) => track(`t${index}`));

test("la sesión guardada vuelve igual", () => {
  const list = many(5);
  const saved = serializeSession({ track: list[2], context: list, position: 83.7, shuffle: "on" });
  assert.deepEqual(parseSession(saved), {
    track: list[2],
    context: list,
    position: 83,
    shuffle: "on",
  });
});

test("una sesión rota o vacía no rompe el arranque", () => {
  assert.equal(parseSession(null), null);
  assert.equal(parseSession("{no es json"), null);
  assert.equal(parseSession(JSON.stringify({ track: { title: "sin id" } })), null);
  const fixed = parseSession(
    JSON.stringify({ track: track("a"), context: "x", position: -5, shuffle: "raro" }),
  );
  assert.deepEqual(fixed, { track: track("a"), context: [track("a")], position: 0, shuffle: "off" });
});

test("las listas largas se recortan sin perder la canción actual", () => {
  const list = many(1000);
  for (const index of [0, 500, 999]) {
    const trimmed = trimContext(list, list[index], 300);
    assert.equal(trimmed.length, 300);
    assert.ok(trimmed.some((item) => item.videoId === list[index].videoId));
  }
  assert.equal(trimContext(many(10), track("t3"), 300).length, 10);
});

test("el temporizador por minutos baja el volumen al final", () => {
  const timer = { kind: "minutes" as const, minutes: 15, endsAt: 100_000 };
  assert.equal(sleepVolumeFactor(timer, 0), 1);
  assert.equal(sleepVolumeFactor(timer, 100_000 - SLEEP_FADE_MS), 1);
  assert.equal(sleepVolumeFactor(timer, 100_000 - SLEEP_FADE_MS / 2), 0.5);
  assert.equal(sleepVolumeFactor(timer, 100_000), 0);
  assert.equal(sleepVolumeFactor(null, 0), 1);
  assert.equal(sleepVolumeFactor({ kind: "tracks", remaining: 2 }, 0), 1);
});

test("el temporizador por canciones para al llegar a cero", () => {
  let step = sleepAfterTrack({ kind: "tracks", remaining: 2 });
  assert.deepEqual(step, { timer: { kind: "tracks", remaining: 1 }, stop: false });
  step = sleepAfterTrack(step.timer);
  assert.deepEqual(step, { timer: null, stop: true });
  assert.deepEqual(sleepAfterTrack(null), { timer: null, stop: false });
});

test("el texto del temporizador", () => {
  assert.equal(sleepLabel({ kind: "tracks", remaining: 1 }, 0), "Al terminar esta");
  assert.equal(sleepLabel({ kind: "tracks", remaining: 3 }, 0), "3 canciones");
  assert.equal(sleepLabel({ kind: "minutes", minutes: 30, endsAt: 90_000 }, 0), "2 min");
  assert.equal(sleepLabel(null, 0), "");
});

test("las reproducciones se cuentan y no crecen sin límite", () => {
  let counts = bumpPlayCount({}, track("a"));
  counts = bumpPlayCount(counts, track("a"));
  assert.equal(counts.a.count, 2);
  for (let index = 0; index < PLAY_COUNTS_LIMIT + 20; index += 1) {
    counts = bumpPlayCount(counts, track(`x${index}`));
  }
  assert.equal(Object.keys(counts).length, PLAY_COUNTS_LIMIT);
  assert.equal(counts.a.count, 2, "se conserva la más escuchada");
  assert.deepEqual(parsePlayCounts("basura"), {});
  assert.deepEqual(parsePlayCounts(JSON.stringify(counts)).a, counts.a);
});

test("las descargas automáticas eligen Me gusta y luego lo más escuchado", () => {
  const counts = {
    p1: { count: 9, track: track("p1") },
    p2: { count: 2, track: track("p2") },
    p3: { count: 4, track: track("p3") },
  };
  const picks = pickAutoDownloads([track("l1"), track("l2")], counts, [offline("l2", 5)], 1e9);
  assert.deepEqual(
    picks.map((item) => item.videoId),
    ["l1", "p1", "p3"],
    "sin repetir descargadas y sin las de menos de 3 reproducciones",
  );
});

test("las descargas automáticas respetan el espacio elegido", () => {
  const downloads = [offline("d1", 10), offline("d2", 10)];
  const likes = many(10);
  // Usado 20, límite 50, cada canción mide 10 de media: caben 3.
  assert.equal(pickAutoDownloads(likes, {}, downloads, 50).length, 3);
  assert.equal(pickAutoDownloads(likes, {}, downloads, 20).length, 0);
  // Sin descargas para medir se usa el tamaño supuesto.
  assert.equal(pickAutoDownloads(likes, {}, [], DEFAULT_TRACK_BYTES * 2).length, 2);
});

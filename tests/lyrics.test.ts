import { test } from "node:test";
import assert from "node:assert/strict";
import { activeLine, cleanTitle, lineProgress, mainArtist, parseLrc } from "../src/services/lyrics.ts";

test("parseLrc ordena líneas y repite las de varias etiquetas", () => {
  const lines = parseLrc("[00:10.50]Segunda\n[00:03.00]Primera\n[00:20.00][00:30.00]Coro\n[00:40.00]\nsin tiempo");
  assert.deepEqual(lines, [
    { time: 3, text: "Primera" },
    { time: 10.5, text: "Segunda" },
    { time: 20, text: "Coro" },
    { time: 30, text: "Coro" },
    { time: 40, text: "♪" },
  ]);
});

test("activeLine marca la línea que suena", () => {
  const lines = parseLrc("[00:03.00]a\n[00:10.00]b");
  assert.equal(activeLine(lines, 1), -1);
  assert.equal(activeLine(lines, 3), 0);
  assert.equal(activeLine(lines, 9.9), 0);
  assert.equal(activeLine(lines, 50), 1);
});

test("cleanTitle y mainArtist preparan la búsqueda", () => {
  assert.equal(cleanTitle("Ride Wit Me (con City Spud)"), "Ride Wit Me");
  assert.equal(cleanTitle("Song [Official Video]"), "Song");
  assert.equal(mainArtist("Omar Camacho y Rey Quinto"), "Omar Camacho");
  assert.equal(mainArtist("Bad Bunny, Jhay Cortez"), "Bad Bunny");
});

test("pickInstrumentals elige las que duran casi lo mismo, oficiales primero", async () => {
  const { pickInstrumentals } = await import("../src/services/lyrics.ts");
  const track = { videoId: "a", title: "Dos Mil 16", artist: "Bad Bunny", durationSec: 208 } as never;
  const make = (videoId: string, title: string, durationSec: number, artist = "x") =>
    ({ videoId, title, artist, durationSec }) as never;
  assert.deepEqual(
    pickInstrumentals(track, [
      make("b", "Dos Mil 16 (Instrumental)", 240),
      make("c", "Dos Mil 16 Karaoke Cover", 208),
      make("d", "Dos Mil 16 Instrumental", 209),
      make("g", "Dos Mil 16 (Instrumental)", 208, "Bad Bunny"),
      make("g", "Dos Mil 16 (Instrumental)", 208, "Bad Bunny"),
    ]).map((item) => item.videoId),
    ["g", "d"],
  );
  assert.deepEqual(pickInstrumentals(track, [make("e", "Dos Mil 16", 208)]), []);
});

test("lineProgress avanza dentro de la línea y se queda completa", () => {
  const lines = [
    { time: 10, text: "Dime qué tengo que hacer" },
    { time: 20, text: "Otra" },
  ];
  assert.equal(lineProgress(lines, 0, 9), 0);
  const mid = lineProgress(lines, 0, 11);
  assert.ok(mid > 0 && mid < 1);
  assert.equal(lineProgress(lines, 0, 19), 1);
});

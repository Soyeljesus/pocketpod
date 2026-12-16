import type { SavedPlaylist, YoutubeTrack } from "../types/youtube";
import { normalizeTrack } from "./youtubeMusic";

function validTracks(value: unknown): YoutubeTrack[] {
  return (Array.isArray(value) ? value : [])
    .map(normalizeTrack)
    .filter((track) => track.videoId !== "");
}

export function normalizePlaylist(item: any): SavedPlaylist | null {
  if (!item || typeof item.id !== "string" || item.id === "") return null;
  const importedAt = Number(item.importedAt ?? 0) || 0;
  return {
    id: item.id,
    title: String(item.title ?? "Playlist"),
    source: String(item.source ?? "YouTube Music"),
    sourceLink:
      typeof item.sourceLink === "string"
        ? item.sourceLink
        : item.sourceLink === null || item.id.startsWith("local:")
          ? null
          : item.id,
    tracks: validTracks(item.tracks),
    importedAt,
    updatedAt: Number(item.updatedAt ?? importedAt) || 0,
    youtubeSynced: item.youtubeSynced === true,
  };
}

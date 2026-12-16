import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { OfflineTrack, YoutubeTrack } from "../types/youtube";
import { IS_ANDROID } from "../services/mediaBridge";
import { parsePlayCounts, pickAutoDownloads, usedBytes } from "../services/playerExtras";
import { PLAY_COUNTS_KEY } from "./useYoutubeMusic";

const SETTINGS_KEY = "foyu.autoDownload";
export const AUTO_DOWNLOAD_LIMITS_MB = [500, 1000, 2000, 5000];

export interface AutoDownloadSettings {
  enabled: boolean;
  limitMb: number;
}

const DEFAULT_SETTINGS: AutoDownloadSettings = { enabled: false, limitMb: 1000 };

function loadSettings(): AutoDownloadSettings {
  try {
    const data = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "null");
    return {
      enabled: data?.enabled === true,
      limitMb: AUTO_DOWNLOAD_LIMITS_MB.includes(data?.limitMb) ? data.limitMb : 1000,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

interface NetworkInformation extends EventTarget {
  type?: string;
}

function connection(): NetworkInformation | undefined {
  return (navigator as Navigator & { connection?: NetworkInformation }).connection;
}

/**
 * Wi-Fi sin límite de datos. En Android lo dice el sistema (la vista web solo
 * responde "unknown"); si no contesta, no se descarga. En PC basta con que no sea móvil.
 */
export async function checkUnmetered(): Promise<boolean> {
  if (!navigator.onLine) return false;
  if (!IS_ANDROID) return connection()?.type !== "cellular";
  try {
    return await invoke<boolean>("network_unmetered");
  } catch {
    return false;
  }
}

/** Cada cuánto se vuelve a mirar la red (Android no avisa a la vista web). */
const NETWORK_CHECK_MS = 60_000;

/** Con Wi-Fi descarga sola tus Me gusta y lo que más escuchas, hasta el espacio elegido. */
export function useAutoDownload({
  likes,
  downloads,
  downloadsLoaded,
  downloadMany,
}: {
  likes: YoutubeTrack[];
  downloads: OfflineTrack[];
  downloadsLoaded: boolean;
  downloadMany: (tracks: YoutubeTrack[], keepGoing?: () => boolean | Promise<boolean>) => void;
}) {
  const [settings, setSettingsState] = useState(loadSettings);
  const settingsRef = useRef(settings);
  const downloadsRef = useRef(downloads);
  downloadsRef.current = downloads;
  const [network, setNetwork] = useState(false);
  const networkRef = useRef(false);

  const setSettings = useCallback((next: AutoDownloadSettings) => {
    settingsRef.current = next;
    setSettingsState(next);
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
    } catch {
      // Sin almacenamiento, el ajuste dura hasta cerrar la app.
    }
  }, []);

  useEffect(() => {
    if (!settings.enabled) return;
    let alive = true;
    const update = () =>
      void checkUnmetered().then((value) => {
        if (!alive) return;
        networkRef.current = value;
        setNetwork(value);
      });
    update();
    const id = window.setInterval(update, NETWORK_CHECK_MS);
    const info = connection();
    info?.addEventListener("change", update);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      alive = false;
      window.clearInterval(id);
      info?.removeEventListener("change", update);
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, [settings.enabled]);

  useEffect(() => {
    if (!settings.enabled || !network || !downloadsLoaded) return;
    const limitBytes = settings.limitMb * 1024 * 1024;
    let counts = {};
    try {
      counts = parsePlayCounts(localStorage.getItem(PLAY_COUNTS_KEY));
    } catch {
      // Sin almacenamiento solo cuentan los Me gusta.
    }
    const picks = pickAutoDownloads(likes, counts, downloads, limitBytes);
    if (picks.length === 0) return;
    // Antes de cada canción se revisa otra vez: si cambias a datos móviles,
    // lo desactivas o se llena el espacio, la tanda se detiene.
    downloadMany(picks, async () => {
      const current = settingsRef.current;
      if (!current.enabled) return false;
      if (usedBytes(downloadsRef.current) >= current.limitMb * 1024 * 1024) return false;
      // Se pregunta a Android justo antes de cada canción: nunca con datos móviles.
      const unmetered = await checkUnmetered();
      networkRef.current = unmetered;
      return unmetered;
    });
    // Solo al cambiar los Me gusta, la red o el ajuste; no tras cada descarga.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [likes, network, settings.enabled, settings.limitMb, downloadsLoaded, downloadMany]);

  return {
    settings,
    setSettings,
    usedMb: Math.round(usedBytes(downloads) / (1024 * 1024)),
    onWifi: network,
  };
}

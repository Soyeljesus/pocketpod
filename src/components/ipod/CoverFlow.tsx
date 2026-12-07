import type { YoutubeTrack } from "../../types/youtube";

export interface CoverFlowData {
  /** Canciones que ya sonaron, la más reciente al final. */
  recent: YoutubeTrack[];
  /** Lo que viene, en orden. */
  upNext: YoutubeTrack[];
  /** Cuántas portadas se movió la rueda: negativo = anteriores, positivo = siguientes. */
  offset: number;
}

/** Fila de portadas inclinadas: anteriores a la izquierda, la que suena al centro y las que vienen a la derecha. */
export function CoverFlow({ current, data }: { current: YoutubeTrack; data: CoverFlowData }) {
  const items = [
    ...data.recent.map((track, index) => ({ track, pos: index - data.recent.length })),
    { track: current, pos: 0 },
    ...data.upNext.map((track, index) => ({ track, pos: index + 1 })),
  ];

  return (
    <div className="cover-flow" aria-hidden>
      {items.map(({ track, pos }) => {
        const d = pos - data.offset;
        // Solo se dibujan las cercanas; las de la orilla (4 y 5) quedan ocultas
        // para que su portada ya esté cargada cuando entren a la vista.
        if (Math.abs(d) > 5) return null;
        // Separación en múltiplos del tamaño de la portada, para que escale con la pantalla.
        const shift = d === 0 ? 0 : Math.sign(d) * (0.6 + (Math.abs(d) - 1) * 0.26);
        const transform =
          d === 0
            ? "translateX(-50%) translateZ(20px)"
            : `translateX(calc(-50% + var(--cover) * ${shift})) rotateY(${d < 0 ? 58 : -58}deg) scale(0.78)`;
        return (
          <div
            key={`${pos}-${track.videoId}`}
            className={`cover-flow-item ${d === 0 ? "focus" : ""} ${pos === 0 ? "playing" : ""}`}
            style={{ transform, zIndex: 10 - Math.abs(d), opacity: Math.abs(d) > 3 ? 0 : 1 }}
          >
            {track.thumbnailUrl ? <img src={track.thumbnailUrl} alt="" /> : <span>♪</span>}
          </div>
        );
      })}
    </div>
  );
}

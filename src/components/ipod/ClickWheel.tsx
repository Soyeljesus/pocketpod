import { useRef } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";

/** Grados de giro por cada paso de la rueda. */
const STEP_DEG = 30;

interface ClickWheelProps {
  isPlaying: boolean;
  onMenu?: () => void;
  onPrevious?: () => void;
  onNext?: () => void;
  onPlayPause?: () => void;
  onSelect?: () => void;
  /** Girar el dedo por la rueda: 1 en el sentido del reloj, -1 al revés. */
  onRotate?: (step: 1 | -1) => void;
}

/**
 * Rueda de control con 4 zonas (arriba/abajo/izq/der) + botón central.
 *
 * La detección de clics se hace con SVG: cuatro "sectores anulares"
 * que cubren la corona de la rueda pero no el botón central.
 * El fondo y las etiquetas son capas HTML/CSS superpuestas.
 */
export function ClickWheel({
  isPlaying,
  onMenu,
  onPrevious,
  onNext,
  onPlayPause,
  onSelect,
  onRotate,
}: ClickWheelProps) {
  const wheel = useRef<HTMLDivElement>(null);
  const drag = useRef<{ angle: number; acc: number; rotating: boolean } | null>(null);
  const rotated = useRef(false);

  const angleOf = (event: ReactPointerEvent) => {
    const box = wheel.current!.getBoundingClientRect();
    return (
      (Math.atan2(
        event.clientY - (box.top + box.height / 2),
        event.clientX - (box.left + box.width / 2),
      ) *
        180) /
      Math.PI
    );
  };

  return (
    <div
      ref={wheel}
      className="click-wheel"
      onPointerDown={(event) => {
        rotated.current = false;
        drag.current =
          onRotate && !(event.target as Element).closest(".click-wheel-center")
            ? { angle: angleOf(event), acc: 0, rotating: false }
            : null;
      }}
      onPointerMove={(event) => {
        const state = drag.current;
        if (!state || !onRotate) return;
        const angle = angleOf(event);
        let delta = angle - state.angle;
        if (delta > 180) delta -= 360;
        if (delta < -180) delta += 360;
        state.angle = angle;
        state.acc += delta;
        if (!state.rotating && Math.abs(state.acc) >= 15) {
          // Ya es un giro: los toques de MENU, ◀◀, ▶▶ y ▶❚❚ no deben dispararse.
          state.rotating = true;
          rotated.current = true;
          wheel.current?.setPointerCapture(event.pointerId);
        }
        if (!state.rotating) return;
        while (Math.abs(state.acc) >= STEP_DEG) {
          const step = state.acc > 0 ? 1 : -1;
          state.acc -= step * STEP_DEG;
          navigator.vibrate?.(5);
          onRotate(step);
        }
      }}
      onPointerUp={() => {
        drag.current = null;
      }}
      onPointerCancel={() => {
        drag.current = null;
      }}
      onClickCapture={(event) => {
        if (!rotated.current) return;
        rotated.current = false;
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <div className="click-wheel-ring" aria-hidden />

      <span className="click-wheel-label label-top">MENU</span>
      <span className="click-wheel-label label-left" aria-hidden>
        ◀◀
      </span>
      <span className="click-wheel-label label-right" aria-hidden>
        ▶▶
      </span>
      <span className="click-wheel-label label-bottom">
        {isPlaying ? "❚❚" : "▶"}
      </span>

      <svg className="click-wheel-hit" viewBox="0 0 140 140">
        <path
          className="wheel-zone"
          d="M 20.5,20.5 A 70,70 0 0 1 119.5,20.5 L 88.4,51.6 A 26,26 0 0 0 51.6,51.6 Z"
          onClick={onMenu}
          role="button"
          aria-label="Menu"
        />
        <path
          className="wheel-zone"
          d="M 119.5,20.5 A 70,70 0 0 1 119.5,119.5 L 88.4,88.4 A 26,26 0 0 0 88.4,51.6 Z"
          onClick={onNext}
          role="button"
          aria-label="Siguiente"
        />
        <path
          className="wheel-zone"
          d="M 119.5,119.5 A 70,70 0 0 1 20.5,119.5 L 51.6,88.4 A 26,26 0 0 0 88.4,88.4 Z"
          onClick={onPlayPause}
          role="button"
          aria-label="Reproducir o pausar"
        />
        <path
          className="wheel-zone"
          d="M 20.5,119.5 A 70,70 0 0 1 20.5,20.5 L 51.6,51.6 A 26,26 0 0 0 51.6,88.4 Z"
          onClick={onPrevious}
          role="button"
          aria-label="Anterior"
        />
      </svg>

      <button
        className="click-wheel-center"
        onClick={onSelect}
        aria-label="Seleccionar"
      />
    </div>
  );
}
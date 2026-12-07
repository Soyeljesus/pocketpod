import { useCallback, useEffect, useRef } from "react";

/**
 * Devuelve un `ref` para el final de una lista: cuando se acerca a la pantalla
 * llama a `onMore`, así las canciones siguientes cargan solas al desplazarse.
 * Pon `key` con el límite actual en el elemento para que vuelva a observar tras cada carga.
 */
export function useLoadMore(onMore: () => void) {
  const latest = useRef(onMore);
  useEffect(() => {
    latest.current = onMore;
  });
  return useCallback((node: HTMLElement | null) => {
    if (!node) return;
    // En el iPod la lista se desplaza dentro de la pantalla, no en la ventana:
    // el margen solo se anticipa si se mide contra ese contenedor.
    let root: HTMLElement | null = node.parentElement;
    while (root && !/(auto|scroll)/.test(getComputedStyle(root).overflowY)) {
      root = root.parentElement;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) latest.current();
      },
      { root, rootMargin: "800px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
}

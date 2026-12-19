'use client';

// Hace que los enlaces de afiliado a Viator abran la ficha del tour.
//
// Un enlace a viator.com con pid no abre la ficha: Viator lo manda al listado del destino con
// el tour primero. Para evitarlo hay que agregar target_lander=NONE. Lo indicó el soporte de
// partners de Viator el 19 dic 2026 y se comprobó ese día con tours de Mendoza y Roma.
//
// El enlace de cada tour viene de Sanity y no se toca: el parámetro se agrega en el momento
// del clic. Los enlaces a cualquier otro dominio quedan como están.
import { useEffect } from 'react';

function conFicha(url: string): string {
  try {
    const u = new URL(url, window.location.href);
    if (!/(^|\.)viator\.com$/.test(u.hostname)) return url;
    u.searchParams.set('target_lander', 'NONE');
    return u.toString();
  } catch {
    return url;
  }
}

export default function ViatorLander() {
  useEffect(() => {
    // Enlaces <a>: se reescribe el href justo antes de que el navegador lo siga.
    const alClic = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.('a[href*="viator.com"]') as HTMLAnchorElement | null;
      if (a) a.href = conFicha(a.href);
    };
    document.addEventListener('click', alClic, true);
    document.addEventListener('auxclick', alClic, true);

    // Algunos botones abren la reserva con window.open en vez de un <a>.
    const abrir = window.open;
    window.open = function (url?: string | URL, ...resto: any[]) {
      return abrir.call(window, typeof url === 'string' ? conFicha(url) : url, ...resto);
    } as typeof window.open;

    return () => {
      document.removeEventListener('click', alClic, true);
      document.removeEventListener('auxclick', alClic, true);
      window.open = abrir;
    };
  }, []);

  return null;
}

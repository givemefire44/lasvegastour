'use client';

// Hace que los enlaces de afiliado a Viator y a GetYourGuide abran la ficha del tour.
//
// Viator: un enlace a viator.com con pid no abre la ficha, sino el listado del destino con el
// tour primero. Se evita con target_lander=NONE. Lo indicó el soporte de partners de Viator el
// 19 dic 2026 y se comprobó ese día con tours de Mendoza y Roma.
//
// GetYourGuide: un enlace con partner_id cae en un listado de búsqueda con el tour destacado.
// Se evita con mkt_cmp=true, documentado en su centro de ayuda para partners ("Integration's
// landing page") y comprobado el 19 dic 2026 con un tour de Seúl.
//
// El enlace de cada tour viene de Sanity y no se toca: el parámetro se agrega en el momento
// del clic. Los enlaces a cualquier otro dominio quedan como están.
import { useEffect } from 'react';

function conFicha(url: string): string {
  try {
    const u = new URL(url, window.location.href);
    if (/(^|\.)viator\.com$/.test(u.hostname)) {
      u.searchParams.set('target_lander', 'NONE');
    } else if (/(^|\.)getyourguide\.[a-z.]+$/.test(u.hostname) && u.searchParams.has('partner_id')) {
      u.searchParams.set('mkt_cmp', 'true');
    } else {
      return url;
    }
    return u.toString();
  } catch {
    return url;
  }
}

export default function ViatorLander() {
  useEffect(() => {
    // Enlaces <a>: se reescribe el href justo antes de que el navegador lo siga.
    const alClic = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.(
        'a[href*="viator.com"], a[href*="getyourguide."]'
      ) as HTMLAnchorElement | null;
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

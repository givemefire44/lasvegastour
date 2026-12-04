// Fecha del ultimo control de precio y reseñas de un tour, para mostrar en la pagina.
// Sale SOLO del campo getYourGuideData.lastChecked de Sanity, que el cron sella en cada
// corrida aunque el dato no cambie. Nunca de la fecha del dia ni de la del deploy.
// Sin fecha (o con una fecha que no se puede leer) devuelve null y no se muestra nada.
// Se formatea en UTC para que el servidor y el navegador escriban el mismo dia.
export function checkedDateLabel(lastChecked?: string | null): string | null {
  if (!lastChecked) return null;
  const d = new Date(lastChecked);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

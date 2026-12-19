// agrandar-fotos-viator.mjs
// Reemplaza las fotos de los tours de Viator ya cargados (720 px de ancho) por la versión grande.
//
// Por qué: la API de Viator entrega como máximo 720x480, pero esa URL redirige a la foto original
// con un parámetro que la achica (…/caption.jpg?w=720&h=480). Pidiendo w=1600&h=-1 llega el
// original o 1600 px de ancho; el servidor no agranda más allá del original.
//
// Qué toca: SOLO las referencias de foto (heroGallery[n].asset y seoImage.asset) de los posts cuyo
// bookingUrl es de Viator. No toca título, texto, precio ni alt. Los assets viejos no se borran.
//
// Seguridad: una foto se reemplaza únicamente si la foto grande es LA MISMA imagen que la que está
// cargada (se comparan miniaturas de 16x16 en gris) y además es más ancha. Viator puede haber
// cambiado o reordenado sus fotos desde el alta; si no hay coincidencia, la foto se deja como está.
//
// Uso (desde tour-importer/):
//   node agrandar-fotos-viator.mjs                 simulación: no sube ni modifica nada
//   node agrandar-fotos-viator.mjs --limit=3       simulación de los primeros 3 tours
//   node agrandar-fotos-viator.mjs --id=<_id>      un solo tour
//   node agrandar-fotos-viator.mjs --execute       aplica (guarda antes un respaldo en backups/)

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import sharp from 'sharp';
import { createClient } from '@sanity/client';
import { config } from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const EXECUTE = args.includes('--execute');
const LIMIT = Number((args.find((a) => a.startsWith('--limit=')) || '').split('=')[1]) || 0;
const SOLO_ID = (args.find((a) => a.startsWith('--id=')) || '').split('=')[1] || '';

const ANCHO_FOTO = 1600;      // igual que el importador
const GANANCIA_MINIMA = 1.15; // la nueva tiene que ser al menos 15% más ancha
const UMBRAL_IGUAL = 10;      // diferencia media (0-255) para considerar que es la misma foto
const PAUSA_MS = 300;

const API_KEY = config.viator?.apiKey || process.env.VIATOR_API_KEY || '';
if (!API_KEY) { console.error('Falta VIATOR_API_KEY en .env.local'); process.exit(1); }

const client = createClient({
  projectId: config.sanity.projectId,
  dataset: config.sanity.dataset,
  token: config.sanity.token,
  apiVersion: '2024-01-01',
  useCdn: false,
});

const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

function codigoViator(bookingUrl) {
  try {
    const ultimo = new URL(bookingUrl).pathname.split('/').filter(Boolean).pop() || '';
    const m = ultimo.match(/^d\d+-(.+)$/);
    return m ? m[1] : null;
  } catch { return null; }
}

// Misma regla que src/viator-client.js: portada primero, variante más grande de cada imagen.
async function fotosDeViator(codigo) {
  const res = await fetch(`https://api.viator.com/partner/products/${codigo}`, {
    headers: {
      'exp-api-key': API_KEY,
      Accept: 'application/json;version=2.0',
      'Accept-Language': 'en-US',
    },
  });
  if (!res.ok) throw new Error(`Viator ${res.status}`);
  const detail = await res.json();
  return (detail.images || [])
    .slice()
    .sort((a, b) => (b.isCover === true) - (a.isCover === true))
    .map((img) => (img.variants || []).reduce((m, v) => (v.width > (m?.width || 0) ? v : m), null)?.url || null)
    .filter(Boolean);
}

// Baja la foto siguiendo redirecciones; en el CDN de Tripadvisor pide el tamaño grande.
async function bajarGrande(url, saltos = 0) {
  const res = await fetch(url, { redirect: 'manual' });
  if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.get('location')) {
    if (saltos >= 5) throw new Error('demasiadas redirecciones');
    const u = new URL(res.headers.get('location'), url);
    if (u.hostname === 'dynamic-media-cdn.tripadvisor.com' && u.searchParams.has('w')) {
      u.searchParams.set('w', String(ANCHO_FOTO));
      u.searchParams.set('h', '-1');
    }
    return bajarGrande(u.toString(), saltos + 1);
  }
  if (!res.ok) throw new Error(`descarga ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function huella(buffer) {
  return sharp(buffer).resize(16, 16, { fit: 'fill' }).greyscale().raw().toBuffer();
}
function distancia(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
  return s / a.length;
}

// Sanity corta de vez en cuando con un 5xx: se reintenta con espera antes de dar el tour por fallido.
async function reintentar(fn, veces = 4) {
  for (let i = 1; ; i++) {
    try { return await fn(); }
    catch (e) {
      const pasajero = !e.statusCode || e.statusCode >= 500 || e.statusCode === 429;
      if (!pasajero || i >= veces) throw e;
      await new Promise((r) => setTimeout(r, 2000 * i * i));
    }
  }
}

async function main() {
  console.log(`Proyecto ${config.sanity.projectId}/${config.sanity.dataset} — ${EXECUTE ? 'EJECUCIÓN' : 'SIMULACIÓN (no se modifica nada)'}`);

  const filtro = SOLO_ID ? '_id == $id' : 'bookingUrl match "*viator*"';
  let posts = await client.fetch(
    `*[_type == "post" && !(_id in path("drafts.**")) && ${filtro}] | order(_createdAt asc) {
      _id, _rev, title, bookingUrl,
      "seoRef": seoImage.asset._ref,
      "galeria": heroGallery[]{ "ref": asset._ref, "url": asset->url, "nombre": asset->originalFilename,
        "w": asset->metadata.dimensions.width, "h": asset->metadata.dimensions.height }
    }`,
    { id: SOLO_ID }
  );
  const borradores = new Set(await client.fetch(`*[_type == "post" && _id in path("drafts.**")]._id`));
  if (LIMIT) posts = posts.slice(0, LIMIT);
  console.log(`Tours de Viator a revisar: ${posts.length}\n`);

  const total = { tours: 0, fotos: 0, reemplazar: 0, yaGrande: 0, sinOriginalMayor: 0, sinCoincidencia: 0, errores: 0, conBorrador: 0 };
  const respaldo = [];

  for (const post of posts) {
    total.tours++;
    const codigo = codigoViator(post.bookingUrl);
    console.log(`• ${post.title}  [${post._id}]  código ${codigo || '¿?'}`);
    if (borradores.has(`drafts.${post._id}`)) {
      total.conBorrador++;
      console.log('    tiene un borrador abierto en el Studio: se saltea para no pisar una edición en curso');
      continue;
    }
    if (!codigo) { total.errores++; console.log('    no se pudo leer el código de Viator del bookingUrl'); continue; }

    let urls;
    try { urls = await fotosDeViator(codigo); }
    catch (e) { total.errores++; console.log(`    Viator no devolvió el producto: ${e.message}`); continue; }

    const cacheGrande = new Map(); // índice en Viator -> { buffer, huella, w, h }
    const grande = async (i) => {
      if (!cacheGrande.has(i)) {
        const crudo = await bajarGrande(urls[i]);
        const meta = await sharp(crudo).metadata();
        cacheGrande.set(i, { crudo, huella: await huella(crudo), w: meta.width, h: meta.height });
        await dormir(PAUSA_MS);
      }
      return cacheGrande.get(i);
    };

    const cambios = []; // { pos, refViejo, w, h, crudo, nombre }
    for (let pos = 0; pos < (post.galeria || []).length; pos++) {
      const foto = post.galeria[pos];
      total.fotos++;
      if (!foto?.url) { total.errores++; console.log(`    foto ${pos + 1}: sin asset`); continue; }
      if (foto.w > 720) { total.yaGrande++; continue; }

      try {
        const actual = await huella(Buffer.from(await (await fetch(`${foto.url}?w=256`)).arrayBuffer()));
        // Primero el mismo índice con que se importó (tour-image-N.jpg); si no coincide, el resto.
        const n = Number((foto.nombre || '').match(/tour-image-(\d+)/)?.[1]) - 1;
        const orden = [...(Number.isInteger(n) && n >= 0 && n < urls.length ? [n] : []), ...urls.map((_, i) => i).filter((i) => i !== n)];
        let elegido = null;
        for (const i of orden) {
          const c = await grande(i);
          const d = distancia(actual, c.huella);
          if (d <= UMBRAL_IGUAL) { elegido = { i, d, ...c }; break; }
        }
        if (!elegido) {
          total.sinCoincidencia++;
          console.log(`    foto ${pos + 1}: ${foto.w}x${foto.h} — Viator ya no tiene esta foto; se deja como está`);
          continue;
        }
        if (elegido.w < foto.w * GANANCIA_MINIMA) {
          total.sinOriginalMayor++;
          console.log(`    foto ${pos + 1}: ${foto.w}x${foto.h} — el original mide ${elegido.w}x${elegido.h}; no hay ganancia`);
          continue;
        }
        total.reemplazar++;
        console.log(`    foto ${pos + 1}: ${foto.w}x${foto.h} → ${elegido.w}x${elegido.h}  (misma foto, diferencia ${elegido.d.toFixed(1)}; foto ${elegido.i + 1} de Viator)`);
        cambios.push({ pos, refViejo: foto.ref, w: elegido.w, h: elegido.h, crudo: elegido.crudo, nombre: foto.nombre || `tour-image-${pos + 1}.jpg` });
      } catch (e) {
        total.errores++;
        console.log(`    foto ${pos + 1}: error — ${e.message}`);
      }
    }

    if (EXECUTE && cambios.length) {
      try {
      // Mismo formato que el importador: JPG de calidad 98.
      const set = {};
      const registro = { _id: post._id, title: post.title, seoRefViejo: post.seoRef, fotos: [] };
      for (const c of cambios) {
        const jpg = await sharp(c.crudo).jpeg({ quality: 98, chromaSubsampling: '4:4:4', mozjpeg: true }).toBuffer();
        const asset = await reintentar(() => client.assets.upload('image', jpg, { filename: c.nombre, contentType: 'image/jpeg' }));
        set[`heroGallery[${c.pos}].asset._ref`] = asset._id;
        if (post.seoRef && post.seoRef === c.refViejo) set['seoImage.asset._ref'] = asset._id;
        registro.fotos.push({ pos: c.pos, refViejo: c.refViejo, refNuevo: asset._id });
      }
      respaldo.push(registro);
      fs.mkdirSync(path.join(__dirname, 'backups'), { recursive: true });
      fs.writeFileSync(path.join(__dirname, 'backups', `fotos-viator-${inicio}.json`), JSON.stringify(respaldo, null, 2));
      await reintentar(() => client.patch(post._id).ifRevisionId(post._rev).set(set).commit());
      console.log(`    ✓ aplicado: ${cambios.length} fotos`);
      } catch (e) {
        // Un corte de Sanity no frena la corrida: el tour queda como estaba y se retoma al volver a correr.
        total.errores++;
        console.log(`    ✗ no se aplicó (${e.statusCode || ''} ${String(e.message).slice(0, 120)}); el tour queda sin cambios`);
      }
    }
    console.log('');
  }

  console.log('Resumen');
  console.log(`  tours revisados:                    ${total.tours}`);
  console.log(`  tours salteados por borrador:       ${total.conBorrador}`);
  console.log(`  fotos revisadas:                    ${total.fotos}`);
  console.log(`  ${EXECUTE ? 'reemplazadas' : 'a reemplazar'}:                       ${total.reemplazar}`);
  console.log(`  ya eran grandes:                    ${total.yaGrande}`);
  console.log(`  sin original más grande:            ${total.sinOriginalMayor}`);
  console.log(`  Viator ya no tiene la foto:         ${total.sinCoincidencia}`);
  console.log(`  errores:                            ${total.errores}`);
  if (!EXECUTE) console.log('\nSimulación: no se subió ni modificó nada. Para aplicar: --execute');
  else if (respaldo.length) console.log(`\nRespaldo de referencias viejas: backups/fotos-viator-${inicio}.json`);
}

const inicio = new Date().toISOString().replace(/[:.]/g, '-');
main().catch((e) => { console.error(e); process.exit(1); });

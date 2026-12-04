// cron-prices.mjs — lasvegastour.com
// Actualiza precios (datos duros) leyendo el CORPUS (Viator), no scrapea.
// Cadena: precio nuevo del corpus -> (1) PROPIO estructurado + prosa de su pagina
//                                   (2) AJENO en paginas que lo citan (via fetchAlternatives = la tabla)
//                                   (3) DERIVADOS recalculados (resta extremos exactos -> floor)
// Uso:
//   node cron-prices.mjs                 (DRY: muestra, no escribe)
//   node cron-prices.mjs --execute       (PRODUCCION: escribe Sanity)
//   node cron-prices.mjs --slug=X         (un solo tour, dry)
//   node cron-prices.mjs --slug=X --execute

import dotenv from 'dotenv'; dotenv.config({ path: '.env.local' });
import { createClient } from '@sanity/client';
import { getProduct } from './corpus.js';   // ajustar ruta si corpus.js esta en otro lado
import { replacePriceInText, replacePriceInBlocks } from './precio-en-texto.mjs';
import fs from 'fs';

// ── config ──────────────────────────────────────────────
const SITE = 'lasvegastour.com';
const MAX_PRICE_CHANGE_PERCENT = 120;
const MIN_PRICE = 5;
const MAX_PRICE = 2000;
const GLOBAL_FAILURE_THRESHOLD = 50;

// ── alertas email (Resend, mismo que Colosseum) ──
const ALERT_EMAIL = 'damefuego2020@gmail.com';
const ALERT_FROM = 'LasVegasTour Cron <onboarding@resend.dev>';

const args = process.argv.slice(2);
const EXECUTE = args.includes('--execute');
const slugArg = (args.find(a => a.startsWith('--slug=')) || '').split('=')[1] || null;

const sanity = createClient({
  projectId: 'kabmqky1', dataset: 'production',
  apiVersion: '2023-05-03', token: process.env.SANITY_API_TOKEN, useCdn: false,
});

const codeFromUrl = url => (String(url || '').match(/d\d+-([0-9A-Za-z_]+)/) || [])[1] || null;
// code limpio: sin lo que viene despues de un "_". Solo se usa si el codigo entero no esta en el
// corpus: 5847NIGHT_TZ es un producto distinto de 5847NIGHT (medido el 4 dic 2026: cortarlo
// apuntaba el tour de Red Rock al vuelo nocturno del Strip, y el cron lo salteaba por titulo).
const cleanCode = url => { const c = codeFromUrl(url); return c ? c.split('_')[0] : null; };

// Pares slug -> codigo comparados a mano (mismo operador y duracion), para titulos muy reescritos.
const PARES = (() => {
  try { return JSON.parse(fs.readFileSync('./pares-confirmados.json', 'utf8')).pares || {}; }
  catch { return {}; }
})();
// tokens significativos del titulo (para verificar matching Sanity<->corpus)
const titleTokens = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, ' ').split(/\s+/).filter(w => w.length > 3);
// ¿el tour de Sanity matchea al producto del corpus? (>=2 palabras de titulo en comun)
function titlesMatch(sanityTitle, corpusTitle) {
  const a = new Set(titleTokens(sanityTitle));
  return titleTokens(corpusTitle).filter(w => a.has(w)).length >= 2;
}

// ── codigos muertos en Viator (404) leidos del errors.json del ingest ──
// Solo cuenta 404 (producto delistado). "fetch failed" u otros errores transitorios se ignoran.
function loadDead404Codes() {
  const ERRFILE = './ingest-corpus-errors.json';
  if (!fs.existsSync(ERRFILE)) return new Set();
  try {
    const arr = JSON.parse(fs.readFileSync(ERRFILE, 'utf8'));
    const dead = new Set();
    for (const e of (arr || [])) {
      if (e && e.code && typeof e.error === 'string' && e.error.includes('404')) dead.add(e.code);
    }
    return dead;
  } catch { return new Set(); }
}

// ── validacion (umbrales, reusado de Colosseum) ─────────
function validatePrice(oldP, newP) {
  const issues = [];
  if (newP < MIN_PRICE) issues.push(`< $${MIN_PRICE}`);
  if (newP > MAX_PRICE) issues.push(`> $${MAX_PRICE}`);
  if (oldP > 0) {
    const pct = Math.abs(newP - oldP) / oldP * 100;
    if (pct > MAX_PRICE_CHANGE_PERCENT) issues.push(`cambio ${pct.toFixed(0)}% > ${MAX_PRICE_CHANGE_PERCENT}%`);
  }
  return issues;
}

// ── tabla (fetchAlternatives, identica al injector) ─────
async function fetchAlternatives(slug, cat) {
  return sanity.fetch(
    `*[_type=="post" && !(_id in path("drafts.**")) && category->slug.current==$cat && slug.current!=$slug && defined(tourInfo.price)] | order(getYourGuideData.reviewCount desc)[0...4]{ "slug":slug.current, "price":tourInfo.price }`,
    { cat, slug }
  );
}

// ── reemplazo de precio en un body (preserva marks) ─────
// La logica vive en precio-en-texto.mjs (regex corregida, sin lastIndex, montos redondeados).
const replacePriceInBody = replacePriceInBlocks;

// ── reemplazo de rating + reviews en un body (solo pagina propia) ──
// formas: "X/5" para rating, "(N review" para reviews (cubre review/reviews)
function replaceRatingInBody(body, oldRating, oldReviews, newRating, newReviews) {
  let changes = 0;
  const oldR = `${oldRating}/5`, newR = `${newRating}/5`;
  const oldRev = `(${oldReviews} review`, newRev = `(${newReviews} review`;
  const nb = (body || []).map(b => {
    if (!b.children) return b;
    return { ...b, children: b.children.map(c => {
      if (typeof c.text !== 'string') return c;
      let t = c.text;
      if (oldRating !== newRating && t.includes(oldR)) { t = t.replaceAll(oldR, newR); changes++; }
      if (oldReviews !== newReviews && t.includes(oldRev)) { t = t.replaceAll(oldRev, newRev); changes++; }
      return t !== c.text ? { ...c, text: t } : c;
    }) };
  });
  return { body: nb, changes };
}

// ── recalcular derivados de una pagina (resta extremos -> floor) ──
// busca "$N more/less" ; si el comparado (de la tabla) cambio, recalcula
function recalcDerivados(body, propioPrice, tabla) {
  const reDeriv = /(\$)(\d+(?:\.\d+)?)(\s+(?:more|less)\b)/gi;
  let changes = 0;
  const nb = (body || []).map(b => {
    if (!b.children) return b;
    return { ...b, children: b.children.map(c => {
      if (typeof c.text !== 'string') return c;
      const nuevo = c.text.replace(reDeriv, (m, sign, num, tail) => {
        const n = Number(num);
        // buscar un comparado de la tabla cuya |propio - comparado| floor == n  (el que este derivado usaba)
        const match = tabla.find(a => Math.floor(Math.abs(propioPrice - Number(a.price))) === n
          || Math.round(Math.abs(propioPrice - Number(a.price))) === n);
        if (!match) return m; // no identificamos el comparado -> no tocar
        const real = Math.abs(propioPrice - Number(match.price));
        const recalc = Math.floor(real);
        if (recalc === n) return m;
        changes++;
        return sign + recalc + tail;
      });
      return nuevo !== c.text ? { ...c, text: nuevo } : c;
    }) };
  });
  return { body: nb, changes };
}

// ── fecha del control ───────────────────────────────────
// Es el momento en que el ingest le pidio este producto a Viator (updated_at del corpus), no
// la hora en que corre este script: con un corpus viejo en disco, "ahora" seria una fecha falsa.
// Solo cuenta como control si Viator devolvio precio (un producto inactivo viene sin precio) y
// si es posterior al ultimo control ya sellado. Si no, devuelve null y no se sella nada.
function fechaDeControl(tour, prod) {
  if (prod.price == null || !prod.updatedAt) return null;
  const t = new Date(prod.updatedAt).getTime();
  if (Number.isNaN(t)) return null;
  if (tour.lastChecked && new Date(tour.lastChecked).getTime() >= t) return null;
  return prod.updatedAt;
}

// ── procesar UN tour: precio y/o rating/reviews ─────────
async function aplicarCambio(tour, prod, checkedAt) {
  const oldPrice = Number(tour.oldPrice);
  const newPrice = prod.price != null ? Number(prod.price) : oldPrice;
  const oldRating = tour.oldRating, newRating = prod.rating != null ? prod.rating : oldRating;
  const oldReviews = tour.oldReviews, newReviews = prod.reviewCount != null ? prod.reviewCount : oldReviews;

  const priceChanged = Math.abs(newPrice - oldPrice) >= 0.01;
  const ratingChanged = oldRating !== newRating || oldReviews !== newReviews;
  let log = [];

  // patch del estructurado (precio + rating + reviews juntos)
  const setObj = {};
  if (priceChanged) setObj['tourInfo.price'] = newPrice;
  if (oldRating !== newRating) setObj['getYourGuideData.rating'] = newRating;
  if (oldReviews !== newReviews) setObj['getYourGuideData.reviewCount'] = newReviews;
  // lastChecked = ultimo control; lastUpdated = ultimo control en el que algo cambio.
  if (checkedAt && (priceChanged || ratingChanged)) {
    setObj['getYourGuideData.lastChecked'] = checkedAt;
    setObj['getYourGuideData.lastUpdated'] = checkedAt;
    log.push(`FECHAS: lastChecked y lastUpdated = ${checkedAt}`);
  }

  // (1) PROPIO en su pagina: precio en prosa + rating/reviews en prosa
  let bodyPropio = tour.body;
  if (priceChanged) {
    const r = replacePriceInBody(bodyPropio, oldPrice, newPrice);
    bodyPropio = r.body; log.push(`PRECIO propio: ${r.changes} lugares`);
  }
  if (ratingChanged) {
    const r = replaceRatingInBody(bodyPropio, oldRating, oldReviews, newRating, newReviews);
    bodyPropio = r.body; log.push(`RATING/REVIEWS: ${r.changes} lugares (${oldRating}/5->${newRating}/5, ${oldReviews}->${newReviews})`);
  }
  // La seoDescription cita el precio y es la meta description y el description del JSON-LD:
  // si no se actualiza junto con tourInfo.price, el sitio publica dos precios para el mismo tour.
  if (priceChanged && tour.seoDescription) {
    const r = replacePriceInText(tour.seoDescription, oldPrice, newPrice);
    if (r.changes) { setObj.seoDescription = r.text; log.push(`PRECIO seoDescription: ${r.changes} lugar(es)`); }
    else if (/\$\d/.test(tour.seoDescription)) log.push(`AVISO seoDescription: cita un precio que no es ${oldPrice} -> revisar a mano`);
  }
  // editorialReview va al reviewBody del Review, y las faqs al FAQPage: mismo motivo.
  // Solo se reemplaza el precio anterior exacto (o su redondeo): una tasa de $20 o una opcion de $259 no se tocan,
  // por eso aca no hay AVISO cuando no coincide.
  if (priceChanged && tour.editorialReview) {
    const r = replacePriceInText(tour.editorialReview, oldPrice, newPrice);
    if (r.changes) { setObj.editorialReview = r.text; log.push(`PRECIO editorialReview: ${r.changes} lugar(es)`); }
  }
  if (priceChanged && Array.isArray(tour.faqs)) {
    let n = 0;
    const faqs = tour.faqs.map((f) => {
      const q = replacePriceInText(f.question, oldPrice, newPrice), a = replacePriceInText(f.answer, oldPrice, newPrice);
      n += q.changes + a.changes;
      return q.changes || a.changes ? { ...f, question: q.text, answer: a.text } : f;
    });
    if (n) { setObj.faqs = faqs; log.push(`PRECIO faqs: ${n} lugar(es)`); }
  }

  if (EXECUTE && (priceChanged || ratingChanged)) {
    await sanity.patch(tour._id).setIfMissing({ getYourGuideData: {} }).set({ ...setObj, body: bodyPropio }).commit();
  }

  // (2) AJENO: solo si cambio el PRECIO (el rating ajeno no se cita en prosa)
  let ajenoPaginas = 0;
  if (priceChanged) {
    const mismaCat = await sanity.fetch(
      `*[_type=="post" && !(_id in path("drafts.**")) && category->slug.current==$cat && slug.current!=$slug && defined(tourInfo.price)]{ _id, "slug":slug.current, body }`,
      { cat: tour.cat, slug: tour.slug }
    );
    for (const pg of mismaCat) {
      const tabla = await fetchAlternatives(pg.slug, tour.cat);
      if (!tabla.some(tt => tt.slug === tour.slug)) continue;
      const { body: nb, changes } = replacePriceInBody(pg.body, oldPrice, newPrice);
      if (changes) { ajenoPaginas++; if (EXECUTE) await sanity.patch(pg._id).set({ body: nb }).commit(); }
    }
    log.push(`AJENO: ${ajenoPaginas} paginas que lo citan`);

    // (3) DERIVADOS de SU pagina (solo si cambio el precio propio)
    const tablaPropia = await fetchAlternatives(tour.slug, tour.cat);
    const { body: bodyDeriv, changes: cD } = recalcDerivados(bodyPropio, newPrice, tablaPropia);
    if (cD) { log.push(`DERIVADOS: ${cD} recalculados`); if (EXECUTE) await sanity.patch(tour._id).set({ body: bodyDeriv }).commit(); }
  }

  return { log, priceChanged, ratingChanged };
}

// ── IndexNow ────────────────────────────────────────────
async function notifyIndexNow(slugs) {
  if (!slugs.length) return;
  const key = process.env.INDEXNOW_KEY;
  if (!key) { console.log('IndexNow: sin INDEXNOW_KEY, omito'); return; }
  const urlList = slugs.map(s => `https://${SITE}/${s}`);
  try {
    const r = await fetch('https://api.indexnow.org/indexnow', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host: SITE, key, urlList }),
    });
    console.log(`IndexNow: ${urlList.length} URLs -> ${r.status}`);
  } catch (e) { console.log(`IndexNow error: ${e.message}`); }
}

// ── EMAIL DE BAJAS (Resend) — solo cuando hay tours muertos nuevos ──
async function notifyDeadByEmail(deadList) {
  if (!deadList || deadList.length === 0) return;
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) { console.log('\nEmail: RESEND_API_KEY no configurada -> se omite el aviso'); return; }

  const rows = deadList.map(t => `
    <tr>
      <td style="padding:8px 12px;border:1px solid #e2e2e2;font-family:monospace">${t.slug}</td>
      <td style="padding:8px 12px;border:1px solid #e2e2e2">${t.title}</td>
      <td style="padding:8px 12px;border:1px solid #e2e2e2;font-family:monospace">${t.code}</td>
    </tr>`).join('');

  const html = `
    <div style="font-family:-apple-system,Segoe UI,Arial,sans-serif;max-width:640px">
      <h2 style="color:#b91c1c;margin:0 0 4px">${deadList.length} tour(es) muerto(s) en ${SITE}</h2>
      <p style="color:#444;margin:0 0 16px">
        El cron detecto que estas actividades ya no existen en Viator (404 Not Found).
        Quedaron marcadas <strong>activeOnGyg = false</strong> y excluidas del scrapeo de precios.
        Decidi caso por caso: reescribir la pagina apuntandola a un tour vivo similar (conserva URL/ranking),
        o retirarla con <strong>discontinued = true</strong> en Sanity Studio (301 al hub + fuera de sitemap).
      </p>
      <table style="border-collapse:collapse;width:100%;font-size:14px">
        <thead>
          <tr style="background:#f5f5f5">
            <th style="padding:8px 12px;border:1px solid #e2e2e2;text-align:left">slug</th>
            <th style="padding:8px 12px;border:1px solid #e2e2e2;text-align:left">titulo</th>
            <th style="padding:8px 12px;border:1px solid #e2e2e2;text-align:left">code</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
      <p style="color:#888;font-size:12px;margin-top:16px">Aviso automatico — ${new Date().toISOString()}</p>
    </div>`;

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: ALERT_FROM, to: [ALERT_EMAIL], subject: `${deadList.length} tour(es) muerto(s) en ${SITE}`, html }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) console.log(`\nEmail enviado a ${ALERT_EMAIL} (${deadList.length} bajas) -> id ${data.id || '?'}`);
    else console.log(`\nEmail: error ${res.status} -> ${JSON.stringify(data)}`);
  } catch (error) {
    console.log(`\nEmail: excepcion -> ${error.message}`);
  }
}

// ── main ────────────────────────────────────────────────
async function main() {
  console.log('========================================');
  console.log(`  CRON PRICES — ${SITE}  ${EXECUTE ? '(EXECUTE)' : '(DRY)'}`);
  console.log('========================================\n');

  const dead404 = loadDead404Codes();
  if (dead404.size) console.log(`Codigos muertos en Viator (404) detectados por el ingest: ${dead404.size}\n`);

  const q = slugArg
    ? `*[_type=="post" && slug.current=="${slugArg}" && !(_id in path("drafts.**"))]{ _id, title, "slug":slug.current, "cat":category->slug.current, "oldPrice":tourInfo.price, "oldRating":getYourGuideData.rating, "oldReviews":getYourGuideData.reviewCount, "lastChecked":getYourGuideData.lastChecked, "url":getYourGuideUrl, seoDescription, editorialReview, faqs, body }`
    :`*[_type=="post" && defined(tourInfo.price) && defined(getYourGuideUrl) && (activeOnGyg != false) && !(_id in path("drafts.**"))]{ _id, title, "slug":slug.current, "cat":category->slug.current, "oldPrice":tourInfo.price, "oldRating":getYourGuideData.rating, "oldReviews":getYourGuideData.reviewCount, "lastChecked":getYourGuideData.lastChecked, "url":getYourGuideUrl, seoDescription, editorialReview, faqs, body }`;

  const tours = await sanity.fetch(q);
  console.log(`${tours.length} tours a revisar\n`);

  let changed = 0, unchanged = 0, blocked = 0, noCorpus = 0, skipped = 0, deadNew = 0;
  const changedSlugs = [];
  const skippedList = [];
  const deadList = [];
  const soloFecha = [];   // controlados sin cambio: solo se les sella lastChecked
  let sinFecha = 0;       // controlados a los que no corresponde sellar (sin precio de Viator, o fecha no posterior)

  for (const tour of tours) {
    // Primero el codigo entero de la URL; el cortado en "_" solo si el entero no esta en el corpus.
    const fullCode = codeFromUrl(tour.url);
    let code = fullCode, prod = fullCode ? getProduct(fullCode) : null;
    if (!prod && fullCode && fullCode.includes('_')) { code = cleanCode(tour.url); prod = getProduct(code); }
    if (!prod) {
      // ¿es un MUERTO confirmado por Viator (404)? -> marcar activeOnGyg=false + juntar para mail
      if (code && dead404.has(code)) {
        deadNew++;
        deadList.push({ title: tour.title, slug: tour.slug, code });
        console.log(`MUERTO (404 Viator): ${tour.slug} (code ${code})`);
        if (EXECUTE) {
          try {
            await sanity.patch(tour._id)
              .setIfMissing({ deadSince: new Date().toISOString().split('T')[0] })
              .set({ activeOnGyg: false })
              .commit();
            console.log(`    marcado activeOnGyg=false`);
          } catch (e) {
            console.log(`    error marcando: ${e.message}`);
          }
        } else {
          console.log(`    DRY -> marcaria activeOnGyg=false`);
        }
        continue;
      }
      // no es 404 confirmado: queda como "sin corpus" para revisar (codigo/titulo, transitorio, etc.)
      noCorpus++; skippedList.push(`${tour.slug} (code ${code} sin corpus)`); continue;
    }

    // GUARDRAIL: si el titulo de Sanity no matchea el del corpus, NO tocar (URL sucia / code cruzado)
    // Excepcion: el par slug -> codigo esta en pares-confirmados.json y el codigo sigue siendo ese.
    if (!titlesMatch(tour.title, prod.title) && PARES[tour.slug] !== code) {
      skipped++;
      skippedList.push(`${tour.slug}: "${tour.title.slice(0,35)}" != corpus "${(prod.title||'').slice(0,35)}"`);
      continue;
    }

    const newPrice = prod.price != null ? Number(prod.price) : Number(tour.oldPrice);
    const oldPrice = Number(tour.oldPrice);

    const priceChanged = Math.abs(newPrice - oldPrice) >= 0.01;
    const ratingChanged = (prod.rating != null && prod.rating !== tour.oldRating)
      || (prod.reviewCount != null && prod.reviewCount !== tour.oldReviews);

    const checkedAt = fechaDeControl(tour, prod);

    if (!priceChanged && !ratingChanged) {
      unchanged++;
      if (checkedAt) soloFecha.push({ _id: tour._id, checkedAt }); else sinFecha++;
      continue;
    }

    if (priceChanged) {
      const issues = validatePrice(oldPrice, newPrice);
      if (issues.length) {
        blocked++;
        console.log(`BLOQUEADO ${tour.slug}: ${oldPrice} -> ${newPrice} (${issues.join(', ')})`);
        continue;
      }
    }

    console.log(`--- ${tour.slug}`);
    const { log } = await aplicarCambio(tour, prod, checkedAt);
    log.forEach(l => console.log('    ' + l));
    if (!checkedAt) sinFecha++;
    changed++;
    changedSlugs.push(tour.slug);
  }

  // Sello de lastChecked en los controlados sin cambio. De a 100 por transaccion.
  // lastUpdated no se toca: en estos no cambio nada.
  if (soloFecha.length) {
    if (EXECUTE) {
      for (let i = 0; i < soloFecha.length; i += 100) {
        const tx = sanity.transaction();
        for (const s of soloFecha.slice(i, i + 100)) {
          tx.patch(s._id, p => p.setIfMissing({ getYourGuideData: {} }).set({ 'getYourGuideData.lastChecked': s.checkedAt }));
        }
        await tx.commit();
      }
      console.log(`\nFecha de control sellada en ${soloFecha.length} tours sin cambio`);
    } else {
      console.log(`\nDRY -> sellaria lastChecked en ${soloFecha.length} tours sin cambio (ej. ${soloFecha[0].checkedAt})`);
    }
  }
  if (sinFecha) console.log(`Sin sello de fecha: ${sinFecha} (Viator no dio precio, o el corpus no es posterior al ultimo control)`);

  console.log(`\n========================================`);
  console.log(`Cambiados: ${changed} | Sin cambio: ${unchanged} | Bloqueados: ${blocked} | Muertos nuevos: ${deadNew} | Sin corpus: ${noCorpus} | Salteados (titulo no matchea): ${skipped}`);
  console.log(EXECUTE ? 'ESCRITO en Sanity' : 'DRY — nada escrito');

  if (deadList.length) {
    console.log(`\n--- MUERTOS NUEVOS (404 Viator, marcados activeOnGyg=false) ---`);
    deadList.forEach(d => console.log(`  ${d.slug} (${d.code})`));
  }
  if (skippedList.length) {
    console.log(`\n--- SALTEADOS/SIN CORPUS (revisar URL en Sanity) ---`);
    skippedList.forEach(s => console.log('  ' + s));
  }

  if (EXECUTE && changedSlugs.length) await notifyIndexNow(changedSlugs);
  if (EXECUTE && deadList.length) await notifyDeadByEmail(deadList);
  else if (!EXECUTE && deadList.length) console.log(`\nDRY -> mandaria email a ${ALERT_EMAIL} con ${deadList.length} baja(s)`);
}

main().catch(e => { console.error(e); process.exit(1); });

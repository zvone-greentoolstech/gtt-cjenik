#!/usr/bin/env node
/**
 * Generira cjenik robe prema Pravilniku o nacinu objave cjenika proizvoda
 * (NN 132/2026-1584), uz baznu cijenu prema Pravilniku o isticanju bazne
 * cijene proizvoda (NN 132/2026-1583). Na snazi od 17. 11. 2026.
 *
 * Stupci (cl. 3. Pravilnika, ovim redom): naziv_robe; sifra_robe; marka_robe;
 * neto_kolicina; jedinica_mjere; maloprodajna_cijena; poseban_oblik_prodaje;
 * cijena_za_jedinicu_mjere; barkod; ean_barkod; bazna_cijena.
 *
 * Kitovi (tag gtt-kit) imaju compare-at = zbroj redovnih cijena dijelova.
 * To nije snizenje, pa je za njih poseban_oblik_prodaje uvijek NE.
 * Bazna cijena: metafield varijante custom.bazna_cijena ima prednost,
 * inace metafield proizvoda custom.sidrena_cijena.
 *
 * Izvor podataka: Shopify Admin GraphQL API.
 * Izlaz: public/cjenik.csv, public/cjenik.xml (uvijek najnovija verzija)
 *        public/arhiva/<naziv-po-odluci>.csv|.xml (trajni zapis svake objave)
 *        public/arhiva/index.html (popis arhive; GitHub Pages ne generira
 *        automatski popis direktorija, pa ga pisemo sami)
 *
 * Pokretanje: node scripts/generate-cjenik.mjs
 * Potrebne varijable okoline:
 *   SHOPIFY_STORE_DOMAIN   npr. xz1ihj-0i.myshopify.com
 *   SHOPIFY_CLIENT_ID      Client ID aplikacije iz Dev Dashboarda
 *   SHOPIFY_CLIENT_SECRET  Client secret iste aplikacije
 * Neobavezno:
 *   OBAVEZNO_OBJAVI=true   objavi i kad se nista nije promijenilo (rucno pokretanje)
 *
 * Skripta se pokrece svaki sat. Objavljuje samo ako danas jos nema objave
 * ili ako se sadrzaj cjenika promijenio od zadnje objave.
 *
 * Od 1. 1. 2026. Shopify vise ne izdaje trajne tokene za custom aplikacije.
 * Skripta pri svakom pokretanju razmijeni ID i secret za pristupni token
 * koji vrijedi 24 sata (client credentials grant). Token nigdje ne zapisujemo.
 */

import { readFileSync, writeFileSync, appendFileSync, mkdirSync, readdirSync, unlinkSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = JSON.parse(readFileSync(join(ROOT, 'config.json'), 'utf8'));

const STORE = process.env.SHOPIFY_STORE_DOMAIN;
const CLIENT_ID = process.env.SHOPIFY_CLIENT_ID;
const CLIENT_SECRET = process.env.SHOPIFY_CLIENT_SECRET;
const API_VERSION = CONFIG.shopifyApiVersion;

if (!STORE || !CLIENT_ID || !CLIENT_SECRET) {
  console.error('Nedostaje SHOPIFY_STORE_DOMAIN, SHOPIFY_CLIENT_ID ili SHOPIFY_CLIENT_SECRET.');
  process.exit(1);
}

/* ---------- pristupni token (client credentials grant) ---------- */

async function dohvatiToken() {
  const res = await fetch(`https://${STORE}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    }),
  });
  if (!res.ok) {
    throw new Error(`Neuspjesna prijava na Shopify (HTTP ${res.status}). ` +
      'Provjeri Client ID i secret te je li aplikacija instalirana na trgovinu ' +
      'i pripada li istoj Shopify organizaciji.');
  }
  const json = await res.json();
  if (!json.access_token) throw new Error('Shopify nije vratio pristupni token.');
  return json.access_token;
}

const TOKEN = await dohvatiToken();

/* ---------- dohvat iz Shopifyja ---------- */

const QUERY = `
query Cjenik($cursor: String) {
  products(first: 100, after: $cursor, query: "status:active", sortKey: TITLE) {
    pageInfo { hasNextPage endCursor }
    edges {
      node {
        title
        vendor
        tags
        sidrena: metafield(namespace: "custom", key: "sidrena_cijena") { value }
        variants(first: 100) {
          edges {
            node {
              title
              sku
              barcode
              price
              compareAtPrice
              bazna: metafield(namespace: "custom", key: "bazna_cijena") { value }
            }
          }
        }
      }
    }
  }
}`;

async function shopify(query, variables) {
  const res = await fetch(`https://${STORE}/admin/api/${API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Access-Token': TOKEN,
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`Shopify HTTP ${res.status}: ${await res.text()}`);
  const json = await res.json();
  if (json.errors) throw new Error(`Shopify GraphQL: ${JSON.stringify(json.errors)}`);
  return json.data;
}

async function dohvatiProizvode() {
  const redovi = [];
  let cursor = null;
  do {
    const data = await shopify(QUERY, { cursor });
    for (const { node: p } of data.products.edges) {
      const jeKit = (p.tags || []).includes(CONFIG.tagKita);
      for (const { node: v } of p.variants.edges) {
        const naziv = v.title && v.title !== 'Default Title' ? `${p.title} - ${v.title}` : p.title;
        const cijena = Number(v.price);
        const usporedna = v.compareAtPrice ? Number(v.compareAtPrice) : null;
        const akcija = !jeKit && usporedna !== null && usporedna > cijena;
        const baznaIzvor = v.bazna?.value ?? p.sidrena?.value ?? null;
        const barkod = v.barcode || '';
        const jeEan = /^\d{13}$/.test(barkod);
        redovi.push({
          naziv,
          sifra: v.sku || '',
          marka: p.vendor || CONFIG.zadanaMarka,
          jedinicaMjere: CONFIG.zadanaJedinicaMjere,
          maloprodajnaCijena: cijena,
          posebanOblikProdaje: akcija,
          barkod: jeEan ? '' : barkod,
          eanBarkod: jeEan ? barkod : '',
          baznaCijena: baznaIzvor != null && baznaIzvor !== '' ? Number(baznaIzvor) : null,
        });
      }
    }
    cursor = data.products.pageInfo.hasNextPage ? data.products.pageInfo.endCursor : null;
  } while (cursor);
  return redovi;
}

/* ---------- formatiranje ---------- */

const novac = (n) => (n === null || n === undefined ? '' : n.toFixed(2).replace('.', ','));

const STUPCI = [
  'naziv_robe',
  'sifra_robe',
  'marka_robe',
  'neto_kolicina',
  'jedinica_mjere',
  'maloprodajna_cijena',
  'poseban_oblik_prodaje',
  'cijena_za_jedinicu_mjere',
  'barkod',
  'ean_barkod',
  'bazna_cijena',
];

function csvPolje(v) {
  const s = String(v ?? '');
  return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// neto_kolicina i cijena_za_jedinicu_mjere ostaju prazne: za alate nije
// propisana cijena za jedinicu mjere (cl. 3. st. 4. Pravilnika).
function uCsv(redovi) {
  const linije = [STUPCI.join(';')];
  for (const r of redovi) {
    linije.push([
      r.naziv,
      r.sifra,
      r.marka,
      '',
      r.jedinicaMjere,
      novac(r.maloprodajnaCijena),
      r.posebanOblikProdaje ? 'DA' : 'NE',
      '',
      r.barkod,
      r.eanBarkod,
      novac(r.baznaCijena),
    ].map(csvPolje).join(';'));
  }
  // BOM zbog ispravnog prikaza dijakritike u Excelu
  return '\ufeff' + linije.join('\r\n') + '\r\n';
}

const xmlEscape = (v) => String(v ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;');

function uXml(redovi, meta) {
  const stavke = redovi.map((r) => `  <roba>
    <naziv_robe>${xmlEscape(r.naziv)}</naziv_robe>
    <sifra_robe>${xmlEscape(r.sifra)}</sifra_robe>
    <marka_robe>${xmlEscape(r.marka)}</marka_robe>
    <neto_kolicina></neto_kolicina>
    <jedinica_mjere>${xmlEscape(r.jedinicaMjere)}</jedinica_mjere>
    <maloprodajna_cijena>${novac(r.maloprodajnaCijena)}</maloprodajna_cijena>
    <poseban_oblik_prodaje>${r.posebanOblikProdaje ? 'DA' : 'NE'}</poseban_oblik_prodaje>
    <cijena_za_jedinicu_mjere></cijena_za_jedinicu_mjere>
    <barkod>${xmlEscape(r.barkod)}</barkod>
    <ean_barkod>${xmlEscape(r.eanBarkod)}</ean_barkod>
    <bazna_cijena>${novac(r.baznaCijena)}</bazna_cijena>
  </roba>`).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<cjenik>
  <trgovac>
    <naziv>${xmlEscape(CONFIG.trgovac.naziv)}</naziv>
    <oib>${xmlEscape(CONFIG.trgovac.oib)}</oib>
    <adresa>${xmlEscape(CONFIG.trgovac.adresa)}</adresa>
  </trgovac>
  <objava>
    <oblik_prodajnog_objekta>${xmlEscape(CONFIG.oblikProdajnogObjekta)}</oblik_prodajnog_objekta>
    <oznaka_objekta>${xmlEscape(CONFIG.oznakaObjekta)}</oznaka_objekta>
    <broj_pohrane>${meta.brojPohrane}</broj_pohrane>
    <datum_vrijeme>${meta.iso}</datum_vrijeme>
  </objava>
${stavke}
</cjenik>
`;
}

/* ---------- imenovanje datoteka i arhiva ---------- */

const slug = (s) => s
  .normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/đ/g, 'd').replace(/Đ/g, 'D')
  .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

function vremenskaOznaka(d) {
  const p = (n) => String(n).padStart(2, '0');
  // GGGGMMDD_SSMM (cl. 6. st. 3. Pravilnika)
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}

function sljedeciBrojPohrane(putanjaStanja) {
  let stanje = { brojPohrane: 0 };
  try { stanje = JSON.parse(readFileSync(putanjaStanja, 'utf8')); } catch { /* prvi put */ }
  stanje.brojPohrane = (stanje.brojPohrane || 0) + 1;
  writeFileSync(putanjaStanja, JSON.stringify(stanje, null, 2) + '\n');
  return stanje.brojPohrane;
}

/**
 * Vrijeme objave citamo iz naziva datoteke (_YYYYMMDD-HHmm), ne iz mtime-a.
 * Na GitHub Actionsu se repozitorij svaki put iznova klonira, pa svi arhivirani
 * zapisi dobiju vrijeme checkouta - po mtime-u bi izgledali kao da su svi
 * nastali jutros, cisscenje se nikad ne bi okinulo, a popis bi pokazivao
 * pogresne datume. Naziv datoteke je jedini pouzdan izvor.
 */
// Prihvaca stari (YYYYMMDD-HHmm) i novi (GGGGMMDD_SSMM) oblik naziva.
const VREMENSKI_UZORAK = /_(\d{4})(\d{2})(\d{2})[-_](\d{2})(\d{2})\.(?:csv|xml)$/;

function brojPohraneIzNaziva(ime) {
  const m = ime.match(/_(\d+)_\d{8}[-_]\d{4}\.(?:csv|xml)$/);
  return m ? Number(m[1]) : 0;
}

function vrijemeIzNaziva(ime) {
  const m = ime.match(VREMENSKI_UZORAK);
  if (!m) return null;
  const [, g, mj, d, h, min] = m;
  return new Date(Number(g), Number(mj) - 1, Number(d), Number(h), Number(min));
}

function ocistiArhivu(dir, danaZadrzati) {
  const granica = Date.now() - danaZadrzati * 24 * 60 * 60 * 1000;
  for (const ime of readdirSync(dir)) {
    if (ime === '.gitkeep' || ime === 'stanje.json' || ime === 'index.html') continue;
    const vrijeme = vrijemeIzNaziva(ime);
    // Datoteku bez prepoznatljivog vremena radije zadrzimo nego obrisemo.
    if (vrijeme && vrijeme.getTime() < granica) unlinkSync(join(dir, ime));
  }
}

const htmlEscape = (v) => String(v ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

/**
 * GitHub Pages ne generira popis direktorija, pa bi /arhiva/ inace vracao 404.
 * Nakon svake objave prepisemo popis onoga sto je stvarno u mapi.
 */
function zapisiPopisArhive(dir) {
  const datoteke = readdirSync(dir)
    .filter((ime) => ime.endsWith('.csv') || ime.endsWith('.xml'))
    .map((ime) => ({
      ime,
      vrijeme: vrijemeIzNaziva(ime),
      brojPohrane: brojPohraneIzNaziva(ime),
      velicina: statSync(join(dir, ime)).size,
    }))
    .sort((a, b) => {
      const av = a.vrijeme ? a.vrijeme.getTime() : 0;
      const bv = b.vrijeme ? b.vrijeme.getTime() : 0;
      // Najnovije gore. Unutar iste minute presudi redni broj pohrane,
      // a tek onda naziv, da CSV i XML iste objave ostanu jedno uz drugo.
      return bv - av || b.brojPohrane - a.brojPohrane || a.ime.localeCompare(b.ime);
    });

  const stavke = datoteke.map((d) => {
    const datum = d.vrijeme
      ? d.vrijeme.toLocaleString('hr-HR', { dateStyle: 'short', timeStyle: 'short' })
      : 'nepoznato vrijeme';
    const kb = Math.max(1, Math.round(d.velicina / 1024));
    return `    <li><a href="${htmlEscape(d.ime)}">${htmlEscape(d.ime)}<span>${htmlEscape(datum)} &middot; ${kb} kB</span></a></li>`;
  }).join('\n');

  const html = `<!doctype html>
<html lang="hr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Arhiva cjenika — Green Tools TECH</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #ffffff; --fg: #1a1a1a; --muted: #5c5c5c; --line: #e2e2e2; --accent: #2f6b3a;
  }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #161817; --fg: #ececec; --muted: #a0a4a1; --line: #2e312f; --accent: #8fc79b; }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; background: var(--bg); color: var(--fg);
    font: 16px/1.6 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    padding: 48px 16px;
  }
  main { max-width: 640px; margin: 0 auto; }
  h1 { font-size: 1.5rem; margin: 0 0 4px; }
  p.lead { color: var(--muted); margin: 0 0 32px; }
  p.lead a { color: var(--accent); }
  ul { list-style: none; padding: 0; margin: 0 0 32px; border-top: 1px solid var(--line); }
  li { border-bottom: 1px solid var(--line); }
  li a { color: var(--accent); text-decoration: none; display: block; padding: 12px 0; font-weight: 600; word-break: break-all; }
  li a:hover { text-decoration: underline; }
  li a span { display: block; font-weight: 400; color: var(--muted); font-size: 0.875rem; word-break: normal; }
  footer { color: var(--muted); font-size: 0.875rem; border-top: 1px solid var(--line); padding-top: 16px; }
</style>
</head>
<body>
<main>
  <h1>Arhiva cjenika</h1>
  <p class="lead">Ranije objave, najmanje 15 dana unatrag. <a href="../">Natrag na aktualni cjenik</a></p>

  <ul>
${stavke}
  </ul>

  <footer>
    Naziv svake datoteke sadrzi OIB, prodajno mjesto, adresu i oznaku prodajnog mjesta, naznaku robe,
    broj pohrane i vrijeme objave, prema cl. 6. Pravilnika o nacinu objave cjenika proizvoda
    (NN 132/2026). Datoteke objavljene do 27. 11. 2026. imaju stariji oblik naziva (NN 101/2026).
    Prikazano vrijeme je vrijeme objave ocitano iz naziva datoteke.
  </footer>
</main>
</body>
</html>
`;
  writeFileSync(join(dir, 'index.html'), html);
  return datoteke.length;
}

/* ---------- glavni tok ---------- */

const sada = new Date();
const publicDir = join(ROOT, 'public');
const arhivaDir = join(publicDir, 'arhiva');
mkdirSync(arhivaDir, { recursive: true });

const redovi = await dohvatiProizvode();
if (redovi.length === 0) throw new Error('Shopify nije vratio nijedan aktivan proizvod - prekidam da ne objavim prazan cjenik.');
const csv = uCsv(redovi);

// Izlaz za workflow: treba li commitati i objaviti stranicu.
function javiWorkflowu(objavljeno) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `objavljeno=${objavljeno}\n`);
}

const lokalniDan = (d) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
function procitaj(putanja) {
  try { return readFileSync(putanja, 'utf8'); } catch { return ''; }
}
const zadnjaObjava = procitaj(join(publicDir, 'cjenik.xml')).match(/<datum_vrijeme>([^<]+)<\/datum_vrijeme>/)?.[1];
const objavljenoDanas = Boolean(zadnjaObjava) && lokalniDan(new Date(zadnjaObjava)) === lokalniDan(sada);
// CSV ne sadrzi vrijeme ni broj pohrane, pa je usporedba tocna.
const promijenjeno = procitaj(join(publicDir, 'cjenik.csv')) !== csv;

if (objavljenoDanas && !promijenjeno && process.env.OBAVEZNO_OBJAVI !== 'true') {
  console.log(`Bez promjena od zadnje objave (${zadnjaObjava}), ne objavljujem ponovno.`);
  javiWorkflowu(false);
  process.exit(0);
}

const brojPohrane = sljedeciBrojPohrane(join(arhivaDir, 'stanje.json'));
const osnova = [
  CONFIG.trgovac.oib,
  slug(CONFIG.oblikProdajnogObjekta),
  slug(CONFIG.trgovac.adresa),
  slug(CONFIG.oznakaObjekta),
  'roba',
  String(brojPohrane),
  vremenskaOznaka(sada),
].join('_');

const meta = { brojPohrane, iso: sada.toISOString() };
const xml = uXml(redovi, meta);

writeFileSync(join(publicDir, 'cjenik.csv'), csv);
writeFileSync(join(publicDir, 'cjenik.xml'), xml);
writeFileSync(join(arhivaDir, `${osnova}.csv`), csv);
writeFileSync(join(arhivaDir, `${osnova}.xml`), xml);

ocistiArhivu(arhivaDir, CONFIG.danaArhive);
const uArhivi = zapisiPopisArhive(arhivaDir);

const bezBazne = redovi.filter((r) => r.baznaCijena === null);
const bezSifre = redovi.filter((r) => !r.sifra);
const bezBarkoda = redovi.filter((r) => !r.barkod);

console.log(`Cjenik objavljen: ${redovi.length} stavki, broj pohrane ${brojPohrane}, datoteka ${osnova}`);
console.log(`Arhiva: ${uArhivi} datoteka.`);
if (bezBazne.length) console.warn(`UPOZORENJE: bez bazne cijene (${bezBazne.length}): ${bezBazne.map((r) => r.naziv).join(', ')}`);
if (bezSifre.length) console.warn(`UPOZORENJE: bez sifre (${bezSifre.length}): ${bezSifre.map((r) => r.naziv).join(', ')}`);
if (bezBarkoda.length) console.warn(`Napomena: bez barkoda (${bezBarkoda.length}).`);
javiWorkflowu(true);

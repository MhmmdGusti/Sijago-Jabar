#!/usr/bin/env node
/**
 * SIJAGO JABAR — Crawler berita kebakaran per Kab/Kota Jawa Barat via RSS Google News.
 *
 * Sumber : https://news.google.com/rss/search?q=kebakaran+{nama_kab_kota}+jawa+barat
 *
 * Pemakaian (dari folder proyek, butuh Node.js 18+ dan koneksi internet):
 *   node scripts/fetch_fire_news.js                       # semua 27 Kab/Kota -> src/data/berita_kebakaran_kandidat.json
 *   node scripts/fetch_fire_news.js --only="Kota Bandung,Kab. Garut"
 *   node scripts/fetch_fire_news.js --merge               # tambahkan kandidat baru ke src/data/riwayat_kebakaran_jabar.json
 *   node scripts/fetch_fire_news.js --from-file=contoh.xml --kab="Kota Bandung"   # uji offline dengan file RSS
 *
 * Opsi:
 *   --since=2025-01-01   hanya berita pada/setelah tanggal ini (default 2025-01-01)
 *   --delay=1500         jeda antar permintaan (ms) agar tidak diblokir (default 1500)
 *   --merge              gabungkan ke riwayat_kebakaran_jabar.json (lihat catatan)
 *
 * CATATAN PENTING
 *  - RSS TIDAK memuat koordinat, penyebab, maupun kerugian. Hasil crawler = KANDIDAT (terverifikasi:false).
 *    Dengan --merge, koordinat diisi PERKIRAAN pusat Kab/Kota (akurasi_koordinat = "perkiraan-kab-kota");
 *    penyebab/kerugian dibiarkan null sampai diverifikasi manual dari berita aslinya.
 *  - Tautan RSS berupa tautan pengalihan news.google.com yang akan membuka artikel penerbit di browser.
 *  - Hormati ketentuan layanan Google News; jalankan seperlunya, bukan terus-menerus.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'src', 'data');
const CANDIDATES_PATH = path.join(DATA, 'berita_kebakaran_kandidat.json');
const INCIDENTS_PATH = path.join(DATA, 'riwayat_kebakaran_jabar.json');
const GEOJSON_PATH = path.join(DATA, 'jabar_kabkota.geojson');

const KAB_KOTA = [
  'Kab. Bandung', 'Kab. Bandung Barat', 'Kab. Bekasi', 'Kab. Bogor', 'Kab. Ciamis', 'Kab. Cianjur', 'Kab. Cirebon',
  'Kab. Garut', 'Kab. Indramayu', 'Kab. Karawang', 'Kab. Kuningan', 'Kab. Majalengka', 'Kab. Pangandaran',
  'Kab. Purwakarta', 'Kab. Subang', 'Kab. Sukabumi', 'Kab. Sumedang', 'Kab. Tasikmalaya',
  'Kota Bandung', 'Kota Banjar', 'Kota Bekasi', 'Kota Bogor', 'Kota Cimahi', 'Kota Cirebon', 'Kota Depok',
  'Kota Sukabumi', 'Kota Tasikmalaya'
];

const args = process.argv.slice(2);
const flag = (n, d) => { const a = args.find(x => x.startsWith('--' + n + '=')); return a ? a.split('=').slice(1).join('=') : d; };
const has = (n) => args.includes('--' + n);

const SINCE = new Date(flag('since', '2025-01-01') + 'T00:00:00Z');
const DELAY = parseInt(flag('delay', '1500'), 10);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ── RSS ─────────────────────────────────────────────────────────
function decodeEntities(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)))
    .replace(/&amp;/g, '&');
}
const stripTags = (s) => decodeEntities(s).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

function tag(block, name) {
  const m = block.match(new RegExp('<' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + name + '>', 'i'));
  return m ? m[1] : '';
}

// Mengurai XML RSS menjadi daftar item. "Judul - Media" dipisah menjadi judul & media.
function parseRss(xml) {
  const items = [];
  const re = /<item>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = re.exec(xml))) {
    const b = m[1];
    let title = stripTags(tag(b, 'title'));
    const link = stripTags(tag(b, 'link'));
    const pub = stripTags(tag(b, 'pubDate'));
    const srcM = b.match(/<source[^>]*>([\s\S]*?)<\/source>/i);
    let media = srcM ? stripTags(srcM[1]) : '';
    if (media && title.endsWith(' - ' + media)) title = title.slice(0, -(media.length + 3)).trim();
    else if (!media) { const i = title.lastIndexOf(' - '); if (i > 0) { media = title.slice(i + 3).trim(); title = title.slice(0, i).trim(); } }
    const d = new Date(pub);
    items.push({ judul: title, url: link, sumber_media: media || null, tanggal: isNaN(d) ? null : d.toISOString().slice(0, 10), deskripsi: stripTags(tag(b, 'description')).slice(0, 300) });
  }
  return items;
}

const FIRE_WORDS = /(kebakaran|terbakar|karhutla|dilalap api|api melahap|hangus|ludes)/i;

function nameVariants(kab) {
  const base = kab.replace(/^(Kab\.|Kota)\s+/, '');
  return kab.startsWith('Kota') ? [kab, 'Kota ' + base, base] : ['Kab. ' + base, 'Kabupaten ' + base, base];
}

function relevant(item, kab) {
  if (!item.tanggal || new Date(item.tanggal + 'T00:00:00Z') < SINCE) return false;
  const text = `${item.judul} ${item.deskripsi}`;
  if (!FIRE_WORDS.test(text)) return false;
  // sebut nama wilayah (agar "Bandung" tidak tercampur "Bandung Barat" kita cukup menerima kecocokan nama dasar)
  return nameVariants(kab).some(v => new RegExp('\\b' + v.replace(/\./g, '\\.') + '\\b', 'i').test(text)) || /jawa barat|jabar/i.test(text);
}

async function fetchRss(kab) {
  const nama = kab.replace(/^(Kab\.|Kota)\s+/, (m) => (m.startsWith('Kota') ? 'kota ' : 'kabupaten '));
  const q = encodeURIComponent(`kebakaran ${nama} jawa barat`).replace(/%20/g, '+');
  const url = `https://news.google.com/rss/search?q=${q}&hl=id&gl=ID&ceid=ID:id`;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0 (SIJAGO-JABAR news crawler)' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.text();
  } finally { clearTimeout(t); }
}

// ── pusat wilayah (perkiraan) untuk --merge ─────────────────────
function loadCentroids() {
  const out = {};
  try {
    const g = JSON.parse(fs.readFileSync(GEOJSON_PATH, 'utf8'));
    g.features.forEach(f => {
      let best = null, bestArea = -1;
      const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
      polys.forEach(poly => {
        const ring = poly[0];
        let a = 0, cx = 0, cy = 0;
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const f2 = ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
          a += f2; cx += (ring[j][0] + ring[i][0]) * f2; cy += (ring[j][1] + ring[i][1]) * f2;
        }
        a /= 2;
        if (Math.abs(a) > bestArea && a !== 0) { bestArea = Math.abs(a); best = [cx / (6 * a), cy / (6 * a)]; }
      });
      if (best) out[f.properties.kab_kota] = { lng: best[0], lat: best[1] };
    });
  } catch (e) { /* tanpa GeoJSON: --merge akan dilewati untuk wilayah tanpa pusat */ }
  if (out['Kab. Ciamis'] && !out['Kab. Pangandaran']) out['Kab. Pangandaran'] = { lat: out['Kab. Ciamis'].lat - 0.25, lng: out['Kab. Ciamis'].lng + 0.1 };
  return out;
}

function readJson(p, fallback) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return fallback; } }

async function main() {
  if (typeof fetch !== 'function' && !args.some(a => a.startsWith('--from-file='))) {
    console.error('❌ Node.js 18+ dibutuhkan (fetch bawaan). Versi Anda:', process.version);
    process.exit(1);
  }
  const only = flag('only', '');
  let targets = only ? only.split(',').map(s => s.trim()).filter(Boolean) : KAB_KOTA;
  const fromFile = flag('from-file', '');

  const existing = readJson(CANDIDATES_PATH, { kandidat: [] });
  const known = new Set((existing.kandidat || []).map(x => x.url));
  const baru = [];

  if (fromFile) {
    const kab = flag('kab', 'Kota Bandung');
    const items = parseRss(fs.readFileSync(fromFile, 'utf8'));
    console.log(`📄 ${fromFile}: ${items.length} item`);
    items.filter(i => relevant(i, kab)).forEach(i => { if (!known.has(i.url)) { known.add(i.url); baru.push({ kab_kota: kab, ...i }); } });
  } else {
    for (let n = 0; n < targets.length; n++) {
      const kab = targets[n];
      try {
        const xml = await fetchRss(kab);
        const items = parseRss(xml);
        const hit = items.filter(i => relevant(i, kab));
        let added = 0;
        hit.forEach(i => { if (!known.has(i.url)) { known.add(i.url); baru.push({ kab_kota: kab, ...i }); added++; } });
        console.log(`[${n + 1}/${targets.length}] ${kab}: ${items.length} item RSS → ${hit.length} relevan, ${added} baru`);
      } catch (e) {
        console.warn(`[${n + 1}/${targets.length}] ${kab}: GAGAL (${e.message})`);
      }
      if (n < targets.length - 1) await sleep(DELAY);
    }
  }

  const now = new Date().toISOString();
  const kandidat = (existing.kandidat || []).concat(baru.map(b => ({ ...b, diambil_pada: now, terverifikasi: false })));
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(CANDIDATES_PATH, JSON.stringify({
    catatan: 'Kandidat dari RSS Google News — belum diverifikasi. Koordinat, penyebab, dan kerugian harus dilengkapi dari berita asli.',
    diperbarui: now, total: kandidat.length, kandidat
  }, null, 2), 'utf8');
  console.log(`✅ ${baru.length} kandidat baru • total ${kandidat.length} → ${path.relative(ROOT, CANDIDATES_PATH)}`);

  if (has('merge')) {
    const data = readJson(INCIDENTS_PATH, null);
    if (!data || !Array.isArray(data.incidents)) { console.error('❌ riwayat_kebakaran_jabar.json tidak ditemukan/valid; --merge dibatalkan.'); return; }
    const cent = loadCentroids();
    const urls = new Set(data.incidents.map(x => x.url_referensi));
    let nextId = data.incidents.reduce((m, x) => Math.max(m, x.id || 0), 0) + 1;
    let added = 0;
    baru.forEach(b => {
      if (urls.has(b.url)) return;
      const c = cent[b.kab_kota];
      if (!c) return;
      data.incidents.push({
        id: nextId++, judul_berita: b.judul, tanggal_kejadian: b.tanggal, kab_kota: b.kab_kota, kecamatan: null,
        lokasi_detail: 'Belum diverifikasi (lihat berita)', lat: Math.round(c.lat * 1e6) / 1e6, lng: Math.round(c.lng * 1e6) / 1e6,
        akurasi_koordinat: 'perkiraan-kab-kota', penyebab: null, kerugian_korban: null,
        sumber_media: b.sumber_media || 'Google News', url_referensi: b.url, terverifikasi: false
      });
      urls.add(b.url); added++;
    });
    data.incidents.sort((a, b) => String(b.tanggal_kejadian).localeCompare(String(a.tanggal_kejadian)));
    data.incidents.forEach((x, i) => { x.id = i + 1; });
    data.meta = { ...(data.meta || {}), total: data.incidents.length, diperbarui_crawler: now };
    fs.writeFileSync(INCIDENTS_PATH, JSON.stringify(data, null, 2), 'utf8');
    console.log(`🔀 --merge: ${added} kasus ditambahkan ke riwayat_kebakaran_jabar.json (terverifikasi:false, koordinat perkiraan).`);
  }
}

if (require.main === module) main().catch(e => { console.error('❌', e); process.exit(1); });
module.exports = { parseRss, relevant, nameVariants };

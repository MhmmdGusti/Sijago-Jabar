#!/usr/bin/env node
/**
 * SIJAGO JABAR — Konversi Shapefile batas wilayah (INA-Geoportal / BIG / GADM) -> GeoJSON kecamatan Jawa Barat.
 *
 * Pemakaian (dari folder proyek):
 *   npm install
 *   node scripts/convert_shp_to_geojson.js "C:/data/batas_kecamatan.shp"
 *   node scripts/convert_shp_to_geojson.js batas.shp src/data/jabar_kecamatan.geojson --simplify=0.0003
 *
 * Keluaran default : src/data/jabar_kecamatan.geojson   (otomatis dibaca index.html bila ada)
 *
 * Syarat file: .shp + .dbf (wajib) dan .prj (sangat disarankan) dengan nama dasar yang sama dalam satu folder.
 *
 * Opsi:
 *   --simplify=0.0003   toleransi penyederhanaan (derajat, ±33 m). 0 = tanpa penyederhanaan. Default 0.0003
 *   --province="Jawa Barat"  hanya ambil provinsi ini (default Jawa Barat); --no-filter untuk semua
 *   --encoding=utf-8    encoding .dbf (default utf-8; coba latin1 jika nama rusak)
 *
 * Atribut yang dikenali (struktur INA-Geoportal/BIG maupun GADM):
 *   Kecamatan : NAME_3 | WADMKC | KECAMATAN | NAMOBJ | NAMA_KEC | nm_kecamatan
 *   Kab/Kota  : NAME_2 | WADMKK | KABKOT | KAB_KOTA | NAMA_KAB
 *   Provinsi  : NAME_1 | WADMPR | PROVINSI
 *   Jenis     : TYPE_2 | ENGTYPE_2 | JENIS      (untuk membedakan Kota / Kabupaten)
 * Hasil: properti baku NAME_1, NAME_2, NAME_3, kab_kota ("Kab. X" / "Kota X") dan kecamatan.
 *
 * Reproyeksi: bila .prj berisi sistem koordinat terproyeksi (mis. UTM 48S) koordinat otomatis diubah ke WGS84 (lon/lat).
 */
const fs = require('fs');
const path = require('path');

let shapefile, proj4;
try { shapefile = require('shapefile'); } catch (e) { console.error('❌ Package "shapefile" belum terpasang. Jalankan: npm install'); process.exit(1); }
try { proj4 = require('proj4'); } catch (e) { proj4 = null; }

const args = process.argv.slice(2);
const flag = (name, def) => { const a = args.find(x => x.startsWith('--' + name + '=')); return a ? a.split('=').slice(1).join('=') : def; };
const positional = args.filter(x => !x.startsWith('--'));

const INPUT = positional[0];
const OUTPUT = path.resolve(positional[1] || path.join(__dirname, '..', 'src', 'data', 'jabar_kecamatan.geojson'));
const TOL = parseFloat(flag('simplify', '0.0003'));
const PROVINCE = args.includes('--no-filter') ? null : flag('province', 'Jawa Barat');
const ENCODING = flag('encoding', 'utf-8');

const KEC_KEYS = ['NAME_3', 'WADMKC', 'KECAMATAN', 'NAMOBJ', 'NAMA_KEC', 'nm_kecamatan', 'Kecamatan', 'kecamatan'];
const KAB_KEYS = ['NAME_2', 'WADMKK', 'KABKOT', 'KAB_KOTA', 'NAMA_KAB', 'kabkot', 'Kabupaten', 'KABUPATEN'];
const PROV_KEYS = ['NAME_1', 'WADMPR', 'PROVINSI', 'provinsi', 'Provinsi'];
const TYPE_KEYS = ['TYPE_2', 'ENGTYPE_2', 'JENIS', 'jenis'];

function pick(p, keys) {
  for (const k of keys) if (p && p[k] !== undefined && p[k] !== null && String(p[k]).trim() !== '') return String(p[k]).trim();
  return '';
}
function titleCase(s) { return s.toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase()); }

function canonKab(p) {
  let name = pick(p, KAB_KEYS);
  const type = pick(p, TYPE_KEYS);
  if (!name) return '';
  if (/^kab\.?\s/i.test(name)) return 'Kab. ' + titleCase(name.replace(/^kab\.?\s+/i, '').replace(/^upaten\s+/i, ''));
  if (/^kabupaten\s/i.test(name)) return 'Kab. ' + titleCase(name.replace(/^kabupaten\s+/i, ''));
  if (/^kota\s/i.test(name)) return 'Kota ' + titleCase(name.replace(/^kota\s+/i, ''));
  if (/kota|city/i.test(type)) return 'Kota ' + titleCase(name);
  return 'Kab. ' + titleCase(name);
}

// ── Douglas-Peucker ───────────────────────────────────────────
function perpDist(pt, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  if (dx === 0 && dy === 0) return Math.hypot(pt[0] - a[0], pt[1] - a[1]);
  const t = ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / (dx * dx + dy * dy);
  const tt = Math.max(0, Math.min(1, t));
  return Math.hypot(pt[0] - (a[0] + tt * dx), pt[1] - (a[1] + tt * dy));
}
function dp(points, tol) {
  if (points.length <= 2) return points;
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [s, e] = stack.pop();
    let maxD = 0, idx = -1;
    for (let i = s + 1; i < e; i++) {
      const d = perpDist(points[i], points[s], points[e]);
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > tol && idx > -1) { keep[idx] = 1; stack.push([s, idx], [idx, e]); }
  }
  return points.filter((_, i) => keep[i]);
}
function simplifyRing(ring, tol) {
  if (!(tol > 0) || ring.length < 8) return ring;
  const out = dp(ring, tol);
  return out.length >= 4 ? out : ring;
}
const r5 = (n) => Math.round(n * 1e5) / 1e5;

function mapCoords(c, fn) { return typeof c[0] === 'number' ? fn(c) : c.map(k => mapCoords(k, fn)); }

function processGeometry(g, toWGS) {
  if (!g || (g.type !== 'Polygon' && g.type !== 'MultiPolygon')) return null;
  const conv = (pt) => { const q = toWGS ? toWGS(pt) : pt; return [r5(q[0]), r5(q[1])]; };
  const rings = (poly) => poly.map(ring => simplifyRing(ring.map(conv), TOL));
  if (g.type === 'Polygon') return { type: 'Polygon', coordinates: rings(g.coordinates) };
  return { type: 'MultiPolygon', coordinates: g.coordinates.map(rings) };
}

async function main() {
  if (!INPUT) {
    console.error('Pemakaian: node scripts/convert_shp_to_geojson.js <file.shp> [output.geojson] [--simplify=0.0003] [--province="Jawa Barat"]');
    process.exit(1);
  }
  const shpPath = path.resolve(INPUT);
  if (!fs.existsSync(shpPath)) { console.error('❌ File tidak ditemukan:', shpPath); process.exit(1); }
  const base = shpPath.replace(/\.shp$/i, '');
  const dbfPath = base + '.dbf';
  const prjPath = base + '.prj';
  if (!fs.existsSync(dbfPath)) { console.error('❌ File .dbf pendamping tidak ditemukan:', dbfPath); process.exit(1); }

  // ── .prj → fungsi reproyeksi ke WGS84 ──
  let toWGS = null;
  let prjInfo = 'tidak ada .prj (dianggap WGS84 lon/lat)';
  if (fs.existsSync(prjPath)) {
    const wkt = fs.readFileSync(prjPath, 'utf8').trim();
    if (/^\s*PROJCS/i.test(wkt)) {
      if (!proj4) { console.error('❌ Shapefile terproyeksi tetapi package "proj4" belum terpasang. Jalankan: npm install'); process.exit(1); }
      try {
        const conv = proj4(wkt, 'EPSG:4326');
        toWGS = (pt) => conv.forward([pt[0], pt[1]]);
        prjInfo = 'terproyeksi (' + (wkt.match(/PROJCS\["([^"]+)"/) || [, '?'])[1] + ') → direproyeksi ke WGS84';
      } catch (e) { console.error('❌ Gagal membaca .prj:', e.message); process.exit(1); }
    } else if (/GEOGCS/i.test(wkt)) {
      prjInfo = 'geografis (' + (wkt.match(/GEOGCS\["([^"]+)"/) || [, '?'])[1] + ')';
    }
  }
  console.log(`📄 ${path.basename(shpPath)} — .prj: ${prjInfo}`);

  const source = await shapefile.open(shpPath, dbfPath, { encoding: ENCODING });
  const features = [];
  let total = 0, skippedProv = 0, skippedGeom = 0, noName = 0;
  let sampleChecked = false;

  for (;;) {
    const res = await source.read();
    if (res.done) break;
    total++;
    const f = res.value;
    const p = f.properties || {};
    const prov = pick(p, PROV_KEYS);
    if (PROVINCE && prov && prov.toLowerCase() !== PROVINCE.toLowerCase()) { skippedProv++; continue; }
    if (PROVINCE && !prov && total === 1) console.warn('⚠️  Kolom provinsi tidak ditemukan — semua fitur dianggap Jawa Barat.');

    if (!sampleChecked && f.geometry) {
      sampleChecked = true;
      const first = (function walk(c) { return typeof c[0] === 'number' ? c : walk(c[0]); })(f.geometry.coordinates);
      if (!toWGS && (Math.abs(first[0]) > 180 || Math.abs(first[1]) > 90)) {
        console.error('❌ Koordinat bukan lon/lat (nilai terlalu besar) dan tidak ada .prj terproyeksi. Sertakan file .prj atau ekspor ulang ke WGS84.');
        process.exit(1);
      }
    }

    const geom = processGeometry(f.geometry, toWGS);
    if (!geom) { skippedGeom++; continue; }

    const kec = pick(p, KEC_KEYS).replace(/^kec(amatan)?\.?\s+/i, '');   // buang awalan "Kec." agar tidak ganda di tampilan
    const kabCanon = canonKab(p);
    if (!kec && !kabCanon) noName++;
    features.push({
      type: 'Feature',
      properties: {
        NAME_1: prov || 'Jawa Barat',
        NAME_2: kabCanon.replace(/^(Kab\.|Kota)\s+/, ''),
        NAME_3: kec,
        kab_kota: kabCanon,
        kecamatan: kec
      },
      geometry: geom
    });
  }

  const out = { type: 'FeatureCollection', name: 'jabar_kecamatan', features };
  fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
  fs.writeFileSync(OUTPUT, JSON.stringify(out), 'utf8');

  const kabSet = new Set(features.map(f => f.properties.kab_kota).filter(Boolean));
  console.log('════════════════════════════════════════════════');
  console.log(`✅ ${features.length} fitur ditulis ke ${path.relative(path.join(__dirname, '..'), OUTPUT)} (${(fs.statSync(OUTPUT).size / 1e6).toFixed(2)} MB)`);
  console.log(`   Dibaca: ${total} | dilewati (provinsi lain): ${skippedProv} | dilewati (geometri bukan poligon): ${skippedGeom}`);
  console.log(`   Kab/Kota unik: ${kabSet.size} | fitur tanpa nama: ${noName} | penyederhanaan: ${TOL > 0 ? TOL + '°' : 'tidak'}`);
  if (features.length && kabSet.size < 20) console.warn('⚠️  Kab/Kota yang terbaca kurang dari 27 — periksa nama kolom atribut pada .dbf.');
  console.log('   Muat ulang index.html: zona kecamatan akan menggantikan zona kabupaten/kota (batas kab/kota tetap tebal).');
  console.log('════════════════════════════════════════════════');
}

main().catch(e => { console.error('❌', e.message); process.exit(1); });

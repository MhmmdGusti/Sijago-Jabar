#!/usr/bin/env node
/**
 * SIJAGO JABAR — Gabung & bersihkan data Pos/Mako Damkar (aturan PRIORITAS AKURASI), lalu isi ulang MySQL.
 *
 * Pemakaian (dari folder proyek, MySQL/XAMPP harus menyala):
 *   npm install
 *   node scripts/import_damkar_mysql.js --dry-run     # hanya laporan + tulis JSON, MySQL tidak disentuh
 *   node scripts/import_damkar_mysql.js               # cadangkan tabel lama -> TRUNCATE -> isi ulang
 *
 * ATURAN PENGGABUNGAN (prioritas akurasi; penggantian terbatas pada 11 kecamatan)
 *   1. File B  data_damkar_jawa_barat*.xlsx  = DATA UTAMA (koordinat & link Google Maps akurat) -> sumber_data "Terverifikasi".
 *      Seluruh 90 baris dipakai.
 *   2. Nama Kab/Kota dan Kecamatan pada kedua file dinormalkan lebih dulu ("Kabupaten Bandung" = "Kab. Bandung",
 *      "Kota Bks" = "Kota Bekasi", "West Bandung Regency" = "Kab. Bandung Barat", "Bogor Tim." = "Bogor Timur", dst.).
 *   3. Dari File A  damkar_jabar_200*.xlsx  (sumber_data "Estimasi Wilayah") dibuang HANYA titik pada 11 kecamatan
 *      yang ingin diganti data akurat (daftar KECAMATAN_DIGANTI di bawah):
 *        Kab. Bandung       : Baleendah, Cileunyi, Ciparay, Majalaya
 *        Kab. Bandung Barat : Cililin, Lembang, Padalarang
 *        Kab. Cianjur       : Cipanas
 *        Kota Bandung       : Andir, Kiaracondong, Sukajadi
 *      Seluruh titik File A lainnya (25 kecamatan lain yang juga ada di File B, kecamatan yang belum ada di File B,
 *      dan Mako tingkat Kab/Kota) DIPERTAHANKAN. Baris kosong/catatan di bawah tabel File A diabaikan.
 *      Hasil: 90 Terverifikasi + 189 Estimasi Wilayah = 279 titik.
 *      Opsi --dedupe-semua-kecamatan: buang SEMUA titik File A yang Kab/Kota + Kecamatan-nya ada di File B (254 titik).
 *
 * PEMBERSIHAN FILE B (dicatat di laporan)
 *   - longitude yang tertempel URL dipisah menjadi angka + link
 *   - teks alamat terduplikasi dirapikan; penanda "(MAKO)" menjadi tipe Mako
 *   - nama pos dibuat dari alamat (File B tidak punya kolom nama)
 *   Secara bawaan SEMUA 90 baris dipertahankan. Opsi untuk membuang:
 *     --drop-non-jabar   buang baris di luar Jawa Barat (mis. DKI Jakarta)
 *     --dedupe-b         buang titik ganda (alamat & tipe sama, jarak < 50 m)
 *
 * DATABASE
 *   Tabel lama dicadangkan dulu (pos_damkar_backup_<waktu>, salinan data), kolom yang belum ada ditambahkan
 *   (termasuk sumber_data), lalu TRUNCATE dan isi ulang. Jika pengisian gagal, data lama dipulihkan otomatis.
 *   Opsi lain:  --no-backup   --no-json
 *
 * Konfigurasi DB dari .env (DB_HOST, DB_USER, DB_PASSWORD, DB_NAME, DB_PORT) — sama seperti server.js.
 */
const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');

const ROOT = path.join(__dirname, '..');
const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const opt = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };

const DRY = has('--dry-run');
const DROP_NON_JABAR = has('--drop-non-jabar');
const DEDUPE_B = has('--dedupe-b');
const DEDUPE_SEMUA = has('--dedupe-semua-kecamatan');
const NO_BACKUP = has('--no-backup');
const NO_JSON = has('--no-json');

// 11 kecamatan File A yang diganti dengan titik akurat File B  [Kab/Kota, Kecamatan]
const KECAMATAN_DIGANTI = [
  ['Kab. Bandung', 'Baleendah'], ['Kab. Bandung', 'Cileunyi'], ['Kab. Bandung', 'Ciparay'], ['Kab. Bandung', 'Majalaya'],
  ['Kab. Bandung Barat', 'Cililin'], ['Kab. Bandung Barat', 'Lembang'], ['Kab. Bandung Barat', 'Padalarang'],
  ['Kab. Cianjur', 'Cipanas'],
  ['Kota Bandung', 'Andir'], ['Kota Bandung', 'Kiaracondong'], ['Kota Bandung', 'Sukajadi']
];

const SUMBER_B = 'Terverifikasi';
const SUMBER_A = 'Estimasi Wilayah';

// ── .env ────────────────────────────────────────────────────────
try {
  const envPath = path.join(ROOT, '.env');
  if (fs.existsSync(envPath)) {
    fs.readFileSync(envPath, 'utf8').split('\n').forEach(line => {
      const t = line.trim();
      if (!t || t.startsWith('#')) return;
      const i = t.indexOf('=');
      if (i > 0) { const v = t.slice(i + 1).trim(); if (v) process.env[t.slice(0, i).trim()] = v; }
    });
  }
} catch (e) { /* abaikan */ }

const DB = {
  host: process.env.DB_HOST || 'localhost',
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD !== undefined ? process.env.DB_PASSWORD : '',
  database: process.env.DB_NAME || 'damkar_db',
  port: process.env.DB_PORT ? parseInt(process.env.DB_PORT, 10) : 3306
};

// ── 27 Kab/Kota Jawa Barat (nama baku) ─────────────────────────
const KAB_KOTA = [
  'Kab. Bandung', 'Kab. Bandung Barat', 'Kab. Bekasi', 'Kab. Bogor', 'Kab. Ciamis', 'Kab. Cianjur', 'Kab. Cirebon',
  'Kab. Garut', 'Kab. Indramayu', 'Kab. Karawang', 'Kab. Kuningan', 'Kab. Majalengka', 'Kab. Pangandaran',
  'Kab. Purwakarta', 'Kab. Subang', 'Kab. Sukabumi', 'Kab. Sumedang', 'Kab. Tasikmalaya',
  'Kota Bandung', 'Kota Banjar', 'Kota Bekasi', 'Kota Bogor', 'Kota Cimahi', 'Kota Cirebon', 'Kota Depok',
  'Kota Sukabumi', 'Kota Tasikmalaya'
];
const KAB_LOOKUP = {};
KAB_KOTA.forEach(k => { KAB_LOOKUP[k.toLowerCase()] = k; });
const ALIAS = { 'kota bks': 'Kota Bekasi', 'bekasi': 'Kab. Bekasi', 'karawang': 'Kab. Karawang' };

// Menyamakan semua penulisan wilayah ke nama baku (dipakai pada KEDUA file)
function normalizeKabKota(raw) {
  if (!raw) return '';
  let s = String(raw).trim().replace(/\s+/g, ' ');
  const low = s.toLowerCase();
  if (ALIAS[low]) return ALIAS[low];
  let m = s.match(/^(.+?)\s+regency$/i);            // "West Bandung Regency", "Garut Regency"
  if (m) {
    const nm = m[1].replace(/^west\s+(.+)$/i, '$1 Barat').replace(/^east\s+(.+)$/i, '$1 Timur');
    const cand = 'Kab. ' + nm.replace(/\b\w/g, c => c.toUpperCase());
    return KAB_LOOKUP[cand.toLowerCase()] || cand;
  }
  m = s.match(/^(.+?)\s+city$/i);
  if (m) { const cand = 'Kota ' + m[1]; return KAB_LOOKUP[cand.toLowerCase()] || cand; }
  s = s.replace(/^kabupaten\s+/i, 'Kab. ').replace(/^kab\.?\s+/i, 'Kab. ').replace(/^kota\s+/i, 'Kota ');
  const key = s.toLowerCase();
  if (ALIAS[key]) return ALIAS[key];
  return KAB_LOOKUP[key] || s;
}

// ── util angka & teks ───────────────────────────────────────────
function parseCoord(v) {
  if (typeof v === 'number') return { value: v, link: null };
  if (v === undefined || v === null) return { value: NaN, link: null };
  const s = String(v).trim().replace(',', '.');
  const m = s.match(/^(-?\d+(?:\.\d+)?)(.*)$/);
  if (!m) return { value: NaN, link: null };
  const rest = m[2].trim();
  const link = /^https?:\/\//i.test(rest) ? rest : null;   // link tertempel di sel koordinat
  return { value: parseFloat(m[1]), link, glued: rest.length > 0 };
}

function hav(lat1, lon1, lat2, lon2) {
  const t = (x) => x * Math.PI / 180;
  const q = Math.sin(t(lat2 - lat1) / 2) ** 2 + Math.cos(t(lat1)) * Math.cos(t(lat2)) * Math.sin(t(lon2 - lon1) / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(q)); // meter
}

const SINGKATAN = { 'tim.': 'Timur', 'bar.': 'Barat', 'sel.': 'Selatan', 'ut.': 'Utara', 'teng.': 'Tengah' };
function expandAbbr(s) {
  return String(s || '').split(' ').map(w => SINGKATAN[w.toLowerCase()] || w).join(' ');
}

function cleanAlamat(raw) {
  let s = String(raw || '').replace(/\s+/g, ' ').trim();
  s = s.replace(/^\(\s*mako\s*\)\s*/i, '');
  // seluruh alamat tertulis 2x berurutan
  for (let i = 12; i <= Math.floor(s.length / 2); i++) {
    const head = s.slice(0, i);
    const idx = s.indexOf(head, i);
    if (idx === i && s.slice(i) === head) { s = head; break; }
  }
  const half = Math.floor(s.length / 2);
  for (let cut = Math.max(12, half - 8); cut <= half + 8 && cut < s.length; cut++) {
    if (s.slice(0, cut).trim() === s.slice(cut).trim()) { s = s.slice(0, cut).trim(); break; }
  }
  // token koma berulang & token sampah ("No" tunggal)
  const seen = new Set();
  const parts = s.split(',').map(p => p.trim()).filter(Boolean).filter(p => {
    if (/^no\.?$/i.test(p)) return false;
    const key = p.toLowerCase().replace(/^(kec\.?|kel\.?|kelurahan|kecamatan)\s+/, '');
    if (key.length > 3 && seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return parts.join(', ');
}

function extractKabKotaFromAlamat(alamat) {
  // segmen tepat sebelum ", Jawa Barat" / ", West Java" / ", Daerah Khusus ..."
  const m = alamat.match(/,\s*([^,]+?)\s*,\s*(Jawa Barat|West Java|Daerah Khusus[^,]*|Banten)\b/i);
  if (!m) return { kab: '', provinsi: '' };
  const prov = /jawa barat|west java/i.test(m[2]) ? 'Jawa Barat' : m[2];
  return { kab: normalizeKabKota(m[1]), provinsi: prov, rawKab: m[1] };
}

function extractKel(alamat) {
  // kelurahan = segmen tepat sebelum "Kec. X"
  const parts = alamat.split(',').map(p => p.trim());
  const idx = parts.findIndex(p => /^kec(amatan)?\.?\s/i.test(p));
  if (idx > 0) {
    const cand = parts[idx - 1];
    if (cand && !/^[A-Z0-9]{4}\+[A-Z0-9]{2,3}$/i.test(cand) && !/^(jl|jalan|rt)/i.test(cand)) return cand;
  }
  return '';
}

function extractKec(alamat) {
  const m = alamat.match(/\bKec(?:amatan)?\.?\s+([^,]+)/i);
  if (m) return expandAbbr(m[1].trim());
  // Tanpa "Kec.": pakai segmen tepat sebelum Kabupaten/Kota/Regency
  const parts = alamat.split(',').map(p => p.trim());
  const idx = parts.findIndex(p => /^(kabupaten|kota)\s|regency$|^karawang$/i.test(p));
  const cand = idx > 0 ? parts[idx - 1] : '';
  if (cand && !/^[A-Z0-9]{4}\+[A-Z0-9]{2,3}$/i.test(cand) && !/^(jl|jalan|rt|no)\b/i.test(cand)) return expandAbbr(cand);
  return '';
}

// ── baca Excel ──────────────────────────────────────────────────
function findFile(explicit, needle) {
  if (explicit) return path.resolve(explicit);
  const f = fs.readdirSync(ROOT).find(n => /\.xlsx$/i.test(n) && n.toLowerCase().includes(needle));
  return f ? path.join(ROOT, f) : null;
}
function readRows(file) {
  const wb = XLSX.readFile(file);
  return XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: undefined, raw: true });
}
const pick = (row, names) => {
  const k = Object.keys(row).find(x => names.includes(String(x).trim().toLowerCase()));
  return k === undefined ? undefined : row[k];
};

const report = { A: {}, B: {}, merge: {}, final: {}, notes: [] };

// File A — pelengkap (estimasi wilayah)
function processA(file) {
  const rows = readRows(file);
  report.A.total_baris_excel = rows.length;
  const out = [];
  rows.forEach(r => {
    const nama = String(pick(r, ['nama pos/mako', 'nama']) || '').trim();
    const lat = parseCoord(pick(r, ['latitude'])).value;
    const lng = parseCoord(pick(r, ['longitude'])).value;
    if (!nama || isNaN(lat) || isNaN(lng)) return;          // baris kosong / catatan
    out.push({
      sumber: 'A', sumber_data: SUMBER_A, nama_pos: nama,
      tipe: /^mako\b/i.test(nama) ? 'Mako' : 'Pos',
      kab_kota: normalizeKabKota(pick(r, ['kabupaten/kota'])),
      kecamatan: (nama.match(/^(?:Pos|Mako) Damkar Kec\.\s+(.+?)\s*\(/i) || [, ''])[1].trim(),   // Mako tingkat Kab/Kota: kosong
      alamat: String(pick(r, ['alamat lengkap']) || '').trim(),
      latitude: lat, longitude: lng,
      link_google_maps: String(pick(r, ['link google maps']) || '').trim() || null,
      koordinat_estimasi: true
    });
  });
  report.A.baris_valid = out.length;
  report.A.baris_dibuang = rows.length - out.length;
  return out;
}

// File B — data utama (terverifikasi)
function processB(file) {
  const rows = readRows(file);
  report.B.total_baris_excel = rows.length;
  const out = [];
  report.B.koordinat_diperbaiki = [];
  report.B.alamat_dirapikan = 0;
  report.B.dibuang_non_jabar = [];
  report.B.dibuang_tanpa_koordinat = [];
  report.B.di_luar_jabar_dipertahankan = [];

  rows.forEach((r, i) => {
    const no = pick(r, ['no']) !== undefined ? pick(r, ['no']) : i + 1;
    const rawAlamat = String(pick(r, ['alamat / keterangan', 'alamat']) || '').trim();
    const la = parseCoord(pick(r, ['latitude']));
    const lo = parseCoord(pick(r, ['longitude']));
    if (isNaN(la.value) || isNaN(lo.value)) { report.B.dibuang_tanpa_koordinat.push(no); return; }

    let link = String(pick(r, ['link google maps']) || '').trim() || null;
    if (lo.glued || la.glued) {
      report.B.koordinat_diperbaiki.push(`No ${no}: koordinat bercampur teks/link dipisah`);
      if (!link) link = lo.link || la.link || null;
    }

    const isMako = /^\(\s*mako\s*\)/i.test(rawAlamat);
    const alamat = cleanAlamat(rawAlamat);
    if (alamat !== rawAlamat.replace(/^\(\s*mako\s*\)\s*/i, '').replace(/\s+/g, ' ').trim()) report.B.alamat_dirapikan++;

    const { kab, provinsi } = extractKabKotaFromAlamat(alamat);
    let kabFinal = kab;
    if (!kabFinal) {
      const m = alamat.match(/,\s*(Karawang)\b/i);
      kabFinal = m ? 'Kab. Karawang' : '';
    }
    if (provinsi && provinsi !== 'Jawa Barat') {
      if (DROP_NON_JABAR) { report.B.dibuang_non_jabar.push(`No ${no}: ${provinsi}`); return; }
      report.B.di_luar_jabar_dipertahankan.push(`No ${no}: ${kabFinal || provinsi}`);
    }
    if (!kabFinal) report.notes.push(`File B No ${no}: Kab/Kota tidak terbaca dari alamat`);

    const kec = extractKec(alamat);
    const kel = extractKel(alamat);
    const prefix = isMako ? 'Mako Damkar' : 'Pos Damkar';
    const lokasi = [kel && kel.toLowerCase() !== kec.toLowerCase() ? kel : '', kec ? 'Kec. ' + kec : ''].filter(Boolean).join(', ');
    const nama = `${prefix} ${lokasi || (kabFinal || 'Jawa Barat')}${kabFinal && lokasi ? ' (' + kabFinal + ')' : ''}`.trim();

    out.push({
      sumber: 'B', sumber_data: SUMBER_B, no, nama_pos: nama, tipe: isMako ? 'Mako' : 'Pos', kab_kota: kabFinal, kecamatan: kec,
      alamat, latitude: la.value, longitude: lo.value, link_google_maps: link,
      koordinat_estimasi: false
    });
  });
  report.B.baris_masuk_proses = out.length;
  return out;
}

function dedupe(list) {
  const kept = [];
  const dropped = [];
  list.forEach(r => {
    const dup = kept.find(k =>
      k.alamat.toLowerCase() === r.alamat.toLowerCase() && k.tipe === r.tipe && hav(k.latitude, k.longitude, r.latitude, r.longitude) < 50);
    if (dup) dropped.push(`No ${r.no} duplikat dari No ${dup.no}`);
    else kept.push(r);
  });
  return { kept, dropped };
}

// Kunci kecamatan: huruf kecil, tanpa awalan "Kec./Kecamatan", singkatan diperluas, tanda baca dibuang
function normKec(s) {
  return expandAbbr(String(s || '').replace(/^\s*kec(amatan)?\.?\s+/i, '').trim())
    .toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
}
const kecKey = (r) => (r.kab_kota && r.kecamatan) ? `${r.kab_kota}|${normKec(r.kecamatan)}` : '';

function lev(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n; if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}

function uniqueNames(rows) {
  const count = {};
  rows.forEach(r => { count[r.nama_pos] = (count[r.nama_pos] || 0) + 1; });
  const seen = {};
  rows.forEach(r => {
    if (count[r.nama_pos] > 1) {
      seen[r.nama_pos] = (seen[r.nama_pos] || 0) + 1;
      if (seen[r.nama_pos] > 1) r.nama_pos = `${r.nama_pos} #${seen[r.nama_pos]}`;
    }
  });
}

// ── MySQL ───────────────────────────────────────────────────────
const COLUMNS = {
  nama_pos: 'VARCHAR(255) NOT NULL',
  tipe: "ENUM('Mako','Pos') NOT NULL",
  kab_kota: 'VARCHAR(100) NOT NULL',
  alamat: 'TEXT NULL',
  latitude: 'DECIMAL(10,7) NOT NULL',
  longitude: 'DECIMAL(10,7) NOT NULL',
  link_google_maps: 'TEXT NULL',
  sumber_data: "VARCHAR(30) NOT NULL DEFAULT 'Estimasi Wilayah'"
};
const SCHEMA = `CREATE TABLE IF NOT EXISTS pos_damkar (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  nama_pos VARCHAR(255) NOT NULL,
  tipe ENUM('Mako','Pos') NOT NULL,
  kab_kota VARCHAR(100) NOT NULL,
  alamat TEXT NULL,
  latitude DECIMAL(10,7) NOT NULL,
  longitude DECIMAL(10,7) NOT NULL,
  link_google_maps TEXT NULL,
  sumber_data VARCHAR(30) NOT NULL DEFAULT 'Estimasi Wilayah',
  PRIMARY KEY (id),
  KEY idx_kab_kota (kab_kota),
  KEY idx_tipe (tipe),
  KEY idx_sumber (sumber_data)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;

async function writeMySQL(rows) {
  const mysql = require('mysql2/promise');
  const conn = await mysql.createConnection({ ...DB, multipleStatements: false });
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const backup = `pos_damkar_backup_${stamp}`;
  let backedUp = false;
  let truncated = false;
  try {
    await conn.query(SCHEMA);                                       // buat bila belum ada
    const [cols] = await conn.query('SHOW COLUMNS FROM pos_damkar');
    const names = cols.map(c => c.Field);

    // kolom lain yang wajib diisi tetapi tidak dikenal skrip akan membuat INSERT gagal -> hentikan sebelum mengubah apa pun
    const known = new Set(['id', ...Object.keys(COLUMNS)]);
    const extra = cols.filter(c => !known.has(c.Field) && c.Null === 'NO' && (c.Default === null || c.Default === undefined) && !/auto_increment/i.test(c.Extra || ''));
    if (extra.length) throw new Error(`Tabel pos_damkar punya kolom wajib yang tidak dikenal: ${extra.map(c => c.Field).join(', ')}. Ganti nama tabel lama dulu (RENAME TABLE pos_damkar TO pos_damkar_lama) lalu jalankan ulang.`);

    const [cnt0] = await conn.query('SELECT COUNT(*) AS total FROM pos_damkar');
    if (cnt0[0].total > 0 && !NO_BACKUP) {
      await conn.query(`CREATE TABLE ${backup} AS SELECT * FROM pos_damkar`);   // salinan data lama
      backedUp = true;
      console.log(`💾 ${cnt0[0].total} baris lama dicadangkan ke tabel ${backup}`);
    }

    for (const [col, ddl] of Object.entries(COLUMNS)) {
      if (!names.includes(col)) { await conn.query(`ALTER TABLE pos_damkar ADD COLUMN ${col} ${ddl}`); console.log(`➕ Kolom ditambahkan: ${col}`); }
    }

    await conn.query('TRUNCATE TABLE pos_damkar');
    truncated = true;
    console.log('🧹 TRUNCATE pos_damkar selesai');

    const values = rows.map(r => [r.id, r.nama_pos, r.tipe, r.kab_kota, r.alamat || null, r.latitude, r.longitude, r.link_google_maps || null, r.sumber_data]);
    const BATCH = 100;
    for (let i = 0; i < values.length; i += BATCH) {
      await conn.query('INSERT INTO pos_damkar (id, nama_pos, tipe, kab_kota, alamat, latitude, longitude, link_google_maps, sumber_data) VALUES ?', [values.slice(i, i + BATCH)]);
    }
    const [cnt] = await conn.query('SELECT COUNT(*) AS total FROM pos_damkar');
    if (cnt[0].total !== rows.length) throw new Error(`Jumlah baris di MySQL (${cnt[0].total}) tidak sama dengan data bersih (${rows.length})`);
    console.log(`✅ MySQL: ${cnt[0].total} baris tersimpan di ${DB.database}.pos_damkar`);
  } catch (err) {
    console.error('❌ Import gagal:', err.message);
    try {
      if (truncated && backedUp) {
        const [bc] = await conn.query(`SHOW COLUMNS FROM ${backup}`);
        const [pc] = await conn.query('SHOW COLUMNS FROM pos_damkar');
        const pset = new Set(pc.map(c => c.Field));
        const shared = bc.map(c => c.Field).filter(f => pset.has(f)).join(', ');
        await conn.query('TRUNCATE TABLE pos_damkar');
        await conn.query(`INSERT INTO pos_damkar (${shared}) SELECT ${shared} FROM ${backup}`);
        console.error('↩️  Data lama dipulihkan dari ' + backup);
      } else if (truncated) {
        console.error('⚠️  Tabel sudah dikosongkan dan tidak ada cadangan (--no-backup). Jalankan ulang skrip ini.');
      }
    } catch (e2) { console.error('⚠️  Gagal memulihkan data lama:', e2.message, `(data lama masih ada di tabel ${backup})`); }
    process.exitCode = 1;
  } finally {
    await conn.end();
  }
}

// ── main ────────────────────────────────────────────────────────
async function main() {
  const fileA = findFile(opt('--a'), 'damkar_jabar_200');
  const fileB = findFile(opt('--b'), 'data_damkar_jawa_barat');
  if (!fileA || !fileB) {
    console.error('❌ File Excel tidak ditemukan. Letakkan keduanya di folder proyek atau pakai --a dan --b.');
    process.exit(1);
  }
  console.log(`📄 File A (estimasi) : ${path.basename(fileA)}\n📄 File B (akurat)   : ${path.basename(fileB)}`);

  const Aall = processA(fileA);
  let B = processB(fileB);
  if (DEDUPE_B) {
    const { kept, dropped } = dedupe(B);
    report.B.dibuang_duplikat = dropped;
    B = kept;
  } else report.B.dibuang_duplikat = [];

  // ── PRIORITAS: titik File A dibuang HANYA bila Kab/Kota + Kecamatan-nya sama dengan titik File B ──
  const bByKey = new Map();
  B.forEach(r => { const k = kecKey(r); if (k) { if (!bByKey.has(k)) bByKey.set(k, []); bByKey.get(k).push(r); } });

  const targetKeys = new Set(KECAMATAN_DIGANTI.map(([kab, kec]) => `${kab}|${normKec(kec)}`));
  const Abuang = [], Apakai = [];
  const abuangInfo = [];
  const dipertahankanMeski = [];      // kecamatan yang juga ada di File B tetapi titik File A-nya dipertahankan
  Aall.forEach(r => {
    const k = kecKey(r);
    const adaDiB = !!(k && bByKey.has(k));
    const dibuang = DEDUPE_SEMUA ? adaDiB : (k && targetKeys.has(k));
    if (dibuang) { Abuang.push(r); abuangInfo.push(`${r.nama_pos}  ←  diganti titik File B: ${(bByKey.get(k) || []).map(x => x.nama_pos).join(' | ') || '(tidak ada di File B!)'}`); }
    else { Apakai.push(r); if (adaDiB) dipertahankanMeski.push(`${r.kab_kota} — Kec. ${r.kecamatan}`); }
  });
  // daftar 11 kecamatan harus ketemu di File A dan File B; beri peringatan jika tidak
  if (!DEDUPE_SEMUA) {
    KECAMATAN_DIGANTI.forEach(([kab, kec]) => {
      const key = `${kab}|${normKec(kec)}`;
      if (!Aall.some(r => kecKey(r) === key)) report.notes.push(`Kecamatan ${kec} (${kab}) tidak ditemukan di File A`);
      if (!bByKey.has(key)) report.notes.push(`Kecamatan ${kec} (${kab}) tidak ada di File B — titik File A dibuang tanpa pengganti`);
    });
  }

  // Peringatan: kecamatan yang mungkin sama tetapi ejaannya sedikit berbeda (TIDAK dibuang otomatis)
  const mirip = [];
  Apakai.forEach(r => {
    if (!r.kecamatan) return;
    const nk = normKec(r.kecamatan);
    for (const [key, list] of bByKey) {
      const [kab, bk] = key.split('|');
      if (kab !== r.kab_kota) continue;
      const d = lev(nk, bk);
      if (d > 0 && d <= 2 && Math.min(nk.length, bk.length) >= 5) mirip.push(`${r.nama_pos} ≈ "${list[0].kecamatan}" (File B) — ejaan berbeda ${d} huruf`);
    }
  });

  const perWilayah = {};
  KAB_KOTA.forEach(k => { perWilayah[k] = { A: 0, B: 0, dibuang: 0 }; });
  Aall.forEach(r => { (perWilayah[r.kab_kota] = perWilayah[r.kab_kota] || { A: 0, B: 0, dibuang: 0 }).A++; });
  Abuang.forEach(r => { perWilayah[r.kab_kota].dibuang++; });
  B.forEach(r => { if (r.kab_kota) (perWilayah[r.kab_kota] = perWilayah[r.kab_kota] || { A: 0, B: 0, dibuang: 0 }).B++; });
  report.merge = { A_dipakai: Apakai.length, A_dibuang: Abuang.length, perWilayah };
  const tanpaData = KAB_KOTA.filter(k => !perWilayah[k].A && !perWilayah[k].B);
  if (tanpaData.length) report.notes.push('Kab/Kota tanpa data sama sekali: ' + tanpaData.join(', '));

  // Urutan: data utama (B) dulu, lalu pelengkap (A)
  const all = B.concat(Apakai);
  uniqueNames(all);
  all.forEach((r, i) => { r.id = i + 1; });

  // Link Google Maps cadangan bila kosong
  all.forEach(r => {
    if (!r.link_google_maps) r.link_google_maps = `https://www.google.com/maps/search/?api=1&query=${r.latitude},${r.longitude}`;
  });

  report.final = {
    total: all.length,
    terverifikasi: all.filter(r => r.sumber_data === SUMBER_B).length,
    estimasi: all.filter(r => r.sumber_data === SUMBER_A).length,
    mako: all.filter(r => r.tipe === 'Mako').length,
    pos: all.filter(r => r.tipe === 'Pos').length,
    kab_kota_unik: new Set(all.map(r => r.kab_kota)).size
  };

  console.log('\n════════════════ LAPORAN PENGGABUNGAN ════════════════');
  console.log(`File A : ${report.A.total_baris_excel} baris di Excel → ${report.A.baris_valid} valid (${report.A.baris_dibuang} baris kosong/catatan diabaikan)`);
  console.log(`File B : ${report.B.total_baris_excel} baris → ${B.length} dipakai (data utama, "${SUMBER_B}")`);
  report.B.koordinat_diperbaiki.forEach(x => console.log('   ✔ diperbaiki  ', x));
  console.log(`   ✔ alamat dirapikan: ${report.B.alamat_dirapikan} baris`);
  report.B.di_luar_jabar_dipertahankan.forEach(x => console.log('   ℹ di luar Jawa Barat, dipertahankan:', x));
  report.B.dibuang_non_jabar.forEach(x => console.log('   ✖ dibuang (luar Jabar):', x));
  report.B.dibuang_tanpa_koordinat.forEach(x => console.log('   ✖ dibuang (tanpa koordinat) No', x));
  report.B.dibuang_duplikat.forEach(x => console.log('   ✖ dibuang (duplikat):', x));
  console.log('-----------------------------------------------------');
  console.log(`File A : ${Aall.length} titik → ${Apakai.length} dipertahankan ("${SUMBER_A}"), ${Abuang.length} dibuang (${DEDUPE_SEMUA ? 'semua kecamatan yang ada di File B' : 'hanya 11 kecamatan yang diganti data akurat'}):`);
  abuangInfo.forEach(x => console.log('   ✖', x));
  if (dipertahankanMeski.length) console.log(`   ℹ ${dipertahankanMeski.length} kecamatan juga ada di File B tetapi titik File A-nya DIPERTAHANKAN: ${dipertahankanMeski.join('; ')}`);
  mirip.forEach(x => console.log('   ⚠ kemungkinan sama (tidak dibuang):', x));
  console.log('Per wilayah  (A=estimasi, B=akurat, A dibuang → total):');
  Object.entries(perWilayah).filter(([, v]) => v.A || v.B).sort((a, b) => a[0].localeCompare(b[0])).forEach(([k, v]) => {
    console.log(`   ${k.padEnd(22)} A ${String(v.A).padStart(2)} (−${v.dibuang}) | B ${String(v.B).padStart(2)} → ${v.A - v.dibuang + v.B}`);
  });
  report.notes.forEach(x => console.log('   ! ', x));
  console.log('-----------------------------------------------------');
  console.log(`HASIL  : ${report.final.total} Pos/Mako  (${report.final.terverifikasi} Terverifikasi + ${report.final.estimasi} Estimasi Wilayah; Mako ${report.final.mako}, Pos ${report.final.pos}; ${report.final.kab_kota_unik} Kab/Kota)`);
  console.log('═════════════════════════════════════════════════════\n');

  const records = all.map(r => ({
    id: r.id, nama_pos: r.nama_pos, tipe: r.tipe, kab_kota: r.kab_kota, alamat: r.alamat,
    latitude: r.latitude, longitude: r.longitude, link_google_maps: r.link_google_maps,
    sumber_data: r.sumber_data, koordinat_estimasi: r.koordinat_estimasi
  }));   // (kecamatan hanya dipakai untuk deduplikasi, tidak disimpan)

  fs.mkdirSync(path.join(ROOT, 'src', 'data'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'src', 'data', 'damkar_bersih.json'), JSON.stringify(records, null, 2), 'utf8');
  console.log('📝 src/data/damkar_bersih.json ditulis');

  if (!NO_JSON) {
    // damkar_jabar.json dipakai /api/damkar-json (fallback saat MySQL mati). Format lama dipertahankan + kolom baru.
    const legacy = records.map(r => ({ ...r, name: r.nama_pos, city: r.kab_kota, address: r.alamat, gmaps: r.link_google_maps }));
    fs.writeFileSync(path.join(ROOT, 'damkar_jabar.json'), JSON.stringify(legacy, null, 2), 'utf8');
    console.log('📝 damkar_jabar.json (fallback) diperbarui');
  }

  if (DRY) { console.log('ℹ️  --dry-run: MySQL tidak disentuh.'); return; }
  await writeMySQL(records);
}

main().catch(e => { console.error('❌', e); process.exit(1); });

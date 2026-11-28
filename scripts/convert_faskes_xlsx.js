#!/usr/bin/env node
/**
 * SIJAGO JABAR — Konversi Data_Fasilitas_Kesehatan_Jawa_Barat.xlsx -> src/data/faskes_jabar.json
 *
 * Pemakaian (dari folder proyek):
 *   npm install
 *   npm run convert-faskes
 *   npm run convert-faskes -- path/ke/file.xlsx path/ke/output.json     (opsional)
 *
 * Kolom Excel yang dikenali (nama kolom tidak peka huruf besar/kecil):
 *   No | Alamat | Latitude | Longitude | Link Google Maps | Jenis Fasilitas
 *   (opsional jika suatu hari ditambahkan: Nama, Telepon, Kab/Kota)
 *
 * Catatan data:
 *  - File Excel saat ini TIDAK memiliki kolom nama, telepon, dan kab/kota. Karena itu:
 *      * kab_kota & kecamatan diturunkan dari kolom Alamat,
 *      * nama dibuat dari kategori + jalan/kecamatan (nama_dari_alamat = true),
 *      * telepon = null.
 *  - Nama asli bisa diisi tanpa mengubah Excel lewat src/data/faskes_nama_override.json
 *    (format: {"<No>": "RSUD Contoh"}), lalu jalankan ulang skrip ini.
 */
const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');

const ROOT = path.join(__dirname, '..');
const INPUT = path.resolve(process.argv[2] || path.join(ROOT, 'Data_Fasilitas_Kesehatan_Jawa_Barat.xlsx'));
const OUTPUT = path.resolve(process.argv[3] || path.join(ROOT, 'src', 'data', 'faskes_jabar.json'));
const OVERRIDE = path.join(ROOT, 'src', 'data', 'faskes_nama_override.json');

// Batas kasar Jawa Barat (dipakai untuk memperbaiki tanda latitude & membuang titik di luar provinsi)
const LAT_MIN = -8.0, LAT_MAX = -5.5, LON_MIN = 106.0, LON_MAX = 109.0;

const warnings = [];
const warn = (msg) => { warnings.push(msg); console.warn('⚠️  ' + msg); };

function pick(row, names) {
  const keys = Object.keys(row);
  for (const n of names) {
    const k = keys.find(x => String(x).trim().toLowerCase() === n);
    if (k !== undefined && row[k] !== undefined && row[k] !== null && String(row[k]).trim() !== '') return row[k];
  }
  return undefined;
}

function toNumber(v) {
  if (typeof v === 'number') return v;
  if (v === undefined || v === null) return NaN;
  return parseFloat(String(v).replace(/\s+/g, '').replace(',', '.'));
}

function normalizeKategori(v) {
  const s = String(v || '').toLowerCase();
  if (s.includes('puskesmas')) return 'Puskesmas';
  if (s.includes('klinik') || s.includes('clinic')) return 'Klinik';
  if (s.includes('sakit') || s.includes('hospital') || /\brs[a-z]*\b/.test(s)) return 'Rumah Sakit';
  return null;
}

function cleanAlamat(a) {
  return String(a || '')
    .replace(/\s*,\s*-\s*$/, '')        // sisa ", -" di akhir alamat
    .replace(/\s+,/g, ',')              // "Citeureup , Kec" -> "Citeureup, Kec"
    .replace(/\bKec\s*\.\s*/g, 'Kec. ') // "Kec . X" -> "Kec. X"
    .replace(/\s{2,}/g, ' ')
    .replace(/,\s*,/g, ',')
    .trim();
}

const KAB_ALIAS = {
  'kota bks': 'Kota Bekasi',
  'bekasi': 'Kabupaten Bekasi',
  'karawang': 'Kabupaten Karawang'
};

function titleCase(s) {
  return s.toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase());
}

function extractKabKota(alamat) {
  const m = alamat.match(/,\s*([^,]+?)\s*,\s*(?:Jawa Barat|West Java)\b/i);
  let seg = m ? m[1].trim() : '';
  if (!seg) {
    const m2 = alamat.match(/\b((?:Kabupaten|Kota)\s+[A-Za-z]+(?:\s+Barat|\s+Timur|\s+Utara|\s+Selatan)?)\b/);
    seg = m2 ? m2[1] : '';
  }
  if (!seg) return '';
  const low = seg.toLowerCase();
  if (KAB_ALIAS[low]) return KAB_ALIAS[low];
  if (/\bregency$/i.test(seg)) return 'Kabupaten ' + titleCase(seg.replace(/\s*regency$/i, ''));
  if (/\bcity$/i.test(seg)) return 'Kota ' + titleCase(seg.replace(/\s*city$/i, ''));
  if (/^kab\.?\s/i.test(seg)) return 'Kabupaten ' + seg.replace(/^kab\.?\s+/i, '');
  if (/^(kabupaten|kota)\s/i.test(seg)) return seg.replace(/^kabupaten/i, 'Kabupaten').replace(/^kota/i, 'Kota');
  return seg;
}

function extractKecamatan(alamat) {
  const m = alamat.match(/\bKec\.\s*([^,]+)/i);
  return m ? m[1].trim() : '';
}

function isUsableStreet(s) {
  if (!s) return false;
  if (/^[A-Z0-9]{4}\+[A-Z0-9]{2,3}$/i.test(s)) return false; // Plus Code
  if (/^unnamed road/i.test(s)) return false;
  if (/^RT\.?\s*\d+/i.test(s)) return false;
  return true;
}

// Nama asli hanya bisa diambil jika alamat diawali nama fasilitas, mis. "Puskesmas Jomin, Jl. ..."
function nameFromAddress(alamat) {
  const first = alamat.split(',')[0].trim();
  if (/^(Puskesmas|RSUD|RSIA|RSU|RS|Rumah Sakit|Klinik)\b/i.test(first) && first.split(/\s+/).length >= 2) return first;
  return null;
}

function buildGeneratedName(kategori, alamat, kec) {
  const parts = alamat.split(',').map(x => x.trim()).filter(Boolean);
  const street = parts.find(isUsableStreet);
  const looksLikeStreet = street && /^(jl|jalan|raya|gg|gang|kp|kampung|komp|perum)/i.test(street);
  if (looksLikeStreet) return `${kategori} · ${street}`;
  if (kec) return `${kategori} · Kec. ${kec}`;
  return street ? `${kategori} · ${street}` : kategori;
}

function main() {
  if (!fs.existsSync(INPUT)) {
    console.error(`❌ File Excel tidak ditemukan: ${INPUT}`);
    console.error('   Letakkan Data_Fasilitas_Kesehatan_Jawa_Barat.xlsx di folder proyek atau beri path sebagai argumen.');
    process.exit(1);
  }

  const wb = XLSX.readFile(INPUT);
  const sheet = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(sheet, { defval: undefined, raw: true });
  console.log(`📄 ${path.basename(INPUT)} — sheet "${wb.SheetNames[0]}": ${rows.length} baris`);

  let override = {};
  if (fs.existsSync(OVERRIDE)) {
    try { override = JSON.parse(fs.readFileSync(OVERRIDE, 'utf8')); console.log(`✏️  Override nama dimuat: ${Object.keys(override).length} entri`); }
    catch (e) { warn('faskes_nama_override.json tidak valid: ' + e.message); }
  }

  // Nama dari CSV isian manual: data/nama_faskes_isi_manual.csv (kolom "no" dan "nama_benar"; baris kosong diabaikan)
  const csvPath = path.join(ROOT, 'data', 'nama_faskes_isi_manual.csv');
  if (fs.existsSync(csvPath)) {
    const parse = (text) => {
      text = text.replace(/^\uFEFF/, '');
      const rows = []; let row = [], cur = '', q = false;
      for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (q) { if (c === '"' && text[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; }
        else if (c === '"') q = true;
        else if (c === ',') { row.push(cur); cur = ''; }
        else if (c === '\n') { row.push(cur.replace(/\r$/, '')); rows.push(row); row = []; cur = ''; }
        else cur += c;
      }
      if (cur !== '' || row.length) { row.push(cur.replace(/\r$/, '')); rows.push(row); }
      return rows.filter(r => r.some(x => x.trim() !== ''));
    };
    const rows = parse(fs.readFileSync(csvPath, 'utf8'));
    const head = rows.shift().map(h => h.trim().toLowerCase());
    const iNo = head.indexOf('no'), iNama = head.indexOf('nama_benar');
    let n = 0;
    if (iNo >= 0 && iNama >= 0) {
      rows.forEach(r => { const nm = (r[iNama] || '').trim(); const no = (r[iNo] || '').trim(); if (nm && no) { override[no] = nm; n++; } });
      console.log(`✏️  Nama dari CSV dimuat: ${n} entri (${path.relative(ROOT, csvPath)})`);
    }
  }

  const usedNames = new Map();
  const out = [];
  const seenId = new Set();
  let fixedSign = 0, skipped = 0;

  rows.forEach((row, i) => {
    const no = pick(row, ['no', 'id']);
    const id = no !== undefined && !isNaN(parseInt(no, 10)) ? parseInt(no, 10) : i + 1;
    const rowLabel = `baris ${i + 2} (No ${id})`;

    const kategori = normalizeKategori(pick(row, ['jenis fasilitas', 'kategori', 'jenis', 'tipe']));
    if (!kategori) { warn(`${rowLabel}: jenis fasilitas tidak dikenali, dilewati`); skipped++; return; }

    let lat = toNumber(pick(row, ['latitude', 'lat']));
    const lng = toNumber(pick(row, ['longitude', 'lng', 'lon', 'long']));
    if (isNaN(lat) || isNaN(lng)) { warn(`${rowLabel}: koordinat kosong/tidak valid, dilewati`); skipped++; return; }

    // Jawa Barat ada di belahan bumi selatan: latitude positif 5–8 hampir pasti salah tanda
    if (lat > 0 && -lat >= LAT_MIN && -lat <= LAT_MAX) {
      warn(`${rowLabel}: latitude ${lat} bertanda positif, dikoreksi menjadi ${-lat}`);
      lat = -lat; fixedSign++;
    }
    if (lat < LAT_MIN || lat > LAT_MAX || lng < LON_MIN || lng > LON_MAX) {
      warn(`${rowLabel}: koordinat (${lat}, ${lng}) di luar Jawa Barat, dilewati`); skipped++; return;
    }
    if (seenId.has(id)) { warn(`${rowLabel}: id ganda, dilewati`); skipped++; return; }
    seenId.add(id);

    const alamat = cleanAlamat(pick(row, ['alamat', 'address']));
    const kabExcel = pick(row, ['kab_kota', 'kab/kota', 'kabupaten/kota', 'kabupaten', 'kota']);
    const kab_kota = kabExcel ? extractKabKota(`x, ${kabExcel}, Jawa Barat`) || String(kabExcel).trim() : extractKabKota(alamat);
    if (!kab_kota) warn(`${rowLabel}: kab/kota tidak terbaca dari alamat`);
    const kecamatan = extractKecamatan(alamat);

    const namaExcel = pick(row, ['nama', 'nama faskes', 'nama fasilitas', 'name']);
    let nama = override[String(id)] || (namaExcel ? String(namaExcel).trim() : null);
    let namaDariAlamat = false;
    if (!nama) {
      nama = nameFromAddress(alamat);
      if (!nama) { nama = buildGeneratedName(kategori, alamat, kecamatan); namaDariAlamat = true; }
    }
    // Pastikan nama unik per kategori agar kartu/rekomendasi tidak membingungkan
    if (namaDariAlamat) {
      const key = nama.toLowerCase();
      const n = (usedNames.get(key) || 0) + 1;
      usedNames.set(key, n);
      if (n > 1) nama = `${nama} (${n})`;
    }

    const tel = pick(row, ['telepon', 'telp', 'phone', 'no telepon', 'no. telepon']);
    out.push({
      id,
      nama,
      kategori,
      kab_kota,
      kecamatan,
      alamat,
      lat: Math.round(lat * 1e7) / 1e7,
      lng: Math.round(lng * 1e7) / 1e7,
      telepon: tel !== undefined ? String(tel).trim() : null,
      maps_url: pick(row, ['link google maps', 'google maps', 'maps', 'link']) || null,
      // link_google_maps: sama dengan maps_url; jika kosong, aplikasi membuat URL dari koordinat (lat,lng)
      link_google_maps: pick(row, ['link google maps', 'google maps', 'maps', 'link']) || `https://www.google.com/maps/search/?api=1&query=${Math.round(lat * 1e7) / 1e7},${Math.round(lng * 1e7) / 1e7}`,
      nama_dari_alamat: namaDariAlamat
    });
  });

  out.sort((a, b) => a.id - b.id);
  const counts = {
    'Rumah Sakit': out.filter(f => f.kategori === 'Rumah Sakit').length,
    'Puskesmas': out.filter(f => f.kategori === 'Puskesmas').length,
    'Klinik': out.filter(f => f.kategori === 'Klinik').length
  };

  const result = {
    source: path.basename(INPUT),
    generated_at: new Date().toISOString(),
    total: out.length,
    counts,
    features: out
  };

  fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
  fs.writeFileSync(OUTPUT, JSON.stringify(result, null, 2), 'utf8');

  console.log('════════════════════════════════════════════════');
  console.log(`✅ ${out.length} faskes ditulis ke ${path.relative(ROOT, OUTPUT)}`);
  console.log(`   Rumah Sakit: ${counts['Rumah Sakit']} | Puskesmas: ${counts['Puskesmas']} | Klinik: ${counts['Klinik']}`);
  console.log(`   Latitude dikoreksi: ${fixedSign} | Dilewati: ${skipped} | Peringatan: ${warnings.length}`);
  console.log(`   Nama dibuat dari alamat: ${out.filter(f => f.nama_dari_alamat).length} dari ${out.length}`);
  console.log('════════════════════════════════════════════════');
}

main();

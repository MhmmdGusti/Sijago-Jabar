const express = require('express');
const mysql = require('mysql2');
const cors = require('cors');
const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');

// ============================================================
// LOAD .env JIKA ADA (DB_HOST, DB_USER, DB_PASSWORD, DB_NAME, DB_PORT, DB_SSL)
// ============================================================
try {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    fs.readFileSync(envPath, 'utf8').split(/\r?\n/).forEach(line => {
      const t = line.trim();
      if (!t || t.startsWith('#')) return;
      const i = t.indexOf('=');
      if (i > 0) {
        const k = t.slice(0, i).trim();
        const v = t.slice(i + 1).trim();
        if (v !== '') process.env[k] = v;
      }
    });
  }
} catch (e) { console.warn('⚠️ Gagal membaca .env:', e.message); }

const app = express();
app.use(cors());
app.use(express.json());
// Menyajikan file statis (index.html, dashboard.html, gambar, json, geojson, dll)
app.use(express.static(path.join(__dirname, './')));

// ============================================================
// KONFIGURASI SERTIFIKAT SSL LOKAL (Hanya jika file .pem tersedia)
// ============================================================
const certKeyPath = path.join(__dirname, 'localhost+3-key.pem');
const certPemPath = path.join(__dirname, 'localhost+3.pem');
const hasLocalSSL = fs.existsSync(certKeyPath) && fs.existsSync(certPemPath);

const options = hasLocalSSL ? {
  key: fs.readFileSync(certKeyPath),
  cert: fs.readFileSync(certPemPath)
} : null;

// ============================================================
// KONEKSI DATABASE MYSQL / TIDB CLOUD (DENGAN SSL/TLS)
// ============================================================
const useSSL = String(process.env.DB_SSL).toLowerCase() === 'true';

const dbConfig = {
  host: process.env.DB_HOST || 'localhost',
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD !== undefined ? process.env.DB_PASSWORD : '',
  database: process.env.DB_NAME || 'damkar_db',
  port: process.env.DB_PORT ? parseInt(process.env.DB_PORT, 10) : 3306,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  enableKeepAlive: true,
  keepAliveInitialDelay: 0
};

if (useSSL) {
  dbConfig.ssl = {
    minVersion: 'TLSv1.2',
    rejectUnauthorized: true
  };
}

const db = mysql.createPool(dbConfig);

// Tes koneksi awal ke database
db.getConnection((err, connection) => {
  if (err) {
    console.error('❌ GAGAL KONEK KE MYSQL/TIDB:', err.message);
    console.error('   Periksa konfigurasi DB_HOST, DB_USER, DB_PASSWORD, dan DB_SSL di file .env.');
    return;
  }
  console.log(`✅ BERHASIL KONEK KE DATABASE (${dbConfig.host})!`);
  connection.release();
});

// ============================================================
// KONSTANTA & HELPER
// ============================================================
const DAMKAR_JSON_PATH = path.join(__dirname, 'damkar_jabar.json');
const FASKES_PATH = path.join(__dirname, 'src', 'data', 'faskes_jabar.json');
const INCIDENTS_PATH = path.join(__dirname, 'src', 'data', 'riwayat_kebakaran_jabar.json');

// Standar radius jangkauan operasional (km, jarak garis lurus)
const RADIUS_STANDAR = { Mako: 10, Pos: 5 };

// Kategori rentang jarak (jarak garis lurus):
//   Dekat  : <= 3 km                    (respons sangat cepat)
//   Sedang : > 3 km s.d. batas standar  (Pos <= 5 km, Mako <= 10 km)  = dalam jangkauan standar
//   Jauh   : > batas standar            = di luar jangkauan ideal
const RANGE_NEAR_KM = 3;
function kategoriJarak(tipe, km) {
  const batas = RADIUS_STANDAR[tipe] || RADIUS_STANDAR.Pos;
  if (km <= RANGE_NEAR_KM) return 'Dekat';
  return km <= batas ? 'Sedang' : 'Jauh';
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const t = (x) => x * Math.PI / 180;
  const a = Math.sin(t(lat2 - lat1) / 2) ** 2 + Math.cos(t(lat1)) * Math.cos(t(lat2)) * Math.sin(t(lon2 - lon1) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(a));
}

// Satu bentuk baku untuk baris pos damkar dari MySQL (skema baru) maupun JSON lama
function normalizePos(row, idx) {
  const nama = String(row.nama_pos || row.nama || row.name || ('Pos Damkar #' + (idx + 1))).trim();
  const tipe = row.tipe ? (/^mako$/i.test(row.tipe) ? 'Mako' : 'Pos') : (/mako/i.test(nama) ? 'Mako' : 'Pos');
  const kab = String(row.kab_kota || row.kota || row.kabupaten || row.city || '').trim();
  const lat = parseFloat(row.latitude !== undefined ? row.latitude : row.lat);
  const lng = parseFloat(row.longitude !== undefined ? row.longitude : (row.lng !== undefined ? row.lng : row.lon));
  const alamat = String(row.alamat || row.address || '').trim();
  const link = row.link_google_maps || row.gmaps || null;
  const sumber = row.sumber_data
    ? (/estimasi/i.test(row.sumber_data) ? 'Estimasi Wilayah' : 'Terverifikasi')
    : (/^estimasi/i.test(alamat) ? 'Estimasi Wilayah' : 'Terverifikasi');
  return {
    ...row,
    id: row.id !== undefined ? row.id : (idx + 1),
    nama_pos: nama, tipe, kab_kota: kab, alamat,
    latitude: lat, longitude: lng,
    link_google_maps: link,
    sumber_data: sumber,
    koordinat_estimasi: sumber === 'Estimasi Wilayah',
    name: nama, city: kab, kota: kab, address: alamat, gmaps: link,
    radius_standar_km: RADIUS_STANDAR[tipe]
  };
}

// Daftar pos: MySQL/TiDB dulu, jika gagal/kosong pakai damkar_jabar.json
function loadPosList(cb) {
  db.query('SELECT * FROM pos_damkar ORDER BY id ASC', (err, rows) => {
    if (!err && rows && rows.length) return cb(rows.map(normalizePos), 'mysql');
    try {
      const data = JSON.parse(fs.readFileSync(DAMKAR_JSON_PATH, 'utf8'));
      return cb(data.map(normalizePos), 'json');
    } catch (e) { return cb([], 'kosong'); }
  });
}

// Status jangkauan titik (lat,lng) terhadap seluruh pos.
function coverageFor(lat, lng, posList) {
  let nearest = null;
  const covering = [];
  posList.forEach(p => {
    if (isNaN(p.latitude) || isNaN(p.longitude)) return;
    const km = haversineKm(lat, lng, p.latitude, p.longitude);
    const item = { pos: p, km };
    if (!nearest || km < nearest.km) nearest = item;
    if (km <= RADIUS_STANDAR[p.tipe]) covering.push(item);
  });
  if (!nearest) return null;
  const limit = RADIUS_STANDAR[nearest.pos.tipe];
  const km = Math.round(nearest.km * 10) / 10;
  const result = {
    pos_terdekat: nearest.pos.nama_pos, tipe: nearest.pos.tipe, kab_kota_pos: nearest.pos.kab_kota,
    jarak_km: km, batas_km: limit
  };
  result.acuan_pos = nearest.pos.nama_pos; result.acuan_tipe = nearest.pos.tipe; result.acuan_km = km;
  result.kategori_jarak = kategoriJarak(nearest.pos.tipe, nearest.km);
  if (nearest.km <= limit) {
    result.status = 'DALAM_JANGKAUAN';
    result.keterangan = `Dalam jangkauan ${nearest.pos.tipe} (${km} km dari batas maksimal ${limit} km)`;
  } else if (covering.length) {
    covering.sort((a, b) => (RADIUS_STANDAR[b.pos.tipe] - b.km) - (RADIUS_STANDAR[a.pos.tipe] - a.km));
    const c = covering[0];
    const ckm = Math.round(c.km * 10) / 10;
    result.status = 'DALAM_JANGKAUAN';
    result.dijangkau_oleh = c.pos.nama_pos;
    result.acuan_pos = c.pos.nama_pos; result.acuan_tipe = c.pos.tipe; result.acuan_km = ckm;
    result.kategori_jarak = kategoriJarak(c.pos.tipe, c.km);
    result.keterangan = `Dalam jangkauan ${c.pos.tipe} ${c.pos.nama_pos} (${ckm} km dari batas maksimal ${RADIUS_STANDAR[c.pos.tipe]} km)`;
  } else {
    const over = Math.round((nearest.km - limit) * 10) / 10;
    result.status = 'DI_LUAR_JANGKAUAN';
    result.keterangan = `Di luar jangkauan ${nearest.pos.tipe} (${km} km — melebihi batas ${limit} km sebesar +${over} km)`;
  }
  return result;
}

// ── Faskes (src/data/faskes_jabar.json, hasil convert Excel) ────────
let faskesCache = { mtime: 0, data: null };
const KATEGORI_TO_TYPE = { 'Rumah Sakit': 'hospital', 'Puskesmas': 'puskesmas', 'Klinik': 'clinic' };
const TYPE_TO_KATEGORI = { hospital: 'Rumah Sakit', puskesmas: 'Puskesmas', clinic: 'Klinik' };

function normalizeFaskesRecord(f) {
  const kategori = f.kategori || TYPE_TO_KATEGORI[f.type] || 'Klinik';
  const type = KATEGORI_TO_TYPE[kategori] || 'clinic';
  const lat = parseFloat(f.lat !== undefined ? f.lat : f.latitude);
  const lng = parseFloat(f.lng !== undefined ? f.lng : (f.lon !== undefined ? f.lon : f.longitude));
  const nama = f.nama || f.name || '';
  const tier = type === 'hospital' ? 1 : (type === 'puskesmas' ? 2 : 3);
  return {
    ...f, nama, kategori, kab_kota: f.kab_kota || '', alamat: f.alamat || f.address || '', lat, lng,
    telepon: f.telepon || f.phone || null,
    name: nama, type, lon: lng, tier,
    hasIGD: f.hasIGD !== undefined ? Boolean(f.hasIGD) : type === 'hospital',
    phone: f.telepon || f.phone || '', address: f.alamat || f.address || ''
  };
}

function loadFaskes() {
  if (!fs.existsSync(FASKES_PATH)) return null;
  const mtime = fs.statSync(FASKES_PATH).mtimeMs;
  if (faskesCache.data && faskesCache.mtime === mtime) return faskesCache.data;
  const raw = JSON.parse(fs.readFileSync(FASKES_PATH, 'utf8'));
  const list = Array.isArray(raw) ? raw : (raw.features || []);
  const features = list.map(normalizeFaskesRecord).filter(f => !isNaN(f.lat) && !isNaN(f.lng));
  const counts = {
    'Rumah Sakit': features.filter(f => f.kategori === 'Rumah Sakit').length,
    'Puskesmas': features.filter(f => f.kategori === 'Puskesmas').length,
    'Klinik': features.filter(f => f.kategori === 'Klinik').length
  };
  const data = { source: raw.source || 'faskes_jabar.json', generated_at: raw.generated_at || null, total: features.length, counts, features };
  faskesCache = { mtime, data };
  return data;
}

// ── Riwayat kejadian kebakaran (src/data/riwayat_kebakaran_jabar.json) ──
function loadIncidentsRaw() {
  if (!fs.existsSync(INCIDENTS_PATH)) return null;
  return JSON.parse(fs.readFileSync(INCIDENTS_PATH, 'utf8'));
}

// ============================================================
// API ENDPOINT
// ============================================================

// --- Pos/Mako Damkar dari MySQL/TiDB ---
app.get('/api/damkar', (req, res) => {
  const sql = 'SELECT * FROM pos_damkar ORDER BY id ASC';
  db.query(sql, (err, results) => {
    if (err) {
      console.error('❌ Error Query:', err.message);
      return res.status(500).json({ error: err.message });
    }
    const data = results.map(normalizePos);
    console.log(`📡 Mengirim ${data.length} data pos damkar dari database.`);
    res.json(data);
  });
});

// --- Fallback damkar dari file JSON lokal ---
app.get('/api/damkar-json', (req, res) => {
  try {
    const data = JSON.parse(fs.readFileSync(DAMKAR_JSON_PATH, 'utf8')).map(normalizePos);
    console.log(`📡 Mengirim ${data.length} data damkar dari file lokal.`);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: 'Gagal membaca damkar_jabar.json' });
  }
});

// --- ENV config untuk frontend ---
app.get('/api/env-config', (req, res) => {
  res.json({
    TOMTOM_KEY: process.env.TOMTOM_API_KEY || '',
    MAPBOX_TOKEN: process.env.MAPBOX_TOKEN || '',
    NODE_ENV: process.env.NODE_ENV || 'development'
  });
});

// --- Faskes (RS, Puskesmas, Klinik) ---
app.get('/api/faskes', (req, res) => {
  try {
    const data = loadFaskes();
    if (!data) return res.status(404).json({ error: 'Data faskes belum tersedia. Jalankan: npm run convert-faskes' });
    console.log(`📡 Mengirim ${data.total} data faskes (RS ${data.counts['Rumah Sakit']}, Puskesmas ${data.counts['Puskesmas']}, Klinik ${data.counts['Klinik']}).`);
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: 'Gagal membaca faskes_jabar.json', detail: e.message });
  }
});

// --- Riwayat kejadian kebakaran 2025–2026 + jarak & status jangkauan ke pos terdekat ---
app.get('/api/incidents', (req, res) => {
  let raw;
  try { raw = loadIncidentsRaw(); } catch (e) { return res.status(500).json({ error: 'Gagal membaca riwayat_kebakaran_jabar.json', detail: e.message }); }
  if (!raw) return res.status(404).json({ error: 'Dataset kejadian belum tersedia (src/data/riwayat_kebakaran_jabar.json).' });

  loadPosList((posList, sumber) => {
    let list = raw.incidents || [];
    if (req.query.kab_kota) list = list.filter(x => x.kab_kota === req.query.kab_kota);
    if (req.query.tahun) list = list.filter(x => String(x.tanggal_kejadian).startsWith(String(req.query.tahun)));
    const incidents = list.map(x => {
      const cov = coverageFor(x.lat, x.lng, posList);
      return { ...x, jangkauan: cov };
    });
    res.json({ meta: { ...raw.meta, total_ditampilkan: incidents.length, sumber_pos: sumber, radius_standar_km: RADIUS_STANDAR }, incidents });
  });
});

// --- Statistik dashboard (semua dihitung dinamis) ---
app.get('/api/stats', (req, res) => {
  let totalFaskes = 0, totalRS = 0, totalPuskesmas = 0, totalKlinik = 0;
  try {
    const f = loadFaskes();
    if (f) { totalFaskes = f.total; totalRS = f.counts['Rumah Sakit']; totalPuskesmas = f.counts['Puskesmas']; totalKlinik = f.counts['Klinik']; }
  } catch (e) { console.error('❌ /api/stats gagal membaca faskes:', e.message); }

  loadPosList((posList, sumber) => {
    const totalDamkar = posList.length;
    const totalMako = posList.filter(p => p.tipe === 'Mako').length;
    const totalTerverifikasi = posList.filter(p => p.sumber_data === 'Terverifikasi').length;
    const totalEstimasi = totalDamkar - totalTerverifikasi;
    const kabMap = {};
    posList.forEach(p => {
      const k = p.kab_kota || 'Lainnya';
      const e = kabMap[k] || (kabMap[k] = { kab_kota: k, total: 0, mako: 0, pos: 0, terverifikasi: 0, estimasi: 0 });
      e.total++;
      if (p.tipe === 'Mako') e.mako++; else e.pos++;
      if (p.sumber_data === 'Terverifikasi') e.terverifikasi++; else e.estimasi++;
    });
    const perKabKota = Object.values(kabMap).sort((a, b) => b.total - a.total || a.kab_kota.localeCompare(b.kab_kota));

    let insiden = { per_kategori: { Dekat: 0, Sedang: 0, Jauh: 0 }, per_bulan: [], per_wilayah_status: [], total: 0, dalam_jangkauan: 0, luar_jangkauan: 0, persen_dalam: 0, persen_luar: 0, rata_rata_jarak_km: 0, per_wilayah: [], per_sumber: [], per_tahun: {}, terbaru: [] };
    try {
      const raw = loadIncidentsRaw();
      if (raw && raw.incidents) {
        const list = raw.incidents.map(x => ({ ...x, jangkauan: coverageFor(x.lat, x.lng, posList) })).filter(x => x.jangkauan);
        const dalam = list.filter(x => x.jangkauan.status === 'DALAM_JANGKAUAN').length;
        const sumJarak = list.reduce((a, x) => a + x.jangkauan.jarak_km, 0);
        const wil = {}, src = {}, thn = {};
        list.forEach(x => {
          wil[x.kab_kota] = (wil[x.kab_kota] || 0) + 1;
          src[x.sumber_media] = (src[x.sumber_media] || 0) + 1;
          const y = String(x.tanggal_kejadian).slice(0, 4); thn[y] = (thn[y] || 0) + 1;
        });
        const kat = { Dekat: 0, Sedang: 0, Jauh: 0 };
        const bulan = {}, wilStatus = {};
        list.forEach(x => {
          kat[x.jangkauan.kategori_jarak] = (kat[x.jangkauan.kategori_jarak] || 0) + 1;
          const b = String(x.tanggal_kejadian).slice(0, 7);
          const eb = bulan[b] || (bulan[b] = { bulan: b, dalam: 0, luar: 0, dekat: 0, sedang: 0, jauh: 0 });
          const dalamX = x.jangkauan.status === 'DALAM_JANGKAUAN';
          if (dalamX) eb.dalam++; else eb.luar++;
          eb[x.jangkauan.kategori_jarak.toLowerCase()]++;
          const ew = wilStatus[x.kab_kota] || (wilStatus[x.kab_kota] = { kab_kota: x.kab_kota, dalam: 0, luar: 0, jumlah: 0 });
          if (dalamX) ew.dalam++; else ew.luar++;
          ew.jumlah++;
        });
        insiden = {
          per_kategori: kat,
          per_bulan: Object.values(bulan).sort((a, b) => a.bulan.localeCompare(b.bulan)),
          per_wilayah_status: Object.values(wilStatus).sort((a, b) => b.jumlah - a.jumlah || a.kab_kota.localeCompare(b.kab_kota)),
          total: list.length,
          dalam_jangkauan: dalam,
          luar_jangkauan: list.length - dalam,
          persen_dalam: list.length ? Math.round((dalam / list.length) * 1000) / 10 : 0,
          persen_luar: list.length ? Math.round(((list.length - dalam) / list.length) * 1000) / 10 : 0,
          rata_rata_jarak_km: list.length ? Math.round((sumJarak / list.length) * 10) / 10 : 0,
          per_wilayah: Object.entries(wil).sort((a, b) => b[1] - a[1]).map(([kab_kota, jumlah]) => ({ kab_kota, jumlah })),
          per_sumber: Object.entries(src).sort((a, b) => b[1] - a[1]).map(([sumber, jumlah]) => ({ sumber, jumlah })),
          per_tahun: thn,
          terbaru: list.slice(0, 12).map(x => ({
            id: x.id, judul_berita: x.judul_berita, tanggal_kejadian: x.tanggal_kejadian, kab_kota: x.kab_kota,
            lokasi_detail: x.lokasi_detail, sumber_media: x.sumber_media, url_referensi: x.url_referensi,
            jarak_km: x.jangkauan.jarak_km, status: x.jangkauan.status, keterangan: x.jangkauan.keterangan,
            kategori_jarak: x.jangkauan.kategori_jarak
          }))
        };
      }
    } catch (e) { console.error('❌ /api/stats gagal membaca kejadian:', e.message); }

    res.json({
      totalDamkar, totalMako, totalPos: totalDamkar - totalMako, sumberDamkar: sumber,
      totalTerverifikasi, totalEstimasi, totalKabKota: perKabKota.length, perKabKota,
      totalFaskes, totalRS, totalPuskesmas, totalKlinik,
      radiusStandar: RADIUS_STANDAR,
      insiden,
      avgResponseTime: 7.5, // simulasi
      kesiagaan: 94,
      insidentAktif: Math.floor(Math.random() * 3) + 1,
      timestamp: new Date().toISOString()
    });
  });
});

// ============================================================
// JALANKAN SERVER (HYBRID: CLOUD PRODUCTION / LOKAL HTTPS)
// ============================================================
const CLOUD_PORT = process.env.PORT;
const PORT_HTTPS = process.env.PORT_HTTPS || 3000;
const PORT_HTTP = process.env.PORT_HTTP || 3001;
const IP_1 = '10.207.221.6';
const IP_2 = '192.168.31.186';

if (CLOUD_PORT || !hasLocalSSL) {
  const port = CLOUD_PORT || PORT_HTTP;
  app.listen(port, '0.0.0.0', () => {
    console.log('════════════════════════════════════════════════════');
    console.log(`🚀 SERVER SIJAGO JABAR ONLINE BERJALAN DI PORT ${port}`);
    console.log('════════════════════════════════════════════════════');
  });
} else {
  https.createServer(options, app).listen(PORT_HTTPS, '0.0.0.0', () => {
    console.log('════════════════════════════════════════════════════');
    console.log('🔒 SERVER HTTPS BERJALAN (GPS Jalan & Secure)');
    console.log(`🏠 Lokal : https://localhost:${PORT_HTTPS}`);
    console.log(`📱 LAN 1 : https://${IP_1}:${PORT_HTTPS}`);
    console.log(`📱 LAN 2 : https://${IP_2}:${PORT_HTTPS}`);
    console.log('════════════════════════════════════════════════════');
  });

  http.createServer(app).listen(PORT_HTTP, '0.0.0.0', () => {
    console.log('⚠️  SERVER HTTP BERJALAN (GPS Mati)');
    console.log(`🏠 Lokal : http://localhost:${PORT_HTTP}`);
    console.log(`📱 LAN 1 : http://${IP_1}:${PORT_HTTP}`);
    console.log(`📱 LAN 2 : http://${IP_2}:${PORT_HTTP}`);
    console.log('════════════════════════════════════════════════════');
  });
}
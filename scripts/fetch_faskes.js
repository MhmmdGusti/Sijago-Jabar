'use strict';

const https = require('https');
const fs = require('fs');
const path = require('path');
const querystring = require('querystring');

const OUTPUT_FILE = path.join('g:', 'Tubes TPBW', 'src', 'data', 'faskes_jabar.json');
const OVERPASS_ENDPOINT = 'overpass-api.de';

const OVERPASS_QUERY = `[out:json][timeout:60];
area["name"="Jawa Barat"]["admin_level"="4"]->.jabar;
(
  node["amenity"="hospital"](area.jabar);
  way["amenity"="hospital"](area.jabar);
  node["amenity"="clinic"](area.jabar);
  way["amenity"="clinic"](area.jabar);
  node["healthcare"="centre"](area.jabar);
  way["healthcare"="centre"](area.jabar);
  node["amenity"="doctors"](area.jabar);
  node["healthcare"="pharmacy"]["dispensing"="yes"](area.jabar);
);
out center tags;`;

function determineType(tags, name) {
  const nameLower = (name || '').toLowerCase();
  if (nameLower.includes('puskesmas')) return 'puskesmas';
  if (tags.amenity === 'hospital') return 'hospital';
  return 'clinic';
}

function determineTier(type) {
  if (type === 'hospital') return 1;
  if (type === 'puskesmas') return 2;
  return 3;
}

function determineHasIGD(tags, name) {
  const nameLower = (name || '').toLowerCase();
  return nameLower.includes(' rs ') ||
    nameLower.startsWith('rs ') ||
    nameLower.includes('rsud') ||
    nameLower.includes('rsia') ||
    nameLower.includes('rsup') ||
    nameLower.includes('rumah sakit') ||
    tags.emergency === 'yes';
}

function mapElement(el) {
  const tags = el.tags || {};
  const name = tags.name || tags['name:id'] || 'Unnamed';
  const lat = el.lat !== undefined ? el.lat : (el.center ? el.center.lat : null);
  const lon = el.lon !== undefined ? el.lon : (el.center ? el.center.lon : null);
  const type = determineType(tags, name);
  return {
    id: `osm_${el.type}_${el.id}`,
    name,
    type,
    tier: determineTier(type),
    hasIGD: determineHasIGD(tags, name),
    lat,
    lon,
    address: [tags['addr:street'], tags['addr:city']].filter(Boolean).join(', ') || tags.address || '',
    phone: tags.phone || tags['contact:phone'] || '',
    emergency: tags.emergency || ''
  };
}

function fetchFromOverpass() {
  return new Promise((resolve, reject) => {
    const body = querystring.stringify({ data: OVERPASS_QUERY });

    const options = {
      hostname: OVERPASS_ENDPOINT,
      path: '/api/interpreter',
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
        'User-Agent': 'TubesTBW-FaskesBot/1.0'
      },
      timeout: 70000
    };

    console.log('Querying Overpass API...');

    const req = https.request(options, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          return reject(new Error(`HTTP ${res.statusCode}: ${data.substring(0, 200)}`));
        }
        try {
          const parsed = JSON.parse(data);
          resolve(parsed);
        } catch (e) {
          reject(new Error('JSON parse error: ' + e.message));
        }
      });
    });

    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Request timed out after 70s'));
    });

    req.on('error', (e) => reject(e));
    req.write(body);
    req.end();
  });
}

function getFallbackData() {
  console.log('Using fallback curated dataset...');
  return [
    // Kota Bandung
    { id: 'fb_001', name: 'RS Hasan Sadikin Bandung', type: 'hospital', tier: 1, hasIGD: true, lat: -6.8974, lon: 107.6069, address: 'Jl. Pasteur No.38, Bandung', phone: '(022) 2034953', emergency: 'yes' },
    { id: 'fb_002', name: 'RS Santosa Bandung', type: 'hospital', tier: 1, hasIGD: true, lat: -6.9068, lon: 107.6082, address: 'Jl. Kebon Jukut No.12, Bandung', phone: '(022) 4231555', emergency: 'yes' },
    { id: 'fb_003', name: 'RS Borromeus Bandung', type: 'hospital', tier: 1, hasIGD: true, lat: -6.9025, lon: 107.6180, address: 'Jl. Ir. H. Juanda No.100, Bandung', phone: '(022) 2552115', emergency: 'yes' },
    { id: 'fb_004', name: 'RS Advent Bandung', type: 'hospital', tier: 1, hasIGD: true, lat: -6.9018, lon: 107.5987, address: 'Jl. Cihampelas No.161, Bandung', phone: '(022) 2034386', emergency: 'yes' },
    { id: 'fb_005', name: 'RS Al-Islam Bandung', type: 'hospital', tier: 1, hasIGD: true, lat: -6.9460, lon: 107.6603, address: 'Jl. Soekarno-Hatta No.644, Bandung', phone: '(022) 7563982', emergency: 'yes' },
    { id: 'fb_006', name: 'RSUD Kota Bandung', type: 'hospital', tier: 1, hasIGD: true, lat: -6.9175, lon: 107.6191, address: 'Jl. Rumah Sakit No.22, Bandung', phone: '(022) 7800929', emergency: 'yes' },
    { id: 'fb_007', name: 'Puskesmas Puter Bandung', type: 'puskesmas', tier: 2, hasIGD: false, lat: -6.9062, lon: 107.6045, address: 'Jl. Puter No.9, Bandung', phone: '', emergency: '' },
    { id: 'fb_008', name: 'Puskesmas Garuda Bandung', type: 'puskesmas', tier: 2, hasIGD: false, lat: -6.9230, lon: 107.5940, address: 'Jl. Garuda No.6, Bandung', phone: '', emergency: '' },

    // Kota Cimahi
    { id: 'fb_009', name: 'RSUD Cibabat Cimahi', type: 'hospital', tier: 1, hasIGD: true, lat: -6.8724, lon: 107.5420, address: 'Jl. Jend. Amir Machmud No.252, Cimahi', phone: '(022) 6652025', emergency: 'yes' },
    { id: 'fb_010', name: 'RS Dustira Cimahi', type: 'hospital', tier: 1, hasIGD: true, lat: -6.8791, lon: 107.5396, address: 'Jl. Dustira No.1, Cimahi', phone: '(022) 6652004', emergency: 'yes' },

    // Kabupaten Bandung
    { id: 'fb_011', name: 'RSUD Soreang Kab Bandung', type: 'hospital', tier: 1, hasIGD: true, lat: -7.0286, lon: 107.5192, address: 'Jl. Alun-alun Utara, Soreang', phone: '(022) 5892478', emergency: 'yes' },
    { id: 'fb_012', name: 'RS AMC Bandung', type: 'hospital', tier: 1, hasIGD: true, lat: -6.9793, lon: 107.6304, address: 'Jl. Raya Cileunyi, Kab. Bandung', phone: '(022) 7781741', emergency: 'yes' },
    { id: 'fb_013', name: 'Puskesmas Banjaran Kab Bandung', type: 'puskesmas', tier: 2, hasIGD: false, lat: -7.0450, lon: 107.5610, address: 'Jl. Raya Banjaran, Kab. Bandung', phone: '', emergency: '' },

    // Kabupaten Bandung Barat
    { id: 'fb_014', name: 'RSUD Cililin Kab Bandung Barat', type: 'hospital', tier: 1, hasIGD: true, lat: -6.9294, lon: 107.4597, address: 'Jl. Raya Cililin, Kab. Bandung Barat', phone: '', emergency: 'yes' },

    // Kota Bogor
    { id: 'fb_015', name: 'RSUD Kota Bogor', type: 'hospital', tier: 1, hasIGD: true, lat: -6.5971, lon: 106.8128, address: 'Jl. Dr. Semeru No.120, Bogor', phone: '(0251) 8312292', emergency: 'yes' },
    { id: 'fb_016', name: 'RS PMI Bogor', type: 'hospital', tier: 1, hasIGD: true, lat: -6.5878, lon: 106.8003, address: 'Jl. Raya Pajajaran No.80, Bogor', phone: '(0251) 8324080', emergency: 'yes' },

    // Kabupaten Bogor
    { id: 'fb_017', name: 'RSUD Ciawi Bogor', type: 'hospital', tier: 1, hasIGD: true, lat: -6.6456, lon: 106.9203, address: 'Jl. Raya Puncak No.479, Ciawi', phone: '(0251) 8240797', emergency: 'yes' },
    { id: 'fb_018', name: 'RSUD Cibinong Kab Bogor', type: 'hospital', tier: 1, hasIGD: true, lat: -6.4924, lon: 106.8551, address: 'Jl. Raya Bogor Km.47, Cibinong', phone: '(021) 8757625', emergency: 'yes' },
    { id: 'fb_019', name: 'Puskesmas Citeureup Bogor', type: 'puskesmas', tier: 2, hasIGD: false, lat: -6.5306, lon: 106.9073, address: 'Jl. Mayor Oking, Citeureup', phone: '', emergency: '' },

    // Kota Depok
    { id: 'fb_020', name: 'RSUD Depok', type: 'hospital', tier: 1, hasIGD: true, lat: -6.3886, lon: 106.8266, address: 'Jl. Raya Muchtar No.99, Depok', phone: '(021) 7520082', emergency: 'yes' },
    { id: 'fb_021', name: 'RS Bhakti Yudha Depok', type: 'hospital', tier: 1, hasIGD: true, lat: -6.3765, lon: 106.8217, address: 'Jl. Raya Sawangan, Depok', phone: '(021) 7520082', emergency: 'yes' },

    // Kota Bekasi
    { id: 'fb_022', name: 'RSUD Bekasi', type: 'hospital', tier: 1, hasIGD: true, lat: -6.2614, lon: 107.0117, address: 'Jl. Perjuangan No.100, Bekasi', phone: '(021) 8841513', emergency: 'yes' },
    { id: 'fb_023', name: 'RS Mitra Keluarga Bekasi', type: 'hospital', tier: 1, hasIGD: true, lat: -6.2519, lon: 107.0219, address: 'Jl. Jend. Ahmad Yani No.2, Bekasi', phone: '(021) 8853333', emergency: 'yes' },
    { id: 'fb_024', name: 'RS Hermina Bekasi', type: 'hospital', tier: 1, hasIGD: true, lat: -6.2355, lon: 107.0012, address: 'Jl. Kemakmuran No.39, Bekasi', phone: '(021) 8842121', emergency: 'yes' },

    // Kabupaten Bekasi
    { id: 'fb_025', name: 'RSUD Kabupaten Bekasi', type: 'hospital', tier: 1, hasIGD: true, lat: -6.2378, lon: 107.1631, address: 'Jl. Jababeka, Cikarang Utara', phone: '(021) 89108636', emergency: 'yes' },

    // Kota Karawang
    { id: 'fb_026', name: 'RSUD Karawang', type: 'hospital', tier: 1, hasIGD: true, lat: -6.3013, lon: 107.3337, address: 'Jl. Galuh Mas, Karawang', phone: '(0267) 8454400', emergency: 'yes' },
    { id: 'fb_027', name: 'RS Bayukarta Karawang', type: 'hospital', tier: 1, hasIGD: true, lat: -6.3182, lon: 107.3089, address: 'Jl. Ahmad Yani No.1, Karawang', phone: '(0267) 402005', emergency: 'yes' },

    // Kabupaten Purwakarta
    { id: 'fb_028', name: 'RSUD Purwakarta', type: 'hospital', tier: 1, hasIGD: true, lat: -6.5565, lon: 107.4429, address: 'Jl. Kesehatan, Purwakarta', phone: '(0264) 200895', emergency: 'yes' },

    // Kabupaten Subang
    { id: 'fb_029', name: 'RSUD Subang', type: 'hospital', tier: 1, hasIGD: true, lat: -6.5696, lon: 107.7585, address: 'Jl. Brigjen Katamso No.37, Subang', phone: '(0260) 411421', emergency: 'yes' },
    { id: 'fb_030', name: 'Puskesmas Subang Kota', type: 'puskesmas', tier: 2, hasIGD: false, lat: -6.5731, lon: 107.7622, address: 'Jl. Raya Subang, Subang', phone: '', emergency: '' },

    // Kota Sukabumi
    { id: 'fb_031', name: 'RSUD Sukabumi', type: 'hospital', tier: 1, hasIGD: true, lat: -6.9211, lon: 106.9270, address: 'Jl. Rumah Sakit, Sukabumi', phone: '(0266) 221720', emergency: 'yes' },
    { id: 'fb_032', name: 'RS Bhakti Medicare Sukabumi', type: 'hospital', tier: 1, hasIGD: true, lat: -6.9179, lon: 106.9254, address: 'Jl. Raya Sukabumi, Sukabumi', phone: '(0266) 230022', emergency: 'yes' },

    // Kabupaten Sukabumi
    { id: 'fb_033', name: 'RSUD R. Syamsudin SH Sukabumi', type: 'hospital', tier: 1, hasIGD: true, lat: -6.9259, lon: 106.9340, address: 'Jl. Rumah Sakit, Sukabumi', phone: '(0266) 221629', emergency: 'yes' },

    // Kabupaten Cianjur
    { id: 'fb_034', name: 'RSUD Cianjur', type: 'hospital', tier: 1, hasIGD: true, lat: -6.8176, lon: 107.1444, address: 'Jl. Dr. Muwardi, Cianjur', phone: '(0263) 261026', emergency: 'yes' },
    { id: 'fb_035', name: 'Puskesmas Cianjur Kota', type: 'puskesmas', tier: 2, hasIGD: false, lat: -6.8192, lon: 107.1430, address: 'Jl. Raya Cianjur', phone: '', emergency: '' },

    // Kabupaten Garut
    { id: 'fb_036', name: 'RSUD dr. Slamet Garut', type: 'hospital', tier: 1, hasIGD: true, lat: -7.2238, lon: 107.9008, address: 'Jl. Rumah Sakit, Garut', phone: '(0262) 232720', emergency: 'yes' },
    { id: 'fb_037', name: 'RS Guntur Garut', type: 'hospital', tier: 1, hasIGD: true, lat: -7.2199, lon: 107.9100, address: 'Jl. Dr. Sam Ratulangi, Garut', phone: '(0262) 231281', emergency: 'yes' },

    // Kota Tasikmalaya
    { id: 'fb_038', name: 'RSUD dr. Soekardjo Tasikmalaya', type: 'hospital', tier: 1, hasIGD: true, lat: -7.3272, lon: 108.2060, address: 'Jl. Rumah Sakit, Tasikmalaya', phone: '(0265) 331281', emergency: 'yes' },
    { id: 'fb_039', name: 'RS Jasa Kartini Tasikmalaya', type: 'hospital', tier: 1, hasIGD: true, lat: -7.3310, lon: 108.2100, address: 'Jl. R.E. Martadinata, Tasikmalaya', phone: '(0265) 310041', emergency: 'yes' },

    // Kabupaten Tasikmalaya
    { id: 'fb_040', name: 'RSUD Singaparna Tasikmalaya', type: 'hospital', tier: 1, hasIGD: true, lat: -7.3634, lon: 108.1072, address: 'Jl. Raya Singaparna, Kab. Tasikmalaya', phone: '(0265) 543011', emergency: 'yes' },

    // Kabupaten Ciamis
    { id: 'fb_041', name: 'RSUD Ciamis', type: 'hospital', tier: 1, hasIGD: true, lat: -7.3290, lon: 108.3473, address: 'Jl. Rumah Sakit, Ciamis', emergency: 'yes', phone: '(0265) 771018', tier: 1, hasIGD: true },
    { id: 'fb_042', name: 'Puskesmas Ciamis Kota', type: 'puskesmas', tier: 2, hasIGD: false, lat: -7.3310, lon: 108.3480, address: 'Jl. Raya Ciamis', phone: '', emergency: '' },

    // Kota Banjar
    { id: 'fb_043', name: 'RSUD Banjar', type: 'hospital', tier: 1, hasIGD: true, lat: -7.3680, lon: 108.5431, address: 'Jl. Rumah Sakit, Banjar', phone: '(0265) 744064', emergency: 'yes' },

    // Kabupaten Kuningan
    { id: 'fb_044', name: 'RSUD 45 Kuningan', type: 'hospital', tier: 1, hasIGD: true, lat: -6.9748, lon: 108.4762, address: 'Jl. Siliwangi, Kuningan', phone: '(0232) 871015', emergency: 'yes' },
    { id: 'fb_045', name: 'Puskesmas Kuningan Kota', type: 'puskesmas', tier: 2, hasIGD: false, lat: -6.9770, lon: 108.4790, address: 'Jl. Raya Kuningan', phone: '', emergency: '' },

    // Kabupaten Cirebon
    { id: 'fb_046', name: 'RSUD Arjawinangun Cirebon', type: 'hospital', tier: 1, hasIGD: true, lat: -6.7378, lon: 108.4580, address: 'Jl. Raya Arjawinangun, Kab. Cirebon', phone: '(0231) 341042', emergency: 'yes' },

    // Kota Cirebon
    { id: 'fb_047', name: 'RSUD Gunung Jati Cirebon', type: 'hospital', tier: 1, hasIGD: true, lat: -6.7378, lon: 108.5567, address: 'Jl. Kesambi, Cirebon', phone: '(0231) 206330', emergency: 'yes' },
    { id: 'fb_048', name: 'RS Pelabuhan Cirebon', type: 'hospital', tier: 1, hasIGD: true, lat: -6.7322, lon: 108.5600, address: 'Jl. Yos Sudarso, Cirebon', phone: '(0231) 203541', emergency: 'yes' },

    // Kabupaten Indramayu
    { id: 'fb_049', name: 'RSUD Indramayu', type: 'hospital', tier: 1, hasIGD: true, lat: -6.3271, lon: 108.3230, address: 'Jl. Rumah Sakit, Indramayu', phone: '(0234) 272719', emergency: 'yes' },
    { id: 'fb_050', name: 'Puskesmas Indramayu Kota', type: 'puskesmas', tier: 2, hasIGD: false, lat: -6.3290, lon: 108.3250, address: 'Jl. Raya Indramayu', phone: '', emergency: '' },

    // Kabupaten Majalengka
    { id: 'fb_051', name: 'RSUD Majalengka', type: 'hospital', tier: 1, hasIGD: true, lat: -6.8344, lon: 108.2254, address: 'Jl. Kesehatan, Majalengka', phone: '(0233) 281043', emergency: 'yes' },

    // Kabupaten Sumedang
    { id: 'fb_052', name: 'RSUD Sumedang', type: 'hospital', tier: 1, hasIGD: true, lat: -6.8564, lon: 107.9239, address: 'Jl. Palasari, Sumedang', phone: '(0261) 201132', emergency: 'yes' },
    { id: 'fb_053', name: 'Puskesmas Sumedang Utara', type: 'puskesmas', tier: 2, hasIGD: false, lat: -6.8530, lon: 107.9220, address: 'Jl. Raya Sumedang Utara', phone: '', emergency: '' },

    // Tambahan Kota Bandung – klinik
    { id: 'fb_054', name: 'Klinik Kimia Farma Bandung Dago', type: 'clinic', tier: 3, hasIGD: false, lat: -6.8803, lon: 107.6097, address: 'Jl. Ir. H. Djuanda No.49, Bandung', phone: '(022) 2502364', emergency: '' },
    { id: 'fb_055', name: 'Klinik Siloam Bandung', type: 'clinic', tier: 3, hasIGD: false, lat: -6.9124, lon: 107.6212, address: 'Jl. R.E. Martadinata, Bandung', phone: '(022) 8769090', emergency: '' },
  ];
}

function saveOutput(features) {
  const output = {
    generated: new Date().toISOString(),
    total: features.length,
    features
  };
  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(output, null, 2), 'utf8');
  console.log(`\nSaved ${features.length} faskes to ${OUTPUT_FILE}`);

  const counts = {};
  features.forEach(f => { counts[f.type] = (counts[f.type] || 0) + 1; });
  console.log('Summary by type:', counts);
  const igd = features.filter(f => f.hasIGD).length;
  console.log(`HasIGD: ${igd}`);
}

async function main() {
  try {
    const result = await fetchFromOverpass();
    const elements = result.elements || [];
    console.log(`Overpass returned ${elements.length} elements`);

    if (elements.length === 0) {
      throw new Error('Empty result from Overpass');
    }

    const features = elements
      .map(mapElement)
      .filter(f => f.lat !== null && f.lon !== null && !isNaN(f.lat) && !isNaN(f.lon));

    console.log(`After filtering: ${features.length} valid faskes`);

    if (features.length < 5) {
      throw new Error('Too few results from Overpass, using fallback');
    }

    saveOutput(features);
  } catch (err) {
    console.warn(`\nOverpass failed: ${err.message}`);
    console.log('Falling back to curated dataset...');
    const fallback = getFallbackData();
    saveOutput(fallback);
  }
}

main();

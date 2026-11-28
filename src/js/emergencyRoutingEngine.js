// ================================================================
// emergencyRoutingEngine.js
// Modul Routing & Rekomendasi Spasial untuk SIJAGO JABAR
//
// Aturan rute (revisi):
//  - Geometri rute HANYA dari OSRM Route API jalan raya asli (overview=full, geojson, alternatives=true, steps=true).
//  - TIDAK ada rute garis lurus / rute alternatif karangan. Jika OSRM gagal: routes = [] dan source = 'gagal'.
//  - "Alternatif 1/2" hanya ada bila OSRM benar-benar mengembalikan routes.length > 1.
//  - Peringkat pos damkar / RS = waktu tempuh jalan raya (OSRM Table API) atas 5 kandidat Haversine terdekat.
//  - Standar radius jangkauan: Mako <= 10 km, Pos <= 5 km (jarak garis lurus).
// ================================================================

window.EmergencyRoutingEngine = (function () {
  'use strict';

  // ----------------------------------------------------------------
  // 1. hitungHaversine(lat1, lon1, lat2, lon2)
  //    Hitung jarak garis lurus dalam km menggunakan formula Haversine
  // ----------------------------------------------------------------
  function hitungHaversine(lat1, lon1, lat2, lon2) {
    var R = 6371; // Radius bumi dalam km
    var dLat = _toRad(lat2 - lat1);
    var dLon = _toRad(lon2 - lon1);
    var a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(_toRad(lat1)) *
        Math.cos(_toRad(lat2)) *
        Math.sin(dLon / 2) *
        Math.sin(dLon / 2);
    var c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c; // jarak dalam km
  }

  function _toRad(deg) {
    return deg * (Math.PI / 180);
  }

  // ----------------------------------------------------------------
  // 2. estimasiETA(jarakKm, trafficFactor)
  //    Hitung ETA dalam menit berdasarkan kecepatan rata-rata damkar
  // ----------------------------------------------------------------
  function estimasiETA(jarakKm, trafficFactor) {
    if (trafficFactor === undefined || trafficFactor === null) {
      trafficFactor = 1.0;
    }
    // Jika jarak < 5km → 40 km/h, jika > 5km → 55 km/h
    var kecepatan = jarakKm < 5 ? 40 : 55;
    // Waktu dasar dalam jam
    var waktuJam = jarakKm / kecepatan;
    // Waktu dalam menit dengan traffic factor
    var totalMenit = waktuJam * 60 * trafficFactor;
    var menit = Math.floor(totalMenit);
    var detik = Math.round((totalMenit - menit) * 60);
    if (detik === 60) {
      menit += 1;
      detik = 0;
    }
    var label = menit + ' mnt ' + detik + ' dtk';
    return { menit: totalMenit, label: label };
  }

  // ----------------------------------------------------------------
  // 3. getPeakHourFactor()
  //    Cek jam sekarang WIB (UTC+7) dan return traffic factor
  // ----------------------------------------------------------------
  function getPeakHourFactor() {
    var now = new Date();
    // Konversi ke WIB (UTC+7)
    var utc = now.getTime() + now.getTimezoneOffset() * 60000;
    var wib = new Date(utc + 7 * 3600000);
    var jam = wib.getHours();
    var menit = wib.getMinutes();
    var totalMenit = jam * 60 + menit;

    // 06:30 - 09:00 → pagi macet
    var pagi_start = 6 * 60 + 30;  // 390
    var pagi_end   = 9 * 60;       // 540

    // 11:30 - 13:30 → siang ramai
    var siang_start = 11 * 60 + 30; // 690
    var siang_end   = 13 * 60 + 30; // 810

    // 16:00 - 19:00 → sore macet
    var sore_start = 16 * 60; // 960
    var sore_end   = 19 * 60; // 1140

    if (totalMenit >= pagi_start && totalMenit < pagi_end) {
      return { factor: 1.6, label: 'Macet', color: '#ef4444' };
    } else if (totalMenit >= siang_start && totalMenit < siang_end) {
      return { factor: 1.3, label: 'Padat', color: '#f59e0b' };
    } else if (totalMenit >= sore_start && totalMenit < sore_end) {
      return { factor: 1.8, label: 'Macet', color: '#ef4444' };
    } else {
      return { factor: 1.0, label: 'Lancar', color: '#10b981' };
    }
  }

  // ----------------------------------------------------------------
  // Helper: Ekstraksi koordinat & properti fleksibel (MySQL & JSON/OSM)
  // ----------------------------------------------------------------
  function extractCoords(item) {
    if (!item) return { lat: 0, lon: 0 };
    var rLat = item.latitude !== undefined ? item.latitude : (item.lat !== undefined ? item.lat : (item.latitud !== undefined ? item.latitud : (item.center ? item.center.lat : 0)));
    var rLon = item.longitude !== undefined ? item.longitude : (item.lng !== undefined ? item.lng : (item.lon !== undefined ? item.lon : (item.long !== undefined ? item.long : (item.center ? item.center.lon : 0))));
    var lat = parseFloat(rLat);
    var lon = parseFloat(rLon);
    return { lat: isNaN(lat) ? 0 : lat, lon: isNaN(lon) ? 0 : lon };
  }

  function extractName(item, defaultName) {
    if (!item) return defaultName || '';
    var raw = item.nama_pos || item.nama || item.name || item.pos || '';
    if (raw) return String(raw).trim();
    return defaultName || '';
  }

  function extractCity(item) {
    if (!item) return '';
    return item.kota || item.kabupaten || item.kab_kota || item.city || item.region || '';
  }

  // ----------------------------------------------------------------
  // 4. async fetchOSRMRoute(fromLat, fromLon, toLat, toLon, alternatives)
  //    Fetch rute dari OSRM public API dengan timeout maksimal 3 detik
  // ----------------------------------------------------------------
  var OSRM_BASE = 'https://router.project-osrm.org';

  // GET JSON OSRM dengan timeout + ulang. null = gagal (tidak ada data pengganti).
  async function osrmGet(url, timeoutMs, retries) {
    retries = retries || 0;
    for (var attempt = 0; attempt <= retries; attempt++) {
      var controller = new AbortController();
      var timeoutId = setTimeout(function () { controller.abort(); }, timeoutMs || 6000);
      try {
        var response = await fetch(url, { signal: controller.signal });
        if (response.ok) {
          var data = await response.json();
          if (data && data.code === 'Ok') return data;
        }
      } catch (err) {
        /* timeout / jaringan: coba lagi */
      } finally {
        clearTimeout(timeoutId);
      }
      if (attempt < retries) await new Promise(function (r) { setTimeout(r, 700); });
    }
    return null;
  }

  async function fetchOSRMRoute(fromLat, fromLon, toLat, toLon, alternatives) {
    if (alternatives === undefined) alternatives = true;
    var url =
      OSRM_BASE + '/route/v1/driving/' +
      fromLon + ',' + fromLat + ';' +
      toLon + ',' + toLat +
      '?overview=full&geometries=geojson&alternatives=' + (alternatives ? 'true' : 'false') + '&steps=true';

    var data = await osrmGet(url, 8000, 1);
    if (!data || !data.routes || data.routes.length === 0) return null;

    var result = [];
    data.routes.slice(0, 3).forEach(function (r) {
      // lewati jalur identik dengan yang sudah ada
      var dup = result.some(function (u) {
        return Math.abs(u.distance_m - r.distance) < 1 && Math.abs(u.duration_s - r.duration) < 1;
      });
      if (dup) return;
      result.push({
        distance_m: r.distance,
        duration_s: r.duration,
        geometry: r.geometry,
        summary: r.legs && r.legs[0] ? r.legs[0].summary : ''
      });
    });
    return result;
  }

  // OSRM Table API: durasi & jarak jalan dari BANYAK titik asal ke SATU tujuan (dalam satu permintaan).
  // Mengembalikan array {duration_s, distance_m} sesuai urutan `sources`, atau null jika gagal.
  async function osrmTableToTarget(targetLat, targetLon, sources) {
    if (!sources || sources.length === 0) return [];
    var coords = [targetLon + ',' + targetLat].concat(sources.map(function (c) { return c.lon + ',' + c.lat; })).join(';');
    var src = sources.map(function (_, i) { return i + 1; }).join(';');
    var url = OSRM_BASE + '/table/v1/driving/' + coords + '?sources=' + src + '&destinations=0&annotations=duration,distance';
    var data = await osrmGet(url, 6000, 1);
    if (!data || !data.durations || !data.distances) return null;
    return sources.map(function (_, i) {
      var sec = data.durations[i] && data.durations[i][0];
      var m = data.distances[i] && data.distances[i][0];
      return (sec == null || m == null) ? null : { duration_s: sec, distance_m: m };
    });
  }

  // ----------------------------------------------------------------
  // 5. async getRoutes(fromLat, fromLon, toLat, toLon)
  //    Fungsi routing utama: hanya OSRM (tanpa rute garis lurus / alternatif karangan)
  // ----------------------------------------------------------------
  async function getRoutes(fromLat, fromLon, toLat, toLon) {
    var trafficInfo = getPeakHourFactor();
    var osrmRoutes = await fetchOSRMRoute(fromLat, fromLon, toLat, toLon, true);

    // OSRM gagal: TIDAK membuat garis lurus / rute karangan.
    if (!osrmRoutes || osrmRoutes.length === 0) {
      return { routes: [], trafficInfo: trafficInfo, source: 'gagal', error: 'Server OSRM tidak merespons' };
    }

    var routes = osrmRoutes.map(function (r) {
      var distKm = r.distance_m / 1000;
      var durMinWithTraffic = (r.duration_s / 60) * trafficInfo.factor;
      var menit = Math.floor(durMinWithTraffic);
      var detik = Math.round((durMinWithTraffic - menit) * 60);
      if (detik === 60) { menit += 1; detik = 0; }
      return {
        distance_km: parseFloat(distKm.toFixed(2)),
        duration_min: parseFloat(durMinWithTraffic.toFixed(2)),
        coordinates: r.geometry.coordinates, // [[lon, lat], ...] jalan raya asli
        trafficFactor: trafficInfo.factor,
        trafficInfo: trafficInfo,
        etaLabel: menit + ' mnt ' + detik + ' dtk',
        summary: r.summary || 'OSRM'
      };
    });
    routes.sort(function (a, b) { return a.duration_min - b.duration_min; });
    return { routes: routes, trafficInfo: trafficInfo, source: 'osrm' };
  }

  // ----------------------------------------------------------------
  // 6. async findNearestDamkar(fireLatLng, damkarList, limit)
  //    Cari pos damkar terdekat berdasarkan jarak + ETA nyata
  // ----------------------------------------------------------------
  function formatEta(durMin) {
    var m = Math.floor(durMin);
    var d = Math.round((durMin - m) * 60);
    if (d === 60) { m += 1; d = 0; }
    return m + ' mnt ' + d + ' dtk';
  }

  async function findNearestDamkar(fireLatLng, damkarList, limit) {
    if (limit === undefined) limit = 5;
    try {
      var fCoords = extractCoords(fireLatLng);
      var fireLat = fCoords.lat;
      var fireLon = fCoords.lon;
      var trafficInfo = getPeakHourFactor();

      if (!damkarList || !Array.isArray(damkarList) || damkarList.length === 0) return [];

      // 1) 5 kandidat terdekat menurut Haversine
      var withDist = damkarList.map(function (d, idx) {
        var c = extractCoords(d);
        var nama = extractName(d, 'Pos Damkar #' + (idx + 1));
        var kota = extractCity(d);
        var tipe = d.tipe ? (String(d.tipe).toLowerCase() === 'mako' ? 'Mako' : 'Pos') : (/mako/i.test(nama) ? 'Mako' : 'Pos');
        var jarak = (c.lat !== 0 && c.lon !== 0) ? hitungHaversine(fireLat, fireLon, c.lat, c.lon) : 999999;
        var eta = estimasiETA(jarak, trafficInfo.factor);
        return Object.assign({}, d, {
          id: d.id !== undefined ? d.id : ('pos_' + (idx + 1)),
          latitude: c.lat, longitude: c.lon, lat: c.lat, lon: c.lon,
          name: nama, nama_pos: nama, city: kota, kota: kota, tipe: tipe,
          jarak_lurus_km: parseFloat(jarak.toFixed(2)),
          jarak_km: parseFloat(jarak.toFixed(2)),
          eta_min: parseFloat(eta.menit.toFixed(2)),
          etaLabel: eta.label,
          etaSource: 'estimasi'
        });
      }).filter(function (d) {
        return d.latitude !== 0 && d.longitude !== 0 && !isNaN(d.jarak_km) && d.jarak_km < 99999;
      });
      withDist.sort(function (a, b) { return a.jarak_lurus_km - b.jarak_lurus_km; });
      var kandidat = withDist.slice(0, Math.max(limit, 5));

      // 2) durasi & jarak JALAN RAYA ke seluruh kandidat dalam satu permintaan OSRM Table
      var table = await osrmTableToTarget(fireLat, fireLon, kandidat.map(function (d) { return { lat: d.lat, lon: d.lon }; }));
      if (table) {
        kandidat = kandidat.map(function (d, i) {
          var t = table[i];
          if (!t) return null;
          var durMin = (t.duration_s / 60) * trafficInfo.factor;
          return Object.assign({}, d, {
            jarak_km: parseFloat((t.distance_m / 1000).toFixed(2)),
            eta_min: parseFloat(durMin.toFixed(2)),
            etaLabel: formatEta(durMin),
            etaSource: 'osrm',
            _sec: t.duration_s
          });
        }).filter(Boolean);
        // 3) peringkat = waktu tempuh jalan raya tercepat
        kandidat.sort(function (a, b) { return a._sec - b._sec; });
      }
      // Jika OSRM gagal: urutan Haversine dipertahankan dan semua baris ditandai etaSource = 'estimasi'
      // (tidak dicampur dengan angka OSRM).

      return kandidat.slice(0, limit).map(function (d, i) {
        return Object.assign({}, d, { rank: i + 1 });
      });
    } catch (err) {
      console.warn('[RoutingEngine] Error in findNearestDamkar:', err);
      return [];
    }
  }

  // #1 = RS terdekat berdasarkan waktu tempuh jalan raya; sisanya diurutkan menurut waktu tempuh,
  // dengan Puskesmas & Klinik terdekat dijamin ikut tampil (dataset didominasi Rumah Sakit).
  async function findNearestFaskes(fromLatLng, faskesList, limit) {
    if (limit === undefined) limit = 5;
    try {
      var fCoords = extractCoords(fromLatLng);
      var fromLat = fCoords.lat;
      var fromLon = fCoords.lon;
      var trafficInfo = getPeakHourFactor();

      if (!faskesList || !Array.isArray(faskesList) || faskesList.length === 0) return [];

      var withDist = faskesList.map(function (f, idx) {
        var c = extractCoords(f);
        var nama = extractName(f, 'Fasilitas Kesehatan #' + (idx + 1));
        var kat = String(f.kategori || '').toLowerCase();
        var type = f.type || (kat === 'rumah sakit' ? 'hospital' : kat === 'puskesmas' ? 'puskesmas' : kat === 'klinik' ? 'clinic' :
          (f.amenity === 'hospital' ? 'hospital' : (nama.toLowerCase().indexOf('puskesmas') >= 0 ? 'puskesmas' : 'clinic')));
        var tier = f.tier || (type === 'hospital' ? 1 : (type === 'puskesmas' ? 2 : 3));
        var hasIGD = f.hasIGD !== undefined ? Boolean(f.hasIGD) : (tier === 1);
        var jarak = (c.lat !== 0 && c.lon !== 0) ? hitungHaversine(fromLat, fromLon, c.lat, c.lon) : 999999;
        var eta = estimasiETA(jarak, trafficInfo.factor);
        return Object.assign({}, f, {
          id: f.id !== undefined ? f.id : ('faskes_' + (idx + 1)),
          lat: c.lat, lon: c.lon, latitude: c.lat, longitude: c.lon,
          name: nama, type: type, tier: tier, hasIGD: hasIGD,
          jarak_lurus_km: parseFloat(jarak.toFixed(2)),
          jarak_km: parseFloat(jarak.toFixed(2)),
          eta_min: parseFloat(eta.menit.toFixed(2)),
          etaLabel: eta.label,
          etaSource: 'estimasi'
        });
      }).filter(function (f) {
        return f.lat !== 0 && f.lon !== 0 && !isNaN(f.jarak_km) && f.jarak_km < 99999;
      });
      withDist.sort(function (a, b) { return a.jarak_lurus_km - b.jarak_lurus_km; });

      // kandidat: 3 RS + 2 Puskesmas + 2 Klinik terdekat (menurut Haversine)
      function ambil(type, n) { return withDist.filter(function (f) { return f.type === type; }).slice(0, n); }
      var kandidat = ambil('hospital', 3).concat(ambil('puskesmas', 2), ambil('clinic', 2));
      if (kandidat.length === 0) kandidat = withDist.slice(0, 5);

      var table = await osrmTableToTarget(fromLat, fromLon, kandidat.map(function (f) { return { lat: f.lat, lon: f.lon }; }));
      if (table) {
        kandidat = kandidat.map(function (f, i) {
          var t = table[i];
          if (!t) return null;
          var durMin = (t.duration_s / 60) * trafficInfo.factor;
          return Object.assign({}, f, {
            jarak_km: parseFloat((t.distance_m / 1000).toFixed(2)),
            eta_min: parseFloat(durMin.toFixed(2)),
            etaLabel: formatEta(durMin),
            etaSource: 'osrm',
            _sec: t.duration_s
          });
        }).filter(Boolean);
        kandidat.sort(function (a, b) { return a._sec - b._sec; });
      }

      // susun: RS tercepat jadi #1, lalu sisanya menurut waktu/jarak, Puskesmas & Klinik terdekat dijamin ikut
      var rsPertama = kandidat.filter(function (f) { return f.type === 'hospital'; })[0] || kandidat[0];
      var sisa = kandidat.filter(function (f) { return f !== rsPertama; });
      var dijamin = ['puskesmas', 'clinic'].map(function (t) {
        return sisa.filter(function (f) { return f.type === t; })[0];
      }).filter(Boolean);
      var lain = sisa.filter(function (f) { return dijamin.indexOf(f) < 0; });
      var hasil = [rsPertama].concat(dijamin.concat(lain).slice(0, Math.max(0, limit - 1)));
      hasil = [hasil[0]].concat(hasil.slice(1).sort(function (a, b) {
        return (a._sec !== undefined && b._sec !== undefined) ? a._sec - b._sec : a.jarak_km - b.jarak_km;
      }));

      return hasil.slice(0, limit).map(function (f, i) {
        return Object.assign({}, f, { rank: i + 1 });
      });
    } catch (err) {
      console.warn('[RoutingEngine] Error in findNearestFaskes:', err);
      return [];
    }
  }

  // ----------------------------------------------------------------
  // STANDAR RADIUS JANGKAUAN OPERASIONAL (jarak garis lurus)
  //   Mako Damkar <= 10 km | Pos Damkar <= 5 km
  // ----------------------------------------------------------------
  var RADIUS_STANDAR = { Mako: 10, Pos: 5 };
  var STANDAR_TEXT = 'Standar Jangkauan: Mako ≤ 10 km | Pos ≤ 5 km';

  // Kategori rentang jarak (garis lurus):
  //   Dekat  : <= 3 km                       -> respons sangat cepat
  //   Sedang : > 3 km s.d. batas standar     -> dalam jangkauan standar (Pos <= 5 km, Mako <= 10 km)
  //   Jauh   : > batas standar               -> di luar jangkauan ideal
  // tipe 'Faskes' (tanpa standar radius) memakai batas 10 km sebagai acuan evakuasi.
  var RANGE_NEAR_KM = 3;
  var RANGE_LIMIT = { Mako: 10, Pos: 5, Faskes: 10 };

  function kategoriJarak(tipe, jarakKm) {
    var batas = RANGE_LIMIT[tipe] || RANGE_LIMIT.Pos;
    if (jarakKm <= RANGE_NEAR_KM) return { kategori: 'Dekat', batas_km: batas, aturan: '<= ' + RANGE_NEAR_KM + ' km', keterangan: 'respons sangat cepat' };
    if (jarakKm <= batas) return { kategori: 'Sedang', batas_km: batas, aturan: '> ' + RANGE_NEAR_KM + ' km s.d. ' + batas + ' km', keterangan: 'dalam jangkauan standar' };
    return { kategori: 'Jauh', batas_km: batas, aturan: '> ' + batas + ' km', keterangan: 'di luar jangkauan ideal' };
  }

  // Orientasi kendaraan dari titik a -> b ([lat, lng]). Emoji 🚒/🚑 secara bawaan menghadap KIRI,
  // sehingga saat bergerak ke kanan/timur harus dibalik (scaleX(-1)). facing: 'left' (bawaan) atau 'right'.
  function hitungOrientasiKendaraan(a, b, state, facing) {
    state = state || { movingRight: true, tilt: 0 };
    var dx = (b[1] - a[1]) * Math.cos(((a[0] + b[0]) / 2) * Math.PI / 180);
    var dy = b[0] - a[0];
    if (Math.sqrt(dx * dx + dy * dy) < 1e-9) return { movingRight: state.movingRight, tilt: state.tilt, flip: state.flip, transform: state.transform };
    var mostlyVertical = Math.abs(dx) < Math.abs(dy) * 0.35;
    var movingRight = mostlyVertical ? state.movingRight : dx >= 0;
    var ang = Math.atan2(-dy, dx) * 180 / Math.PI;
    var tilt = movingRight ? ang : ang - (ang > 0 ? 180 : -180);
    tilt = Math.max(-30, Math.min(30, tilt));
    var flip = (facing || 'left') === 'left' ? movingRight : !movingRight;
    return {
      movingRight: movingRight, tilt: tilt, flip: flip,
      transform: 'rotate(' + tilt.toFixed(1) + 'deg) scaleX(' + (flip ? -1 : 1) + ')'
    };
  }

  // Status satu pos (tipe 'Mako' | 'Pos') terhadap titik yang berjarak jarakKm
  function hitungStatusJangkauan(tipe, jarakKm) {
    var t = tipe === 'Mako' ? 'Mako' : 'Pos';
    var batas = RADIUS_STANDAR[t];
    if (jarakKm <= batas) {
      return { dalam: true, tipe: t, jarak_km: jarakKm, batas_km: batas,
        status: 'DALAM JANGKAUAN',
        keterangan: 'Dalam jangkauan ' + t + ' (' + jarakKm.toFixed(1) + ' km dari batas maksimal ' + batas + ' km)' };
    }
    var lebih = jarakKm - batas;
    return { dalam: false, tipe: t, jarak_km: jarakKm, batas_km: batas, lebih_km: lebih,
      status: 'DI LUAR JANGKAUAN',
      keterangan: 'Di luar jangkauan ' + t + ' (' + jarakKm.toFixed(1) + ' km — melebihi batas ' + batas + ' km sebesar +' + lebih.toFixed(1) + ' km)' };
  }

  // Status titik terhadap seluruh daftar pos: pos terdekat menentukan; titik tetap "dalam jangkauan"
  // bila ada pos/Mako lain yang radiusnya menjangkau titik tersebut.
  function cekJangkauan(lat, lon, posList) {
    var terdekat = null, penjangkau = [];
    (posList || []).forEach(function (p, idx) {
      var c = extractCoords(p);
      if (c.lat === 0 || c.lon === 0) return;
      var nama = extractName(p, 'Pos Damkar #' + (idx + 1));
      var tipe = p.tipe ? (String(p.tipe).toLowerCase() === 'mako' ? 'Mako' : 'Pos') : (/mako/i.test(nama) ? 'Mako' : 'Pos');
      var km = hitungHaversine(lat, lon, c.lat, c.lon);
      var item = { pos: p, nama: nama, tipe: tipe, km: km };
      if (!terdekat || km < terdekat.km) terdekat = item;
      if (km <= RADIUS_STANDAR[tipe]) penjangkau.push(item);
    });
    if (!terdekat) return null;
    var sendiri = hitungStatusJangkauan(terdekat.tipe, terdekat.km);
    if (sendiri.dalam) return Object.assign({ pos_terdekat: terdekat.nama }, sendiri);
    if (penjangkau.length) {
      penjangkau.sort(function (a, b) { return (RADIUS_STANDAR[b.tipe] - b.km) - (RADIUS_STANDAR[a.tipe] - a.km); });
      var c = penjangkau[0];
      var st = hitungStatusJangkauan(c.tipe, c.km);
      st.keterangan += ' — ' + c.nama;
      return Object.assign({ pos_terdekat: terdekat.nama, dijangkau_oleh: c.nama }, st);
    }
    sendiri.keterangan += ' — ' + terdekat.nama;
    return Object.assign({ pos_terdekat: terdekat.nama }, sendiri);
  }

  // ----------------------------------------------------------------
  // 8. renderRoutePolylines(map, routesData, activeRouteIdx)
  //    Render polyline rute di peta Leaflet
  // ----------------------------------------------------------------
  function renderRoutePolylines(map, routesData, activeRouteIdx) {
    if (activeRouteIdx === undefined) activeRouteIdx = 0;

    // Hapus layer lama
    clearAllRoutes(map);

    if (!routesData || !routesData.routes || routesData.routes.length === 0) return;

    window._routeLayers = [];
    window._routesDataCache = routesData;
    window._activeRouteIdx = activeRouteIdx;

    var styleConfig = [
      { color: '#06b6d4', weight: 6, opacity: 0.9, dashArray: null },   // aktif: cyan
      { color: '#f59e0b', weight: 4, opacity: 0.5, dashArray: '8,6' }, // alt 1: amber
      { color: '#94a3b8', weight: 3, opacity: 0.4, dashArray: '8,6' }  // alt 2: slate
    ];

    routesData.routes.forEach(function (route, idx) {
      var isActive = idx === activeRouteIdx;
      var styleIdx = isActive ? 0 : (idx <= 1 ? 1 : 2);
      if (!isActive) {
        styleIdx = idx < activeRouteIdx ? idx + 1 : idx;
        styleIdx = Math.min(styleIdx, 2);
        if (styleIdx === 0) styleIdx = 1;
      }
      var style = styleConfig[Math.min(isActive ? 0 : idx, styleConfig.length - 1)];

      // Konversi koordinat OSRM [lon,lat] → Leaflet [lat,lon]
      var latlngs = (route.coordinates || []).map(function (c) {
        return [c[1], c[0]];
      });

      if (latlngs.length < 2) return;

      var polylineOpts = {
        color: style.color,
        weight: style.weight,
        opacity: style.opacity
      };
      if (style.dashArray) {
        polylineOpts.dashArray = style.dashArray;
      }

      var polyline = L.polyline(latlngs, polylineOpts);

      // Closure untuk idx
      (function (routeIdx) {
        polyline.on('click', function () {
          setActiveRoute(map, window._routesDataCache, routeIdx);
        });
      })(idx);

      polyline.addTo(map);
      window._routeLayers.push(polyline);
    });

    // Fit bounds ke rute aktif
    if (window._routeLayers[activeRouteIdx]) {
      try {
        map.fitBounds(window._routeLayers[activeRouteIdx].getBounds(), { padding: [40, 40] });
      } catch (e) {
        console.warn('[Routing] fitBounds error:', e);
      }
    }

    // Jalankan animasi armada kendaraan di rute aktif
    var activeRouteObj = routesData.routes[activeRouteIdx];
    if (activeRouteObj && activeRouteObj.coordinates && activeRouteObj.coordinates.length > 1) {
      var activeLatlngs = activeRouteObj.coordinates.map(function(c) { return [c[1], c[0]]; });
      animateVehicleAlongRoute(map, activeLatlngs, true);
    }
  }

  // ----------------------------------------------------------------
  // 9. setActiveRoute(map, routesData, idx)
  //    Update style semua polyline, set rute aktif
  // ----------------------------------------------------------------
  function setActiveRoute(map, routesData, idx) {
    if (!window._routeLayers || window._routeLayers.length === 0) return;

    var styleAktif  = { color: '#06b6d4', weight: 6, opacity: 0.9, dashArray: null };
    var styleAlt1   = { color: '#f59e0b', weight: 4, opacity: 0.5, dashArray: '8,6' };
    var styleAlt2   = { color: '#94a3b8', weight: 3, opacity: 0.4, dashArray: '8,6' };

    window._routeLayers.forEach(function (polyline, i) {
      if (i === idx) {
        polyline.setStyle({
          color: styleAktif.color,
          weight: styleAktif.weight,
          opacity: styleAktif.opacity,
          dashArray: null
        });
        polyline.bringToFront();
      } else {
        var altStyle = (i === 1 || (i === 0 && idx !== 0)) ? styleAlt1 : styleAlt2;
        // Assign style berdasarkan posisi relatif
        var altIdx = i < idx ? i : i - 1;
        altStyle = altIdx === 0 ? styleAlt1 : styleAlt2;
        polyline.setStyle({
          color: altStyle.color,
          weight: altStyle.weight,
          opacity: altStyle.opacity,
          dashArray: altStyle.dashArray
        });
      }
    });

    window._activeRouteIdx = idx;
    window._routesDataCache = routesData;

    // Fit bounds ke rute aktif
    if (window._routeLayers[idx]) {
      try {
        map.fitBounds(window._routeLayers[idx].getBounds(), { padding: [40, 40] });
      } catch (e) {
        console.warn('[Routing] fitBounds error:', e);
      }
    }

    // Perbarui animasi kendaraan ke rute terpilih
    if (routesData && routesData.routes && routesData.routes[idx]) {
      var rObj = routesData.routes[idx];
      if (rObj.coordinates && rObj.coordinates.length > 1) {
        var newLatlngs = rObj.coordinates.map(function(c) { return [c[1], c[0]]; });
        animateVehicleAlongRoute(map, newLatlngs, true);
      }
    }

    // Trigger custom event
    try {
      var event = new CustomEvent('routeChanged', { detail: { idx: idx } });
      window.dispatchEvent(event);
    } catch (e) {
      console.warn('[Routing] CustomEvent error:', e);
    }
  }

  // ----------------------------------------------------------------
  // 10. animateVehicleAlongRoute(map, latlngs, isDamkar)
  //     Animasi pergerakan armada damkar / ambulans di sepanjang rute
  // ----------------------------------------------------------------
  function animateVehicleAlongRoute(map, latlngs, isDamkar) {
    if (window._animatedVehicleInterval) {
      clearInterval(window._animatedVehicleInterval);
      window._animatedVehicleInterval = null;
    }
    if (window._animatedVehicleMarker) {
      try { map.removeLayer(window._animatedVehicleMarker); } catch(e){}
      window._animatedVehicleMarker = null;
    }
    if (!map || !latlngs || latlngs.length < 2) return;

    var emoji = isDamkar ? '🚒' : '🚑';
    var cls = isDamkar ? 'vehicle-damkar' : 'vehicle-ambulance';
    var icon = L.divIcon({
      className: '',
      html: '<div class="vehicle-anim-marker ' + cls + '">' + emoji + '</div>',
      iconSize: [32, 32],
      iconAnchor: [16, 16]
    });

    // Interpolasi titik-titik koordinat agar pergerakan mulus
    var smoothPoints = [];
    for (var i = 0; i < latlngs.length - 1; i++) {
      var p1 = latlngs[i];
      var p2 = latlngs[i + 1];
      var steps = 8;
      for (var s = 0; s < steps; s++) {
        var t = s / steps;
        smoothPoints.push([
          p1[0] + (p2[0] - p1[0]) * t,
          p1[1] + (p2[1] - p1[1]) * t
        ]);
      }
    }
    smoothPoints.push(latlngs[latlngs.length - 1]);

    var curStep = 0;
    var startPos = smoothPoints[0];
    window._animatedVehicleMarker = L.marker(startPos, { icon: icon, zIndexOffset: 3000 }).addTo(map);
    window._animatedVehicleMarker.bindTooltip(
      (isDamkar ? '🚒 Armada Siaga Meluncur' : '🚑 Evakuasi Medis') + ' • Menuju Lokasi',
      { permanent: false, direction: 'top', offset: [0, -18] }
    );

    var orient = { movingRight: true, tilt: 0 };
    var facing = window.VEHICLE_EMOJI_FACES || 'left';   // arah hadap bawaan emoji; ubah ke 'right' bila tampak mundur
    var look = 4;                                         // intip beberapa titik ke depan untuk menentukan arah

    function terapkanOrientasi() {
      var a = smoothPoints[curStep];
      var b = smoothPoints[Math.min(curStep + look, smoothPoints.length - 1)];
      orient = hitungOrientasiKendaraan(a, b, orient, facing);
      var el = window._animatedVehicleMarker && window._animatedVehicleMarker.getElement();
      var node = el && el.querySelector('.vehicle-anim-marker');
      if (node && orient.transform) node.style.transform = orient.transform;
    }
    terapkanOrientasi();   // arah awal sebelum frame pertama

    window._animatedVehicleInterval = setInterval(function () {
      if (!window._animatedVehicleMarker || !map) {
        clearInterval(window._animatedVehicleInterval);
        return;
      }
      curStep = (curStep + 1) % smoothPoints.length;
      window._animatedVehicleMarker.setLatLng(smoothPoints[curStep]);
      terapkanOrientasi();
    }, 120);
  }

  // ----------------------------------------------------------------
  // 11. clearAllRoutes(map)
  //     Hapus semua polyline rute dan animasi dari peta
  // ----------------------------------------------------------------
  function clearAllRoutes(map) {
    if (window._animatedVehicleInterval) {
      clearInterval(window._animatedVehicleInterval);
      window._animatedVehicleInterval = null;
    }
    if (window._animatedVehicleMarker) {
      try {
        if (map) map.removeLayer(window._animatedVehicleMarker);
      } catch (e) {}
      window._animatedVehicleMarker = null;
    }

    if (window._routeLayers && window._routeLayers.length > 0) {
      window._routeLayers.forEach(function (layer) {
        try {
          if (map && layer) map.removeLayer(layer);
        } catch (e) {
          console.warn('[Routing] removeLayer error:', e);
        }
      });
    }
    window._routeLayers = [];
    window._activeRouteIdx = 0;
    window._routesDataCache = null;
  }

  // ----------------------------------------------------------------
  // 11. renderFireMarker(map, lat, lon)
  //     Tambah marker titik kebakaran dengan animasi pulse
  // ----------------------------------------------------------------
  function renderFireMarker(map, lat, lon) {
    // Hapus marker api lama
    if (window._fireMarker) {
      try {
        map.removeLayer(window._fireMarker);
      } catch (e) {
        console.warn('[Routing] removeLayer fireMarker error:', e);
      }
      window._fireMarker = null;
    }

    var fireIcon = L.divIcon({
      className: '',
      html: '<div class="fire-marker"><span>🔥</span></div>',
      iconSize: [44, 44],
      iconAnchor: [22, 22],
      popupAnchor: [0, -24]
    });

    var marker = L.marker([lat, lon], { icon: fireIcon, zIndexOffset: 1000 });
    marker.addTo(map);
    window._fireMarker = marker;
    return marker;
  }

  // ----------------------------------------------------------------
  // 12. generateRouteCard(route, idx, isActive)
  //     Return HTML string untuk satu kartu rute
  // ----------------------------------------------------------------
  function generateRouteCard(route, idx, isActive) {
    var trafficInfo = route.trafficInfo || getPeakHourFactor();
    var badgeColor = trafficInfo.color || '#10b981';
    var badgeLabel = trafficInfo.label || 'Lancar';
    var routeNum = idx + 1;
    var distText = route.distance_km ? route.distance_km.toFixed(1) + ' km' : '—';
    var etaText = route.etaLabel || '—';
    var activeClass = isActive ? ' active' : '';
    var sourceBadge = '<span class="route-source-badge osrm">OSRM</span>';

    return (
      '<div class="route-option' + activeClass + '" data-route-idx="' + idx + '">' +
        '<div class="route-option-header">' +
          '<span class="route-number">Rute ' + routeNum + '</span>' +
          sourceBadge +
          '<span class="traffic-badge" style="background:' + badgeColor + '">' + badgeLabel + '</span>' +
        '</div>' +
        '<div class="route-option-body">' +
          '<div class="route-stat">' +
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7z"/></svg>' +
            '<span>' + distText + '</span>' +
          '</div>' +
          '<div class="route-stat">' +
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>' +
            '<span>' + etaText + '</span>' +
          '</div>' +
        '</div>' +
      '</div>'
    );
  }

  // ----------------------------------------------------------------
  // 13. generateDamkarCard(damkar, rank)
  //     Return HTML string untuk kartu rekomendasi Pos/Mako Damkar
  // ----------------------------------------------------------------
  function generateDamkarCard(damkar, rank) {
    var rankClass = rank === 1 ? 'rank-first' : (rank === 2 ? 'rank-second' : 'rank-third');
    var rankEmoji = rank === 1 ? '🥇' : (rank === 2 ? '🥈' : '🥉');
    var rankDisplay = rank <= 3 ? rankEmoji : '#' + rank;
    var distText = damkar.jarak_km ? damkar.jarak_km.toFixed(2) + ' km' : '—';
    var etaText = damkar.etaLabel || '—';
    var namaText = damkar.name || damkar.nama || 'Pos Damkar';
    var kotaText = damkar.city || damkar.kota || '';

    return (
      '<div class="damkar-card recommendation-card" data-damkar-id="' + (damkar.id || '') + '">' +
        '<div class="card-rank-badge ' + rankClass + '">' + rankDisplay + '</div>' +
        '<div class="card-content">' +
          '<div class="card-header">' +
            '<div class="card-icon damkar-icon">🚒</div>' +
            '<div class="card-title-wrap">' +
              '<h4 class="card-title">' + _escapeHtml(namaText) + '</h4>' +
              (kotaText ? '<p class="card-subtitle">' + _escapeHtml(kotaText) + '</p>' : '') +
            '</div>' +
          '</div>' +
          '<div class="card-stats">' +
            '<div class="card-stat-item">' +
              '<span class="stat-icon">📍</span>' +
              '<span class="stat-label">Jarak</span>' +
              '<span class="stat-value">' + distText + '</span>' +
            '</div>' +
            '<div class="card-stat-item">' +
              '<span class="stat-icon">⏱️</span>' +
              '<span class="stat-label">ETA</span>' +
              '<span class="stat-value eta-value">' + etaText + '</span>' +
            '</div>' +
          '</div>' +
          '<div class="card-actions">' +
            '<button class="btn-tampilkan-rute btn-primary-sm" ' +
              'onclick="window.EmergencyRoutingEngine && window.EmergencyRoutingEngine.onTampilkanRuteDamkar && window.EmergencyRoutingEngine.onTampilkanRuteDamkar(\'' + _escapeHtml(String(damkar.id || '')) + '\')">' +
              '🗺️ Tampilkan Rute' +
            '</button>' +
          '</div>' +
        '</div>' +
      '</div>'
    );
  }

  // ----------------------------------------------------------------
  // 14. generateFaskesCard(faskes, rank)
  //     Return HTML string untuk kartu rekomendasi Faskes
  // ----------------------------------------------------------------
  function generateFaskesCard(faskes, rank) {
    var rankClass = rank === 1 ? 'rank-first' : (rank === 2 ? 'rank-second' : 'rank-third');
    var rankEmoji = rank === 1 ? '🥇' : (rank === 2 ? '🥈' : '🥉');
    var rankDisplay = rank <= 3 ? rankEmoji : '#' + rank;
    var distText = faskes.jarak_km ? faskes.jarak_km.toFixed(2) + ' km' : '—';
    var etaText = faskes.etaLabel || '—';
    var namaText = faskes.name || faskes.nama || 'Fasilitas Kesehatan';

    // Tier badge
    var tierBadge = '';
    var tierNum = faskes.tier || 3;
    if (tierNum === 1) {
      var igdBadge = faskes.hasIGD
        ? '<span class="tier-badge igd-badge">RS IGD</span>'
        : '<span class="tier-badge rs-badge">RS</span>';
      tierBadge = igdBadge;
    } else if (tierNum === 2) {
      tierBadge = '<span class="tier-badge puskesmas-badge">Puskesmas</span>';
    } else {
      tierBadge = '<span class="tier-badge klinik-badge">Klinik</span>';
    }

    var iconEmoji = tierNum === 1 ? '🏥' : (tierNum === 2 ? '🏨' : '🏪');
    var typeText = faskes.type || (tierNum === 1 ? 'Rumah Sakit' : (tierNum === 2 ? 'Puskesmas' : 'Klinik'));

    return (
      '<div class="faskes-card recommendation-card" data-faskes-id="' + (faskes.id || '') + '">' +
        '<div class="card-rank-badge ' + rankClass + '">' + rankDisplay + '</div>' +
        '<div class="card-content">' +
          '<div class="card-header">' +
            '<div class="card-icon faskes-icon">' + iconEmoji + '</div>' +
            '<div class="card-title-wrap">' +
              '<h4 class="card-title">' + _escapeHtml(namaText) + '</h4>' +
              '<p class="card-subtitle">' + _escapeHtml(typeText) + '</p>' +
            '</div>' +
            tierBadge +
          '</div>' +
          '<div class="card-stats">' +
            '<div class="card-stat-item">' +
              '<span class="stat-icon">📍</span>' +
              '<span class="stat-label">Jarak</span>' +
              '<span class="stat-value">' + distText + '</span>' +
            '</div>' +
            '<div class="card-stat-item">' +
              '<span class="stat-icon">⏱️</span>' +
              '<span class="stat-label">ETA</span>' +
              '<span class="stat-value eta-value">' + etaText + '</span>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>'
    );
  }

  // ----------------------------------------------------------------
  // Helper: escape HTML untuk mencegah XSS
  // ----------------------------------------------------------------
  function _escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  // ----------------------------------------------------------------
  // Public API
  // ----------------------------------------------------------------
  return {
    hitungHaversine:        hitungHaversine,
    estimasiETA:            estimasiETA,
    getPeakHourFactor:      getPeakHourFactor,
    fetchOSRMRoute:         fetchOSRMRoute,
    getRoutes:              getRoutes,
    osrmTableToTarget:      osrmTableToTarget,
    findNearestDamkar:      findNearestDamkar,
    findNearestFaskes:      findNearestFaskes,
    renderRoutePolylines:   renderRoutePolylines,
    setActiveRoute:         setActiveRoute,
    clearAllRoutes:         clearAllRoutes,
    RADIUS_STANDAR:         RADIUS_STANDAR,
    STANDAR_TEXT:           STANDAR_TEXT,
    hitungStatusJangkauan:  hitungStatusJangkauan,
    kategoriJarak:          kategoriJarak,
    hitungOrientasiKendaraan: hitungOrientasiKendaraan,
    cekJangkauan:           cekJangkauan,
    renderFireMarker:       renderFireMarker,
    generateRouteCard:      generateRouteCard,
    generateDamkarCard:     generateDamkarCard,
    generateFaskesCard:     generateFaskesCard,

    // Callback hook untuk tombol "Tampilkan Rute" di kartu damkar
    // Override dari luar: window.EmergencyRoutingEngine.onTampilkanRuteDamkar = function(damkar) {...}
    onTampilkanRuteDamkar: null
  };

})();

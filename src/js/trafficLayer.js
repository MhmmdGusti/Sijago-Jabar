/**
 * trafficLayer.js — SIJAGO JABAR Traffic Module
 * Browser-side vanilla JS, exposed as window.TrafficLayer
 */
window.TrafficLayer = (function () {
  'use strict';

  // ─────────────────────────────────────────────
  // 1. getConfig
  // ─────────────────────────────────────────────
  function getConfig() {
    const cfg = window.ENV_CONFIG || {};
    return {
      tomtomKey: cfg.TOMTOM_KEY || null,
      mapboxToken: cfg.MAPBOX_TOKEN || null,
    };
  }

  // ─────────────────────────────────────────────
  // 2. getPeakHourStatus
  // ─────────────────────────────────────────────
  function getPeakHourStatus() {
    // Current time in WIB (UTC+7)
    const now = new Date();
    const wibOffset = 7 * 60; // minutes
    const utcMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
    const wibMinutes = (utcMinutes + wibOffset) % (24 * 60);

    const toMin = (h, m) => h * 60 + m;

    // Pagi 06:30–09:00
    if (wibMinutes >= toMin(6, 30) && wibMinutes < toMin(9, 0)) {
      return { status: 'Macet', factor: 1.6, color: '#ef4444', emoji: '🔴' };
    }
    // Siang 11:30–13:30
    if (wibMinutes >= toMin(11, 30) && wibMinutes < toMin(13, 30)) {
      return { status: 'Padat', factor: 1.3, color: '#f59e0b', emoji: '🟡' };
    }
    // Sore 16:00–19:00
    if (wibMinutes >= toMin(16, 0) && wibMinutes < toMin(19, 0)) {
      return { status: 'Macet', factor: 1.8, color: '#ef4444', emoji: '🔴' };
    }
    // Malam 00:00–05:00
    if (wibMinutes >= toMin(0, 0) && wibMinutes < toMin(5, 0)) {
      return { status: 'Lancar', factor: 0.9, color: '#10b981', emoji: '🟢' };
    }
    // Lainnya
    return { status: 'Lancar', factor: 1.0, color: '#10b981', emoji: '🟢' };
  }

  // ─────────────────────────────────────────────
  // Internal helper: fetch with timeout
  // ─────────────────────────────────────────────
  function fetchWithTimeout(url, timeoutMs = 6000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    return fetch(url, { signal: controller.signal }).finally(() =>
      clearTimeout(timer)
    );
  }

  // ─────────────────────────────────────────────
  // Internal: OSRM fallback
  // ─────────────────────────────────────────────
  async function _osrmDuration(fromLat, fromLon, toLat, toLon) {
    const url =
      `https://router.project-osrm.org/route/v1/driving/` +
      `${fromLon},${fromLat};${toLon},${toLat}?overview=false`;
    const res = await fetchWithTimeout(url);
    if (!res.ok) throw new Error(`OSRM HTTP ${res.status}`);
    const data = await res.json();
    const route = data.routes && data.routes[0];
    if (!route) throw new Error('OSRM: no routes returned');
    return { duration: route.duration, distance: route.distance };
  }

  // ─────────────────────────────────────────────
  // 3. getETAWithTraffic
  // ─────────────────────────────────────────────
  async function getETAWithTraffic(fromLat, fromLon, toLat, toLon) {
    const { tomtomKey, mapboxToken } = getConfig();

    // ── Option A: TomTom ──
    if (tomtomKey) {
      try {
        const url =
          `https://api.tomtom.com/routing/1/calculateRoute/` +
          `${fromLat},${fromLon}:${toLat},${toLon}/json` +
          `?key=${tomtomKey}&traffic=true&travelMode=car`;
        const res = await fetchWithTimeout(url);
        if (!res.ok) throw new Error(`TomTom HTTP ${res.status}`);
        const data = await res.json();
        const summary = data.routes[0].summary;
        const duration_base_s =
          summary.travelTimeInSeconds - (summary.trafficDelayInSeconds || 0);
        const traffic_delay_s = summary.trafficDelayInSeconds || 0;
        const duration_total_s = summary.travelTimeInSeconds;
        return {
          duration_base_s,
          traffic_delay_s,
          duration_total_s,
          distance_m: summary.lengthInMeters,
          source: 'tomtom',
        };
      } catch (err) {
        console.warn('[TrafficLayer] TomTom failed, falling back:', err.message);
      }
    }

    // ── Option B: Mapbox ──
    if (mapboxToken) {
      try {
        const url =
          `https://api.mapbox.com/directions/v5/mapbox/driving-traffic/` +
          `${fromLon},${fromLat};${toLon},${toLat}` +
          `?access_token=${mapboxToken}&overview=false`;
        const res = await fetchWithTimeout(url);
        if (!res.ok) throw new Error(`Mapbox HTTP ${res.status}`);
        const data = await res.json();
        const route = data.routes[0];
        return {
          duration_base_s: route.duration,
          traffic_delay_s: 0,
          duration_total_s: route.duration,
          distance_m: route.distance,
          source: 'mapbox',
        };
      } catch (err) {
        console.warn('[TrafficLayer] Mapbox failed, falling back:', err.message);
      }
    }

    // ── Option C: OSRM + peak-hour factor ──
    try {
      const { duration, distance } = await _osrmDuration(fromLat, fromLon, toLat, toLon);
      const peak = getPeakHourStatus();
      const duration_total_s = Math.round(duration * peak.factor);
      const traffic_delay_s = Math.max(0, duration_total_s - duration);
      return {
        duration_base_s: Math.round(duration),
        traffic_delay_s: Math.round(traffic_delay_s),
        duration_total_s,
        distance_m: Math.round(distance),
        source: 'osrm+peak',
      };
    } catch (err) {
      console.error('[TrafficLayer] All ETA sources failed:', err.message);
      throw err;
    }
  }

  // ─────────────────────────────────────────────
  // 4. formatTrafficDelay
  // ─────────────────────────────────────────────
  function formatTrafficDelay(delaySec) {
    if (!delaySec || delaySec <= 60) return '';
    const minutes = Math.round(delaySec / 60);
    if (delaySec > 300) {
      return `⚠️ +${minutes} mnt karena macet`;
    }
    return `⚠️ +${minutes} mnt`;
  }

  // ─────────────────────────────────────────────
  // 5. renderTrafficBanner
  // ─────────────────────────────────────────────
  function renderTrafficBanner(containerId, peakStatus, delaySec) {
    const el = document.getElementById(containerId);
    if (!el) {
      console.warn(`[TrafficLayer] Container #${containerId} not found`);
      return;
    }

    const statusClass = peakStatus.status.toLowerCase(); // lancar | padat | macet
    const delayText = formatTrafficDelay(delaySec);
    const timeStr = new Date().toLocaleTimeString('id-ID', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'Asia/Jakarta',
    });

    el.innerHTML = `
      <div class="traffic-banner">
        <span class="traffic-badge ${statusClass}" style="background:${peakStatus.color}20; color:${peakStatus.color}; border:1px solid ${peakStatus.color}40;">
          ${peakStatus.emoji} ${peakStatus.status}
        </span>
        ${
          delayText
            ? `<span class="traffic-delay">${delayText}</span>`
            : ''
        }
        <span class="traffic-time" style="font-size:0.75rem; color:#6b7280;">
          Diperbarui ${timeStr} WIB
        </span>
      </div>
    `;
  }

  // ─────────────────────────────────────────────
  // 6. startRealtimeTrafficMonitor
  // ─────────────────────────────────────────────
  function startRealtimeTrafficMonitor(containerId, intervalSec = 60) {
    // Clear any existing monitor
    stopTrafficMonitor();

    // Run immediately
    const peak = getPeakHourStatus();
    renderTrafficBanner(containerId, peak, 0);

    // Then on interval
    window._trafficMonitorInterval = setInterval(() => {
      const p = getPeakHourStatus();
      renderTrafficBanner(containerId, p, 0);
    }, intervalSec * 1000);

    // Return stop function
    return function stop() {
      stopTrafficMonitor();
    };
  }

  // ─────────────────────────────────────────────
  // 7. stopTrafficMonitor
  // ─────────────────────────────────────────────
  function stopTrafficMonitor() {
    if (window._trafficMonitorInterval != null) {
      clearInterval(window._trafficMonitorInterval);
      window._trafficMonitorInterval = null;
    }
  }

  // ─────────────────────────────────────────────
  // Public API
  // ─────────────────────────────────────────────
  const publicAPI = {
    getConfig,
    getPeakHourStatus,
    getETAWithTraffic,
    formatTrafficDelay,
    renderTrafficBanner,
    startRealtimeTrafficMonitor,
    stopTrafficMonitor,
  };

  return publicAPI;
})();

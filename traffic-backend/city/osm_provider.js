/**
 * Real-world reference data from OpenStreetMap (ODbL):
 *  - hospitals (Overpass)
 *  - road geometry / class / lanes / speed limit at each camera (Overpass)
 *  - road name fallback (OSRM nearest)
 * Results are cached on disk so the platform does not depend on Overpass at runtime.
 */
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { haversine, pointToPolyline } = require('./geo');

const CACHE_DIR = process.env.CITY_CACHE_DIR || path.join(__dirname, 'cache');
const CACHE_FILE = path.join(CACHE_DIR, 'osm-cache.json');
const CACHE_TTL_MS = 7 * 24 * 3600 * 1000;
const OVERPASS_MIRRORS = (process.env.OVERPASS_URLS ||
  'https://overpass-api.de/api/interpreter,https://maps.mail.ru/osm/tools/overpass/api/interpreter,https://overpass.kumi.systems/api/interpreter')
  .split(',').map((s) => s.trim()).filter(Boolean);
const OSRM_BASE = process.env.OSRM_BASE || 'https://router.project-osrm.org';
const USER_AGENT = 'TrafficIntelligencePlatform/1.0 (city-brain; OSM data under ODbL)';
const ROAD_FILTER = '^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street)(_link)?$';

let cache = { hospitals: null, roads: null };
try {
  if (fs.existsSync(CACHE_FILE)) cache = { ...cache, ...JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')) };
} catch (_) { /* corrupt cache: refetch */ }

function saveCache() {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cache));
  } catch (err) {
    console.warn('[osm] cache write failed:', err.message);
  }
}

function fresh(entry) {
  return entry && entry.fetchedAt && Date.now() - entry.fetchedAt < CACHE_TTL_MS;
}

async function overpass(query) {
  let lastErr;
  for (const url of OVERPASS_MIRRORS) {
    try {
      const res = await axios.post(url, 'data=' + encodeURIComponent(query), {
        headers: { 'User-Agent': USER_AGENT, 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 45000,
        responseType: 'text',
        transformResponse: (x) => x,
      });
      const data = JSON.parse(res.data);
      if (!Array.isArray(data.elements)) throw new Error('unexpected Overpass payload');
      return { elements: data.elements, mirror: url };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('no Overpass mirror available');
}

function parseLanes(tags) {
  const n = parseInt(tags.lanes, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseMaxspeed(tags) {
  const n = parseInt(tags.maxspeed, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

async function loadHospitals(center, radiusM = 6000, { force = false } = {}) {
  if (!force && fresh(cache.hospitals)) return cache.hospitals;
  const q = `[out:json][timeout:30];(nwr["amenity"="hospital"]["name"](around:${radiusM},${center.lat},${center.lng}););out center tags;`;
  try {
    const { elements, mirror } = await overpass(q);
    const data = elements
      .map((e) => {
        const lat = e.lat ?? e.center?.lat;
        const lng = e.lon ?? e.center?.lon;
        if (lat == null || lng == null) return null;
        const tags = e.tags || {};
        return {
          id: `osm:${e.type}/${e.id}`,
          name: tags.name,
          lat,
          lng,
          emergency: tags.emergency === 'yes' ? true : tags.emergency === 'no' ? false : null,
          operator: tags.operator || null,
          source: 'openstreetmap',
        };
      })
      .filter(Boolean);
    cache.hospitals = { fetchedAt: Date.now(), source: mirror, center, radiusM, data };
    saveCache();
  } catch (err) {
    console.warn('[osm] hospitals unavailable:', err.message);
    if (!cache.hospitals) cache.hospitals = { fetchedAt: 0, error: err.message, data: [] };
  }
  return cache.hospitals;
}

async function osrmNearestName(p) {
  try {
    const res = await axios.get(`${OSRM_BASE}/nearest/v1/driving/${p.lng},${p.lat}?number=1`, { timeout: 10000 });
    const wp = res.data?.waypoints?.[0];
    if (!wp) return null;
    return { name: wp.name || null, snapped: { lat: wp.location[1], lng: wp.location[0] }, distance: wp.distance };
  } catch (_) {
    return null;
  }
}

/** Road under each camera: nearest OSM highway way within 60 m. */
async function loadRoads(cameras, { force = false } = {}) {
  const key = cameras.map((c) => `${c.id}:${c.lat},${c.lng}`).join('|');
  if (!force && fresh(cache.roads) && cache.roads.key === key) return cache.roads;

  const out = {};
  let source = null;
  try {
    const clauses = cameras.map((c) => `way(around:60,${c.lat},${c.lng})["highway"~"${ROAD_FILTER}"];`).join('');
    const { elements, mirror } = await overpass(`[out:json][timeout:40];(${clauses});out geom tags;`);
    source = mirror;
    const ways = elements.filter((e) => e.type === 'way' && Array.isArray(e.geometry));
    cameras.forEach((cam) => {
      let best = null;
      ways.forEach((w) => {
        const line = w.geometry.map((g) => ({ lat: g.lat, lng: g.lon }));
        const d = pointToPolyline(cam, line).distance;
        if (!best || d < best.d) best = { d, w, line };
      });
      if (best && best.d <= 60) {
        const tags = best.w.tags || {};
        out[cam.id] = {
          osmId: `osm:way/${best.w.id}`,
          name: tags.name || tags.ref || null,
          highway: tags.highway || null,
          lanes: parseLanes(tags),
          oneway: tags.oneway === 'yes',
          maxspeedKmh: parseMaxspeed(tags),
          distanceToCameraM: Math.round(best.d),
          geometry: best.line,
          source: 'openstreetmap',
        };
      }
    });
  } catch (err) {
    console.warn('[osm] road geometry unavailable:', err.message);
  }

  for (const cam of cameras) {
    if (out[cam.id]?.name) continue;
    const near = await osrmNearestName(cam);
    if (near) {
      out[cam.id] = {
        ...(out[cam.id] || { osmId: null, highway: null, lanes: null, oneway: null, maxspeedKmh: null, geometry: null, source: 'osrm-nearest' }),
        name: (out[cam.id] && out[cam.id].name) || near.name || null,
        snapped: near.snapped,
      };
    }
  }

  const loaded = Object.keys(out).length;
  if (loaded) {
    cache.roads = { fetchedAt: Date.now(), key, source, data: out };
    saveCache();
  } else if (!cache.roads) {
    cache.roads = { fetchedAt: 0, key, data: {} };
  }
  return cache.roads;
}

function nearestHospitals(p, hospitals, n = 3) {
  return (hospitals || [])
    .map((h) => ({ ...h, straightLineM: Math.round(haversine(p, h)) }))
    .sort((a, b) => a.straightLineM - b.straightLineM)
    .slice(0, n);
}

module.exports = { loadHospitals, loadRoads, nearestHospitals, getCache: () => cache };

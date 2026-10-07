/**
 * Reverse geocoding via OpenStreetMap Nominatim (usage policy: identifying User-Agent,
 * max 1 request/second, cache results). Returns a place hierarchy
 * country → state → city → zone → road, never invented names.
 */
const axios = require('axios');

const URL_BASE = process.env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org';
const UA = 'TrafficIntelligencePlatform/1.0 (city-ops; OSM data under ODbL)';
const cache = new Map();
let chain = Promise.resolve();
let lastCall = 0;

function key(lat, lng) { return `${Number(lat).toFixed(4)},${Number(lng).toFixed(4)}`; }

function hierarchy(a, display) {
  const zone = a.suburb || a.neighbourhood || a.quarter || a.city_district || a.residential || null;
  const city = a.city || a.town || a.village || a.municipality || a.county || null;
  const road = a.road || a.pedestrian || a.highway || null;
  return {
    country: a.country || null,
    state: a.state || null,
    city,
    zone,
    road,
    landmark: a.amenity || a.building || a.tourism || a.shop || null,
    label: [road, zone, city].filter(Boolean).join(', ') || (display ? display.split(',').slice(0, 3).join(',').trim() : null),
    source: 'OpenStreetMap Nominatim',
  };
}

function reverse(lat, lng) {
  const k = key(lat, lng);
  if (cache.has(k)) return Promise.resolve(cache.get(k));
  chain = chain.then(async () => {
    if (cache.has(k)) return cache.get(k);
    const wait = Math.max(0, 1100 - (Date.now() - lastCall));
    if (wait) await new Promise((r) => setTimeout(r, wait));
    lastCall = Date.now();
    try {
      const r = await axios.get(`${URL_BASE}/reverse`, {
        params: { format: 'jsonv2', lat, lon: lng, zoom: 18, addressdetails: 1 },
        headers: { 'User-Agent': UA, 'Accept-Language': 'en' },
        timeout: 10000,
      });
      const place = hierarchy((r.data && r.data.address) || {}, r.data && r.data.display_name);
      cache.set(k, place);
      return place;
    } catch (_) {
      return null; // caller shows coordinates as secondary info only
    }
  });
  return chain;
}

module.exports = { reverse, hierarchy };

/**
 * Weather adapter.
 *
 * Provider interface: { name, async current(lat, lng) → raw normalized fields | throws }.
 *   - open-meteo (default; keyless public API, model-based current conditions, 15-min resolution)
 *   - none       (WEATHER_PROVIDER=none → "Weather data unavailable")
 *
 * Output is normalized and always carries provider, observedAt and fetchedAt. Traffic impact factors are
 * approximate adjustments in the spirit of HCM 2010 Ch. 10 (weather and capacity); they are labelled as
 * estimates and only used by the simulation / agents as advisory inputs.
 */
const axios = require('axios');

const WMO = {
  0: 'clear', 1: 'mainly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'fog', 48: 'rime fog',
  51: 'light drizzle', 53: 'drizzle', 55: 'dense drizzle', 61: 'light rain', 63: 'rain', 65: 'heavy rain',
  66: 'freezing rain', 67: 'heavy freezing rain', 71: 'light snow', 73: 'snow', 75: 'heavy snow',
  80: 'light showers', 81: 'showers', 82: 'violent showers', 95: 'thunderstorm', 96: 'thunderstorm with hail', 99: 'thunderstorm with heavy hail',
};

const openMeteo = {
  name: 'open-meteo',
  async current(lat, lng) {
    const url = 'https://api.open-meteo.com/v1/forecast';
    const { data } = await axios.get(url, {
      params: { latitude: lat, longitude: lng, current: 'temperature_2m,precipitation,weather_code,visibility,wind_speed_10m,cloud_cover', timezone: 'UTC' },
      timeout: 8000,
    });
    const c = data && data.current;
    if (!c) throw new Error('no current block in response');
    const intervalS = Number(c.interval) || 900;
    return {
      observedAt: new Date(c.time + 'Z').toISOString(),
      temperatureC: c.temperature_2m,
      precipitationMmH: c.precipitation != null ? Math.round((c.precipitation * 3600 / intervalS) * 10) / 10 : null,
      visibilityM: c.visibility,
      windKmh: c.wind_speed_10m,
      cloudCoverPct: c.cloud_cover,
      weatherCode: c.weather_code,
      gridPoint: { lat: data.latitude, lng: data.longitude },
    };
  },
};

const none = { name: 'none', async current() { return null; } };

const PROVIDERS = { 'open-meteo': openMeteo, none };

/** Approximate capacity / free-flow speed multipliers for the current conditions. */
function trafficImpact(w) {
  if (!w) return null;
  let capacity = 1;
  let speed = 1;
  const reasons = [];
  const p = w.precipitationMmH;
  if (p != null && p > 0) {
    if (p < 2.5) { capacity *= 0.95; speed *= 0.95; reasons.push(`light rain ${p} mm/h`); } else if (p < 7.6) { capacity *= 0.9; speed *= 0.9; reasons.push(`moderate rain ${p} mm/h`); } else { capacity *= 0.85; speed *= 0.85; reasons.push(`heavy rain ${p} mm/h`); }
  }
  const v = w.visibilityM;
  if (v != null && v < 1000) {
    if (v < 200) { capacity *= 0.88; speed *= 0.85; } else if (v < 500) { capacity *= 0.9; speed *= 0.9; } else { capacity *= 0.95; speed *= 0.95; }
    reasons.push(`visibility ${Math.round(v)} m`);
  }
  if ([45, 48].includes(w.weatherCode) && !reasons.some((r) => r.startsWith('visibility'))) { capacity *= 0.95; speed *= 0.95; reasons.push('fog'); }
  if (w.windKmh != null && w.windKmh >= 50) { speed *= 0.95; reasons.push(`wind ${w.windKmh} km/h`); }
  return {
    capacityFactor: Math.round(capacity * 100) / 100,
    speedFactor: Math.round(speed * 100) / 100,
    adverse: reasons.length > 0,
    reasons,
    method: 'approximate HCM 2010 Ch.10 weather adjustment (estimate, not calibrated locally)',
  };
}

class WeatherService {
  constructor({ provider = process.env.WEATHER_PROVIDER || 'open-meteo', ttlMs = Number(process.env.WEATHER_TTL_MS) || 10 * 60 * 1000 } = {}) {
    this.provider = PROVIDERS[provider] || none;
    this.requested = provider;
    this.ttlMs = ttlMs;
    this.cache = null;
    this.lastError = null;
    this.location = null;
  }

  setLocation(lat, lng) { if (Number.isFinite(lat) && Number.isFinite(lng)) this.location = { lat, lng }; }

  async refresh() {
    if (!this.location) return this.get();
    try {
      const raw = await this.provider.current(this.location.lat, this.location.lng);
      this.cache = raw ? { ...raw, fetchedAt: new Date().toISOString() } : null;
      this.lastError = null;
    } catch (e) {
      this.lastError = e.message;
    }
    return this.get();
  }

  /** Normalized snapshot; never fabricates values when the provider is off or failing. */
  get() {
    const base = { provider: this.provider.name, location: this.location };
    if (this.provider === none) return { ...base, available: false, message: 'Weather data unavailable', reason: `WEATHER_PROVIDER=${this.requested}` };
    if (!this.cache) return { ...base, available: false, message: 'Weather data unavailable', reason: this.lastError || 'not fetched yet' };
    const ageMs = Date.now() - Date.parse(this.cache.fetchedAt);
    const stale = ageMs > 3 * this.ttlMs;
    return {
      ...base,
      available: !stale,
      stale,
      ...this.cache,
      condition: WMO[this.cache.weatherCode] || `WMO ${this.cache.weatherCode}`,
      impact: stale ? null : trafficImpact(this.cache),
      lastError: this.lastError,
      label: `WEATHER (${this.provider.name}, model-based current conditions at ${this.cache.observedAt})`,
      ...(stale ? { message: 'Weather data unavailable', reason: `last fetch ${Math.round(ageMs / 60000)} min ago (${this.lastError || 'no refresh'})` } : {}),
    };
  }
}

module.exports = { WeatherService, trafficImpact, PROVIDERS, WMO };

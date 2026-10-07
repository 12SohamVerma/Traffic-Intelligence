/**
 * Public transport adapter (GTFS static + GTFS-Realtime vehicle positions).
 *
 *   TRANSIT_GTFS_DIR      unzipped GTFS feed (stops.txt, routes.txt, trips.txt, stop_times.txt)
 *   TRANSIT_GTFS_RT_URL   GTFS-RT VehiclePositions endpoint (protobuf); optional
 *   TRANSIT_GTFS_RT_HEADERS  optional JSON of request headers (e.g. API key) — server-side only
 *
 * Nothing configured → { available: false, message: 'Public transport data unavailable' }.
 * GTFS-RT is decoded with a minimal protobuf wire-format reader (only the VehiclePosition fields used here).
 */
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const axios = require('axios');
const { haversine } = require('./geo');

const UNAVAILABLE = 'Public transport data unavailable';
const ROUTE_TYPE = { 0: 'tram', 1: 'metro', 2: 'rail', 3: 'bus', 4: 'ferry', 5: 'cable tram', 6: 'aerial lift', 7: 'funicular', 11: 'trolleybus', 12: 'monorail' };

// ---------- CSV ----------
function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out;
}

async function eachRow(file, fn) {
  if (!fs.existsSync(file)) return false;
  const rl = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
  let header = null;
  for await (const raw of rl) {
    const line = header ? raw : raw.replace(/^﻿/, '');
    if (!line.trim()) continue;
    const cols = parseCsvLine(line);
    if (!header) { header = cols.map((h) => h.trim()); continue; }
    const row = {};
    header.forEach((h, i) => { row[h] = cols[i] != null ? cols[i].trim() : ''; });
    fn(row);
  }
  return true;
}

// ---------- minimal protobuf reader ----------
function reader(buf) {
  let pos = 0;
  const varint = () => {
    let result = 0; let shift = 0; let b;
    do {
      if (pos >= buf.length) throw new Error('truncated varint');
      b = buf[pos++];
      result += (b & 0x7f) * 2 ** shift;
      shift += 7;
    } while (b & 0x80);
    return result;
  };
  return {
    done: () => pos >= buf.length,
    field() {
      const key = varint();
      const wt = key & 7;
      const no = Math.floor(key / 8);
      let value;
      if (wt === 0) value = varint();
      else if (wt === 1) { value = buf.readDoubleLE(pos); pos += 8; } else if (wt === 2) { const len = varint(); value = buf.subarray(pos, pos + len); pos += len; } else if (wt === 5) { value = buf.readFloatLE(pos); pos += 4; } else throw new Error(`unsupported wire type ${wt}`);
      return { no, wt, value };
    },
  };
}

function decodeMessage(buf, spec) {
  const r = reader(buf);
  const out = {};
  while (!r.done()) {
    const { no, value } = r.field();
    const s = spec[no];
    if (!s) continue;
    const v = s.msg ? decodeMessage(value, s.msg) : s.str ? value.toString('utf8') : value;
    if (s.repeated) (out[s.name] = out[s.name] || []).push(v); else out[s.name] = v;
  }
  return out;
}

const TRIP = { 1: { name: 'tripId', str: true }, 5: { name: 'routeId', str: true } };
const POSITION = { 1: { name: 'lat' }, 2: { name: 'lng' }, 3: { name: 'bearing' }, 5: { name: 'speed' } };
const VEHICLE_DESC = { 1: { name: 'id', str: true }, 2: { name: 'label', str: true } };
const VEHICLE_POS = { 1: { name: 'trip', msg: TRIP }, 2: { name: 'position', msg: POSITION }, 5: { name: 'timestamp' }, 8: { name: 'vehicle', msg: VEHICLE_DESC } };
const ENTITY = { 1: { name: 'id', str: true }, 4: { name: 'vehicle', msg: VEHICLE_POS } };
const HEADER = { 1: { name: 'version', str: true }, 3: { name: 'timestamp' } };
const FEED = { 1: { name: 'header', msg: HEADER }, 2: { name: 'entity', msg: ENTITY, repeated: true } };

function decodeVehiclePositions(buf) {
  const feed = decodeMessage(buf, FEED);
  const vehicles = (feed.entity || []).filter((e) => e.vehicle && e.vehicle.position).map((e) => ({
    id: (e.vehicle.vehicle && e.vehicle.vehicle.id) || e.id,
    label: e.vehicle.vehicle && e.vehicle.vehicle.label,
    routeId: e.vehicle.trip && e.vehicle.trip.routeId,
    tripId: e.vehicle.trip && e.vehicle.trip.tripId,
    lat: e.vehicle.position.lat,
    lng: e.vehicle.position.lng,
    bearing: e.vehicle.position.bearing ?? null,
    speedKmh: e.vehicle.position.speed != null ? Math.round(e.vehicle.position.speed * 3.6 * 10) / 10 : null,
    timestamp: e.vehicle.timestamp ? new Date(e.vehicle.timestamp * 1000).toISOString() : null,
  }));
  return { feedTimestamp: feed.header && feed.header.timestamp ? new Date(feed.header.timestamp * 1000).toISOString() : null, vehicles };
}

// ---------- service ----------
class TransitService {
  constructor({ gtfsDir = process.env.TRANSIT_GTFS_DIR, rtUrl = process.env.TRANSIT_GTFS_RT_URL, rtHeaders = process.env.TRANSIT_GTFS_RT_HEADERS } = {}) {
    this.gtfsDir = gtfsDir || null;
    this.rtUrl = rtUrl || null;
    try { this.rtHeaders = rtHeaders ? JSON.parse(rtHeaders) : {}; } catch (_) { this.rtHeaders = {}; }
    this.static = null;
    this.staticError = null;
    this.rt = null;
    this.rtError = null;
  }

  async loadStatic() {
    if (!this.gtfsDir) return null;
    try {
      const dir = path.resolve(this.gtfsDir);
      const stops = new Map();
      const routes = new Map();
      const tripRoute = new Map();
      const stopRoutes = new Map();
      const okStops = await eachRow(path.join(dir, 'stops.txt'), (r) => {
        const lat = Number(r.stop_lat); const lng = Number(r.stop_lon);
        if (r.stop_id && Number.isFinite(lat) && Number.isFinite(lng)) stops.set(r.stop_id, { id: r.stop_id, name: r.stop_name, lat, lng });
      });
      if (!okStops) throw new Error(`stops.txt not found in ${dir}`);
      await eachRow(path.join(dir, 'routes.txt'), (r) => routes.set(r.route_id, { id: r.route_id, shortName: r.route_short_name, longName: r.route_long_name, type: ROUTE_TYPE[r.route_type] || r.route_type }));
      await eachRow(path.join(dir, 'trips.txt'), (r) => tripRoute.set(r.trip_id, r.route_id));
      await eachRow(path.join(dir, 'stop_times.txt'), (r) => {
        const route = tripRoute.get(r.trip_id);
        if (!route) return;
        let s = stopRoutes.get(r.stop_id);
        if (!s) { s = new Set(); stopRoutes.set(r.stop_id, s); }
        s.add(route);
      });
      stopRoutes.forEach((set, stopId) => { const st = stops.get(stopId); if (st) st.routeIds = [...set]; });
      this.static = { stops: [...stops.values()], routes, loadedAt: new Date().toISOString(), dir };
      this.staticError = null;
    } catch (e) {
      this.static = null;
      this.staticError = e.message;
    }
    return this.static;
  }

  async refreshRealtime() {
    if (!this.rtUrl) return null;
    try {
      const res = await axios.get(this.rtUrl, { responseType: 'arraybuffer', timeout: 10000, headers: this.rtHeaders });
      this.rt = { ...decodeVehiclePositions(Buffer.from(res.data)), fetchedAt: new Date().toISOString() };
      this.rtError = null;
    } catch (e) {
      this.rtError = e.message;
    }
    return this.rt;
  }

  status() {
    const configured = !!(this.gtfsDir || this.rtUrl);
    const out = {
      available: !!(this.static || this.rt),
      static: this.static ? { stops: this.static.stops.length, routes: this.static.routes.size, loadedAt: this.static.loadedAt } : { available: false, reason: this.gtfsDir ? this.staticError || 'loading' : 'TRANSIT_GTFS_DIR not set' },
      realtime: this.rt ? { vehicles: this.rt.vehicles.length, feedTimestamp: this.rt.feedTimestamp, fetchedAt: this.rt.fetchedAt, lastError: this.rtError } : { available: false, reason: this.rtUrl ? this.rtError || 'not fetched yet' : 'TRANSIT_GTFS_RT_URL not set' },
    };
    if (!out.available) out.message = UNAVAILABLE;
    if (!configured) out.reason = 'no GTFS / GTFS-RT feed configured';
    return out;
  }

  stopsNear(lat, lng, radiusM = 500) {
    if (!this.static) return null;
    return this.static.stops
      .map((s) => ({ ...s, distanceM: Math.round(haversine({ lat, lng }, s)) }))
      .filter((s) => s.distanceM <= radiusM)
      .sort((a, b) => a.distanceM - b.distanceM)
      .slice(0, 50)
      .map((s) => ({ ...s, routes: (s.routeIds || []).map((id) => this.static.routes.get(id)).filter(Boolean) }));
  }

  vehicles() { return this.rt ? this.rt.vehicles : null; }

  /** Routes serving stops within radius of congested roads → which public-transport routes are likely delayed. */
  affectedRoutes(congestedRoads, radiusM = 150) {
    if (!this.static) return null;
    const hits = new Map();
    congestedRoads.forEach((road) => {
      (this.stopsNear(road.lat, road.lng, radiusM) || []).forEach((s) => {
        s.routes.forEach((r) => {
          const h = hits.get(r.id) || { route: r, stops: new Set(), roads: new Set() };
          h.stops.add(s.name || s.id);
          h.roads.add(road.name || road.id);
          hits.set(r.id, h);
        });
      });
    });
    return [...hits.values()].map((h) => ({ ...h.route, stops: [...h.stops], roads: [...h.roads] }));
  }
}

module.exports = { TransitService, decodeVehiclePositions, parseCsvLine, UNAVAILABLE };

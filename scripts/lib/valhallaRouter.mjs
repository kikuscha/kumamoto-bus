import { haversineMeters, roundCoord, simplifyPolyline } from './osmGeometry.mjs';

const VALHALLA_TRACE_URL = 'https://valhalla1.openstreetmap.de/trace_route';
const VALHALLA_ROUTE_URL = 'https://valhalla1.openstreetmap.de/route';

/** Decode Valhalla precision-6 encoded polyline into [lng, lat][] */
export function decodePolyline6(str) {
  let index = 0;
  let lat = 0;
  let lng = 0;
  const coords = [];

  while (index < str.length) {
    let b;
    let shift = 0;
    let result = 0;
    do {
      b = str.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lat += result & 1 ? ~(result >> 1) : result >> 1;

    shift = 0;
    result = 0;
    do {
      b = str.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lng += result & 1 ? ~(result >> 1) : result >> 1;

    coords.push([lng / 1e6, lat / 1e6]);
  }
  return coords;
}

/** Remove duplicate or ultra-close consecutive stop coords (< 20m) */
function cleanWaypoints(coords) {
  const out = [];
  for (const c of coords) {
    if (!out.length || haversineMeters(out[out.length - 1], c) >= 20) {
      out.push(c);
    }
  }
  if (out.length === 1 && coords.length >= 2) {
    out.push(coords[coords.length - 1]);
  }
  return out;
}

function extractLegsShape(json) {
  const legs = json?.trip?.legs || [];
  const merged = [];
  for (const leg of legs) {
    if (!leg.shape) continue;
    const pts = decodePolyline6(leg.shape);
    if (merged.length === 0) {
      merged.push(...pts);
    } else {
      for (let k = 1; k < pts.length; k++) merged.push(pts[k]);
    }
  }
  return merged;
}

function pointToPolylineDistMeters(pt, poly) {
  let best = Infinity;
  const latMid = (pt[1] * Math.PI) / 180;
  const cosLat = Math.cos(latMid);
  for (let i = 0; i < poly.length - 1; i++) {
    const ax = poly[i][0];
    const ay = poly[i][1];
    const bx = poly[i + 1][0];
    const by = poly[i + 1][1];
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    const t =
      lenSq > 0
        ? Math.max(0, Math.min(1, ((pt[0] - ax) * dx + (pt[1] - ay) * dy) / lenSq))
        : 0;
    const px = ax + t * dx;
    const py = ay + t * dy;
    const d = Math.hypot((pt[0] - px) * 111320 * cosLat, (pt[1] - py) * 110540);
    if (d < best) best = d;
  }
  return best;
}

/**
 * Validate that a Valhalla shape actually spans from the first stop to the last stop
 * and passes reasonably close to every intermediate stop (catches trace_route truncations).
 */
export function isShapeCoveringStops(shapeCoords, stopCoords) {
  if (!shapeCoords || shapeCoords.length < 2 || !stopCoords || stopCoords.length < 2) {
    return false;
  }
  const startGap = haversineMeters(stopCoords[0], shapeCoords[0]);
  const endGap = haversineMeters(
    stopCoords[stopCoords.length - 1],
    shapeCoords[shapeCoords.length - 1]
  );
  if (startGap > 350 || endGap > 350) return false;

  for (let i = 1; i < stopCoords.length - 1; i++) {
    if (pointToPolylineDistMeters(stopCoords[i], shapeCoords) > 450) {
      return false;
    }
  }
  return true;
}

/** Primary: Valhalla HMM Viterbi map-matcher (`trace_route` with `costing: 'bus'`) */
async function traceBusShape(coords) {
  const shape = coords.map(([lng, lat], idx) => ({
    lat,
    lon: lng,
    type: idx === 0 || idx === coords.length - 1 ? 'break' : 'via',
  }));

  const body = JSON.stringify({
    costing: 'bus',
    shape_match: 'map_snap',
    trace_options: {
      search_radius: 75,
      gps_accuracy: 25,
      breakage_distance: 25000,
      turn_penalty_factor: 200,
    },
    costing_options: {
      bus: {
        use_highways: 0.35,
        use_tolls: 0.0,
      },
    },
    shape,
  });

  for (let attempt = 1; attempt <= 4; attempt++) {
    const res = await fetch(VALHALLA_TRACE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'KumamotoTransportation/1.0',
      },
      body,
      signal: AbortSignal.timeout(20000),
    });
    if (res.status === 429 || res.status >= 500) {
      await new Promise((r) => setTimeout(r, 1200 * attempt));
      continue;
    }
    if (!res.ok) {
      // Do not retry 400 Bad Request — fall through to chunked /route
      return null;
    }
    const json = await res.json();
    const pts = extractLegsShape(json);
    if (pts.length >= 2) return pts;
    return null;
  }
  return null;
}

/** Fallback: Valhalla `/route` in chunks of <= 9 locations (respects Valhalla's max=10 limit) */
async function routeChunkMax9(chunkCoords) {
  const locations = chunkCoords.map(([lng, lat], idx) => ({
    lat,
    lon: lng,
    type: idx === 0 || idx === chunkCoords.length - 1 ? 'break' : 'through',
    radius: 50,
  }));

  const body = JSON.stringify({
    costing: 'bus',
    costing_options: {
      bus: {
        use_highways: 0.35,
        use_tolls: 0.0,
      },
    },
    locations,
  });

  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetch(VALHALLA_ROUTE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'KumamotoTransportation/1.0',
      },
      body,
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 429 || res.status >= 500) {
      await new Promise((r) => setTimeout(r, 1000 * attempt));
      continue;
    }
    if (!res.ok) return null;
    const json = await res.json();
    const pts = extractLegsShape(json);
    return pts.length >= 2 ? pts : null;
  }
  return null;
}

export async function routeBusWithValhalla(rawStopCoords) {
  const clean = cleanWaypoints(rawStopCoords);
  if (clean.length < 2) return clean.map((c) => roundCoord(c));

  // Express routes with <= 9 stops (like 3-stop AP-1 Airport Bus) route cleanly in a single /route call
  let maxStopGap = 0;
  for (let i = 1; i < clean.length; i++) {
    const g = haversineMeters(clean[i - 1], clean[i]);
    if (g > maxStopGap) maxStopGap = g;
  }

  // 1. Try single-call HMM Viterbi bus map-matching when stops are reasonably spaced
  if (clean.length > 9 && maxStopGap <= 2500) {
    try {
      const traced = await traceBusShape(clean);
      if (traced && isShapeCoveringStops(traced, clean)) {
        return simplifyPolyline(traced, 0.00003);
      }
    } catch {
      // Fall through to chunked /route
    }
  }

  // 2. Chunked /route (<= 9 locations per call) — never truncates across long express legs
  const MAX_CHUNK = 9;
  const full = [];
  for (let start = 0; start < clean.length - 1; start += MAX_CHUNK - 1) {
    const slice = clean.slice(start, Math.min(clean.length, start + MAX_CHUNK));
    if (slice.length < 2) break;
    let seg = null;
    try {
      seg = await routeChunkMax9(slice);
    } catch {
      seg = null;
    }
    const chosen = seg || slice;
    if (full.length === 0) full.push(...chosen);
    else for (let k = 1; k < chosen.length; k++) full.push(chosen[k]);
  }

  return simplifyPolyline(full, 0.00003);
}

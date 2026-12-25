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
      search_radius: 65,
      gps_accuracy: 25,
      turn_penalty_factor: 200,
    },
    costing_options: {
      bus: {
        use_highways: 0.25,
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
    radius: 40,
  }));

  const body = JSON.stringify({
    costing: 'bus',
    costing_options: {
      bus: {
        use_highways: 0.25,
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

  // 1. Try single-call HMM Viterbi bus map-matching across the entire route
  try {
    const traced = await traceBusShape(clean);
    if (traced && traced.length >= 2) {
      return simplifyPolyline(traced, 0.00003);
    }
  } catch {
    // Fall through to chunked /route
  }

  // 2. Fallback: chunked /route (<= 9 locations per call)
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

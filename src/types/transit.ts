export type ServiceDay = 'weekday' | 'saturday' | 'holiday';

export type TransitCategory =
  | 'bus-airport'
  | 'bus-sanko'
  | 'bus-toshi'
  | 'bus-kuma'
  | 'bus-dentetsu';

export type ViewMode = 'daylight' | 'topo3d';

export type LngLat = [number, number];

export interface NetworkMeta {
  source: 'gtfs-jp' | 'osm-interim';
  sourceLabel: string;
  generatedAt: string;
  hubName: string;
  excludedPatterns: string[];
  includedSpecial?: string[];
  operators: string[];
}

export interface Stop {
  id: string;
  nameJa: string;
  nameEn: string;
  code?: string;
  coord: LngLat;
  isHub?: boolean;
  categories: TransitCategory[];
  routeIds: string[];
}

export interface TransitRoute {
  id: string;
  code: string;
  nameJa: string;
  nameEn: string;
  operatorJa: string;
  operatorEn: string;
  category: TransitCategory;
  shapeIds?: string[];
  coordinates: LngLat[];
  headsignForwardJa: string;
  headsignForwardEn: string;
  headsignReverseJa: string;
  headsignReverseEn: string;
  bidirectional: boolean;
}

/** Compact tuple: [stopId, arrivalSec, departureSec, distMeters] */
export type CompactStopTime = [string, number, number, number];

export interface CompactTrip {
  id: string;
  routeId: string;
  shapeId?: string;
  dir: 0 | 1;
  headsignJa: string;
  headsignEn: string;
  stops: CompactStopTime[];
}

export interface TransitNetwork {
  meta: NetworkMeta;
  hubCoord: LngLat;
  bounds: [LngLat, LngLat];
  stops: Record<string, Stop>;
  shapes?: Record<string, LngLat[]>;
  routes: Record<string, TransitRoute>;
}

export interface DayTripsPayload {
  serviceDay: ServiceDay;
  tripCount: number;
  trips: CompactTrip[];
}

export interface ActiveVehicle {
  tripId: string;
  routeId: string;
  routeCode: string;
  category: TransitCategory;
  operatorEn: string;
  operatorJa: string;
  direction: 0 | 1;
  coord: LngLat;
  bearing: number;
  trail: LngLat[];
  status: 'moving' | 'dwelling';
  headsignJa: string;
  headsignEn: string;
  currentStopId?: string;
  nextStopId: string;
  nextStopNameJa: string;
  nextStopNameEn: string;
  nextScheduledSec: number;
  progress: number;
}

export interface StopPulse {
  stopId: string;
  category: TransitCategory;
  intensity: number;
}

export interface FilterState {
  'bus-airport': boolean;
  'bus-sanko': boolean;
  'bus-toshi': boolean;
  'bus-kuma': boolean;
  'bus-dentetsu': boolean;
}

export type SelectedEntity =
  | { type: 'vehicle'; tripId: string }
  | { type: 'stop'; stopId: string }
  | null;

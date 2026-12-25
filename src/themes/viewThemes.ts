import type { TransitCategory, ViewMode } from '../types/transit';

export interface ViewThemeConfig {
  id: ViewMode;
  label: string;
  shortLabel: string;
  mapStyleUrl: string;
  canvasBgFallback: string;
  pitch: number;
  bearing: number;
  enable3DBuildings: boolean;
  colors: Record<TransitCategory, { stroke: string; core: string; glow: string }>;
  routeOpacity: { airport: number; bus: number };
  routeWidth: { airport: number; bus: number };
}

export const VIEW_THEMES: Record<ViewMode, ViewThemeConfig> = {
  daylight: {
    id: 'daylight',
    label: 'Minimal Daylight',
    shortLabel: '2D Daylight',
    mapStyleUrl:
      'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json',
    canvasBgFallback: '#F4F6F8',
    pitch: 0,
    bearing: 0,
    enable3DBuildings: false,
    colors: {
      'bus-airport': { stroke: '#0072BC', core: '#0072BC', glow: 'rgba(0,114,188,0.22)' },
      'bus-sanko': { stroke: '#009E8B', core: '#009E8B', glow: 'rgba(0,158,139,0.22)' },
      'bus-toshi': { stroke: '#E06D1B', core: '#E06D1B', glow: 'rgba(224,109,27,0.22)' },
      'bus-kuma': { stroke: '#C9365A', core: '#C9365A', glow: 'rgba(201,54,90,0.22)' },
      'bus-dentetsu': { stroke: '#6D4AFF', core: '#6D4AFF', glow: 'rgba(109,74,255,0.22)' },
    },
    routeOpacity: { airport: 0.44, bus: 0.44 },
    routeWidth: { airport: 1.65, bus: 1.65 },
  },
  topo3d: {
    id: 'topo3d',
    label: 'Topographic / 3D Tilt',
    shortLabel: '3D Tilt',
    mapStyleUrl: 'https://tiles.openfreemap.org/styles/positron',
    canvasBgFallback: '#ECE8E0',
    pitch: 56,
    bearing: -22,
    enable3DBuildings: true,
    colors: {
      'bus-airport': { stroke: '#0072BC', core: '#1EA7FD', glow: 'rgba(0,114,188,0.42)' },
      'bus-sanko': { stroke: '#009E8B', core: '#16D9BE', glow: 'rgba(0,158,139,0.42)' },
      'bus-toshi': { stroke: '#D97706', core: '#F59E0B', glow: 'rgba(245,158,11,0.42)' },
      'bus-kuma': { stroke: '#E11D48', core: '#FB7185', glow: 'rgba(225,29,72,0.40)' },
      'bus-dentetsu': { stroke: '#6D4AFF', core: '#8B5CF6', glow: 'rgba(109,74,255,0.42)' },
    },
    routeOpacity: { airport: 0.44, bus: 0.44 },
    routeWidth: { airport: 1.8, bus: 1.8 },
  },
};

export const CATEGORY_META: Record<
  TransitCategory,
  { labelEn: string; labelJa: string; short: string }
> = {
  'bus-airport': {
    labelEn: 'Kumamoto Airport Bus',
    labelJa: '阿蘇くまもと空港線',
    short: 'Airport Bus',
  },
  'bus-sanko': {
    labelEn: 'Kyushu Sanko Bus',
    labelJa: '九州産交バス',
    short: 'Kyushu Sanko',
  },
  'bus-toshi': {
    labelEn: 'Kumamoto Toshi Bus',
    labelJa: '熊本都市バス',
    short: 'Toshi Bus',
  },
  'bus-kuma': {
    labelEn: 'Kumamoto Bus',
    labelJa: '熊本バス',
    short: 'Kumamoto Bus',
  },
  'bus-dentetsu': {
    labelEn: 'Kumamoto Dentetsu Bus',
    labelJa: '熊本電鉄バス',
    short: 'Dentetsu Bus',
  },
};

export const SPEED_OPTIONS = [1, 10, 30, 60, 120] as const;

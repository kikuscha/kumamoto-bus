# Sakuramachi Bus Terminal (Kumamoto) — 24-Hour Bus Network Visualization

Interactive real-time 24-hour geographic visualization of the local and airport bus network starting from, terminating at, or passing through **Sakuramachi Bus Terminal (熊本桜町バスターミナル)** in Kumamoto City, Japan.

## Features
- **Minimal Daylight (2D Swiss/Japanese Transit) + Topographic / 3D Tilt Toggle:** Crisp daylight transit map by default with a one-click toggle (`2D Daylight` / `3D Topographic`, or press `T`) to pitch into 3D perspective with OpenFreeMap 3D building silhouettes, elevated labeled route pills, and `Orbit 3D`.
- **Complete Local & Airport Bus Coverage:**
  - **Kumamoto Airport Bus (`AP-1`, `AP-2`, `AP-3`, `K4-2`)** — highlighted in Cobalt Blue
  - **Kyushu Sanko Bus (九州産交バス)**
  - **Kumamoto Toshi Bus (熊本都市バス)**
  - **Kumamoto Bus (熊本バス)**
  - **Kumamoto Dentetsu Bus (熊本電鉄バス)**
  - Intercity highway / expressway buses are strictly excluded.
- **Official GTFS-JP Schedules & Real Bus Street Routing:**
  - Canonical **Weekday (平日)**, **Saturday (土曜)**, and **Sunday / Public Holiday (休日)** schedules ingested from the official CC BY 4.0 Kumamoto GTFS-JP feeds via GTFS Data Repository (`gtfs-data.jp`).
  - Street-following bus geometries routed using Valhalla (`costing: 'bus'`, `type: 'through'` intermediate stops to prevent divided-road U-turn backtracking).
- **Interactive Controls:**
  - `Weekday (平日)` / `Saturday (土曜)` / `Sun / Hol (休日)` calendar switcher
  - Smooth 24-hour scrubber with live digital clock, 24h vehicle density sparkline, Play/Pause (`Space`), and `1×`–`120×` playback speeds
  - Operator/Airport layer toggles + searchable per-route filter drawer
  - Click any moving bus or bus stop (including co-located multi-platform terminals like Sakuramachi BT) to inspect destination, next stop, and upcoming departures across all directions

## Refreshing Official GTFS-JP Data
```bash
npm run sync-kumamoto
```
Commit the refreshed `public/data/*.json` files and push to `main` — GitHub Actions automatically rebuilds and redeploys GitHub Pages.

## Data Attribution
- **Bus Schedule Data (CC BY 4.0):** **Kyushu Sanko Bus (九州産交バス・産交バス)**, **Kumamoto Toshi Bus (熊本都市バス)**, **Kumamoto Bus (熊本バス)**, and **Kumamoto Dentetsu Bus (熊本電鉄バス)** via GTFS Data Repository (`gtfs-data.jp`).
- **Map Tiles & Routing:** © OpenStreetMap contributors, CARTO, OpenFreeMap, Valhalla.

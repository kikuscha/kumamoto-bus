import fs from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';

const RAW_DIR = path.join(process.cwd(), 'data', 'raw');

const FEEDS = [
  {
    id: 'sankobus',
    name: '九州産交バス・産交バス',
    url: 'https://api.gtfs-data.jp/v2/organizations/sankobus/feeds/sankobus/files/feed.zip?rid=current',
  },
  {
    id: 'kumamoto-toshibus',
    name: '熊本都市バス',
    url: 'https://api.gtfs-data.jp/v2/organizations/kumamoto-toshibus/feeds/kumamoto-toshibus/files/feed.zip?rid=current',
  },
  {
    id: 'kuma-bus',
    name: '熊本バス',
    url: 'https://api.gtfs-data.jp/v2/organizations/kuma-bus/feeds/kuma-bus/files/feed.zip?rid=current',
  },
  {
    id: 'kumamotodentetsu-bus',
    name: '熊本電鉄バス',
    url: 'https://api.gtfs-data.jp/v2/organizations/kumamotodentetsu/feeds/kumamotodentetsu-bus/files/feed.zip?rid=current',
  },
];

async function main() {
  await fs.mkdir(RAW_DIR, { recursive: true });
  for (const f of FEEDS) {
    console.log(`Downloading ${f.id} (${f.name})...`);
    const res = await fetch(f.url, {
      headers: { 'User-Agent': 'KumamotoTransportation/1.0' },
      signal: AbortSignal.timeout(45000),
    });
    if (!res.ok) {
      console.error(`  FAILED HTTP ${res.status} for ${f.id}`);
      continue;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const outPath = path.join(RAW_DIR, `${f.id}.zip`);
    await fs.writeFile(outPath, buf);
    const zip = await JSZip.loadAsync(buf);
    const fileNames = Object.keys(zip.files).sort();
    const hasShapes = fileNames.some((n) => n.endsWith('shapes.txt'));
    console.log(
      `  ✓ Saved ${f.id}.zip (${Math.round(buf.length / 1024)} KB) | shapes.txt=${hasShapes} | files=${fileNames.join(', ')}`
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

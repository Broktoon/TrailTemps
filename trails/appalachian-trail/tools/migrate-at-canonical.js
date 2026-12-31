#!/usr/bin/env node
/**
 * migrate-at-canonical.js
 *
 * Brings the AT's TrailTemps data in line with SectionsHiked's 2026-12 rebuild
 * (scripts/build-at-data.js there) from the NPS/ATC official centerline.
 *
 * points.json and at_meta.json are copied over from SectionsHiked unchanged.
 * trail.geojson is copied too (1.44MB, about the size of the file it replaces).
 * This tool fixes up the one file that is TrailTemps-only:
 *
 *   historical_weather.json  The normals join to points by `id`, and the ids
 *                            encode the mile. The old axis was scrambled
 *                            between miles ~270 and ~1990 (its 5-mile anchors
 *                            were matched to the wrong place on the GPS line),
 *                            and the new axis is measured, 2162.12mi rather
 *                            than 2190. Keeping the ids would put each normals
 *                            record on whatever new point now carries that
 *                            mile - up to ~15mi and more from where ERA5-Land
 *                            actually sampled it.
 *
 *                            Each record is instead re-keyed to the new point
 *                            nearest its OWN lat/lon, which is where it was
 *                            sampled. Values are unchanged; nothing is
 *                            refetched or densified (ERA5-Land's grid is ~9km).
 *
 * Because the old anchors were spread along the scrambled axis, their ground
 * positions are uneven: some stretches have two records close together and
 * others a wider gap. The gap report at the end shows how wide; app.js falls
 * back to the nearest record by mile, so a gap degrades rather than breaks.
 *
 * Reads historical_weather_backup.json (made on first run) so it can be
 * re-run safely. Writes weather_id_remap.json as an audit record.
 *
 * Run: node trails/appalachian-trail/tools/migrate-at-canonical.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { hydratePoints } = require('../../../js/hydrate-points.js');

const DATA = path.join(__dirname, '..', 'data');
const POINTS = path.join(DATA, 'points.json');
const META = path.join(DATA, 'at_meta.json');
const WX = path.join(DATA, 'historical_weather.json');
const OLD_WX = path.join(DATA, 'historical_weather_backup.json');
const REMAP = path.join(DATA, 'weather_id_remap.json');
const GAP_MI = 8;

function haversine(la1, lo1, la2, lo2) {
  const R = 3958.8, t = Math.PI / 180;
  const s = Math.sin((la2 - la1) * t / 2) ** 2
    + Math.cos(la1 * t) * Math.cos(la2 * t) * Math.sin((lo2 - lo1) * t / 2) ** 2;
  return R * 2 * Math.asin(Math.sqrt(s));
}

function main() {
  console.log('=== AT migrate-at-canonical.js ===\n');
  const meta = JSON.parse(fs.readFileSync(META, 'utf8'));
  if (!meta.hydrate || !/ANST_Centerline/.test(JSON.stringify(meta.trail.source))) {
    throw new Error('at_meta.json is not the ANST rebuild - copy points.json and at_meta.json from SectionsHiked first');
  }
  const points = hydratePoints(JSON.parse(fs.readFileSync(POINTS, 'utf8')), meta);
  console.log(`points.json: ${points.length} points, axis ${points[0].mile} - ${points[points.length - 1].mile}`);

  if (!fs.existsSync(OLD_WX)) {
    fs.copyFileSync(WX, OLD_WX);
    console.log('backed up historical_weather.json -> historical_weather_backup.json');
  }
  const wx = JSON.parse(fs.readFileSync(OLD_WX, 'utf8'));
  console.log(`normals: ${wx.points.length} records\n`);

  const byLat = new Map();
  for (const p of points) {
    const k = Math.round(p.lat * 10);
    if (!byLat.has(k)) byLat.set(k, []);
    byLat.get(k).push(p);
  }
  const nearest = (lat, lon) => {
    let best = null, bd = Infinity;
    const k = Math.round(lat * 10);
    for (let d = 0; d <= 5 && best === null; d++) {
      for (const kk of (d === 0 ? [k] : [k - d, k + d])) {
        for (const p of byLat.get(kk) || []) {
          const dist = haversine(lat, lon, p.lat, p.lon);
          if (dist < bd) { bd = dist; best = p; }
        }
      }
    }
    return { point: best, dist: bd };
  };

  const remap = [];
  const holder = new Map(); // new id -> index in out
  const out = [];
  let dropped = 0;
  for (const rec of wx.points) {
    const { point, dist } = nearest(rec.lat, rec.lon);
    if (!point) throw new Error('no new point near normals record ' + rec.id);
    const oldMile = Number(/^at-main-mi(\d+)$/.exec(rec.id)?.[1]) / 1000;
    const entry = {
      old_id: rec.id, new_id: point.id, moved_mi: +dist.toFixed(3),
      old_mile: oldMile, mile: point.mile, region: point.region_id, dropped: false,
    };
    // Two records can only share a point where both sat within 0.05mi of it;
    // keep the closer so no id carries two normals.
    if (holder.has(point.id)) {
      const j = holder.get(point.id);
      const prev = remap.find(r => r.new_id === point.id && !r.dropped);
      if (prev.moved_mi <= entry.moved_mi) { entry.new_id = null; entry.dropped = true; remap.push(entry); dropped++; continue; }
      prev.new_id = null; prev.dropped = true; out[j] = null; dropped++;
    }
    holder.set(point.id, out.length);
    remap.push(entry);
    // Keep the record's own lat/lon: that is where ERA5-Land sampled it.
    out.push(Object.assign({}, rec, { id: point.id }));
  }
  const mileById = new Map(points.map(p => [p.id, p.mile]));
  const outPoints = out.filter(Boolean).sort((a, b) => mileById.get(a.id) - mileById.get(b.id));

  fs.writeFileSync(WX, JSON.stringify({
    meta: Object.assign({}, wx.meta, {
      remapped: new Date().toISOString().slice(0, 10),
      remap_note: 'Point ids re-keyed to the NPS/ATC-centerline canonical points.json by '
        + 'nearest location. Normals values and sample locations are unchanged.',
    }),
    points: outPoints,
  }));
  fs.writeFileSync(REMAP, JSON.stringify(remap));
  console.log(`  re-keyed ${outPoints.length} normals records${dropped ? `, dropped ${dropped} as duplicates` : ''}`);

  const moves = remap.filter(r => !r.dropped).map(r => r.moved_mi).sort((a, b) => a - b);
  const q = f => moves[Math.min(moves.length - 1, Math.floor(f * moves.length))];
  console.log(`  distance to new point: median ${q(0.5).toFixed(3)}mi, 95th ${q(0.95).toFixed(3)}mi, max ${moves[moves.length - 1].toFixed(3)}mi`);
  const shifts = remap.filter(r => !r.dropped).map(r => Math.abs(r.mile - r.old_mile)).sort((a, b) => a - b);
  console.log(`  mile label change: median ${shifts[Math.floor(shifts.length / 2)].toFixed(1)}mi, max ${shifts[shifts.length - 1].toFixed(1)}mi`);

  const gaps = [];
  for (let i = 1; i < outPoints.length; i++) {
    const a = mileById.get(outPoints[i - 1].id), b = mileById.get(outPoints[i].id);
    if (b - a > GAP_MI) gaps.push({ a, b, g: b - a });
  }
  const first = mileById.get(outPoints[0].id), last = mileById.get(outPoints[outPoints.length - 1].id);
  console.log(`  records span mile ${first} - ${last}`);
  if (gaps.length) {
    console.log(`  gaps over ${GAP_MI}mi between consecutive records: ${gaps.length}`);
    gaps.sort((x, y) => y.g - x.g).slice(0, 10).forEach(x => console.log(`    mile ${x.a} -> ${x.b} (${x.g.toFixed(1)}mi)`));
  } else console.log(`  no gap over ${GAP_MI}mi between consecutive records`);
  console.log('\n  wrote historical_weather.json + weather_id_remap.json\nDone.');
}

main();

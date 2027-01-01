#!/usr/bin/env node
/* port-azt-rebuild.cjs - 2026-12-31
 *
 * Brings the rebuilt Arizona Trail into TrailTemps and re-keys its weather.
 *
 *   node trails/arizona-trail/tools/port-azt-rebuild.cjs <folder with the built files>
 *
 * The folder is the output of SectionsHiked's scripts/build-azt-data.js
 * (points.json, trail.geojson, azt_meta.json), built from the Arizona Trail
 * Association's official line. points.json and trail.geojson are copied as they
 * are; azt_meta.json gains the tables this app's pages read.
 *
 * WHY: the old main route (882.5mi) ran through BOTH alternates as well as the
 * passages they replace, with straight lines between, and counted Passage 26
 * about twice. The real main route is 793.62mi.
 *
 * WEATHER IS NOT RE-FETCHED. Each record belongs to a coordinate, and those are
 * still right; only its id and mile were wrong. A record is moved to the
 * nearest new point within KEEP_MI, and dropped if there is none: those sat on
 * the straight lines, off any trail. Safe to run again.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { hydratePoints } = require('../../../js/hydrate-points.js');

const DATA = path.join(__dirname, '..', 'data');
const SRC = process.argv[2];
if (!SRC) { console.error('Give the folder holding the built files.'); process.exit(1); }
const KEEP_MI = 0.5;
const MAX_FROM_WEATHER_MI = 5;   // ERA5-Land's grid is about 5.6mi

const read = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const r1 = x => Math.round(x * 10) / 10;
const r2 = x => Math.round(x * 100) / 100;
const RAD = Math.PI / 180;
const miles = (a, b) => 2 * 3958.8 * Math.asin(Math.sqrt(
  Math.sin((b.lat - a.lat) * RAD / 2) ** 2
  + Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin((b.lon - a.lon) * RAD / 2) ** 2));

const meta = read(path.join(SRC, 'azt_meta.json'));
const points = read(path.join(SRC, 'points.json'));
const full = hydratePoints(points, meta);

// --- meta: the same tables, plus what app.js reads ---------------------------
const spine = meta.trail.spine_miles;
const num = id => id.slice(1).replace(/^0/, '');
const GROUPS = [
  { id: 'flagstaff', label: 'Flagstaff Route', main_passage: 'p32', alt_passage: 'p33' },
  { id: 'pusch', label: 'Pusch Ridge', main_passage: 'p11', alt_passage: 'p11e' },
].map(g => {
  const r = meta.routes.find(x => x.id === g.alt_passage);
  const main = r2(r.rejoin_mile - r.junction_mile);
  return { ...g, branch_mile: r.junction_mile, rejoin_mile: r.rejoin_mile,
    main_miles: main, alt_miles: r.miles, delta_miles: r2(r.miles - main) };
});
const variant = id => {
  const g = GROUPS.find(x => x.main_passage === id || x.alt_passage === id);
  return g ? { alt_group: g.id, alt_variant: g.alt_passage === id ? 'alt' : 'main' } : {};
};
// An alternate's miles are its own, from 0; every other passage's are trail miles.
const passages = [
  ...meta.sections.map(s => ({ region: s.region_id, id: s.id, name: s.name, mile_start: s.mile_start, mile_end: s.mile_end })),
  ...meta.routes.filter(r => r.kind === 'alternate').map(r => ({
    region: r.region_id, id: r.id, name: r.name, mile_start: 0, mile_end: r.miles })),
].map(p => ({ region: p.region, id: p.id, num: /^\d+$/.test(num(p.id)) ? Number(num(p.id)) : num(p.id),
  name: p.name, mile_start: p.mile_start, mile_end: p.mile_end, ...variant(p.id) }))
  .sort((a, b) => parseInt(a.num, 10) - parseInt(b.num, 10) || String(a.num).length - String(b.num).length);

meta.trail = { ...meta.trail, map_center: [33.5, -111.5], map_zoom: 6 };
meta.passages = passages;
meta.alt_groups = GROUPS;
meta.direction_options = [
  { id: 'nobo', label: 'Northbound — Coronado Memorial/Mexico → Utah Border', total_miles: spine, is_nobo: true },
  { id: 'sobo', label: 'Southbound — Utah Border → Coronado Memorial/Mexico', total_miles: spine, is_nobo: false },
];

// --- weather -------------------------------------------------------------------
const wx = read(path.join(DATA, 'historical_weather.json'));
const moved = new Map(), dropped = [];
for (const rec of wx.points) {
  let best = null, d = Infinity;
  for (const p of full) { const m = miles(rec, p); if (m < d) { d = m; best = p; } }
  if (d > KEEP_MI) { dropped.push(`${rec.id} (${d.toFixed(2)}mi off)`); continue; }
  const had = moved.get(best.id);
  if (had && had.d <= d) { dropped.push(`${rec.id} (same point as another)`); continue; }
  moved.set(best.id, { d, rec: { ...rec, id: best.id, mile: best.mile, route_id: best.route_id, passage_id: best.section_id } });
}
const records = [...moved.values()].map(x => x.rec)
  .sort((a, b) => (a.route_id === 'main' ? 0 : 1) - (b.route_id === 'main' ? 0 : 1)
    || a.route_id.localeCompare(b.route_id) || a.mile - b.mile);

// Every point must have weather close by, found the way app.js finds it.
let worst = { mi: 0 };
for (const p of full) {
  const mine = records.filter(r => r.route_id === p.route_id);
  const r = mine.reduce((a, b) => (Math.abs(b.mile - p.mile) < Math.abs(a.mile - p.mile) ? b : a));
  const mi = miles(p, r);
  if (mi > worst.mi) worst = { mi, id: p.id };
}
if (worst.mi > MAX_FROM_WEATHER_MI) throw new Error(`${worst.id} is ${worst.mi.toFixed(1)}mi from its weather record`);

wx.points = records;
wx.meta.point_count = records.length;
fs.writeFileSync(path.join(DATA, 'historical_weather.json'), JSON.stringify(wx, null, 2));
fs.writeFileSync(path.join(DATA, 'azt_meta.json'), JSON.stringify(meta, null, 2));
for (const f of ['points.json', 'trail.geojson']) fs.copyFileSync(path.join(SRC, f), path.join(DATA, f));

console.log(`points ${points.length}, main route ${spine}mi`);
for (const g of GROUPS) console.log(`${g.label}: main ${g.main_miles}, alternate ${g.alt_miles} (${g.delta_miles})`);
console.log(`weather: ${records.length} kept, ${dropped.length} dropped: ${dropped.join(', ') || 'none'}`);
console.log(`farthest any point sits from its weather record: ${worst.mi.toFixed(1)}mi`);

// The page's fallback copy of the passage list.
const html = path.join(__dirname, '..', 'index.html');
const page = fs.readFileSync(html, 'utf8');
const nl = page.includes('\r\n') ? '\r\n' : '\n';
const rows = passages.map(p => '      ' + JSON.stringify(p)).join(',' + nl);
const next = page.replace(/(window\.AZT_PASSAGES_BOOTSTRAP = \[)[\s\S]*?(\r?\n    \];)/, (_, a, b) => a + nl + rows + b);
if (next === page && !page.includes(rows)) throw new Error('bootstrap list not found in index.html');
fs.writeFileSync(html, next);

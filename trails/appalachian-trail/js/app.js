/* Appalachian Trail Weather Planner
   - Tool A: Hike duration / end-date calculator (independent)
   - Tool A enhancement: Temperature extremes across the hike (precomputed normals; no historical API calls)
   - Tool B: Weather lookup (State + Mile selection)
   - Leaflet map + OSM tiles
   - AT overlay from local "trail.geojson"
   - Points from points.json
   - Weather: Open-Meteo forecast (5 days) + current
   - Planning (Weather tool): 7-year planning average high/low for selected Month/Day (window-smoothed)
   - Units: Fahrenheit, mph
   - Caching: localStorage
*/

function getTrailMeta() {
  const slug =
    window.TRAIL_SLUG ||
    document.body?.dataset?.trail ||
    "appalachian-trail";

  // Resolve relative to the HTML page URL (not the JS file)
  const pageDir = new URL(".", window.location.href);   // .../trails/<slug>/
  const dataDir = new URL("./data/", pageDir);          // .../trails/<slug>/data/

  return {
    slug,
    pageDir: pageDir.href,
    dataDir: dataDir.href,
    pointsUrl: new URL("points.json", dataDir).href,
    metaUrl: new URL("at_meta.json", dataDir).href,
    trailGeojsonUrl: new URL("trail.geojson", dataDir).href,
    normalsUrl: new URL("historical_weather.json", dataDir).href,
    defaultMapCenter: [38.5, -81.0],
    defaultZoom: 4,
  };
}

const META = getTrailMeta();

// Backwards-compatible aliases (so you don't have to refactor all at once)
const trailSlug = META.slug;
const POINTS_URL = META.pointsUrl;
const TRAIL_GEOJSON_URL = META.trailGeojsonUrl;
const NORMALS_URL = META.normalsUrl;

console.log("META.slug =", META.slug);
console.log("POINTS_URL =", POINTS_URL);
console.log("TRAIL_GEOJSON_URL =", TRAIL_GEOJSON_URL);
console.log("NORMALS_URL =", NORMALS_URL);

// Open-Meteo endpoints
const FORECAST_BASE = "https://api.open-meteo.com/v1/forecast";
const HIST_BASE     = "https://archive-api.open-meteo.com/v1/archive";

const FORECAST_DAILY_VARS = [
  "temperature_2m_max",
  "temperature_2m_min",
  "apparent_temperature_max",
  "apparent_temperature_min",
  "precipitation_probability_max",
  "windspeed_10m_max"
].join(",");

const HIST_DAILY_VARS = [
  "temperature_2m_max",
  "temperature_2m_min"
].join(",");

// Planning smoothing: +/- 3 days
const TYPICAL_WINDOW_DAYS = 3;

// Caching
const FORECAST_TTL_MS = 30 * 60 * 1000;            // 30 minutes
const HIST_TTL_MS     = 24 * 60 * 60 * 1000;       // 24 hours
const AT_TTL_MS       = 30 * 24 * 60 * 60 * 1000;  // 30 days
const NORMALS_TTL_MS  = 30 * 24 * 60 * 60 * 1000;  // 30 days
// Bump this whenever you rebuild or change historical_weather.json format/content
const NORMALS_CACHE_VERSION = "v4"; // v4: re-keyed to the 2026-12 ANST-centerline axis

const HF_MILE = 1022;          // Harpers Ferry, WV (nearest point to ATC HQ) on the 2026-12 axis
const FLIP_FLOP_TRAVEL_DAYS = 2;

let allPoints = [];
let allPointsSortedByMile = [];
let pointsByState = new Map();
let trailMinMiles = null;
let trailMaxMiles = null;
let trailTotalMiles = null;

// Precomputed normals
let normalsByPointId = new Map(); // pointId -> { hi:[365], lo:[365] }
let normalsByMile = [];           // [{mile, id}] sorted — nearest-mile fallback
let normalsMeta = null;

// Leaflet globals (Weather map)
let map;
let mapMarker;
let trailLayer;
let trailHaloLayer;

// Leaflet globals (Duration extremes map)
let durMap = null;
let durMapLayerGroup = null;
let durTrailLayer = null;
let durTrailHaloLayer = null;

// Map zoom requirements
const INITIAL_ZOOM = 4;
const SELECT_ZOOM  = 7;

/* ---------------------------
   AT-specific helpers (shared utils in /js/shared-utils.js)
---------------------------- */

/**
 * Canonical mile accessor (mile-only).
 * Returns NaN if missing/invalid.
 */
function getPointMile(p) {
  if (!p) return NaN;
  const m = Number(p.mile);
  return Number.isFinite(m) ? m : NaN;
}

function pointLabel(p) {
  return `${p.state} \u2013 Mile ~${fmtMile(getPointMile(p))}`;
}

/* Map helpers */
function syncWeatherMapWidthToExtremesMap() {
  refreshMapSize();
}

/* ---------------------------
   Tool A: Hike duration / end-date calculator
---------------------------- */
function isKatahdinSnowSeason(dateObj) {
  // Snow season: Oct 15 - May 15 (inclusive)
  const m = dateObj.getMonth() + 1;
  const d = dateObj.getDate();

  if (m > 10) return true;
  if (m === 10 && d >= 15) return true;

  if (m < 5) return true;
  if (m === 5 && d <= 15) return true;

  return false;
}

function isFlipFlop(direction) {
  return direction === "ff_nobo_sobo" || direction === "ff_hf_nobo_sobo" || direction === "ff_hf_sobo_nobo";
}

// Returns [{date, point}, ...] for a complete hike (one or two legs).
// For flip-flop modes the two legs are concatenated; dates skip FLIP_FLOP_TRAVEL_DAYS between them.
function buildHikePoints(startDate, direction, milesPerDay) {
  const pts = [];

  if (direction === "NOBO" || direction === "SOBO") {
    const startMile = direction === "SOBO" ? trailMaxMiles : trailMinMiles;
    const sign = direction === "SOBO" ? -1 : 1;
    const numDays = Math.ceil(trailTotalMiles / milesPerDay);
    for (let i = 0; i < numDays; i++) {
      const date = addDays(startDate, i);
      let mile = startMile + sign * milesPerDay * i;
      mile = Math.max(trailMinMiles, Math.min(trailMaxMiles, mile));
      const point = getNearestPointByMile(mile);
      if (point) pts.push({ date, point });
    }
    return pts;
  }

  if (!isFlipFlop(direction)) return pts;

  const southDist = HF_MILE - trailMinMiles; // Springer → HF
  const northDist = trailMaxMiles - HF_MILE;  // HF → Katahdin

  let leg1StartMile, leg1Sign, leg1Dist;
  let leg2StartMile, leg2Sign, leg2Dist;

  if (direction === "ff_nobo_sobo") {
    leg1StartMile = trailMinMiles; leg1Sign =  1; leg1Dist = southDist; // Springer NOBO → HF
    leg2StartMile = trailMaxMiles; leg2Sign = -1; leg2Dist = northDist; // Katahdin SOBO → HF
  } else if (direction === "ff_hf_nobo_sobo") {
    leg1StartMile = HF_MILE;       leg1Sign =  1; leg1Dist = northDist; // HF NOBO → Katahdin
    leg2StartMile = HF_MILE;       leg2Sign = -1; leg2Dist = southDist; // HF SOBO → Springer
  } else {
    // ff_hf_sobo_nobo
    leg1StartMile = HF_MILE;       leg1Sign = -1; leg1Dist = southDist; // HF SOBO → Springer
    leg2StartMile = trailMaxMiles; leg2Sign = -1; leg2Dist = northDist; // Katahdin SOBO → HF
  }

  const leg1Days = Math.ceil(leg1Dist / milesPerDay);
  const leg2Days = Math.ceil(leg2Dist / milesPerDay);

  for (let i = 0; i < leg1Days; i++) {
    const date = addDays(startDate, i);
    let mile = leg1StartMile + leg1Sign * milesPerDay * i;
    mile = Math.max(trailMinMiles, Math.min(trailMaxMiles, mile));
    const point = getNearestPointByMile(mile);
    if (point) pts.push({ date, point });
  }

  const leg2Offset = leg1Days + FLIP_FLOP_TRAVEL_DAYS;
  for (let i = 0; i < leg2Days; i++) {
    const date = addDays(startDate, leg2Offset + i);
    let mile = leg2StartMile + leg2Sign * milesPerDay * i;
    mile = Math.max(trailMinMiles, Math.min(trailMaxMiles, mile));
    const point = getNearestPointByMile(mile);
    if (point) pts.push({ date, point });
  }

  return pts;
}

// Returns the date the hiker is at Katahdin for any flip-flop direction.
function flipFlopKatahdinDate(startDate, direction, milesPerDay) {
  const southDist = HF_MILE - trailMinMiles;
  const northDist = trailMaxMiles - HF_MILE;
  if (direction === "ff_hf_nobo_sobo") {
    // Katahdin is at the END of Leg 1 (HF → Katahdin)
    return addDays(startDate, Math.ceil(northDist / milesPerDay) - 1);
  }
  // ff_nobo_sobo and ff_hf_sobo_nobo: Katahdin is at the START of Leg 2
  return addDays(startDate, Math.ceil(southDist / milesPerDay) + FLIP_FLOP_TRAVEL_DAYS);
}

// Returns {leg1Days, leg2Days, totalDays} for any flip-flop direction.
function calcFlipFlopDays(direction, milesPerDay) {
  const southDist = HF_MILE - trailMinMiles;
  const northDist = trailMaxMiles - HF_MILE;
  const leg1Days = direction === "ff_hf_nobo_sobo"
    ? Math.ceil(northDist / milesPerDay)
    : Math.ceil(southDist / milesPerDay);
  const leg2Days = direction === "ff_hf_nobo_sobo"
    ? Math.ceil(southDist / milesPerDay)
    : Math.ceil(northDist / milesPerDay);
  return { leg1Days, leg2Days, totalDays: leg1Days + FLIP_FLOP_TRAVEL_DAYS + leg2Days };
}

function renderDurationResult({ direction, startDate, endDate, distanceMiles, milesPerDay, durationDays, startDateLabel = "Start Date" }) {
  // Katahdin is reached at the END for NOBO and at the START for SOBO (given full-trail assumption)
  const katahdinDate = (direction === "SOBO") ? startDate : endDate;
  const warningNeeded = isKatahdinSnowSeason(katahdinDate);

  const startStr = startDate.toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
  const endStr   = endDate.toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });

  const directionLabel = direction === "SOBO"
    ? "Southbound (Maine to Georgia)"
    : "Northbound (Georgia to Maine)";

  const warningHtml = warningNeeded
    ? `<p style="color:#b00000; font-weight:600; margin-top:0.75rem;">
         Hiking on Mt. Katahdin, Maine during the October–May snow season is often closed or restricted based on local conditions.
       </p>`
    : "";

  el("durResult").innerHTML = `
    <table style="width:100%;">
      <tr>
        <th style="width:20%;">${startDateLabel}</th>
        <td style="width:30%;">${startStr}</td>
        <th style="width:20%;">Distance</th>
        <td style="width:30%;">${fmtMile(distanceMiles)} miles</td>
      </tr>
      <tr>
        <th>Estimated End Date</th>
        <td>${endStr}</td>
        <th>Estimated Duration</th>
        <td>${durationDays} days</td>
      </tr>
    </table>
    ${warningHtml}
  `;
}

function initDurationUI() {
  initMonthDayPickerGeneric("durMonthSelect", "durDaySelect");

  const btn = el("durBtn");
  if (btn) btn.addEventListener("click", runDurationCalculator);

  const bsBtn = el("bestStartBtn");
  if (bsBtn) bsBtn.addEventListener("click", runBestStart);

  const mpdEl = el("durMilesPerDay");
  if (mpdEl && mpdEl.value === "") mpdEl.value = "15";
}

/* ---------------------------
   Option B: Duration extremes using precomputed normals
   dayIndexFromMonthDay() is provided by shared-utils.js
---------------------------- */

function getNearestPointByMile(targetMile) {
  const arr = allPointsSortedByMile;
  if (!arr || arr.length === 0 || !Number.isFinite(targetMile)) return null;

  let lo = 0;
  let hi = arr.length - 1;

  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const m = getPointMile(arr[mid]);
    if (m === targetMile) return arr[mid];
    if (m < targetMile) lo = mid + 1;
    else hi = mid - 1;
  }

  const a = arr[Math.max(0, Math.min(arr.length - 1, hi))];
  const b = arr[Math.max(0, Math.min(arr.length - 1, lo))];
  if (!a) return b || null;
  if (!b) return a || null;

  return Math.abs(getPointMile(a) - targetMile) <= Math.abs(getPointMile(b) - targetMile) ? a : b;
}

function renderDurExtremesBlocks(hottest, coldest, { startDate, endDate, distanceMiles, durationDays, startDateLabel = "Start Date", utciCounts, direction = "NOBO", durationNote, katahdinDate } = {}) {
  // AT-specific: Katahdin snow season warning.
  // NOBO: warn if end date falls in the Oct–May closure season.
  // Flip-flop: warn if the computed Katahdin date falls in the closure season.
  // SOBO: no warning — hikers choose their Katahdin start explicitly; BestStart! eliminates snow season starts.
  let katahdinWarning = "";
  if (direction === "NOBO" && endDate && isKatahdinSnowSeason(endDate)) {
    katahdinWarning = `<p style="color:#b00000; font-weight:600; margin-top:0.5rem;">
        Hiking on Mt. Katahdin, Maine during the October–May snow season is often closed or restricted based on local conditions.
       </p>`;
  } else if (isFlipFlop(direction) && katahdinDate && isKatahdinSnowSeason(katahdinDate)) {
    katahdinWarning = `<p style="color:#b00000; font-weight:600; margin-top:0.5rem;">
        Your flip-flop itinerary places you at Mt. Katahdin, Maine during the October–May snow season. Baxter State Park often closes the summit trail during this period based on local conditions.
       </p>`;
  }

  renderDurExtremesBlocksShared(hottest, coldest, {
    startDate, endDate, distanceMiles, durationDays, startDateLabel, utciCounts,
    warningHtml: katahdinWarning,
    durationNote,
    formatLocation: (rec) => `${STATE_NAME[rec.point.state] || rec.point.state} — Mile ~${fmtMile(rec.point.mile)}`
  });
}

function renderDurExtremesMap(hottest, coldest) {
  const mapEl = el("durExtremesMap");
  if (!mapEl) return;
  if (typeof L === "undefined") return;

  const invalidate = () => {
    try { durMap.invalidateSize(); } catch {}
  };

  if (!durMap) {
 durMap = L.map("durExtremesMap", { zoomControl: true }).setView([39.5, -98.35], 4);
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: "&copy; OpenStreetMap contributors"
    }).addTo(durMap);
    durMapLayerGroup = L.layerGroup().addTo(durMap);

    // Ensure the Appalachian Trail overlay also appears on the extremes map
    loadTrailOverlayForDurMap().catch(() => {});
  }

  durMapLayerGroup.clearLayers();

  if (!hottest?.point || !coldest?.point) {
    setTimeout(invalidate, 0);
    return;
  }

  const hotLatLng = [hottest.point.lat, hottest.point.lon];
  const coldLatLng = [coldest.point.lat, coldest.point.lon];

  const hotIcon = makeColoredPinIcon("#cc0000");
  const coldIcon = makeColoredPinIcon("#0055cc");

  const hotMarker = L.marker(hotLatLng, { icon: hotIcon })
    .bindPopup(`<strong>Hottest Day</strong><br>${toISODate(hottest.date)}<br>Avg High: ${Math.round(hottest.avgHigh)} °F`)
    .addTo(durMapLayerGroup);

  const coldMarker = L.marker(coldLatLng, { icon: coldIcon })
    .bindPopup(`<strong>Coldest Day/Night</strong><br>${toISODate(coldest.date)}<br>Avg Low: ${Math.round(coldest.avgLow)} °F`)
    .addTo(durMapLayerGroup);

  // Keep pins above the trail overlay
  if (hotMarker.bringToFront) hotMarker.bringToFront();
  if (coldMarker.bringToFront) coldMarker.bringToFront();

  const bounds = L.latLngBounds([hotLatLng, coldLatLng]);
  durMap.fitBounds(bounds, { padding: [30, 30] });
  setTimeout(invalidate, 0);
}

async function computeAndRenderDurationExtremes({ direction, startDate, milesPerDay, durationDays, distanceMiles, startDateLabel = "Start Date" }) {
  setDisplayIfExists("durExtremesWrap", "none");
  setHtmlIfExists("durExtremesHot", "");
  setHtmlIfExists("durExtremesCold", "");

  if (!normalsByPointId || normalsByPointId.size === 0) {
    setDurStatus("Temperature extremes are unavailable because historical_weather.json is not loaded.");
    return;
  }

  if (!Number.isFinite(trailMinMiles) || !Number.isFinite(trailMaxMiles) || allPointsSortedByMile.length === 0) {
    setDurStatus("Trail points are still loading. Please try again in a moment.");
    return;
  }

  const hikePoints = buildHikePoints(startDate, direction, milesPerDay);

  let hottest = null;
  let coldest = null;

  const utciCounts = {
    "extreme-cold": 0, "very-strong-cold": 0, "strong-cold": 0, "moderate-cold": 0,
    "comfort": 0,
    "moderate-heat": 0, "strong-heat": 0, "very-strong-heat": 0, "extreme-heat": 0
  };

  for (const { date, point } of hikePoints) {
    const normals = normalsFor(point);

    if (!normals || !Array.isArray(normals.hi) || !Array.isArray(normals.lo)) continue;

    const monthDay = toISODate(date).slice(5); // MM-DD
    const idx = dayIndexFromMonthDay(monthDay);

    const avgHigh = normals.hi[idx];
    const avgLow  = normals.lo[idx];

    if (!Number.isFinite(avgHigh) || !Number.isFinite(avgLow)) continue;

    const appHigh = (normals.hi_app && Number.isFinite(normals.hi_app[idx]))
      ? normals.hi_app[idx]
      : (normals.rh_hi ? (heatIndex(avgHigh, normals.rh_hi[idx]) ?? avgHigh) : avgHigh);

    const wsVal = (normals.ws && Number.isFinite(normals.ws[idx])) ? normals.ws[idx] : 0;
    const appLow = (normals.lo_app && Number.isFinite(normals.lo_app[idx]))
      ? normals.lo_app[idx]
      : (windChill(avgLow, wsVal) ?? avgLow);

    const rhHigh = (normals.rh_hi && Number.isFinite(normals.rh_hi[idx])) ? normals.rh_hi[idx] : null;
    const rhLow  = (normals.rh_lo && Number.isFinite(normals.rh_lo[idx])) ? normals.rh_lo[idx] : null;

    const rec = { date, targetMile: point.mile, point, avgHigh, avgLow, appHigh, appLow, rhHigh, rhLow };

    if (!hottest || rec.appHigh > hottest.appHigh) hottest = rec;
    if (!coldest || rec.appLow  < coldest.appLow)  coldest = rec;

    const highScore = utciScoreHigh(appHigh);
    const lowScore  = utciScoreLow(appLow);
    utciCounts[utciCategoryDay(highScore, lowScore, appHigh, appLow)]++;
  }

  const endDate = hikePoints.length > 0
    ? hikePoints[hikePoints.length - 1].date
    : addDays(startDate, (durationDays || 0) - 1);

  const totalCalendarDays = (hikePoints.length > 0 && startDate)
    ? Math.round((endDate - startDate) / 86400000) + 1
    : (durationDays || 0);

  const durationNote = isFlipFlop(direction)
    ? `Includes ${FLIP_FLOP_TRAVEL_DAYS} travel days between legs at Harpers Ferry, WV (~mile 1,012)`
    : undefined;

  const katahdinDate = isFlipFlop(direction)
    ? flipFlopKatahdinDate(startDate, direction, milesPerDay)
    : undefined;

  setDisplayIfExists("durExtremesWrap", "block");
  renderDurExtremesBlocks(hottest, coldest, {
    startDate,
    endDate,
    distanceMiles,
    durationDays: totalCalendarDays,
    startDateLabel,
    utciCounts,
    direction,
    durationNote,
    katahdinDate
  });
  renderDurExtremesMap(hottest, coldest);
}

function runDurationCalculator() {
  setDurStatus("");
  if (el("durResult")) el("durResult").innerHTML = "";
  if (el("bestStartResult")) el("bestStartResult").innerHTML = "";
  setDisplayIfExists("durExtremesWrap", "none");

  const direction = el("durDirectionSelect")?.value || "NOBO";
  const monthDay = getSelectedMonthDay("durMonthSelect", "durDaySelect");
  const mpd = numVal("durMilesPerDay");

  if (!monthDay) {
    setDurStatus("Please choose a Start Date (month and day).");
    return;
  }
  if (mpd == null || mpd <= 0) {
    setDurStatus("Please enter Miles per Day.");
    return;
  }
  if (mpd < 7) {
    setDurStatus("For this planner, hikes must average at least 7 miles per day.");
    return;
  }
  if (!Number.isFinite(trailTotalMiles) || trailTotalMiles == null) {
    setDurStatus("Trail distance is still loading. Please try again in a moment.");
    return;
  }

  const startDate = resolveStartDate(monthDay);
  const distance = trailTotalMiles;

  let durationDays;
  if (isFlipFlop(direction)) {
    const { totalDays } = calcFlipFlopDays(direction, mpd);
    durationDays = totalDays;
  } else {
    durationDays = Math.ceil(distance / mpd);
  }

  if (durationDays > 365) {
    setDurStatus("For this planner, hikes cannot exceed one year (365 days). Please adjust Miles per Day.");
    return;
  }

  if (normalsByPointId && normalsByPointId.size > 0) {
    computeAndRenderDurationExtremes({
      direction,
      startDate,
      milesPerDay: mpd,
      durationDays,
      distanceMiles: distance
    }).catch(err => {
      console.error(err);
      setDurStatus(`Error computing temperature extremes: ${err.message}`);
    });
  } else {
    setDurStatus("Temperature extremes will appear once historical_weather.json is available.");
  }
}

/* ---------------------------
   BestStart: UTCI thermal comfort scoring
   UTCI scoring functions now live in shared-utils.js.
   This thin wrapper handles AT-specific logic (Katahdin eliminator).
---------------------------- */
function runBestStart() {
  setDurStatus("");
  if (el("bestStartResult")) el("bestStartResult").innerHTML = "";
  if (el("durResult")) el("durResult").innerHTML = "";
  setDisplayIfExists("durExtremesWrap", "none");

  const direction = el("durDirectionSelect")?.value || "NOBO";
  const mpd = numVal("durMilesPerDay");

  if (mpd == null || mpd <= 0) {
    setDurStatus("Please enter Miles per Day.");
    return;
  }
  if (mpd < 7) {
    setDurStatus("For this planner, hikes must average at least 7 miles per day.");
    return;
  }
  if (!Number.isFinite(trailTotalMiles)) {
    setDurStatus("Trail data is still loading. Please try again in a moment.");
    return;
  }
  if (!normalsByPointId || normalsByPointId.size === 0) {
    setDurStatus("Historical weather data is still loading. Please try again in a moment.");
    return;
  }

  let durationDays;
  if (isFlipFlop(direction)) {
    const { totalDays } = calcFlipFlopDays(direction, mpd);
    durationDays = totalDays;
  } else {
    durationDays = Math.ceil(trailTotalMiles / mpd);
  }

  if (durationDays > 365) {
    setDurStatus("For this planner, hikes cannot exceed one year (365 days). Please adjust Miles per Day.");
    return;
  }

  function getAtNormals(point) {
    const raw = normalsFor(point);
    if (!raw) return null;
    return {
      app_hi: raw.hi_app || raw.hi || [],
      app_lo: raw.lo_app || raw.lo || [],
    };
  }

  const { bestStartDate } = runBestStartShared({
    durationDays,
    getHikePoints: (startDate) => buildHikePoints(startDate, direction, mpd),
    getNormals: getAtNormals,
    eliminator: (startDate, endDate) => {
      if (direction === "SOBO") return isKatahdinSnowSeason(startDate);
      if (direction === "NOBO") return isKatahdinSnowSeason(endDate);
      if (isFlipFlop(direction)) return isKatahdinSnowSeason(flipFlopKatahdinDate(startDate, direction, mpd));
      return false;
    }
  });

  if (!bestStartDate) {
    setHtmlIfExists("bestStartResult",
      `<p style="color:#b00000; font-weight:600; margin-top:0.75rem;">
        No valid start date found — every possible start date includes at least one day of
        extreme heat or cold stress. Try adjusting miles per day.
       </p>`);
    return;
  }

  computeAndRenderDurationExtremes({
    direction,
    startDate: bestStartDate,
    milesPerDay: mpd,
    durationDays,
    distanceMiles: trailTotalMiles,
    startDateLabel: "<em>BestStart!</em> Date"
  }).catch(err => {
    console.error(err);
    setDurStatus(`Error computing temperature extremes: ${err.message}`);
  });
}

// Northbound order (GA -> ME)
const STATE_ORDER = [
  "GA","NC","TN","VA","WV","MD","PA","NJ","NY","CT","MA","VT","NH","ME"
];

const STATE_NAME = {
  GA: "Georgia",
  // From Doe Knob to Doll Flats (~226mi) the AT weaves across the NC/TN line
  // over 800 times, so that stretch is one combined region rather than a
  // near-arbitrary NC or TN. NC and TN alone are the stretches either side.
  "NC-TN": "North Carolina / Tennessee",
  NC: "North Carolina",
  TN: "Tennessee",
  VA: "Virginia",
  WV: "West Virginia",
  MD: "Maryland",
  PA: "Pennsylvania",
  NJ: "New Jersey",
  NY: "New York",
  CT: "Connecticut",
  MA: "Massachusetts",
  VT: "Vermont",
  NH: "New Hampshire",
  ME: "Maine"
};

/* ---------------------------
   State + Mile selection
---------------------------- */
function buildPointsByState() {
  pointsByState = new Map();
  for (const p of allPoints) {
    const st = p.state;
    if (!pointsByState.has(st)) pointsByState.set(st, []);
    pointsByState.get(st).push(p);
  }
  for (const [, arr] of pointsByState.entries()) {
    arr.sort((a, b) => getPointMile(a) - getPointMile(b));
  }
}

// Each state is one contiguous run of the axis: the rebuild assigns border
// weaves to a single state (or to the combined NC-TN region), so no point
// sits in a brief excursion that would widen a range.
function getStateMileRange(state) {
  const arr = pointsByState.get(state) || [];
  if (arr.length === 0) return null;
  const miles = arr.map(p => getPointMile(p)).filter(Number.isFinite);
  if (miles.length === 0) return null;
  return { min: Math.min(...miles), max: Math.max(...miles) };
}


function renderStateOptions() {
  const stateSel = el("stateSelect");
  if (!stateSel) return;
  stateSel.innerHTML = "";

  const statesInData = Array.from(pointsByState.keys());

  // Trail order, by where each state's range starts. STATE_ORDER has no
  // combined "NC-TN" entry, so sorting by it put North Carolina / Tennessee
  // at the bottom of the list.
  const startMile = st => getStateMileRange(st)?.min ?? Infinity;
  statesInData.sort((a, b) => startMile(a) - startMile(b));

  for (const st of statesInData) {
    const range = getStateMileRange(st);
    const rangeStr = range ? ` (Miles ${Math.round(range.min)}–${Math.round(range.max)})` : "";
    const opt = document.createElement("option");
    opt.value = st;
    opt.textContent = (STATE_NAME[st] || st) + rangeStr;
    stateSel.appendChild(opt);
  }

  if (statesInData.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "No states loaded";
    stateSel.appendChild(opt);
  }
}

function getSelectedPointFromMileInput() {
  const state = el("stateSelect")?.value;
  const mileRaw = el("atMileInput")?.value;
  if (!state || mileRaw === "" || mileRaw == null) return null;

  const mile = Number(mileRaw);
  if (!Number.isFinite(mile)) return null;

  return getNearestPointByMile(mile) || null;
}

/* ---------------------------
   Map (Weather tool)
---------------------------- */
function refreshMapSize() {
  if (!map) return;
  setTimeout(() => {
    try { map.invalidateSize(); } catch {}
  }, 0);
}

function ensureWeatherMapVisibleAndInitialized() {
  const wrap = el("weatherMapWrap");
  if (wrap) wrap.style.display = "block";

  // Initialize Leaflet only once, and only after the container is visible
  if (!map) {
    initMap();
    loadTrailOverlay(); // keep AT overlay behavior, but only once map exists
  }

  refreshMapSize();
}

function initMap() {
  if (typeof L === "undefined") {
    console.warn("Leaflet not loaded (L is undefined).");
    return;
  }

// Placeholder view; will be fit to trail bounds after points.json loads
map = L.map("map", { zoomControl: true }).setView(META.defaultMapCenter, META.defaultZoom);

  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: "&copy; OpenStreetMap contributors"
  }).addTo(map);

  window.addEventListener("resize", () => {
    refreshMapSize();
  });
}

function updateMap(point) {
  if (!map) return;

  const latlng = [point.lat, point.lon];

  if (!mapMarker) {
    mapMarker = L.marker(latlng).addTo(map);
  } else {
    mapMarker.setLatLng(latlng);
  }

  mapMarker.bindPopup(pointLabel(point));
  map.setView(latlng, SELECT_ZOOM);

  if (mapMarker.bringToFront) mapMarker.bringToFront();
  refreshMapSize();
}

/* ---------------------------
   Local AT overlay
---------------------------- */
async function loadTrailOverlay() {
  if (!map) return;

  const CACHE_KEY = `trail_geojson_${trailSlug}_v2`;
  const cached = cacheGet(CACHE_KEY, AT_TTL_MS);

  try {
    let geojson = cached;
    if (!geojson) {
      const resp = await fetch(TRAIL_GEOJSON_URL, { cache: "no-cache" });
      if (!resp.ok) throw new Error(`Failed to load ${TRAIL_GEOJSON_URL} (${resp.status})`);
      geojson = await resp.json();
      cacheSet(CACHE_KEY, geojson);
    }

    if (trailLayer) { try { map.removeLayer(trailLayer); } catch {} trailLayer = null; }
    if (trailHaloLayer) { try { map.removeLayer(trailHaloLayer); } catch {} trailHaloLayer = null; }

    trailHaloLayer = L.geoJSON(geojson, {
      style: () => ({
        color: "#ffffff",
        weight: 8,
        opacity: 0.55,
        lineCap: "round",
        lineJoin: "round"
      }),
      interactive: false
    }).addTo(map);

    trailLayer = L.geoJSON(geojson, {
      style: () => ({
        color: "#cc0000",
        weight: 4.5,
        opacity: 0.95,
        lineCap: "round",
        lineJoin: "round"
      }),
      interactive: false
    }).addTo(map);

    if (trailHaloLayer.bringToBack) trailHaloLayer.bringToBack();
    if (trailLayer.bringToBack) trailLayer.bringToBack();
    if (mapMarker && mapMarker.bringToFront) mapMarker.bringToFront();

  } catch (e) {
    console.warn("AT overlay failed:", e);
  } finally {
    refreshMapSize();
  }
}

// Same AT overlay for the Temperature Extremes map
async function loadTrailOverlayForDurMap() {
  if (!durMap) return;

  const CACHE_KEY = `trail_geojson_${trailSlug}_v2`;
  const cached = cacheGet(CACHE_KEY, AT_TTL_MS);

  try {
    let geojson = cached;
    if (!geojson) {
      const resp = await fetch(TRAIL_GEOJSON_URL, { cache: "no-cache" });
      if (!resp.ok) throw new Error(`Failed to load ${TRAIL_GEOJSON_URL} (${resp.status})`);
      geojson = await resp.json();
      cacheSet(CACHE_KEY, geojson);
    }

    if (durTrailLayer) { try { durMap.removeLayer(durTrailLayer); } catch {} durTrailLayer = null; }
    if (durTrailHaloLayer) { try { durMap.removeLayer(durTrailHaloLayer); } catch {} durTrailHaloLayer = null; }

    durTrailHaloLayer = L.geoJSON(geojson, {
      style: () => ({
        color: "#ffffff",
        weight: 8,
        opacity: 0.55,
        lineCap: "round",
        lineJoin: "round"
      }),
      interactive: false
    }).addTo(durMap);

    durTrailLayer = L.geoJSON(geojson, {
      style: () => ({
        color: "#cc0000",
        weight: 4.5,
        opacity: 0.95,
        lineCap: "round",
        lineJoin: "round"
      }),
      interactive: false
    }).addTo(durMap);

    if (durTrailHaloLayer.bringToBack) durTrailHaloLayer.bringToBack();
    if (durTrailLayer.bringToBack) durTrailLayer.bringToBack();

  } catch (e) {
    console.warn("AT overlay (extremes map) failed:", e);
  } finally {
    try { durMap.invalidateSize(); } catch {}
  }
}

/* ---------------------------
   Data loading
---------------------------- */
async function loadPoints() {
  // points.json carries only lat, lon, mile, route_id, trail_elev and state;
  // id, section and region are rebuilt from at_meta.json (hydrate-points.js),
  // so the two files must always be the same vintage.
  const [resp, metaResp] = await Promise.all([
    fetch(POINTS_URL, { cache: "no-cache" }),
    fetch(META.metaUrl, { cache: "no-cache" }),
  ]);
  if (!resp.ok) throw new Error(`Failed to load ${POINTS_URL} (${resp.status})`);
  if (!metaResp.ok) throw new Error(`Failed to load ${META.metaUrl} (${metaResp.status})`);
  const atMeta = await metaResp.json();
  if (!atMeta?.hydrate) throw new Error("at_meta.json has no hydrate block");
  const data = hydratePoints(await resp.json(), atMeta);

  allPoints = data
    .map(p => {
      const state = (p.state || "").toString().toUpperCase();

   const mileVal = Number(p.mile);

      const lat = Number(p.lat);
      const lon = Number(p.lon);

      // Preserve existing id if present; otherwise generate something stable-ish.
      // (We are NOT changing id strategy here.)
      const id = (p.id != null ? String(p.id) : `${state}_${mileVal}`);

      return {
        ...p,
        state,
        mile: mileVal,         // normalized numeric
        lat,
        lon,
        id
      };
    })
    .filter(p =>
      p &&
      p.state &&
      Number.isFinite(getPointMile(p)) &&
      Number.isFinite(p.lat) &&
      Number.isFinite(p.lon)
    );

  trailMaxMiles = allPoints.reduce((mx, p) => Math.max(mx, getPointMile(p)), -Infinity);
  trailMinMiles = allPoints.reduce((mn, p) => Math.min(mn, getPointMile(p)),  Infinity);
  trailTotalMiles = (Number.isFinite(trailMaxMiles) && Number.isFinite(trailMinMiles))
    ? (trailMaxMiles - trailMinMiles)
    : null;

  allPointsSortedByMile = [...allPoints].sort((a, b) => getPointMile(a) - getPointMile(b));

  buildPointsByState();
}

async function loadPrecomputedNormals() {
  // historical_weather.json is too large for localStorage — rely on HTTP cache instead.
  const resp = await fetch(NORMALS_URL);
  if (!resp.ok) {
    throw new Error(`Failed to load ${NORMALS_URL} (${resp.status})`);
  }
  const payload = await resp.json();

  normalsByPointId = new Map();
  normalsMeta = payload.meta || null;

  const pts = payload.points || [];
  for (const p of pts) {
    if (!p || !p.id) continue;
    if (!Array.isArray(p.hi) || !Array.isArray(p.lo)) continue;
    normalsByPointId.set(String(p.id), {
      hi:     p.hi,
      lo:     p.lo,
      hi_app: Array.isArray(p.hi_app) ? p.hi_app : null,
      lo_app: Array.isArray(p.lo_app) ? p.lo_app : null,
      rh_hi:  Array.isArray(p.rh_hi)  ? p.rh_hi  : null,
      rh_lo:  Array.isArray(p.rh_lo)  ? p.rh_lo  : null,
      ws:     Array.isArray(p.ws)     ? p.ws     : null,
    });
  }

  // Sorted mile index, so a point without its own normals record can fall
  // back to the nearest one. points.json is far denser than the weather
  // samples (which sit ~5 miles apart, matching ERA5-Land's ~9km grid), so
  // most points will never have an exact id match.
  //
  // historical_weather.json records carry no `mile` field — only id/lat/lon —
  // so the mile is read out of the id, which is generated as
  // `at-main-mi<mile*1000>` (verified: all 439 parse and agree with points.json).
  const mileOf = (p) => {
    if (Number.isFinite(Number(p.mile))) return Number(p.mile);
    const m = /^at-main-mi(\d+)$/.exec(String(p.id || ""));
    return m ? Number(m[1]) / 1000 : NaN;
  };
  normalsByMile = pts
    .filter(p => p && p.id && normalsByPointId.has(String(p.id)) && Number.isFinite(mileOf(p)))
    .map(p => ({ mile: mileOf(p), id: String(p.id) }))
    .sort((a, b) => a.mile - b.mile);
}

/**
 * Normals for a point: exact id, then nearest by mile.
 * The nearest-mile fallback is what lets points.json change resolution
 * independently of historical_weather.json.
 */
function normalsFor(point) {
  if (!point) return null;
  const direct = normalsByPointId.get(point.id);
  if (direct) return direct;

  if (!normalsByMile.length) return null;
  const mile = getPointMile(point);
  if (!Number.isFinite(mile)) return null;

  let lo = 0, hi = normalsByMile.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (normalsByMile[mid].mile === mile) { lo = mid; break; }
    if (normalsByMile[mid].mile < mile) lo = mid + 1; else hi = mid - 1;
  }
  const a = normalsByMile[Math.max(0, Math.min(normalsByMile.length - 1, hi))];
  const b = normalsByMile[Math.max(0, Math.min(normalsByMile.length - 1, lo))];
  const best = !a ? b : !b ? a
    : (Math.abs(a.mile - mile) <= Math.abs(b.mile - mile) ? a : b);
  return best ? normalsByPointId.get(best.id) || null : null;
}

/* ---------------------------
   Open-Meteo
---------------------------- */
async function fetchForecast(point) {
  const cacheKey = `forecast:${point.id}`;
  const cached = cacheGet(cacheKey, FORECAST_TTL_MS);
  if (cached) return cached;

  const url = new URL(FORECAST_BASE);
  url.searchParams.set("latitude",  point.lat);
  url.searchParams.set("longitude", point.lon);
  url.searchParams.set("daily", FORECAST_DAILY_VARS);
  url.searchParams.set("current_weather", "true");
  url.searchParams.set("temperature_unit", "fahrenheit");
  url.searchParams.set("windspeed_unit", "mph");
  url.searchParams.set("timezone", "auto");
  url.searchParams.set("forecast_days", "5");

  const resp = await fetch(url.toString());
  if (!resp.ok) throw new Error(`Forecast request failed (${resp.status})`);
  const data = await resp.json();

  cacheSet(cacheKey, data);
  return data;
}

function lastSevenYearsRange() {
  const today = new Date();
  const end = addDays(today, -2);

  const start = new Date(end.getTime());
  start.setFullYear(start.getFullYear() - 7);

  return { start_date: toISODate(start), end_date: toISODate(end) };
}

async function fetchHistorical(point, range) {
  const cacheKey = `hist:${point.id}:${range.start_date}:${range.end_date}`;
  const cached = cacheGet(cacheKey, HIST_TTL_MS);
  if (cached) return cached;

  const url = new URL(HIST_BASE);
  url.searchParams.set("latitude",  point.lat);
  url.searchParams.set("longitude", point.lon);
  url.searchParams.set("start_date", range.start_date);
  url.searchParams.set("end_date", range.end_date);
  url.searchParams.set("daily", HIST_DAILY_VARS);
  url.searchParams.set("temperature_unit", "fahrenheit");
  url.searchParams.set("timezone", "auto");

  const resp = await fetch(url.toString());
  if (!resp.ok) throw new Error(`Historical request failed (${resp.status})`);
  const data = await resp.json();

  cacheSet(cacheKey, data);
  return data;
}

/* ---------------------------
   Planning computation (Weather tool)
---------------------------- */
function avg(arr) {
  if (!arr || arr.length === 0) return null;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

function indexHistoricalByMonthDay(histDaily) {
  const idx = new Map();
  const times = histDaily.time || [];
  const tmax  = histDaily.temperature_2m_max || [];
  const tmin  = histDaily.temperature_2m_min || [];

  for (let i = 0; i < times.length; i++) {
    const md = times[i].slice(5); // "MM-DD"
    if (!idx.has(md)) idx.set(md, { max: [], min: [] });
    const bucket = idx.get(md);
    if (tmax[i] != null) bucket.max.push(tmax[i]);
    if (tmin[i] != null) bucket.min.push(tmin[i]);
  }
  return idx;
}

function mdWindowKeys(dateISO, windowDays) {
  const parts = dateISO.split("-").map(Number);
  const m = parts[1];
  const d = parts[2];
  const base = new Date(2001, m - 1, d);

  const keys = [];
  for (let offset = -windowDays; offset <= windowDays; offset++) {
    const dt = addDays(base, offset);
    const mm = String(dt.getMonth() + 1).padStart(2, "0");
    const dd = String(dt.getDate()).padStart(2, "0");
    keys.push(`${mm}-${dd}`);
  }
  return keys;
}

function computePlanningAverageForMonthDay(histDaily, monthDay, windowDays) {
  const idx = indexHistoricalByMonthDay(histDaily);
  const fakeISO = `2001-${monthDay}`;
  const keys = mdWindowKeys(fakeISO, windowDays);

  const maxVals = [];
  const minVals = [];

  for (const k of keys) {
    const bucket = idx.get(k);
    if (!bucket) continue;
    maxVals.push(...bucket.max);
    minVals.push(...bucket.min);
  }

  return {
    monthDay,
    avgHigh: avg(maxVals),
    avgLow: avg(minVals)
  };
}

/* ---------------------------
   Rendering (Weather tool)
---------------------------- */
function renderPlanningSummary(point, monthDay, range, avgHigh, avgLow, appHigh, appLow) {
  const niceDate = formatMonthDayName(monthDay);

  const appHighRow = appHigh != null
    ? `<tr><th>Apparent High</th><td>${Math.round(appHigh)} \u00B0F</td></tr>` : "";
  const appLowRow  = appLow  != null
    ? `<tr><th>Apparent Low</th><td>${Math.round(appLow)} \u00B0F</td></tr>`  : "";

  el("planningSummaryBlock").innerHTML = `
    <h2>Planning: 7-year average</h2>
    <table>
      <tr><th>Location</th><td>${pointLabel(point)}</td></tr>
      <tr><th>Planning Date</th><td>${niceDate}</td></tr>
      <tr><th>7-year Avg High</th><td>${avgHigh != null ? Math.round(avgHigh) + " °F" : "—"}</td></tr>
      ${appHighRow}
      <tr><th>7-year Avg Low</th><td>${avgLow != null ? Math.round(avgLow) + " °F" : "—"}</td></tr>
      ${appLowRow}
      <tr><th>Historical Range Used</th><td>${range.start_date} to ${range.end_date}</td></tr>
    </table>
    <p class="note">
      Averages are computed from daily highs/lows across the range above, using a
      ${TYPICAL_WINDOW_DAYS * 2 + 1}-day window centered on the Planning Date.
      This is a "recent planning average," not an official 30-year climate normal.
    </p>
  `;
}

function renderCurrent(forecastData, point) {
  const c = forecastData.current_weather;
  if (!c) {
    el("currentBlock").innerHTML = "";
    return;
  }

  el("currentBlock").innerHTML = `
    <h2>Current conditions</h2>
    <table>
      <tr><th>Location</th><td>${pointLabel(point)}</td></tr>
      <tr><th>Temperature</th><td>${Math.round(c.temperature)} °F</td></tr>
      <tr><th>Wind</th><td>${Math.round(c.windspeed)} mph</td></tr>
      <tr><th>Time</th><td>${c.time}</td></tr>
    </table>
  `;
}

function renderForecastTable(forecastData) {
  const d = forecastData.daily;
  if (!d || !d.time) {
    el("forecastBlock").innerHTML = "";
    return;
  }

  const rows = d.time.map((date, i) => {
    const hi     = d.temperature_2m_max?.[i];
    const lo     = d.temperature_2m_min?.[i];
    const app_hi = d.apparent_temperature_max?.[i];
    const app_lo = d.apparent_temperature_min?.[i];
    const p      = d.precipitation_probability_max?.[i];
    const w      = d.windspeed_10m_max?.[i];

    return `
      <tr>
        <td>${date}</td>
        <td>${hi != null ? Math.round(hi) + " °F" : ""}</td>
        <td>${app_hi != null ? Math.round(app_hi) + " °F" : ""}</td>
        <td>${lo != null ? Math.round(lo) + " °F" : ""}</td>
        <td>${app_lo != null ? Math.round(app_lo) + " °F" : ""}</td>
        <td>${p != null ? Math.round(p) + "%" : ""}</td>
        <td>${w != null ? Math.round(w) + " mph" : ""}</td>
      </tr>
    `;
  }).join("");

  el("forecastBlock").innerHTML = `
    <h2>5-day forecast</h2>
    <table>
      <tr>
        <th>Date</th>
        <th>Forecast High</th>
        <th>Apparent High</th>
        <th>Forecast Low</th>
        <th>Apparent Low</th>
        <th>Precip (max)</th>
        <th>Wind (max)</th>
      </tr>
      ${rows}
    </table>
  `;

  refreshMapSize();
}

/* ---------------------------
   Weather run
---------------------------- */
async function runWeather() {
  setWeatherStatus("");

  const state = el("stateSelect")?.value;
  const mileRaw = el("atMileInput")?.value;

  if (!state) {
    setWeatherStatus("Please select a state.");
    return;
  }
  if (mileRaw === "" || mileRaw == null) {
    setWeatherStatus("Please enter a northbound mile.");
    return;
  }
  const mileNum = Number(mileRaw);
  if (!Number.isFinite(mileNum) || mileNum < 0) {
    setWeatherStatus("Please enter a valid mile number.");
    return;
  }
  const range = getStateMileRange(state);
  if (range && (mileNum < range.min || mileNum > range.max)) {
    setWeatherStatus(`Mile ${mileNum} is outside ${STATE_NAME[state] || state}'s range (Miles ${Math.round(range.min)}–${Math.round(range.max)}).`);
    return;
  }
  if (!range && (mileNum < trailMinMiles || mileNum > trailMaxMiles)) {
    setWeatherStatus(`Please enter a northbound mile between ${fmtMile(trailMinMiles)} and ${fmtMile(trailMaxMiles)}.`);
    return;
  }

  const point = getSelectedPointFromMileInput();
  if (!point) {
    setWeatherStatus("No trail point found for that mile. Please try again.");
    return;
  }

  const monthDay = getSelectedMonthDay("monthSelect", "daySelect");
  if (!monthDay) {
    setWeatherStatus("Please choose a planning date.");
    return;
  }

  ensureWeatherMapVisibleAndInitialized();
  updateMap(point);

  el("planningSummaryBlock").innerHTML = "";
  el("currentBlock").innerHTML = "";
  el("forecastBlock").innerHTML = "";

  try {
    const forecastData = await fetchForecast(point);

    renderCurrent(forecastData, point);
    renderForecastTable(forecastData);

    const range = lastSevenYearsRange();

    const histData = await fetchHistorical(point, range);
    const histDaily = histData?.daily;

    if (!histDaily?.time) {
      return;
    }

    const planning = computePlanningAverageForMonthDay(histDaily, monthDay, TYPICAL_WINDOW_DAYS);

    // Apparent temps from precomputed normals (if available for this point)
    let appHigh = null;
    let appLow  = null;
    const nearestNormals = normalsFor(point);
    if (nearestNormals) {
      const idx = dayIndexFromMonthDay(monthDay);
      if (nearestNormals.hi_app && Number.isFinite(nearestNormals.hi_app[idx])) appHigh = nearestNormals.hi_app[idx];
      if (nearestNormals.lo_app && Number.isFinite(nearestNormals.lo_app[idx])) appLow  = nearestNormals.lo_app[idx];
    }

    renderPlanningSummary(point, monthDay, range, planning.avgHigh, planning.avgLow, appHigh, appLow);

    const forecastAppLows = forecastData.daily?.apparent_temperature_min || [];
    if (forecastAppLows.some(v => Number.isFinite(v) && v <= 20) ||
        (Number.isFinite(appLow) && appLow <= 20)) {
      const s = el("weatherStatus");
      if (s) s.innerHTML = '<p style="color:#003388; font-weight:600; margin:0.5rem 0 0;">&#9888; Cold Advisory: Apparent low temperatures at or below 20&nbsp;&deg;F are indicated for this location and date. Conditions at this level may be hazardous without proper cold-weather gear. Check local NWS forecasts before setting out.</p>';
    }

  } catch (err) {
    console.error(err);
  } finally {
    refreshMapSize();
  }
}

/* ---------------------------
   UI init
---------------------------- */
function initWeatherUI() {
  el("goBtn")?.addEventListener("click", runWeather);

  el("stateSelect")?.addEventListener("change", () => {
    el("atMileInput") && (el("atMileInput").value = "");
  });

  initMonthDayPickerGeneric("monthSelect", "daySelect");
}

/* ---------------------------
   Main
   IMPORTANT: run only after DOM is ready so dropdowns populate reliably
---------------------------- */
async function main() {
  // Tool A init
  initDurationUI();

  // Tool B init
  initWeatherUI();

  initMap();

  // Load trail overlay (non-blocking)
  loadTrailOverlay();

  try {
    await loadPoints();
    // Auto-fit the Weather map to this trail using points.json (runs once at startup)
if (map) {
  const b = boundsFromPoints(allPoints);
  if (b) map.fitBounds(b, { padding: [20, 20] });
}

    renderStateOptions();

    const stateSel = el("stateSelect");
    const firstState = stateSel?.value;
    if (firstState) {
      // Range shown in dropdown labels; no separate hint needed
    }

    // Load precomputed normals (best-effort)
    try {
      await loadPrecomputedNormals();
      const count = normalsByPointId.size;
      const years = normalsMeta?.normals_range || normalsMeta?.source || "";
      setDurStatus(`Historical weather data loaded (${count} points, ${years}).`);
      setTimeout(() => setDurStatus(""), 4000);
    } catch (e) {
      console.warn(e);
      setDurStatus(`Precomputed planning normals not found. Add /trails/${trailSlug}/data/historical_weather.json to enable temperature extremes.`);
    }

    setTimeout(() => {
      refreshMapSize();
    }, 250);

  } catch (err) {
    console.error(err);
  }
}

// Ensure initialization runs after the DOM is ready (covers cases where the script is loaded in <head> without defer)
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => {
    main().catch(err => {
      console.error(err);
    });
  });
} else {
  main().catch(err => {
    console.error(err);
  });
}
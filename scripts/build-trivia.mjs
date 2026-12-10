// Builds public/trivia/network.json from Network Rail's full timetable (the "NWR Schedule"
// product on the Rail Data Marketplace, file CIF_ALL_FULL_DAILY_toc-full.json.gz).
//
//   node scripts/build-trivia.mjs [path/to/CIF_ALL_FULL_DAILY_toc-full.json.gz]
//
// For one reference weekday, Saturday and Sunday it works out which trains run, keeps
// the ones that carry passengers, and records which stations each station has a direct
// train to. Everything the trivia page ranks is derived from that.

import fs from 'node:fs';
import zlib from 'node:zlib';
import readline from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const input = process.argv[2] || path.join(root, 'data', 'CIF_ALL_FULL_DAILY_toc-full.json.gz');
const output = process.env.OUT || path.join(root, 'public', 'trivia', 'network.json');

// The reference days: mid-April 2027. Chosen by comparing weeks: January has long blockades (the
// North Wales coast and the Huddersfield line are bus-replaced), and from June the data thins out
// ahead of the May timetable change. Easter 2027 is 28 March.
// Override with WEEKDAY=YYYY-MM-DD SATURDAY=... SUNDAY=... to try other weeks.
const longDate = (iso) => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const pick = (env, fallback) => ({ date: process.env[env] || fallback, label: longDate(process.env[env] || fallback) });
const DAYS = {
  weekday: pick('WEEKDAY', '2027-04-14'),
  saturday: pick('SATURDAY', '2027-04-17'),
  sunday: pick('SUNDAY', '2027-04-18'),
};
// Bus replacements, bus timetable entries and ships are not trains.
const NOT_TRAINS = new Set(['BR', 'BS', 'SS']);
// When several records for one train apply on a day, the highest wins (cancel > overlay > new > permanent).
const STP_RANK = { P: 1, N: 2, O: 3, C: 4 };

const stations = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'stations.json'), 'utf8'));
const crsList = stations.map((s) => s[0]);
const indexOf = new Map(crsList.map((c, i) => [c, i]));
const N = crsList.length;

const weekdayIndex = (iso) => (new Date(iso + 'T12:00:00Z').getUTCDay() + 6) % 7; // 0 = Monday
for (const d of Object.values(DAYS)) d.dow = weekdayIndex(d.date);

const toMins = (t) => (t && t !== '0000' ? Number(t.slice(0, 2)) * 60 + Number(t.slice(2, 4)) : null);
const km = (a, b) => {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (b[2] - a[2]) * rad, dLon = (b[3] - a[3]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[2] * rad) * Math.cos(b[2] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

// ---- Pass 1: read the file --------------------------------------------------------------
const tiplocToCrs = new Map();
const tiplocStanox = new Map();
let stanoxToCrs = null; // built once the location records (which come first) have all been read
const resolved = { direct: 0, viaStanox: 0, ambiguous: new Set() };
// A station with several TIPLOCs (e.g. Clapham Junction) only gives its code to one of them.
// An unmapped TIPLOC takes the code of the one station from our list that shares its STANOX.
// Stations where the timetable's code differs from the one in stations.json.
const ALIASES = { EBF: 'EBD', THN: 'GLT', SDI: 'SFA', WJH: 'WIJ', WJL: 'WIJ' };
function crsFor(tiploc) {
  const direct = tiplocToCrs.get(tiploc);
  if (direct) return ALIASES[direct] || direct;
  const group = stanoxToCrs.get(tiplocStanox.get(tiploc));
  if (!group) return null;
  if (group.size === 1) return [...group][0];
  resolved.ambiguous.add(tiploc);
  return null;
}
const best = Object.fromEntries(Object.keys(DAYS).map((k) => [k, new Map()])); // uid -> record
const seen = { schedules: 0, passenger: 0, notTrain: 0, noPublicStops: 0 };

const rl = readline.createInterface({ input: fs.createReadStream(input).pipe(zlib.createGunzip()), crlfDelay: Infinity });
for await (const line of rl) {
  const o = JSON.parse(line);
  if (o.TiplocV1) {
    if (o.TiplocV1.crs_code) tiplocToCrs.set(o.TiplocV1.tiploc_code, o.TiplocV1.crs_code);
    if (o.TiplocV1.stanox) tiplocStanox.set(o.TiplocV1.tiploc_code, o.TiplocV1.stanox);
    continue;
  }
  const s = o.JsonScheduleV1;
  if (!s) continue;
  if (!stanoxToCrs) {
    stanoxToCrs = new Map();
    for (const [t, crs] of tiplocToCrs) {
      const sx = tiplocStanox.get(t);
      if (!sx || !indexOf.has(crs)) continue;
      if (!stanoxToCrs.has(sx)) stanoxToCrs.set(sx, new Set());
      stanoxToCrs.get(sx).add(crs);
    }
  }
  seen.schedules++;
  const stp = s.CIF_stp_indicator;
  // Work out which reference days this record applies to before doing any more work.
  const days = [];
  for (const [key, d] of Object.entries(DAYS)) {
    if (s.schedule_start_date <= d.date && d.date <= s.schedule_end_date && s.schedule_days_runs?.[d.dow] === '1') days.push(key);
  }
  if (!days.length) continue;

  const seg = s.schedule_segment || {};
  let rec;
  if (stp === 'C') {
    rec = { stp, cancelled: true };
  } else {
    if (NOT_TRAINS.has(seg.CIF_train_category)) { seen.notTrain++; continue; }
    const stops = [];
    let clock = 0; // minutes since the start of the service day, carried across midnight
    for (const l of seg.schedule_location || []) {
      const arr = toMins(l.public_arrival), dep = toMins(l.public_departure);
      const crs = crsFor(l.tiploc_code);
      if (arr === null && dep === null) continue;
      // Times are clock times; a time far earlier than the last one means we've passed midnight.
      const unwrap = (m) => {
        if (m === null) return null;
        let t = m + Math.floor(clock / 1440) * 1440;
        if (t < clock - 720) t += 1440;
        clock = Math.max(clock, t);
        return t;
      };
      unwrap(arr);
      const d = unwrap(dep);
      if (crs) stops.push({ crs, board: l.location_type !== 'LT' && dep !== null, alight: l.location_type !== 'LO' && arr !== null, dep: d });
    }
    if (stops.length < 2) { seen.noPublicStops++; continue; }
    rec = { stp, operator: s.atoc_code || '??', stops, category: seg.CIF_train_category };
  }
  for (const key of days) {
    const cur = best[key].get(s.CIF_train_uid);
    if (!cur || STP_RANK[stp] >= STP_RANK[cur.stp]) best[key].set(s.CIF_train_uid, rec);
  }
}

// ---- Pass 2: build the graph for each day type ------------------------------------------------
function buildDay(key) {
  const services = [...best[key].values()].filter((r) => !r.cancelled);
  const out = Array.from({ length: N }, () => new Set());
  const trains = new Array(N).fill(0);
  const ops = Array.from({ length: N }, () => new Set());
  const first = new Array(N).fill(null), last = new Array(N).fill(null);
  for (const sv of services) {
    const st = sv.stops.filter((x) => indexOf.has(x.crs));
    const called = new Set();
    for (let i = 0; i < st.length; i++) {
      const a = indexOf.get(st[i].crs);
      if (!called.has(a)) { called.add(a); trains[a]++; ops[a].add(sv.operator); }
      // A "day" runs 04:00 to 04:00, so night services don't count as the first train of the day
      // and a sleeper's morning departures don't count as the last.
      if (st[i].dep !== null && st[i].board && st[i].dep >= 240 && st[i].dep < 1680) {
        if (first[a] === null || st[i].dep < first[a]) first[a] = st[i].dep;
        if (last[a] === null || st[i].dep > last[a]) last[a] = st[i].dep;
      }
      if (!st[i].board) continue;
      for (let j = i + 1; j < st.length; j++) {
        if (!st[j].alight) continue;
        const b = indexOf.get(st[j].crs);
        if (b !== a) out[a].add(b);
      }
    }
  }
  const adj = out.map((s) => [...s].sort((x, y) => x - y));

  // One change: anywhere you can reach by train, then another train.
  const reach1 = new Array(N).fill(0);
  const ecc = new Array(N).fill(null), meanChanges = new Array(N).fill(null), reachAll = new Array(N).fill(0);
  const farKm = new Array(N).fill(0);
  for (let a = 0; a < N; a++) {
    if (!adj[a].length) continue;
    const two = new Set(adj[a]);
    for (const b of adj[a]) for (const c of adj[b]) two.add(c);
    two.delete(a);
    reach1[a] = two.size;
    for (const b of adj[a]) farKm[a] = Math.max(farKm[a], km(stations[a], stations[b]));
    // Breadth-first search: number of trains to each station.
    const dist = new Int16Array(N).fill(-1);
    dist[a] = 0;
    let frontier = [a], depth = 0, total = 0, count = 0;
    while (frontier.length) {
      depth++;
      const next = [];
      for (const u of frontier) for (const v of adj[u]) if (dist[v] < 0) { dist[v] = depth; next.push(v); total += depth - 1; count++; }
      frontier = next;
      if (next.length) ecc[a] = depth - 1;
    }
    reachAll[a] = count;
    meanChanges[a] = count ? Math.round((total / count) * 100) / 100 : null;
  }
  return {
    ...DAYS[key],
    services: services.length,
    adj,
    trains,
    operators: ops.map((s) => [...s].sort()),
    first,
    last,
    reach1,
    reachAll,
    ecc,
    meanChanges,
    farKm: farKm.map((x) => Math.round(x)),
  };
}

const days = {};
for (const key of Object.keys(DAYS)) {
  days[key] = buildDay(key);
  console.log(`${key}: ${days[key].services} train services, ${days[key].adj.filter((a) => a.length).length} stations with a train`);
}

const unmatched = stations.filter((s, i) => !Object.values(days).some((d) => d.adj[i].length || d.trains[i]));
fs.writeFileSync(output, JSON.stringify({
  built: new Date().toISOString().slice(0, 10),
  source: 'Network Rail SCHEDULE (Rail Data Marketplace, OGL v3.0)',
  stations, // [crs, name, lat, lon], in the order every per-station array below uses
  days,
}));
console.log(`TIPLOCs shared by two listed stations and left unmapped: ${[...resolved.ambiguous].join(', ') || 'none'}`);
console.log(`schedules read: ${seen.schedules}; bus/ship skipped: ${seen.notTrain}; no public stops: ${seen.noPublicStops}`);
console.log(`listed stations with no passenger train on any reference day: ${unmatched.length}`);
console.log(`wrote ${output} (${(fs.statSync(output).size / 1e6).toFixed(1)} MB)`);
fs.writeFileSync(path.join(root, 'data', 'unmatched-stations.txt'), unmatched.map((s) => `${s[0]}\t${s[1]}`).join('\n') + '\n');

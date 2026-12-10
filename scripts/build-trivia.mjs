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
const tiplocName = new Map();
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

// Trains with no public stops: freight, empty stock, light engines, engineering and unadvertised trains.
// Classified from the category code and headcode (the first digit of the four-character reporting code).
const CLASSES = {
  freight: { label: 'Freight', blurb: 'Freight trains: headcodes starting 4, 6, 7 or 8.' },
  stock: { label: 'Empty stock', blurb: 'Empty passenger trains moving to and from depots and sidings.' },
  light: { label: 'Light locomotives', blurb: 'Locomotives running on their own, without wagons or coaches.' },
  engineering: { label: 'Engineering and test', blurb: 'Departmental trains: track maintenance, test and measurement trains.' },
  other: { label: 'Specials and unadvertised', blurb: 'Trains with no public stops that are not freight or stock: unadvertised passenger moves and specials.' },
};
function classOf(head, cat) {
  const d0 = head[0];
  if (cat.startsWith('D')) return 'engineering';
  if (cat === 'EE' || cat === 'EL' || cat === 'ES') return 'stock';
  if (d0 === '0' || cat === 'ZZ') return 'light';
  if ('4678'.includes(d0)) return 'freight';
  if ('35'.includes(d0)) return 'stock';
  return 'other';
}
const wmins = (t) => (t ? Number(t.slice(0, 2)) * 60 + Number(t.slice(2, 4)) : null); // working times: "0300" or "0300H"
function workingOf(seg) {
  const head = seg.signalling_id || '    ', cat = seg.CIF_train_category || '';
  const locs = [];
  let clock = 0;
  for (const l of seg.schedule_location || []) {
    const m = wmins(l.arrival ?? l.departure ?? l.pass);
    if (m === null) continue;
    let t = m + Math.floor(clock / 1440) * 1440;
    if (t < clock - 720) t += 1440;
    clock = Math.max(clock, t);
    locs.push({ tl: l.tiploc_code, crs: crsFor(l.tiploc_code), kind: l.pass ? 'pass' : 'stop', t });
  }
  return { head, cls: classOf(head, cat), locs };
}
const best = Object.fromEntries(Object.keys(DAYS).map((k) => [k, new Map()])); // uid -> record
const seen = { schedules: 0, passenger: 0, notTrain: 0, noPublicStops: 0 };

const rl = readline.createInterface({ input: fs.createReadStream(input).pipe(zlib.createGunzip()), crlfDelay: Infinity });
for await (const line of rl) {
  const o = JSON.parse(line);
  if (o.TiplocV1) {
    if (o.TiplocV1.crs_code) tiplocToCrs.set(o.TiplocV1.tiploc_code, o.TiplocV1.crs_code);
    if (o.TiplocV1.stanox) tiplocStanox.set(o.TiplocV1.tiploc_code, o.TiplocV1.stanox);
    if (o.TiplocV1.tps_description) tiplocName.set(o.TiplocV1.tiploc_code, o.TiplocV1.tps_description);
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
    if (stops.length < 2) {
      seen.noPublicStops++;
      rec = { stp, nonPublic: true, work: workingOf(seg) };
    } else {
      rec = { stp, operator: s.atoc_code || '??', stops, category: seg.CIF_train_category };
    }
  }
  for (const key of days) {
    const cur = best[key].get(s.CIF_train_uid);
    if (!cur || STP_RANK[stp] >= STP_RANK[cur.stp]) best[key].set(s.CIF_train_uid, rec);
  }
}

// ---- Pass 2: build the graph for each day type ------------------------------------------------
function buildDay(key) {
  const services = [...best[key].values()].filter((r) => !r.cancelled && !r.nonPublic);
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

// ---- Freight and other trains with no public stops ----------------------------------------------
const UPPER = new Set(['GBRF', 'DRS', 'DBC', 'FHH', 'EWS', 'TMD', 'CS', 'MD', 'LT', 'RTC', 'IEP', 'UK', 'MOD', 'TC', 'SS', 'DB', 'LSL', 'FLT', 'PS', 'RMD', 'MCT', 'LP', 'VA', 'TTUK', 'ZG', 'AES', 'AHC', 'EWS', 'RP', 'RSMD', 'UDT', 'T&RSMD']);
const ABBREV = { SDGS: 'Sidings', SDG: 'Siding', TML: 'Terminal', TERM: 'Terminal', JN: 'Junction', JUNC: 'Junction', 'EURO': 'Euro' };
function prettyName(desc) {
  // Split on spaces and brackets, keeping them, so each word is tidied on its own.
  return desc.split(/(\s+|[()])/).map((w) => {
    if (!w || /^(\s+|[()])$/.test(w)) return w;
    const bare = w.toUpperCase();
    if (ABBREV[bare]) return ABBREV[bare];
    if (UPPER.has(bare) || /[.&\d,]/.test(w)) return bare.replace('GBRF', 'GBRf');
    return w.toLowerCase().replace(/(^|[\-'/])([a-z])/g, (_, x, y) => x + y.toUpperCase());
  }).join('');
}
const miles = (a, b) => km(a, b) * 0.621371;

// Per-train detail for the station rows: loaded only when a row is opened.
const freightDetail = {};
function buildFreight(key) {
  const works = [...best[key].values()].filter((r) => r.nonPublic).map((r) => r.work);
  const names = Object.keys(CLASSES);
  const trains = {}, pass = {}, stop = {}, terms = {}, longest = {};
  const nameList = [], nameIdx = new Map();
  const nid = (n) => { if (!nameIdx.has(n)) { nameIdx.set(n, nameList.length); nameList.push(n); } return nameIdx.get(n); };
  const tlist = {}, atl = {};
  for (const c of names) { tlist[c] = []; atl[c] = new Map(); }
  for (const c of names) { trains[c] = 0; pass[c] = new Array(N).fill(0); stop[c] = new Array(N).fill(0); terms[c] = new Map(); longest[c] = []; }
  const place = (l) => (l.crs && indexOf.has(l.crs) ? stations[indexOf.get(l.crs)][1] : prettyName(tiplocName.get(l.tl) || l.tl));
  for (const w of works) {
    const c = w.cls;
    trains[c]++;
    const calls = new Map(); // station index -> { stopped, t } (the first time the train is there)
    const path = [];
    for (const l of w.locs) {
      const i = l.crs ? indexOf.get(l.crs) : undefined;
      if (i === undefined) continue;
      const prev = calls.get(i);
      calls.set(i, { stopped: (prev && prev.stopped) || l.kind === 'stop', t: prev ? prev.t : l.t });
      if (path[path.length - 1] !== i) path.push(i);
    }
    for (const [i, v] of calls) (v.stopped ? stop : pass)[c][i]++;
    const first = w.locs[0], last = w.locs[w.locs.length - 1];
    if (!first || !last) continue;
    // Packed as trainIndex * 6000 + minutes * 2 + (1 if it stops there).
    const ti = tlist[c].length;
    tlist[c].push([w.head, nid(place(first)), nid(place(last)), first.t, last.t]);
    for (const [i, v] of calls) {
      if (!atl[c].has(i)) atl[c].set(i, []);
      atl[c].get(i).push(ti * 6000 + Math.min(v.t, 2999) * 2 + (v.stopped ? 1 : 0));
    }
    for (const [l, which] of [[first, 'starts'], [last, 'ends']]) {
      const k = tiplocStanox.get(l.tl) || l.tl;
      let e = terms[c].get(k);
      if (!e) terms[c].set(k, (e = { starts: 0, ends: 0, names: new Map(), station: -1 }));
      e[which]++;
      const n = place(l);
      e.names.set(n, (e.names.get(n) || 0) + 1);
      if (l.crs && indexOf.has(l.crs)) e.station = indexOf.get(l.crs);
    }
    // Length of the working: along its route through the listed stations (yards have no coordinates).
    let mi = 0;
    for (let k = 1; k < path.length; k++) mi += miles(stations[path[k - 1]], stations[path[k]]);
    if (path.length >= 2) longest[c].push({ head: w.head, from: place(first), to: place(last), miles: Math.round(mi), mins: last.t - first.t, stations: path.length });
  }
  const out = { trains, pass, stop, terminals: {}, longest: {} };
  for (const c of names) {
    out.terminals[c] = [...terms[c].values()]
      .map((e) => [[...e.names].sort((a, b) => b[1] - a[1])[0][0], e.starts, e.ends, e.station])
      .sort((a, b) => b[1] + b[2] - (a[1] + a[2]) || a[0].localeCompare(b[0])).slice(0, 60);
    out.longest[c] = longest[c].sort((a, b) => b.miles - a.miles).slice(0, 30);
  }
  const at = {};
  for (const c of names) {
    at[c] = {};
    for (const [i, list] of atl[c]) at[c][i] = list.sort((a, b) => (a % 6000) - (b % 6000));
  }
  freightDetail[key] = { names: nameList, trains: tlist, at };
  return out;
}

const days = {};
for (const key of Object.keys(DAYS)) {
  days[key] = buildDay(key);
  console.log(`${key}: ${days[key].services} train services, ${days[key].adj.filter((a) => a.length).length} stations with a train`);
}

const freightDays = {};
for (const key of Object.keys(DAYS)) {
  freightDays[key] = { date: DAYS[key].date, label: DAYS[key].label, passenger: days[key].services, ...buildFreight(key) };
  console.log(`${key}: ${Object.entries(freightDays[key].trains).map(([c, n]) => `${c} ${n}`).join(', ')}`);
}
const freightOutput = process.env.FREIGHT_OUT || path.join(root, 'public', 'trivia', 'freight.json');
fs.writeFileSync(freightOutput, JSON.stringify({ built: new Date().toISOString().slice(0, 10), classes: CLASSES, days: freightDays }));
const detailOutput = path.join(path.dirname(freightOutput), 'freight-detail.json');
fs.writeFileSync(detailOutput, JSON.stringify({ days: freightDetail }));
console.log(`wrote ${detailOutput} (${(fs.statSync(detailOutput).size / 1e6).toFixed(1)} MB)`);
console.log(`wrote ${freightOutput} (${(fs.statSync(freightOutput).size / 1e6).toFixed(1)} MB)`);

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

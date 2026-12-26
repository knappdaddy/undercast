#!/usr/bin/env node
/* =========================================================================
   UnderCast SEASON RECORD — grades the pregame weather model, week by week,
   for the NFL and college (all FBS), and writes data/record-<season>.json,
   which the app's Record tab reads.

   For every finished OUTDOOR game with a posted total:
     • weather  = the last forecast run that was out BEFORE kickoff: the newest
                  archived run started at least 3 hours earlier (Open-Meteo Single
                  Runs API; NOAA NBM, or GFS where NBM doesn't reach). Never a
                  stitched archive or observed weather: those know what happened
                  after kickoff.
     • model    = the app's own functions, pulled out of index.html at run
                  time, so the record always uses exactly the app's math
                  (penalty >= 1.5 is an UNDER call, >= 2.5 is strong).
     • line     = ESPN's total at kickoff (the same number the app grades with).
     • result   = final combined score vs that line.

   A week is FROZEN once every game in it is final and graded, so it never changes
   afterwards. A week with a missing line or forecast stays open for two weeks so
   a brief outage can't drop games for good. Raising GRADER regrades every week
   once; REBUILD=1 does it on demand. If the weather service stops answering, the
   run fails and writes nothing.

   Run:  node tools/season-record.mjs 2026            # writes data/record-2026.json
         DRY=1 node tools/season-record.mjs 2026      # print only, write nothing
   Needs network access to ESPN and Open-Meteo (runs in GitHub Actions).
   ========================================================================= */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEASON = +(process.argv[2] || new Date().getUTCFullYear());
const OUT = path.join(ROOT, 'data', `record-${SEASON}.json`);
const DRY = !!process.env.DRY, REBUILD = !!process.env.REBUILD;
const ESPN = {
  nfl: 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard',
  cfb: 'https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard',
};
const GRADER = 2;                       // raise when a grading fix should regrade frozen weeks
const MAXWEEK = { nfl: 18, cfb: 16 };                // regular season; postseason weeks are numbered separately
const HOURLY = 'temperature_2m,precipitation,precipitation_probability,weather_code,wind_speed_10m,wind_gusts_10m,relative_humidity_2m';
const sleep = ms => new Promise(r=>setTimeout(r, ms));

/* ---- the app's model, extracted from index.html ---- */
function grab(src, head){
  const i = src.indexOf(head); if(i<0) throw new Error('index.html: missing '+head);
  let j = src.indexOf('{', i), depth = 0;
  for(let k=j; k<src.length; k++){ const c=src[k];
    if(c==='{') depth++; else if(c==='}' && --depth===0) return src.slice(i, k+1); }
  throw new Error('index.html: unbalanced '+head);
}
const APP = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const M = new Function(
  ['windPenalty','precipPenalty','coldPenalty','heatPenalty','windChill','classifyPrecip','skyText','forecastWx','computeEdge','knownVenue','neutralVenue','postWeeksOf']
    .map(n=>grab(APP, `function ${n}(`)).join('\n')
  + '\n' + grab(APP, 'const VENUES = {') + ';\n' + grab(APP, 'const US_STATE = {') + ';\n'
  + 'const CLOSELINE = {}; const getHist = () => [];\n'
  + 'return { knownVenue, neutralVenue, postWeeksOf, forecastWx, computeEdge, classifyPrecip, VENUES, US_STATE };')();

/* ---- http ---- */
async function getJSON(url, tries=4){
  for(let a=0; ; a++){
    let err, retry = true;
    try{ const r = await fetch(url, { signal:AbortSignal.timeout(30e3) }); if(r.ok) return await r.json();   // never hang the job
      err = new Error(`HTTP ${r.status} ${url.slice(0,90)}`); err.status = r.status;
      retry = r.status===429 || r.status>=500;
    }catch(e){ err = e; }
    if(!retry || a>=tries-1) throw err;
    if(process.env.DEBUG) console.log(`  [debug retry ${a+1}] ${err.message} · ${new URL(url).host}`);
    await sleep(800*(a+1)*(a+1));
  }
}

/* ---- venues ---- */
// Pick the city that is really in the venue's state or country. Never settle for a
// namesake: Auburn, AL is not Auburn, NY, and Munich is not Munich, ND.
const UK = ['england','scotland','wales','northern ireland'];
function pickCity(results, state, country){
  const c = (country||'USA').toLowerCase();
  if(c==='usa' || c==='united states'){
    const full = state==='DC' ? 'District of Columbia' : M.US_STATE[state];
    return results.find(r=>r.country_code==='US' && r.admin1===full) || null;
  }
  if(c==='puerto rico') return results.find(r=>r.country_code==='PR') || null;   // the geocoder gives it no country name
  const want = UK.includes(c) ? 'united kingdom' : c;
  return results.find(r=>(r.country||'').toLowerCase()===want) || null;
}
const GEO = {};
async function geocode(city, state, country){
  const k = `${city}|${state||''}|${country||''}`.toLowerCase(); if(k in GEO) return GEO[k];
  const d = await getJSON(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=100&language=en&format=json`);
  const hit = pickCity(d.results||[], state, country);
  return GEO[k] = hit ? { lat:hit.latitude, lon:hit.longitude } : null;
}
async function venueOf(league, c, homeAb, post){
  const v = c.venue || {}, addr = v.address || {};
  if(post && (league==='cfb' || c.neutralSite) && M.knownVenue(v.fullName)) return M.neutralVenue(v);   // bowls, Super Bowl
  if(league==='nfl' && !c.neutralSite && M.VENUES[homeAb]){
    const s = M.VENUES[homeAb];
    const roof = (v.indoor && s.roof==='open') ? 'retractable' : s.roof;
    return { roof, lat:s.lat, lon:s.lon, name:s.name };
  }
  const roof = v.indoor ? 'dome' : 'open';
  if(roof!=='open' || !addr.city) return { roof, name:v.fullName||'' };
  const geo = await geocode(addr.city, addr.state, addr.country);
  return { roof, lat:geo?.lat ?? null, lon:geo?.lon ?? null, name:v.fullName||'' };
}

/* ---- the last forecast published before kickoff ---- */
const HR = 3600e3;
const SOURCES = [                      // lead = hours a run needs to be published, with margin
  { model:'ncep_nbm_conus', lead:3, label:'pregame forecast · NOAA NBM' },
  { model:'gfs_seamless',   lead:6, label:'pregame forecast · GFS' },
];
// Runs are archived at most every 3 hours; step back when one is missing.
function runsBefore(kickT, lead){
  const last = Math.floor((kickT-lead*HR)/(3*HR))*3*HR;
  return [0,3,6,9].map(h=>new Date(last-h*HR).toISOString().slice(0,16));
}
function nearest(H, t){ let bi=-1, bd=Infinity;
  (H.time||[]).forEach((x,i)=>{ const d=Math.abs(Date.parse(x+(x.endsWith('Z')?'':'Z'))-t); if(d<bd){ bd=d; bi=i; } });
  return bd<=90*60e3 ? bi : -1; }
// One request covers up to 40 venues that share a run. A 400/404 means the run or a place
// isn't covered: retry the places one by one. Any other failure is an outage and stops the job.
async function hourlyFor(games, run, model){
  const url = `https://single-runs-api.open-meteo.com/v1/forecast?latitude=${games.map(g=>g.lat)}&longitude=${games.map(g=>g.lon)}`
    + `&run=${run}&models=${model}&forecast_days=3&hourly=${HOURLY}&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=UTC`;
  try{ const d = [].concat(await getJSON(url, 8));
    if(d.length!==games.length) throw new Error(`asked for ${games.length} places, got ${d.length}`);
    return d.map(x=>x.hourly || {}); }
  catch(e){ if(e.status!==400 && e.status!==404) throw e; }
  if(games.length===1) return [{}];
  const out = []; for(const g of games) out.push(...await hourlyFor([g], run, model)); return out;
}
// The kickoff forecast for each game, in order; null when nothing covers it.
async function kickoffWx(games){
  const res = new Array(games.length).fill(null);
  for(const { model, lead, label } of SOURCES) for(const step of [0,1,2,3]){
    const byRun = {};
    games.forEach((g,i)=>{ if(!res[i]) (byRun[runsBefore(g.kickT, lead)[step]] ||= []).push(i); });
    for(const [run, all] of Object.entries(byRun)) for(let k=0; k<all.length; k+=40){
      const ix = all.slice(k, k+40), Hs = await hourlyFor(ix.map(i=>games[i]), run, model);
      ix.forEach((i,n)=>{ const H = Hs[n], bi = nearest(H, games[i].kickT);
        if(bi<0 || H.wind_speed_10m?.[bi]==null || H.temperature_2m?.[bi]==null || H.precipitation?.[bi]==null) return;
        res[i] = Object.assign(M.forecastWx(H, bi), { src:label, run:run+'Z' }); });
      await sleep(150);
    }
  }
  return res;
}

/* ---- the total at kickoff for a FINISHED game ----
   ESPN's scoreboard drops odds once a game is final, so look elsewhere:
   1) ESPN game summary "pickcenter" (kept after the game)
   2) ESPN core odds service
   3) NFL only: nflverse closing total                                     */
const SPORT = { nfl:'nfl', cfb:'college-football' };
let NFLVERSE = null;
async function nflverseLine(kickISO, homeAb){
  if(!NFLVERSE){ NFLVERSE = {};
    try{ const txt = await (await fetch('https://raw.githubusercontent.com/nflverse/nfldata/master/data/games.csv')).text();
      const [h, ...rows] = txt.trim().split('\n').map(l=>l.split(','));
      const ix = k => h.indexOf(k);
      rows.forEach(r=>{ if(+r[ix('season')]===SEASON) NFLVERSE[`${r[ix('gameday')]}|${r[ix('home_team')]}`] = r[ix('total_line')]; });
    }catch(e){} }
  const day = new Date(kickISO).toLocaleDateString('en-CA',{timeZone:'America/New_York'});
  const ab = { WSH:'WAS', LAR:'LA' }[homeAb] || homeAb;
  const v = NFLVERSE[`${day}|${ab}`]; return v && v!=='NA' ? +v : null;
}
async function lineFor(league, id, kickISO, homeAb, dbg){
  try{ const d = await getJSON(`https://site.api.espn.com/apis/site/v2/sports/football/${SPORT[league]}/summary?event=${id}`, 2);
    const pc = (d.pickcenter||[]).find(p=>p.overUnder!=null);
    if(dbg) console.log(`  [debug line ${id}] pickcenter: ${JSON.stringify((d.pickcenter||[]).map(p=>({p:p.provider?.name, ou:p.overUnder}))).slice(0,200)}`);
    if(pc) return { line:+pc.overUnder, src:'espn' };
  }catch(e){ if(dbg) console.log(`  [debug line ${id}] summary: ${e.message}`); }
  try{ const d = await getJSON(`https://sports.core.api.espn.com/v2/sports/football/leagues/${SPORT[league]}/events/${id}/competitions/${id}/odds`, 2);
    const it = (d.items||[]).find(x=>x.overUnder!=null);
    if(dbg) console.log(`  [debug line ${id}] core: ${JSON.stringify((d.items||[]).map(x=>({p:x.provider?.name, ou:x.overUnder}))).slice(0,200)}`);
    if(it) return { line:+it.overUnder, src:'espn-core' };
  }catch(e){ if(dbg) console.log(`  [debug line ${id}] core: ${e.message}`); }
  if(league==='nfl'){ const v = await nflverseLine(kickISO, homeAb); if(v!=null) return { line:v, src:'nflverse' }; }
  return null;
}

/* ---- one league-week ---- */
async function gradeWeek(league, week, type=2, endISO=null){
  const q = league==='cfb' ? `?groups=80&limit=300&seasontype=${type}&week=${week}&dates=${SEASON}` : `?seasontype=${type}&week=${week}&dates=${SEASON}`;
  const d = await getJSON(ESPN[league]+q);
  const evs = d.events || [];
  const now = Date.now();
  const done = ev => ev.competitions[0].status.type.state==='post' || Date.parse(ev.date) < now-3*864e5;
  // Later playoff games can be added to a postseason slate, so it also has to be over on the calendar.
  const complete = evs.length>0 && evs.every(done) && (type===2 || !endISO || Date.parse(endISO)<now);
  const games = [], skip = { notFinal:0, noLine:0, noPlace:0 };
  if(process.env.DEBUG && evs[0]){ const c0 = evs.find(e=>e.competitions[0].status.type.state==='post')?.competitions[0] || evs[0].competitions[0];
    console.log(`  [debug ${league} wk ${week}] competition keys: ${Object.keys(c0).join(',')}`);
    console.log(`  [debug] status: ${JSON.stringify(c0.status.type)}  odds: ${JSON.stringify(c0.odds||null).slice(0,400)}`); }
  for(const ev of evs){
    const c = ev.competitions[0];
    if(c.status.type.state!=='post' || c.status.type.completed===false){ skip.notFinal++; continue; }
    const home = c.competitors.find(x=>x.homeAway==='home') || c.competitors[0];
    const away = c.competitors.find(x=>x.homeAway==='away') || c.competitors[1];
    const homeAb = home.team.abbreviation || home.team.shortDisplayName, awayAb = away.team.abbreviation || away.team.shortDisplayName;
    const v = await venueOf(league, c, homeAb, type===3);
    const g = { id:ev.id, league, kickT:Date.parse(ev.date), kickISO:ev.date, away:awayAb, home:homeAb,
      line:null, final:(+home.score||0)+(+away.score||0), roof:v.roof, lat:v.lat, lon:v.lon, venue:v.name };
    if(g.roof==='open' && g.lat==null){ skip.noPlace++; console.log(`  no location: ${g.away} @ ${g.home} · ${g.venue}`); continue; }
    // Only outdoor games can get a weather call, so only they need a line.
    if(g.roof==='open'){
      const L = c.odds?.[0]?.overUnder!=null ? { line:+c.odds[0].overUnder, src:'espn' }
        : await lineFor(league, ev.id, ev.date, homeAb, process.env.DEBUG && skip.noLine<1 && games.length<1);
      if(!L){ skip.noLine++; continue; }
      g.line = L.line; g.lineSrc = L.src;
    }
    games.push(g);
  }
  const ts = evs.map(ev=>Date.parse(ev.date)).sort((a,b)=>a-b);
  const mid = ts.length ? new Date(ts[ts.length>>1]).toISOString() : null;   // median kickoff, for calendar grouping
  if(process.env.DEBUG) console.log(`  [debug ${league} wk ${week}] events ${evs.length} · not final ${skip.notFinal} · no line ${skip.noLine} · kept ${games.length}`);
  return { complete, events:evs.length, games, mid, skip, lastKick:ts[ts.length-1], from:ts.length?new Date(ts[0]).toISOString():null, to:ts.length?new Date(ts[ts.length-1]).toISOString():null };
}

(async()=>{
  const prev = (!REBUILD && fs.existsSync(OUT)) ? JSON.parse(fs.readFileSync(OUT,'utf8')) : null;
  const out = { season:SEASON, grader:GRADER, updated:new Date().toISOString(),
    method:'The last forecast run published before kickoff (Open-Meteo Single Runs, NOAA NBM; GFS where NBM does not reach) run through the app model; graded vs the pregame total (ESPN; nflverse closing total as an NFL fallback). Penalty >= 1.5 = UNDER call, >= 2.5 = strong. Complete weeks are frozen.',
    leagues:{ nfl:{weeks:{}}, cfb:{weeks:{}} } };

  // 1) collect every finished game from each week that isn't frozen yet
  const pending = [];                                  // { league, wk, W, post? }
  for(const league of ['nfl','cfb']){
    const cur = await getJSON(ESPN[league] + (league==='cfb' ? '?groups=80' : ''));
    const type = cur.season?.type, curWeek = cur.week?.number || 1;
    const last = (type===2 && cur.season?.year===SEASON) ? Math.min(curWeek, MAXWEEK[league]) : MAXWEEK[league];
    for(let wk=1; wk<=last; wk++){
      const old = prev?.leagues?.[league]?.weeks?.[wk];
      if(old?.complete && prev.grader===GRADER){ out.leagues[league].weeks[wk] = old; continue; }       // frozen
      const W = await gradeWeek(league, wk);
      if(W.events) pending.push({ league, wk, W });
    }
    // Postseason: kept under "post" because ESPN restarts its week numbers at 1.
    const sameYear = cur.season?.year===SEASON;
    if(sameYear ? type<3 : !(cur.season?.year>SEASON)) continue;
    const cal = M.postWeeksOf(await getJSON(`${ESPN[league]}?seasontype=3&week=1&dates=${SEASON}`));   // that season's own calendar
    for(const p of cal){
      if(p.start && Date.parse(p.start)>Date.now()) continue;
      const old = prev?.leagues?.[league]?.post?.[p.week];
      if(old?.complete && prev.grader===GRADER){ (out.leagues[league].post ||= {})[p.week] = old; continue; }   // frozen
      const W = await gradeWeek(league, p.week, 3, p.end);
      if(W.games.length) pending.push({ league, wk:p.week, W, post:p.label });
    }
  }
  console.log(`${pending.length} league-weeks to grade\n`);

  // 2) grade
  for(const {league, wk, W, post} of pending){
      const outdoor = W.games.filter(g=>g.roof==='open' && g.lat!=null && g.line!=null);
      const calls = []; let graded = 0, noWx = 0;
      const wxs = await kickoffWx(outdoor);
      for(const [i, g] of outdoor.entries()){
          const wx = wxs[i];
          if(!wx){ noWx++; continue; }
          graded++;
          const e = M.computeEdge({ roof:'open', weather:wx, marketTotal:g.line, live:{state:'pre'} });
          if(process.env.DEBUG && e.penalty>=1) console.log(`  [debug pen] ${JSON.stringify({league, wk, id:g.id, away:g.away, home:g.home, pen:e.penalty, comps:e.comps, wx, line:g.line, final:g.final, lat:g.lat, lon:g.lon, kick:g.kickISO})}`);
          if(e.lean!=='under') continue;
          const top = Object.entries(e.comps).sort((a,b)=>b[1]-a[1])[0];
          calls.push({ id:g.id, away:g.away, home:g.home, kick:g.kickISO, venue:g.venue,
            line:g.line, final:g.final, pen:e.penalty, strong:e.penalty>=2.5,
            driver: top && top[1]>0 ? top[0] : '—',
            wind:wx.windMph, tempF:wx.tempF,
            precip: wx.precipType==='none' ? 'dry' : `${wx.precipIntensity} ${wx.precipType}`,
            src: wx.src, run: wx.run, lineSrc: g.lineSrc,
            result: g.final<g.line ? 'W' : g.final>g.line ? 'L' : 'P' });
      }
      calls.sort((a,b)=>b.pen-a.pen);
      const { noLine, noPlace } = W.skip;
      const missing = noLine + noPlace + noWx;
      const complete = W.complete && (!missing || Date.now()-W.lastKick > 14*864e5);
      const dest = post ? (out.leagues[league].post ||= {}) : out.leagues[league].weeks;
      dest[wk] = { ...(post ? { label:post, from:W.from, to:W.to } : {}), complete, mid:W.mid, games:W.games.length, outdoor:outdoor.length,
        graded, noWx, noLine, noPlace, calls };
      const rec = calls.reduce((a,c)=>(a[c.result]++,a), {W:0,L:0,P:0});
      console.log(`${league.toUpperCase()} ${post || 'wk '+String(wk).padStart(2)} ${complete?'final  ':'partial'}  games ${String(W.games.length).padStart(3)}  outdoor ${String(outdoor.length).padStart(3)}  graded ${String(graded).padStart(3)}${missing?` (missing: ${noLine} line, ${noPlace} place, ${noWx} wx)`:''}  calls ${calls.length}  ${rec.W}-${rec.L}-${rec.P}`);
      calls.forEach(c=>console.log(`      ${c.result}  ${(c.away+' @ '+c.home).padEnd(16)} line ${String(c.line).padStart(5)} final ${String(c.final).padStart(3)}  pen ${c.pen.toFixed(1)} ${c.driver}${c.strong?' (strong)':''}  · ${c.wind} mph ${c.tempF}° ${c.precip} · ${c.src}`));
  }
  // keep weeks in numeric order in the file
  for(const league of ['nfl','cfb']){ const w = out.leagues[league].weeks;
    out.leagues[league].weeks = Object.fromEntries(Object.keys(w).sort((x,y)=>x-y).map(k=>[k, w[k]])); }

  // season totals in the log
  for(const league of ['nfl','cfb']){
    const all = [...Object.values(out.leagues[league].weeks), ...Object.values(out.leagues[league].post||{})].flatMap(w=>w.calls);
    const t = all.reduce((a,c)=>(a[c.result]++,a), {W:0,L:0,P:0});
    console.log(`\n${league.toUpperCase()} season: ${t.W}-${t.L}-${t.P}` + (t.W+t.L ? `  (${(t.W/(t.W+t.L)*100).toFixed(1)}%)` : ''));
  }
  if(DRY){ console.log('\nDRY run — nothing written.'); return; }
  fs.mkdirSync(path.dirname(OUT), { recursive:true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1) + '\n');
  console.log(`\nwrote ${path.relative(ROOT, OUT)}`);
})().catch(e=>{ console.error(e); process.exit(1); });

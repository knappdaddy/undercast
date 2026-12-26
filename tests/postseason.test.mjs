#!/usr/bin/env node
/* Postseason support: the app (headless Chromium) and tools/season-record.mjs, run against
   ESPN scoreboards recorded on 2026-12-25 (tests/fixtures/espn.json). No network needed.
   Run: node tests/postseason.test.mjs          (needs Playwright) */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright');
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FX = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/espn.json'), 'utf8'));
const clone = x => structuredClone(x);
const setState = (d, state) => { d = clone(d);
  d.events.forEach(e=>{ const s = e.competitions[0].status; s.type = {state, completed:state==='post'};
    if(state==='in'){ s.period = 2; s.displayClock = '5:00'; } }); return d; };

// Answers like ESPN: no week = the current slate; an unknown week = an empty body.
function espn({ cur, weeks }){
  return url => { const q = url.searchParams;
    return clone(!q.get('week') ? cur : weeks[`${q.get('seasontype')}:${q.get('week')}`] || {events:[]}); };
}
const NFL_POST = {'3:1':FX.nfl_p1, '3:2':FX.nfl_p2, '3:3':FX.nfl_p3, '3:4':FX.nfl_p4};

const browser = await chromium.launch();
test.after(()=>browser.close());

// Windy weather around `now`, so every outdoor game is an under call.
function weather(now){ const t0 = Math.floor(now/864e5)*864e5 - 40*864e5, n = 24*52;
  const fill = v => Array(n).fill(v);
  return { hourly:{ time:Array.from({length:n},(_,i)=>new Date(t0+i*36e5).toISOString().slice(0,16)),
    temperature_2m:fill(45), precipitation:fill(0), precipitation_probability:fill(0), weather_code:fill(1),
    wind_speed_10m:fill(25), wind_gusts_10m:fill(33), relative_humidity_2m:fill(50) } }; }

const US_STATE = new Function(fs.readFileSync(path.join(ROOT,'index.html'),'utf8').match(/const US_STATE = \{[^}]*\};/)[0]+'return US_STATE')();
const CITIES = [...Object.values(US_STATE).map((admin1,i)=>({latitude:40,longitude:-90-i/100,country_code:'US',country:'United States',admin1})),
  {latitude:48.1,longitude:11.6,country_code:'DE',country:'Germany'}, {latitude:51.5,longitude:-0.1,country_code:'GB',country:'United Kingdom'}, {latitude:18.4,longitude:-66.1,country_code:'PR'}];

async function open({ nfl, cfb, now, storage={} }){
  const page = await browser.newPage(), asked = [], wx = [], geo = [], errors = [];
  page.on('pageerror', e=>errors.push(e.message));
  await page.clock.setFixedTime(new Date(now));
  await page.addInitScript(s=>{ if(!localStorage.length) for(const k in s) localStorage.setItem(k, s[k]); }, storage);
  const feeds = { nfl, cfb };
  await page.route('**/*', route=>{ const u = new URL(route.request().url());
    const json = b => route.fulfill({ contentType:'application/json', headers:{'access-control-allow-origin':'*'}, body:JSON.stringify(b) });
    if(u.protocol==='file:') return route.continue();
    if(u.pathname.endsWith('/scoreboard')){ asked.push(u.search); return json(feeds[u.pathname.includes('college')?'cfb':'nfl'](u)); }
    if(u.host.startsWith('geocoding')){ geo.push(u.searchParams.get('name')); return json({results:[   // namesakes first: only the right state or country may win
      {latitude:1,longitude:1,country_code:'XX',country:'Elsewhere'}, ...CITIES]}); }
    if(u.host==='api.open-meteo.com'){ wx.push(u.searchParams); return json(weather(Date.parse(now))); }
    return route.abort(); });
  await page.goto(pathToFileURL(path.join(ROOT,'index.html')).href);
  const settled = () => page.waitForFunction(()=>!STATE.loading);
  await settled();
  return { page, asked, wx, geo, feeds, errors, settled,
    slate:()=>page.evaluate(()=>({ live:STATE.live, week:WEEK, type:STYPE, n:STATE.games.length,
      chip:document.getElementById('wkChip').innerText.split('▾')[0].replace(/\s+/g,' ').trim(),
      picked:document.getElementById('weekSel').selectedOptions[0]?.textContent })),
    options:()=>page.$$eval('#weekSel option', o=>o.map(x=>x.textContent)) };
}
const nflNow = (over={}) => espn({ cur:FX.nfl_cur, weeks:{'2:16':FX.nfl_cur, '2:18':FX.nfl_r18, ...NFL_POST}, ...over });
const cfbNow = (over={}) => espn({ cur:FX.cfb_cur, weeks:{'2:1':FX.cfb_r1, '2:15':FX.cfb_r15, '3:1':FX.cfb_cur, '3:999':FX.cfb_p999}, ...over });
const TODAY = '2026-12-25T22:00:00Z', JAN11 = '2027-01-12T16:00:00Z';

test('NFL regular season: same requests, same labels, records saved without a season type', async()=>{
  const a = await open({ nfl:nflNow(), cfb:cfbNow(), now:TODAY });
  assert.deepEqual(await a.slate(), { live:true, week:16, type:2, n:16, chip:'Wk 16 · 2026', picked:'Week 16 — this week' });
  assert.deepEqual(a.asked, ['']);
  await a.page.evaluate(()=>refreshLiveData());
  assert.equal(a.asked.at(-1), '?seasontype=2&week=16&dates=2026');
  const o = await a.options();
  assert.equal(o[0], 'Week 1 — final');
  assert.deepEqual(o.slice(16), ['Week 17','Week 18','Wild Card','Divisional','Conf. Champs','Super Bowl']);   // no Pro Bowl
  const sig = await a.page.evaluate(()=>Object.values(SIGLOG));
  assert.ok(sig.length>0 && sig.every(r=>r.week===16 && !('stype' in r)));
  await a.page.evaluate(()=>setWeek('2:18')); await a.settled();
  assert.equal(a.asked.at(-1), '?seasontype=2&week=18&dates=2026');
  assert.deepEqual(a.errors, []);
});

test('NFL rollover: last regular week final → Wild Card, and each round → the next', async()=>{
  const steps = [[FX.nfl_r18,1,'Wild Card'], [FX.nfl_p1,2,'Divisional'], [FX.nfl_p2,3,'Conf. Champs'], [FX.nfl_p3,4,'Super Bowl']];
  for(const [cur, week, label] of steps){
    const a = await open({ nfl:nflNow({ cur:setState(cur,'post') }), cfb:cfbNow(), now:JAN11 });
    const s = await a.slate();
    assert.deepEqual([s.live,s.type,s.week,s.chip,s.picked], [true,3,week,label,`${label} — this week`]);
    assert.equal(a.asked.at(-1), `?seasontype=3&week=${week}&dates=2026`);
    await a.page.close();
  }
  // nothing after the Super Bowl: stay on it, never the sample slate
  const a = await open({ nfl:nflNow({ cur:setState(FX.nfl_p4,'post') }), cfb:cfbNow(), now:'2027-02-15T12:00:00Z' });
  assert.deepEqual([(await a.slate()).live,(await a.slate()).chip], [true,'Super Bowl']);
});

test('NFL playoffs: live refresh stays in the postseason and updates scores', async()=>{
  const wc = setState(FX.nfl_25p1,'in');
  const wk1 = setState(FX.nfl_25p1,'post'); wk1.season.type = 2;         // the wrong slate, if asked for
  const a = await open({ nfl:espn({ cur:wc, weeks:{'3:1':wc,'2:1':wk1} }), cfb:cfbNow(), now:'2026-01-11T18:00:00Z' });
  const next = clone(wc); next.events[0].competitions[0].competitors.forEach(c=>c.score='44');
  a.feeds.nfl = espn({ cur:next, weeks:{'3:1':next,'2:1':wk1} });
  await a.page.evaluate(()=>refreshLiveData());
  assert.equal(a.asked.at(-1), '?seasontype=3&week=1&dates=2025');
  assert.deepEqual(await a.page.evaluate(id=>{ const g=STATE.games.find(x=>x.id===id).live; return [g.state,g.homeScore,g.awayScore]; }, wc.events[0].id), ['in','44','44']);
});

test('saved history: postseason week 1 and regular week 1 never mix', async()=>{
  const old = { old1:{away:'AAA',home:'BBB',week:1,league:'nfl',weather:{strong:false,penalty:2,driver:'wind'},result:'under',line:40,pts:30} };
  const calls = { c1:{away:'AAA',home:'BBB',week:1,season:2025,league:'nfl',pts:30,call:{cp:'End Q3',line:40}} };
  const wc = setState(FX.nfl_25p1,'post');
  wc.events.forEach(e=>{ e.competitions[0].odds = [{overUnder:45.5}]; });
  const reg = clone(wc); reg.season.type = 2; reg.events = reg.events.slice(0,1); reg.events[0].id = 'reg1'; reg.events[0].competitions[0].status.type.state = 'pre';
  const a = await open({ nfl:espn({ cur:wc, weeks:{'3:1':wc,'2:1':reg} }), cfb:cfbNow(), now:'2026-01-13T18:00:00Z',
    storage:{ uc_siglog:JSON.stringify(old), uc_livecalls:JSON.stringify(calls) } });
  const seen = () => a.page.evaluate(()=>({ ids:weekSignals().map(r=>r.id), live:liveRecord(onSlate).calls }));
  const post = await seen();
  assert.ok(post.ids.length>0 && !post.ids.includes('old1')); assert.deepEqual(post.live, [0,0,0]);
  await a.page.evaluate(()=>setWeek('2:1')); await a.settled();
  assert.deepEqual(await seen(), { ids:['old1'], live:[1,0,0] });
  const saved = await a.page.evaluate(()=>[JSON.parse(localStorage.uc_siglog), JSON.parse(localStorage.uc_livecalls)]);
  assert.deepEqual(saved[0].old1, old.old1); assert.deepEqual(saved[1], calls);
  assert.ok(Object.entries(saved[0]).filter(([k])=>k!=='old1' && k!=='reg1').every(([,r])=>r.stype===3));
});

test('Super Bowl and TBD games: real stadium, no invented weather', async()=>{
  const sb25 = clone(FX.nfl_25p5);
  let a = await open({ nfl:espn({ cur:sb25, weeks:{'3:5':sb25} }), cfb:cfbNow(), now:'2026-02-08T12:00:00Z' });
  let g = await a.page.evaluate(()=>{ const {homeAb,venue,roof,lat} = STATE.games[0]; return {homeAb,venue,roof,lat}; });
  assert.deepEqual(g, { homeAb:'NE', venue:"Levi's Stadium", roof:'open', lat:37.403 });
  assert.equal((await a.slate()).chip, 'Super Bowl');                       // week 5 that season, from ESPN's calendar
  a = await open({ nfl:nflNow(), cfb:cfbNow(), now:'2027-02-10T12:00:00Z' });
  await a.page.evaluate(()=>setWeek('3:4')); await a.settled();
  assert.equal(await a.page.evaluate(()=>STATE.games[0].roof), 'fixed');            // SoFi: ESPN says indoor:false
  await a.page.evaluate(()=>setWeek('3:1')); await a.settled();
  g = await a.page.evaluate(()=>evaluated().sort((a,b)=>a.kickSort-b.kickSort).map(g=>[g.weather.unknown, g.e.penalty, g.kick]));
  assert.deepEqual(g[0], [true, 0, 'Sat, Jan 16 · time TBD']);
});

test('College: opens on the bowls, refreshes the bowls, right roofs and forecasts', async()=>{
  const a = await open({ nfl:nflNow(), cfb:cfbNow(), now:TODAY });
  await a.page.evaluate(()=>setLeague('cfb')); await a.settled();
  assert.deepEqual(await a.slate(), { live:true, week:1, type:3, n:47, chip:'Bowls & CFP', picked:'Bowls & CFP — now' });
  await a.page.evaluate(()=>refreshLiveData());
  assert.match(a.asked.at(-1), /&seasontype=3&week=1&dates=2026$/);
  const o = await a.options(); assert.equal(o.length, 17);                          // no duplicate CFP week 999
  const v = await a.page.evaluate(()=>Object.fromEntries(STATE.games.map(g=>[g.venue,[g.roof,g.lat]])));
  assert.equal(v['Caesars Superdome'][0], 'dome'); assert.equal(v['Reliant Stadium'][0], 'dome');
  assert.deepEqual(v['Nissan Stadium'], ['open',36.1665]);
  assert.deepEqual(v['Fenway Park'], ['open',40]);                                  // geocoded by city
  // a bowl played ten days ago still gets its kickoff forecast
  const first = await a.page.evaluate(()=>STATE.games.find(g=>g.venue==='Cramton Bowl').weather.windMph);
  assert.equal(first, 25); assert.ok(a.wx.some(q=>+q.get('past_days')>=11));
  await a.page.evaluate(()=>setConf('9')); await a.settled();
  assert.equal((await a.slate()).live, true);
});

test('College rollover: week 15 final, week 16 empty → bowls; and a regular week still loads', async()=>{
  const a = await open({ nfl:nflNow(), cfb:cfbNow({ cur:setState(FX.cfb_r15,'post') }), now:'2026-12-13T16:00:00Z' });
  await a.page.evaluate(()=>setLeague('cfb')); await a.settled();
  const s = await a.slate(); assert.deepEqual([s.live,s.type,s.week], [true,3,1]);
  assert.deepEqual(a.asked.slice(-2).map(q=>q.match(/seasontype.*/)[0]), ['seasontype=2&week=16&dates=2026','seasontype=3&week=1&dates=2026']);
  await a.page.evaluate(()=>setWeek('2:1')); await a.settled();
  assert.equal((await a.slate()).chip, 'Wk 1 · 2026');
  const n = a.asked.length; await a.page.evaluate(()=>refreshLiveData()); assert.equal(a.asked.length, n);   // past week
});

test('season-record: grades playoffs and bowls apart, freezes them, leaves frozen weeks alone', ()=>{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'uc-')); fs.mkdirSync(path.join(dir,'tools')); fs.mkdirSync(path.join(dir,'data'));
  for(const f of ['index.html','tools/season-record.mjs']) fs.copyFileSync(path.join(ROOT,f), path.join(dir,f));
  const frozen = { complete:true, mid:'2025-09-07T17:00:00.000Z', games:16, outdoor:9, graded:9, noWx:0, calls:[] };
  const weeks = n => Object.fromEntries(Array.from({length:n},(_,i)=>[i+1,frozen]));
  const out = path.join(dir,'data/record-2025.json');
  fs.writeFileSync(out, JSON.stringify({ grader:2, leagues:{ nfl:{weeks:weeks(18)}, cfb:{weeks:weeks(16)} } }));
  fs.writeFileSync(path.join(dir,'mock.mjs'), `
    import fs from 'node:fs';
    const FX = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(ROOT,'tests/fixtures/espn.json'))},'utf8'));
    const STATES = new Function(fs.readFileSync(${JSON.stringify(path.join(ROOT,'index.html'))},'utf8').match(/const US_STATE = \\{[^}]*\\};/)[0]+'return US_STATE')();
    const RealDate = Date, NOW = Date.parse(process.env.NOW);
    globalThis.Date = class extends RealDate { constructor(...a){ super(...(a.length?a:[NOW])); } static now(){ return NOW; } };
    const post = { nfl:{1:FX.nfl_25p1, 5:FX.nfl_25p5}, cfb:{1:FX.cfb_25p1} };
    globalThis.fetch = async u => { u = new URL(u); const q = u.searchParams, lg = u.pathname.includes('college')?'cfb':'nfl'; let b = {};
      if(u.pathname.endsWith('/scoreboard')){ console.log('ASK', lg, q.get('seasontype'), q.get('week'));
        b = !q.get('week') ? {season:{type:3,year:2025},week:{number:lg==='nfl'?+process.env.NFLWK:1}} : (q.get('seasontype')==='3' && post[lg][q.get('week')]) || {events:[]}; }
      else if(u.pathname.endsWith('/summary')) b = {pickcenter:[{overUnder:45.5}]};
      else if(u.host.startsWith('geocoding')) b = {results:[   // a namesake abroad and one per state: the tool has to pick the right state
        {latitude:1,longitude:1,country_code:'GB',country:'United Kingdom'},
        ...Object.values(STATES).map(admin1=>({latitude:40,longitude:-90,country_code:'US',country:'United States',admin1}))]};
      else { console.log('WX', u.host, q.get('run'));
        const s = RealDate.parse(q.get('run')+'Z'), n = 72, f = v=>Array(n).fill(v);
        b = {hourly:{time:Array.from({length:n},(_,i)=>new RealDate(s+i*36e5).toISOString().slice(0,16)), temperature_2m:f(45), precipitation:f(0),
          precipitation_probability:f(0), weather_code:f(1), wind_speed_10m:f(25), wind_gusts_10m:f(33), relative_humidity_2m:f(50)}};
        const k = q.get('latitude').split(',').length; if(k>1) b = Array(k).fill(b); }
      return { ok:true, json:async()=>b, text:async()=>'' }; };`);
  const run = (NOW, NFLWK) => execFileSync(process.execPath, ['--import', pathToFileURL(path.join(dir,'mock.mjs')).href, path.join(dir,'tools/season-record.mjs'), '2025'],
    { env:{...process.env, NOW, NFLWK}, encoding:'utf8' });
  const read = () => JSON.parse(fs.readFileSync(out,'utf8')).leagues;

  // during the title-game week: every listed bowl is final, but the slate isn't over yet
  run('2026-01-20T12:00:00Z', '2'); let r = read();
  assert.equal(r.nfl.post[1].label, 'Wild Card'); assert.equal(r.nfl.post[1].complete, true); assert.equal(r.nfl.post[1].games, 6);
  assert.equal(r.cfb.post[1].label, 'Bowls & CFP'); assert.equal(r.cfb.post[1].complete, false);
  assert.ok(r.nfl.post[1].calls.length>0); assert.ok(!r.nfl.post[5]);
  assert.deepEqual(r.nfl.weeks, weeks(18)); assert.deepEqual(r.cfb.weeks, weeks(16));
  assert.ok(!r.cfb.post[1].calls.some(c=>/Superdome|SoFi|AT&T/.test(c.venue)));
  const wildCard = r.nfl.post[1];
  for(const c of [...wildCard.calls, ...r.cfb.post[1].calls]){                        // only a forecast issued before kickoff
    const lead = (Date.parse(c.kick)-Date.parse(c.run))/36e5; assert.ok(lead>=3 && lead<6, `${c.away}@${c.home} lead ${lead}h`); }

  const log = run('2026-02-10T12:00:00Z', '5'); r = read();
  assert.equal(r.cfb.post[1].complete, true); assert.equal(r.nfl.post[5].label, 'Super Bowl');
  assert.equal(r.nfl.post[5].calls[0].venue, "Levi's Stadium"); assert.deepEqual(r.nfl.post[1], wildCard);
  assert.ok(!/ASK \w+ 2 /.test(log) && !/ASK cfb 3 999/.test(log));                  // frozen weeks aren't asked for again

  // results from an older grader are regraded, not kept as frozen
  fs.writeFileSync(out, JSON.stringify({ ...JSON.parse(fs.readFileSync(out,'utf8')), grader:1 }));
  assert.match(run('2026-02-10T12:00:00Z', '5'), /ASK nfl 2 1\n/);
  fs.rmSync(dir, {recursive:true});
});

test('a venue only matches a city in its own state or country', ()=>{
  const src = fs.readFileSync(path.join(ROOT,'index.html'),'utf8');
  const pick = new Function('US_STATE', src.slice(src.indexOf('function pickCity('), src.indexOf('async function geocode('))+'return pickCity')({ AL:'Alabama', MA:'Massachusetts' });
  const us = admin1 => ({country_code:'US',country:'United States',admin1}), de = {country_code:'DE',country:'Germany'}, gb = {country_code:'GB',country:'United Kingdom'};
  assert.equal(pick([us('New York'),us('Alabama')],'AL','USA').admin1, 'Alabama');
  assert.equal(pick([us('Maryland'),us('Massachusetts')],'MA').admin1, 'Massachusetts');
  assert.equal(pick([us('North Dakota'),de],undefined,'Germany'), de);
  assert.equal(pick([us('Ohio'),gb],undefined,'England'), gb);
  assert.equal(pick([us('New York')],'AL','USA'), null);
  assert.equal(pick([us('Texas'),{country_code:'PR'}],undefined,'Puerto Rico').country_code, 'PR');
});

test('App: Auburn is in Alabama, and a Munich game gets Munich weather, not the home dome', async()=>{
  const move = (f, venue, neutral) => { const d = structuredClone(f), c = d.events[0].competitions[0]; c.venue = venue; c.neutralSite = neutral; return d; };
  const munich = move(FX.nfl_cur, {fullName:'FC Bayern Munich Stadium', indoor:false, address:{city:'Munich',country:'Germany'}}, true);
  const auburn = move(FX.cfb_cur, {fullName:'Jordan-Hare Stadium', indoor:false, address:{city:'Auburn',state:'AL',country:'USA'}}, false);
  const old = {'uc_geo':JSON.stringify({'auburn|al':{lat:42.9,lon:-76.6}})};                   // Auburn, NY saved by the old lookup
  const a = await open({ nfl:nflNow({cur:munich}), cfb:cfbNow({cur:auburn}), now:TODAY, storage:old });
  const at = v => a.page.evaluate(v=>{ const g = STATE.games.find(g=>g.venue===v); return [g.roof,g.lat,g.lon]; }, v);
  assert.deepEqual(await at('FC Bayern Munich Stadium'), ['open',48.1,11.6]);
  await a.page.evaluate(()=>setLeague('cfb')); await a.settled();
  assert.deepEqual(await at('Jordan-Hare Stadium'), ['open',40,-90]);
  assert.deepEqual(a.errors, []);
});

test('Record page hides results from the old grader', async()=>{
  const a = await open({ nfl:nflNow(), cfb:cfbNow(), now:TODAY });
  const txt = await a.page.evaluate(()=>{ SEASONREC={season:2026,updated:new Date().toISOString(),leagues:{nfl:{weeks:{}},cfb:{weeks:{}}}}; renderSeasonRec(); return document.getElementById('seasonRec').textContent; });
  assert.match(txt, /being regraded/);
});

test('Record page shows playoff and bowl rows next to regular weeks', async()=>{
  const rec = { season:2026, grader:2, updated:TODAY, leagues:{
    nfl:{ weeks:{18:{complete:true,mid:'2027-01-10T18:00:00Z',calls:[]}}, post:{1:{label:'Wild Card',complete:true,mid:'2027-01-17T18:00:00Z',calls:[]}} },
    cfb:{ weeks:{}, post:{1:{label:'Bowls & CFP',complete:false,mid:'2026-12-29T19:00:00Z',from:'2026-12-15T22:30:00Z',to:'2027-01-26T00:30:00Z',calls:[]}} } } };
  const a = await open({ nfl:nflNow(), cfb:cfbNow(), now:TODAY });
  const rows = await a.page.evaluate(r=>{ SEASONREC=r; renderSeasonRec();
    return [...document.querySelectorAll('.rw .rw-d')].map(x=>x.textContent); }, rec);
  assert.deepEqual(rows, ['Dec 15–Jan 25 in progressCFB Bowls & CFP','Jan 5–11NFL wk 18','Jan 12–18NFL Wild Card']);
});

test('Card graph: drawn from the opener on a first visit, steps and our number after that, book only once live', async()=>{
  const a = await open({ nfl:nflNow(), cfb:cfbNow(), now:TODAY });
  const r = await a.page.evaluate(()=>{ const now=Date.now(), H=3600e3;
    const base = {...evaluated().find(g=>g.roof==='open' && g.live.state==='pre'), id:'x', openTotal:48, book:'B'};
    const draw = (h, over={})=>{ localStorage.setItem(histKey('x'), JSON.stringify(h));
      const d=document.createElement('div'); d.innerHTML=totalTrend({...base,...over});
      return { text:d.textContent.replace(/\s+/g,' ').trim(), bad:/NaN|undefined|Infinity/.test(d.innerHTML),
        book:d.querySelectorAll('path.lc-book').length, ours:d.querySelectorAll('path.lc-model').length, aria:d.querySelector('svg')?.getAttribute('aria-label') }; };
    return { first:draw([{t:now,v:46,m:43.4}]), none:draw([{t:now,v:46}],{openTotal:null}), empty:draw([]),
      moved:draw([{t:now-40*H,v:47,m:45},{t:now-5*H,v:46,m:43.4}],{openTotal:null}),
      live:draw([{t:now-5*H,v:46,m:43.4},{t:now-H,v:40}],{live:{state:'in'}}), dome:draw([{t:now,v:46}]) }; });
  assert.equal(r.first.aria, 'Book line 48 to 46; our number 43.4, 2.6 below it');
  assert.match(r.first.text, /Opened 48/);
  assert.equal(r.none.text, ''); assert.equal(r.empty.text, '');
  assert.match(r.moved.text, /First seen 47/);
  assert.deepEqual([r.live.book, r.live.ours, r.live.aria], [1, 1, 'Book line 48 to 40']);
  assert.deepEqual([r.dome.book, r.dome.ours], [1, 0]);
  assert.ok(Object.values(r).every(x=>!x.bad));
  assert.deepEqual(a.errors, []);
});

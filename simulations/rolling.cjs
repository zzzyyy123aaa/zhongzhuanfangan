'use strict'
// Synthetic, fixed-cost benchmark, offline. Requires only Node.js.
// All balances/credits use equivalent standard calls. Conversion is exact
// for the fixed prices in this fixture: 0.5 pp of 5h and 0.05 pp of 7d.
// One request every >=60s, up to 30s of wait + 20s of service: no overlap.
const assert = require('node:assert/strict')
const H=3600, PERIOD=[5*H,168*H], FULL=[180,1700]
const DEADLINE=30, EPS=1e-8, CADENCE=4*H, UNIT=16
const LEVELS=[0,4,8,12,14,15,16]
const round=n=>+n.toFixed(5)
function initial(){
  return [
    ['A',70,2,60,100],
    ['B',72,3,37,48],
    ['C',40,4,49,40]
  ].map(([id,u,h,z,g])=>({
    id,r:[Math.round((90-u)/0.5),Math.round((85-z)/0.05)],
    b:[1,1],reset:[h*H,g*H],t:0,served:0,turns:0,last:-100
  }))
}
const clone=pool=>pool.map(a=>({...a,r:a.r.slice(),b:a.b.slice(),reset:a.reset.slice()}))
const usage=a=>[a.id,a.served,round(90-0.5*a.r[0]),round(85-0.05*a.r[1])]
function advance(pool,t,log){
  for(const a of pool){
    for(let w=0;w<2;w++){
      let start=a.t
      while(a.reset[w]<=t){
        if(log)log.push({id:a.id,w,hour:a.reset[w]/H,used:usage(a)[w+2]})
        start=a.reset[w]
        a.r[w]=FULL[w]
        a.b[w]=1
        a.reset[w]+=PERIOD[w]
      }
      // Exact event jump for the original per-second recurrence between
      // dispatches. The unissued R-B decreases linearly until the cap binds.
      const fraction=(t-start)/(a.reset[w]-start)
      a.b[w]=Math.min(a.r[w],2,a.b[w]+Math.max(0,a.r[w]-a.b[w])*fraction)
    }
    a.t=t
    a.rate=Math.min(a.r[0]/(a.reset[0]-t),a.r[1]/(a.reset[1]-t))
  }
}
function choose(pool,t,urgent){
  let best=null, total=0
  for(const a of pool){
    if(a.last+20>t||a.r[0]<1||a.r[1]<1||a.b[0]+EPS<1||a.b[1]+EPS<1)continue
    if(urgent){
      if(!best||a.reset[1]<best.reset[1])best=a
    }else{
      total+=a.rate
      a.turns+=a.rate
      if(!best||a.turns>best.turns)best=a
    }
  }
  if(best&&!urgent)best.turns-=total
  return best
}
function dispatch(pool,t,urgent,check){
  for(let wait=0;wait<=DEADLINE;wait++){
    if(wait)advance(pool,t+wait)
    const a=choose(pool,t+wait,urgent)
    if(!a)continue
    for(let w=0;w<2;w++){
      a.r[w]--
      a.b[w]--
      if(check){
        assert(a.r[w]>0,'a window reached or exceeded its target')
        assert(a.b[w]>=-EPS,'issued credit exceeded')
      }
    }
    a.served++
    a.last=t+wait
    return wait
  }
  return -1
}
// Smoothly alternate between SWRR and earliest weekly reset among ready
// candidates. level 0 keeps SWRR, 16 always uses weekly earliest reset.
const preferEarly=(n,level)=>((n%UNIT)*level)%UNIT+level>=UNIT
function preview(state,start,hours,rates,level,seq,cutoff=Infinity){
  const pool=clone(state)
  let missed=0
  for(let h=0;h<hours;h++){
    const rph=Array.isArray(rates)?rates[h]:rates
    for(let j=0;j<rph;j++){
      const t=start+h*H+Math.ceil(j*H/rph)
      advance(pool,t)
      const wait=dispatch(pool,t,preferEarly(seq++,level),false)
      if(wait<0){missed++; if(missed>=cutoff)return missed}
    }
  }
  return missed
}
function plan(state,t,hours,rph,seq,stress){
  let best=null,base=null
  // Optional stress scenario. Preserve nominal service first, then
  // minimize stress misses, then intervene as little as possible.
  const increase=x=>Math.min(60,x+stress)
  const high=!stress ? rph : (Array.isArray(rph) ? rph.map(increase) : increase(rph))
  for(const k of LEVELS){
    const missed=preview(state,t,hours,rph,k,seq,best?best.missed+1:Infinity)
    if(k===0)base=missed
    if(best&&missed>best.missed)continue
    const extra=high===rph?missed:preview(state,t,hours,high,k,seq)
    if(!best||missed<best.missed||extra<best.extra)best={level:k,missed,extra}
    if(!missed&&!extra)break
  }
  return {...best,base}
}
function replay({mode='rolling',horizon=168,initialRate=30,arrival=()=>30,
                 forecast=null,seasonal=false,stress=0,activate=0,days=14}={}){
  const pool=initial(),resets=[],history=[],plans=[],snapshots=[],observed=[]
  let offered=0,lost=0,maxWait=0,delayed=0,level=0,periodOffers=0
  let lastLostHour=null,firstLostHour=null
  for(let hour=0;hour<days*24;hour++){
    const s=hour*H
    advance(pool,s,resets)
    if(s%CADENCE===0){
      const rph=forecast ? forecast(hour) : (hour ? Math.round(periodOffers*H/CADENCE) : initialRate)
      assert(Number.isInteger(rph)&&rph>0&&rph<=60)
      periodOffers=0
      let p={level:mode==='early'?16:0}
      // Repeat only previously completed hours. Today's future is unknown.
      const rates=seasonal&&hour>=24 ?
        Array.from({length:horizon},(_,k)=>observed[hour-24+k%24]) : rph
      if(mode==='rolling')p=plan(pool,s,horizon,rates,offered,stress)
      level=p.level
      plans.push({hour,rph,...p})
    }
    snapshots.push({hour,offered,lost,rows:pool.map(usage),balance:pool.map(a=>[a.r[1],round(a.b[1]),(a.reset[1]-s)/H])})
    const rph=arrival(hour)
    assert(Number.isInteger(rph)&&rph>0&&rph<=60)
    observed.push(rph)
    let j=0
    for(let m=10;m<=60;m+=10){
      while(j<rph && Math.ceil(j*H/rph)<m*60){
        const t=s+Math.ceil(j++*H/rph)
        advance(pool,t,resets)
        const wait=dispatch(pool,t,hour>=activate&&preferEarly(offered,level),true)
        offered++;periodOffers++
        if(wait<0){lost++;firstLostHour??=hour;lastLostHour=hour}
        else {maxWait=Math.max(maxWait,wait);if(wait)delayed++}
      }
      history.push({minutes:hour*60+m,rows:pool.map(usage)})
    }
  }
  const sent=pool.reduce((n,a)=>n+a.served,0)
  assert.equal(sent+lost,offered)
  const weekly=pool.map(a=>resets.filter(x=>x.id===a.id&&x.w===1)[1]?.used)
  return {mode,horizon,offered,sent,lost,delayed,maxWait,firstLostHour,lastLostHour,
          weekly,history,resets,snapshots,plans}
}

// Last arrival before hour 100 occurs at hour 100 minus two minutes;
// it can wait 30 more seconds. No weekly reset inside the interval.
function upper(snap,seconds=52*H-90){
  return snap.balance.map(([R,B,T])=>{
    assert(seconds<T*H)
    return Math.floor(B+(R-B)*seconds/(T*H)+EPS)
  })
}
function summary(r){
  const f=r.snapshots[48],g=r.snapshots[100]
  return {
    mode:r.mode,offered:r.offered,sent:r.sent,expired:r.lost,maxWait:r.maxWait,
    earlyOrderFrom:r.plans.find(p=>p.level>0)?.hour??'-',
    at48:f.rows.map(a=>a[1]).join('/'),
    upperBy100:upper(f).join('/'),
    sends48to100:g.rows.map((a,i)=>a[1]-f.rows[i][1]).join('/'),
    completeWeek:r.weekly.join('/'),
    peak5:Math.max(...r.history.flatMap(h=>h.rows.map(a=>a[2])))
  }
}
function main(){
  const [base,early,rolling]=['swrr','early','rolling'].map(mode=>replay({mode}))
  const inputs=[base,early,rolling]
  for(const r of inputs){
    assert.equal(r.offered,10080)
    assert.equal(r.resets.filter(x=>x.w===0).length,201)
    assert.equal(r.resets.filter(x=>x.w===1).length,6)
    assert.equal(r.history.length,2016)
  }
  assert.deepEqual(inputs.map(r=>r.lost),[129,0,0])
  assert.deepEqual(inputs.map(r=>r.maxWait),[30,0,0])
  assert.deepEqual([base.firstLostHour,base.lastLostHour],[48,99])
  assert.deepEqual(upper(base.snapshots[48]),[363,526,542])
  assert.deepEqual(upper(rolling.snapshots[48]),[483,526,552])
  assert.deepEqual(rolling.snapshots[48].rows.map(a=>a[1]),[16,703,721])
  assert(rolling.plans.every(p=>p.level===(p.hour<48?15:0)))
  console.log('14 days, 30/h. Counts are requests; peak5 and completeWeek are used percentages.')
  console.table(inputs.map(summary))
  console.log('At hour 0: forecast losses over a 168h horizon')
  console.table(LEVELS.map(level=>({level,lost:preview(initial(),0,168,30,level,0)})))
  if(process.argv.includes('--verify')){
    // Optional verification with the previous file, left unchanged.
    const old=require('./dual-window.cjs').simulate({fortnight:true})
    assert.deepEqual(base.history,old.history)
    assert.equal(base.sent,old.sent)
    assert.equal(base.lost,old.expired)
    console.log('All 2016 baseline observations agree with the original per-second simulator.')
  }
  const horizons=[12,24,48,72,168].map(horizon=>{
    const r=replay({horizon})
    return {horizon,firstAction:r.plans.find(p=>p.level)?.hour,lost:r.lost}
  })
  assert.deepEqual(horizons.map(x=>x.lost),[101,74,0,0,0])
  console.log('Effect of forecast horizon (hours)')
  console.table(horizons)
  const delays=[0,4,5,12,24,40,48].map(activate=>({activate,lost:replay({mode:'early',activate}).lost}))
  assert.deepEqual(delays.map(x=>x.lost),[0,0,4,27,63,99,129])
  console.log('Switch from SWRR to earliest weekly reset at a given hour')
  console.table(delays)
  const scenarios=[
    ['steady 30/h',{}],
    ['always predict 28/h; actual 30/h',{forecast:()=>28}],
    ['31/h in [48,100), else 30/h',{arrival:h=>h>=48&&h<100?31:30}],
    ['daily 12h at 24/h then 12h at 36/h',{initialRate:24,arrival:h=>h%24<12?24:36}],
    ['steady 20/h',{initialRate:20,arrival:()=>20}]
  ]
  const out=scenarios.map(([scenario,opts])=>{
    const a=replay({...opts,mode:'swrr'}),b=replay({...opts,mode:'early'})
    const c=replay(opts),d=replay({...opts,stress:2})
    return {scenario,offered:c.offered,swrr:a.lost,early:b.lost,rolling:c.lost,stress2:d.lost}
  })
  assert.deepEqual(out.map(x=>x.rolling),[0,104,51,266,0])
  assert.deepEqual(out.map(x=>x.stress2),[0,0,35,266,0])
  console.log('Timeout counts, 14 days. stress2 adds a forecast case of two more arrivals/hour.')
  console.table(out)
  const shifts=[[28,32],[24,36]].map(([lo,hi])=>{
    const cfg={initialRate:lo,arrival:h=>h%24<12?lo:hi}
    return {lo,hi,recent:replay(cfg).lost,repeatLastDay:replay({...cfg,seasonal:true}).lost}
  })
  console.log('Daily shifts, 12h low then 12h high. Prior-day forecast enabled only after 24 hours.')
  console.table(shifts)
  assert.deepEqual(shifts.map(x=>x.repeatLastDay),[55,298])
  console.log('Passed: request totals, independent resets, both strict ceilings and credit checks on every send.')
}
module.exports={replay,upper,summary,preview,initial,plan}
if(require.main===module)main()

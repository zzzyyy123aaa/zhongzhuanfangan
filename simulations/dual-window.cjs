// Deterministic, synthetic workload. No network, no API keys.
// Units are seconds and percentage points of each window. Not an upstream tariff.
function simulate({rph=30, seconds=20, jump=false, paced=true, fortnight=false}={}) {
  const duration=fortnight?336*3600:7200, cap=8, cost=[0.5,0.05], targets=[90,85]
  const pool=[
    ['A',70,2,60,100],
    ['B',72,3,37,48],
    ['C',40,4,49,40]
  ].map(([id,u,h,z,g])=>({
    id, used:[u,z], reset:[3600*h,3600*g], estimate:cost.slice(),
    bucket:cost.slice(), active:[], maxActive:0, turns:0,
    stop:null, served:0, rate:0, concurrency:cap
  }))
  let cursor=0, offered=0, rejected=0, queued=[], history=[], resets=[]
  const eps=1e-8
  for(let t=0;t<duration;t++){
    for(const a of pool) {
      a.active=a.active.filter(finish=>finish>t)
      // Synthetic fixed resets, with instant confirmation and no billing delay.
      // A reset changes only that window and retains the cost estimate.
      if(fortnight)for(let w=0;w<2;w++)if(t===a.reset[w]){
        const prior=a.used.slice()
        const oldBuckets=a.bucket.slice()
        a.used[w]=0
        a.bucket[w]=a.estimate[w]
        a.reset[w]+=(w===0?5:168)*3600
        resets.push({id:a.id,hour:t/3600,w,prior,post:a.used.slice(),oldBuckets,newBuckets:a.bucket.slice()})
      }
      const rates=a.used.map((u,w)=>{
        const rem=Math.max(0,targets[w]-u)
        const left=a.reset[w]-t
        if(t>0&&(!fortnight||a.reset[w]-t!==(w===0?5:168)*3600)){
          // Refill only the unreleased portion. Negative credit represents debt.
          const add=Math.max(0,rem-a.bucket[w])/(left+1)
          a.bucket[w]=Math.min(rem,2*a.estimate[w],a.bucket[w]+add)
        }
        return rem/left/a.estimate[w]
      })
      a.rate=Math.min(...rates)
      a.concurrency=(!paced?cap:Math.min(cap,Math.max(1,Math.ceil(a.rate*seconds/0.8))))
    }
    const totalDue=Math.floor(t*rph/3600)+1
    while(offered<totalDue){queued.push(t);offered++}
    while(queued.length&&t-queued[0]>30){queued.shift();rejected++}
    while(queued.length){
      const ready=pool.filter(a=>a.active.length<a.concurrency && a.used.every((u,w)=>
        u+a.estimate[w]<=targets[w]+eps && (!paced || a.bucket[w]+eps>=a.estimate[w])))
      if(!ready.length)break
      let a
      if(paced){
        // Smooth weighted round robin inside the ready set only.
        let sum=0
        for(const p of ready){sum+=p.rate;p.turns+=p.rate}
        a=ready.reduce((x,y)=>x.turns>=y.turns?x:y)
        a.turns-=sum
      }else{
        while(!ready.includes(pool[cursor]))cursor=(cursor+1)%pool.length
        a=pool[cursor];cursor=(cursor+1)%pool.length
      }
      queued.shift()
      a.active.push(t+seconds)
      a.maxActive=Math.max(a.maxActive,a.active.length)
      a.served++
      // Instant, exact feedback at send for this experiment only.
      for(let w=0;w<2;w++){
        const actual=cost[w]*(jump&&t>=3600?2:1)
        if(paced)a.bucket[w]-=actual
        a.used[w]+=actual
        a.estimate[w]+=0.5*(actual-a.estimate[w])
        if(a.used[w]+eps>=targets[w]&&a.stop===null)a.stop=t
      }
    }
    if((t+1)%600===0)history.push({minutes:(t+1)/60,rows:pool.map(a=>[a.id,a.served,...a.used.map(x=>+x.toFixed(3))])})
  }
  const rows=pool.map(a=>({id:a.id, sent:a.served, used5:+a.used[0].toFixed(3), used7:+a.used[1].toFixed(3),
    maxActive:a.maxActive, stopMinute:a.stop===null?null:+(a.stop/60).toFixed(1)}))
  return {offered, sent:rows.reduce((s,a)=>s+a.sent,0),expired:rejected,pending:queued.length,rows,history,resets}
}
module.exports = {simulate}
if(require.main===module){
  const assert=require('node:assert/strict')
  const rates=[10,20,25,30,35,40,50,60,75,90]
  let n=0
  for(const rph of rates)for(const seconds of [20,300,900])for(const jump of [false,true])for(const paced of [false,true]){
    const cfg={rph,seconds,jump,paced}
    const res=simulate(cfg)
    assert.equal(res.offered,2*rph)
    assert.equal(res.sent+res.expired+res.pending,res.offered)
    // For either window, admit at most the initial burst plus the released
    // fraction of the remaining budget. Check snapshots every 10 minutes.
    if(paced&&!jump)for(const h of res.history){
      const initial=[[70,2,60,100],[72,3,37,48],[40,4,49,40]]
      for(const [i,[,n,u5,u7]] of h.rows.entries()){
        const [s,H,l,L]=initial[i]
        assert(Math.abs(u5-s-0.5*n)<1e-8 && Math.abs(u7-l-0.05*n)<1e-8)
        assert(u5<=s+0.5+(90-s-0.5)*h.minutes/(60*H)+1e-8)
        assert(u7<=l+0.05+(85-l-0.05)*h.minutes/(60*L)+1e-8)
      }
    }
    for(const a of res.rows) {
      assert(a.maxActive<=8)
      // Under a known constant price, reservations must respect both ceilings.
      if(!jump)assert(a.used5<=90+1e-8 && a.used7<=85+1e-8)
      // For the test's step change an underestimate can overshoot by one task.
      if(jump)assert(a.used5<=91+1e-8 && a.used7<=85.1+1e-8)
    }
    n++
    if([30,60].includes(rph)&&seconds===20){
      console.log({cfg,sent:res.sent,expired:res.expired,pending:res.pending})
      console.table(res.rows)
    }
  }
  console.log('Checked', n, 'synthetic cases')
  // Two weeks at a known, fixed unit cost. Each subject sees one partial
  // and one complete weekly interval, plus part of a third one.
  for(const rph of [30,60])for(const paced of [false,true]){
    const res=simulate({rph,paced,fortnight:true})
    assert.equal(res.offered,336*rph)
    assert.equal(res.sent+res.expired+res.pending,res.offered)
    assert.equal(res.resets.filter(x=>x.w===0).length,201)
    assert.equal(res.resets.filter(x=>x.w===1).length,6)
    for(const x of res.resets){
      assert.equal(x.post[x.w],0)
      assert.equal(x.post[1-x.w],x.prior[1-x.w])
      assert.equal(x.newBuckets[1-x.w],x.oldBuckets[1-x.w])
      assert(x.prior[0]<=90+1e-8 && x.prior[1]<=85+1e-8)
    }
    const summary=res.rows.map(({id},i)=>{
      const [first,next]=res.resets.filter(x=>x.id===id&&x.w===1)
      assert.equal(next.hour-first.hour,168)
      const fullWeek=res.history.filter(h=>h.minutes>60*first.hour && h.minutes<=60*next.hour)
      const touch=fullWeek.find(h=>h.rows[i][3]>=85)
      const earlyH=touch?next.hour-touch.minutes/60:0
      if(paced){
        assert.equal(touch,undefined)
        assert(next.prior[1]>=84 && next.prior[1]<85)
        for(const h of fullWeek){
          const elapsed=h.minutes/60-first.hour
          assert(h.rows[i][3]<=0.05+(85-0.05)*elapsed/168+1e-8)
        }
      }
      return {id,usedAtWeekEnd:+next.prior[1].toFixed(2),earlyHours:+earlyH.toFixed(2)}
    })
    console.log({rph,paced,days:14,sent:res.sent,expired:res.expired,summary})
  }
  console.log('Checked 4 fortnight cases')
}

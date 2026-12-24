// codex2api c5f0b27. Run with Node.js, no account data or network access.
// Reproduces auth/store.go:8072-8184 and auth/fast_scheduler.go:613-627.
// This excludes existing bindings, varying task costs, changing bucket order,
// pending work, capacity, fallback and rejections. It counts first choices only.
// Source of session key format: proxy/handler.go:370-376.
// New sessions have spread enabled, a valid key, and no reset_5h_first mode.
// Offline model of the initial placement of independent, unbound sessions.
// Assumptions: same priority, same health tier, every account free and eligible,
// fixed indexed bucket order and session_affinity_spread enabled.
function fnv64a(s) {
  let h = 14695981039346656037n
  for (const byte of Buffer.from(s, "utf8")) {
    h = BigInt.asUintN(64, (h ^ BigInt(byte)) * 1099511628211n)
  }
  return h
}
function run(ids, count, keyFn) {
  const legacy = ids.map(()=>0), indexed = ids.map(()=>0)
  for (let i=1;i<=count;i++) {
    const key=keyFn(i)
    const weights=ids.map(id=>fnv64a(key+":"+id))
    const selected=weights.reduce((best,w,j)=>w>weights[best]?j:best,0)
    legacy[selected]++
    indexed[Number(fnv64a(key)%BigInt(ids.length))]++
  }
  return {ids,count,legacy,indexed}
}
if (fnv64a("hello") !== 0xa430d84680aabd0bn) throw new Error("FNV-1a mismatch")
for(const ids of [[1,2,3],[101,102,103],[1,2,3,4],[1,2,3,4,5],[17,43,105]]){
  console.log(JSON.stringify(run(ids,10000,i=>"session-"+i+"::api-key:1")))
}
// Equivalent key set to TestFreshAffinitySpreadDistributes (no API key suffix).
console.log(JSON.stringify(run([1,2,3],10,i=>"affinity-pro-"+String(i).padStart(2,"0"))))

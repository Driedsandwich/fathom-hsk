"use strict";
const $ = (id) => document.getElementById(id);
const mock = new URLSearchParams(location.search).get("mock") === "1";
const whsk = "WHSK/USDT";
const weth = "WETH/USDT";
const actions = ["FULL", "REDUCE", "SPLIT", "SKIP"];
const reasons = {
  WITHIN_LIMITS: "Within your limits",
  IMPACT_OVER_LIMIT: "Price impact over your limit at full size",
  EDGE_BELOW_COST: "Expected profit (edge) does not cover the cost",
  PART_LIMIT: "Split limit reached",
  PER_SWAP_CAP: "Per-trade cap",
  STOPLOSS_ACTIVE: "Stop-loss is selling first",
  HOURLY_LIMIT: "Hourly trade limit reached",
  SPLIT_PARTS_USED: "All allowed slices already used",
  NO_CASH: "No cash left in this pool",
  TOO_SMALL: "Order too small to trade",
  NO_POSITION: "Nothing held to sell",
  NO_EXECUTABLE_QUOTE: "No size fits your limits",
  EXECUTION_REVERTED: "The swap was rejected by the pool",
  REPLAN_LIMIT: "Re-measure limit reached"
};
const help = {
  bps: "1 bps = 0.01%",
  "price impact": "How much your own order moves the price",
  depth: "How large an order the pool can take before the price breaks",
  slice: "One part of a split order",
  "mid price": "The pool's price before your own order moves it. Impact and fees are measured from here.",
  "mark-to-mid": "Positions are valued at the pool's mid price before your own trades. The number shows what fees and price impact cost, not what selling back would fetch."
};
const settingLabels = {pair:"pool",maxImpactBps:"max impact (bps)",maxTradeUsd:"max per trade (USDT)",maxTradesPerHour:"trades per hour",minEdgeBps:"min edge (bps)",splitMaxParts:"max slices",stopLossBps:"stop-loss (bps)"};
const mono = (n, digits = 2) => Number(n).toLocaleString("en-US", {maximumFractionDigits: digits});
const has = (v) => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v));
const esc = (v) => String(v).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const money = (n, unit = "USDT", digits = 2) => has(n) ? mono(n, digits) + " <small>" + esc(unit) + "</small>" : "—";
const shortHash = (h) => typeof h === "string" && h.length > 20 ? h.slice(0, 10) + "…" + h.slice(-6) : (h || "");
const reasonList = (v) => Array.isArray(v) ? v : (typeof v === "string" && v ? v.split(",") : []);
const helpBtn = (key) => '<button class="help" data-help="' + esc(key) + '" aria-label="Explain ' + esc(key) + '">?</button>';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
let state = {}, selectedPair = whsk, busy = false, talking = false, stepNow = 0;
let events = [], latestResult = null, lastChart = null, snapshotVersion = 0, refreshTimer;
let resultBoundary = null, detailsOpen = false;
const seen = new Set();
const failures = new Map();
function issue(key, message) {
  if (message) failures.set(key, message); else failures.delete(key);
  $("error").textContent = [...failures.values()].at(-1) || "";
  $("error").hidden = !failures.size;
}
function message(who, content, changes) {
  const el = document.createElement("div");
  el.className = "message" + (who === "Fathom" ? " agent" : "");
  const label = document.createElement("b");
  label.textContent = who;
  el.append(label, document.createTextNode(content));
  for (const c of Array.isArray(changes) ? changes : []) {
    if (!c || !c.key) continue;
    const chip = document.createElement("span");
    chip.className = "chg";
    chip.textContent = (settingLabels[c.key] || c.key) + ": " + (has(c.from) || typeof c.from === "string" ? c.from + " → " : "") + c.to;
    el.append(chip);
  }
  $("messages").append(el);
  $("messages").scrollTop = $("messages").scrollHeight;
}
function setStep(n) {
  stepNow = n;
  document.querySelectorAll("[data-step]").forEach((button, i) => {
    button.className = i < n ? "done" : i === n ? "current" : "";
    button.querySelector("i").textContent = i < n ? "✓" : i + 1;
    if (i === n) button.setAttribute("aria-current", "step"); else button.removeAttribute("aria-current");
  });
}
function flow(stage) {
  document.querySelector(".flow").innerHTML = ["Signal","Depth check","Decision","Execution"].map((s,i) =>
    (i ? '<span class="flow-arrow">→</span>' : "") + '<span class="flow-step ' + (stage===i ? "active" : "") + '"' + (stage===i ? ' aria-current="step"' : "") + '><i>'+(i+1)+'</i>'+s+'</span>'
  ).join("");
}
function ridgeArt() {
  // A bathymetric contour motif for the decision card.
  const paths = [];
  for (let line=0; line<34; line++) {
    const radius=8+line*5.3, points=[];
    for (let t=0;t<=160;t++) {
      const a=t*Math.PI/80;
      const r=radius*(1+.14*Math.sin(3*a+.5)+.075*Math.sin(5*a+line*.021)+.032*Math.cos(7*a));
      const u=r*Math.cos(a), v=r*Math.sin(a)*.64;
      const x=260+u*.91+v*.42+line*.63, y=81-u*.42+v*.91;
      points.push((t?"L":"M")+x.toFixed(1)+" "+y.toFixed(1));
    }
    paths.push('<path d="'+points.join(" ")+'Z" fill="none" style="stroke:'+(line%5===0?"var(--contour1_1)":"var(--contour2_1)")+'" stroke-width="'+(line%5===0?1.3:.85)+'"/>');
  }
  $("contours").innerHTML = paths.join("");
}
const sampleSettings = {pair:whsk,maxImpactBps:50,maxTradeUsd:1000,maxTradesPerHour:6,minEdgeBps:10,splitMaxParts:4,stopLossBps:300};
// The mock events below are copies of the recorded fork run in evidence/events.jsonl (same signal, two pools).
const H_WHSK = "0x4db3a7dbddf91d4a5b9b356f3196c1aa4485deb8339d3e926df85795bae8b0f0";
const H_WETH0 = "0xb1a82d0ea5cf64e35825b666fb04799977acac208d7fff3b73037758117a27ac";
const H_WETH1 = "0xc2dd8093c7248acccf0f35b8e3cca6ff096623a304ace44d17bc785c1fb434f3";
const sampleState = {settings:sampleSettings,positions:{
  [whsk]:{token:"WHSK",qty:"9852.228353617344915875",costUsdt:"800",markUsdt:"796.086435",unrealizedUsdt:"-3.913565",unrealizedBps:-48,cashUsdt:"4200"},
  [weth]:{token:"WETH",qty:"0",costUsdt:"0",markUsdt:"0",unrealizedUsdt:"0",unrealizedBps:0,cashUsdt:"5000"}
},cashUsdt:"9200",equityUsdt:"9996.086435",startUsdt:"10000",pnlUsdt:"-3.913565",realizedUsdt:"0",unrealizedUsdt:"-3.913565",valuation:"mid before the latest run's own trades",trades:{lastHour:1,max:6},lastDecision:{time:"2026-11-23T23:50:08.820Z",block:30564393,pair:whsk,side:"buy",action:"FULL",reasons:["WITHIN_LIMITS"],decisionHash:H_WHSK,amountIn:"800",count:1,filledLegs:1,revisions:0},runs:1,eventCount:5,scenario:{index:1,total:4,next:{id:"s2",side:"buy",expectedEdgeBps:15,desiredUsd:800,note:"edge below the pool fee"}}};
const wethState = {settings:sampleSettings,positions:{
  [whsk]:{token:"WHSK",qty:"9852.228353617344915875",costUsdt:"800",markUsdt:"796.086435",unrealizedUsdt:"-3.913565",unrealizedBps:-48,cashUsdt:"4200"},
  [weth]:{token:"WETH",qty:"0.119961851521872644",costUsdt:"210",markUsdt:"208.336696",unrealizedUsdt:"-1.663304",unrealizedBps:-79,cashUsdt:"4790"}
},cashUsdt:"8990",equityUsdt:"9994.423131",startUsdt:"10000",pnlUsdt:"-5.576869",realizedUsdt:"0",unrealizedUsdt:"-5.576869",valuation:"mid before the latest run's own trades",trades:{lastHour:2,max:6},lastDecision:{time:"2026-11-23T23:50:09.187Z",block:30564395,pair:weth,side:"buy",action:"SPLIT",reasons:["IMPACT_OVER_LIMIT","EDGE_BELOW_COST"],decisionHash:H_WETH1,amountIn:"0",count:0,filledLegs:1,revisions:1},runs:2,eventCount:14,scenario:{index:2,total:4,next:{id:"s3",side:"buy",expectedEdgeBps:180,desiredUsd:800,note:"same signal again"}}};
const mockSignal = {kind:"SIGNAL",side:"buy",id:"demo-1",note:"same signal for both pools",expectedEdgeBps:180,desiredUsd:800};
const fullResult = {signal:mockSignal,pair:whsk,block:30564393,action:"FULL",reasons:["WITHIN_LIMITS"],decisionHash:H_WHSK,filled:1,revisions:0,skipped:null,stopLossTriggered:false,remaining:"0",costVsStartMidBps:48.91};
const splitResult = {signal:mockSignal,pair:weth,block:30564395,action:"SPLIT",reasons:["IMPACT_OVER_LIMIT","EDGE_BELOW_COST"],decisionHash:H_WETH1,filled:1,revisions:1,skipped:"IMPACT_OVER_LIMIT,EDGE_BELOW_COST",stopLossTriggered:false,remaining:"590",costVsStartMidBps:79.2};
function fixture(pair,settings) {
  const full=pair===whsk;
  const result=structuredClone(full ? fullResult : splitResult);
  const snapshot=structuredClone(full ? sampleState : wethState);
  snapshot.settings={...settings,pair};
  snapshot.trades.max=settings.maxTradesPerHour;
  const replay=full ? [
    {seq:1,kind:"SETTINGS",time:"2026-11-23T23:50:08.801Z",block:null,settings:snapshot.settings},
    {seq:2,kind:"SIGNAL",time:"2026-11-23T23:50:08.802Z",block:30564393,pair,...mockSignal},
    {seq:3,kind:"DEPTH",time:"2026-11-23T23:50:08.820Z",block:30564393,pair,side:"buy",revision:0,pool:"0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC",fee:3000,impactLimitBps:50,desired:"800",maxAmountInWithinLimit:"800",
      levels:[{percent:1,amountIn:"5",impactBps:.12},{percent:5,amountIn:"40",impactBps:.95},{percent:25,amountIn:"200",impactBps:4.74},{percent:50,amountIn:"400",impactBps:9.47},{percent:100,amountIn:"800",impactBps:18.92}]},
    {seq:4,kind:"DECISION",time:"2026-11-23T23:50:08.820Z",block:30564393,pair,side:"buy",revision:0,replaces:null,action:"FULL",reasons:["WITHIN_LIMITS"],decisionHash:H_WHSK,desired:"800",expectedEdgeBps:180,adverseMoveBps:0,edgeUsedBps:180,maxParts:4,count:1,legs:[{amountIn:"800",impactBps:18.92}]},
    {seq:5,kind:"FILL",time:"2026-11-23T23:50:08.823Z",block:30564394,pair,side:"buy",decisionHash:H_WHSK,revision:0,leg:0,amountIn:"800",amountOut:"9852.228353617344915875",slippageVsMidBps:48.91,slippageVsStartMidBps:48.91}
  ] : [
    {seq:1,kind:"SETTINGS",time:"2026-11-23T23:50:08.823Z",block:null,settings:snapshot.settings},
    {seq:2,kind:"SIGNAL",time:"2026-11-23T23:50:08.823Z",block:30564394,pair,...mockSignal},
    {seq:3,kind:"DEPTH",time:"2026-11-23T23:50:08.996Z",block:30564394,pair,side:"buy",revision:0,pool:"0xb92b79ed6b370D5cFee2E14B1D0983C258304C16",fee:3000,impactLimitBps:50,desired:"800",maxAmountInWithinLimit:"210",
      levels:[{percent:1,amountIn:"5",impactBps:1.18},{percent:5,amountIn:"40",impactBps:9.41},{percent:25,amountIn:"200",impactBps:46.88},{percent:50,amountIn:"400",impactBps:93.31},{percent:100,amountIn:"800",impactBps:184.89}]},
    {seq:4,kind:"DECISION",time:"2026-11-23T23:50:08.997Z",block:30564394,pair,side:"buy",revision:0,replaces:null,action:"SPLIT",reasons:["IMPACT_OVER_LIMIT"],decisionHash:H_WETH0,desired:"800",expectedEdgeBps:180,adverseMoveBps:0,edgeUsedBps:180,maxParts:4,count:4,
      legs:[{amountIn:"210",impactBps:49.21},{amountIn:"210",impactBps:49.21},{amountIn:"210",impactBps:49.21},{amountIn:"170",impactBps:39.88}]},
    {seq:5,kind:"FILL",time:"2026-11-23T23:50:08.999Z",block:30564395,pair,side:"buy",decisionHash:H_WETH0,revision:0,leg:0,amountIn:"210",amountOut:"0.119961851521872644",slippageVsMidBps:79.2,slippageVsStartMidBps:79.2},
    {seq:6,kind:"DEPTH",time:"2026-11-23T23:50:09.187Z",block:30564395,pair,side:"buy",revision:1,pool:"0xb92b79ed6b370D5cFee2E14B1D0983C258304C16",fee:3000,impactLimitBps:50,desired:"590",maxAmountInWithinLimit:"210",
      levels:[{percent:1,amountIn:"5",impactBps:1.18},{percent:5,amountIn:"25",impactBps:5.86},{percent:25,amountIn:"145",impactBps:33.86},{percent:50,amountIn:"295",impactBps:68.65},{percent:100,amountIn:"590",impactBps:136.36}]},
    {seq:7,kind:"DECISION",time:"2026-11-23T23:50:09.187Z",block:30564395,pair,side:"buy",revision:1,replaces:H_WETH0,action:"SKIP",reasons:["IMPACT_OVER_LIMIT","EDGE_BELOW_COST"],decisionHash:H_WETH1,desired:"590",expectedEdgeBps:180,adverseMoveBps:99,edgeUsedBps:81,maxParts:3,count:0,legs:[]},
    {seq:8,kind:"SKIP",time:"2026-11-23T23:50:09.187Z",block:30564395,pair,side:"buy",reason:"IMPACT_OVER_LIMIT,EDGE_BELOW_COST",decisionHash:H_WETH1}
  ];
  return {state:snapshot,result,replay};
}
function record(event) {
  if (!event || !Number.isSafeInteger(event.seq) || seen.has(event.seq)) return false;
  seen.add(event.seq); events.push(event);
  events.sort((a,b)=>a.seq-b.seq);
  return true;
}
function mockLoad(pair,settings) {
  const f=fixture(pair,settings);
  selectedPair=pair;events=[];seen.clear();
  f.replay.forEach(record);
  state=f.state;latestResult=f.result;
}
// One run = SIGNAL up to the next SIGNAL. The first DECISION (revision 0) is the main card;
// later DECISIONs (revision 1+) are re-measurements of what was left and are shown as steps below it.
function model() {
  const result=latestResult?.pair===selectedPair ? latestResult : null;
  const poolEvents=events.filter(e=>e.pair===selectedPair && (!result || resultBoundary===null || e.seq>resultBoundary));
  const start=poolEvents.findLastIndex(e=>e.kind==="SIGNAL");
  const run=start<0 ? poolEvents : poolEvents.slice(start);
  const of=kind=>run.filter(e=>e.kind===kind);
  const signal=run.find(e=>e.kind==="SIGNAL") || null;
  const decisions=of("DECISION");
  const first=decisions[0] || null, last=decisions.at(-1) || null;
  const depths=of("DEPTH");
  const depth=depths.find(e=>!Number(e.revision)) || depths[0] || null;
  const snapshot=state.lastDecision?.pair===selectedPair ? state.lastDecision : null;
  const snap=!signal && !decisions.length && snapshot ? snapshot : null;
  const stop=of("STOPLOSS").at(-1) || null;
  const hashes=new Set(decisions.map(d=>d.decisionHash));
  const allFills=of("FILL");
  const stopFills=stop ? allFills.filter(f=>f.decisionHash && !hashes.has(f.decisionHash)) : [];
  const fills=allFills.filter(f=>!stopFills.includes(f));
  const skips=of("SKIP"), skip=skips.at(-1) || null;
  const side=depth?.side ?? signal?.side ?? first?.side ?? snap?.side ?? null;
  const sell=side==="sell";
  const unit=sell ? selectedPair.split("/")[0] : "USDT";
  const digits=sell ? 4 : 2;
  const known=!!(depth || first);
  const desired=depth?.desired ?? first?.desired ?? signal?.desiredUsd ?? result?.signal?.desiredUsd ?? null;
  const desiredUnit=known ? unit : "USDT";
  const total=fills.length && fills.every(e=>has(e.amountIn)) ? fills.reduce((a,e)=>a+Number(e.amountIn),0) : (fills.length ? null : 0);
  const planned=first && has(first.count) ? Number(first.count) : null;
  // What was left unfilled: an explicit SKIP value, then the last SKIP decision's own size, then the run result, then the sum.
  let remaining=null;
  const skipRem=skips.findLast(s=>has(s.remaining))?.remaining;
  if(has(skipRem)) remaining=skipRem;
  else if(last?.action==="SKIP" && has(last.desired)) remaining=last.desired;
  else if(result && has(result.remaining) && (fills.length || skip)) remaining=result.remaining;
  else if(first && last===first && planned!==null && fills.length>=planned && has(desired) && has(total)) remaining=Math.max(0,Number(desired)-total);
  const reasonCodes=first ? reasonList(first.reasons) : snap ? reasonList(snap.reasons) : reasonList(skip?.reasons ?? skip?.reason);
  const action=first?.action ?? snap?.action ?? (skip ? "SKIP" : null);
  const noExec=!fills.length && !stopFills.length && !!(skip || last?.action==="SKIP");
  return {run,signal,decisions,first,last,depth,depths,redepth:depths.filter(e=>Number(e.revision)>0).at(-1) || null,
    fills,stopFills,stop,skip,skips,side,sell,unit,digits,desired,desiredUnit,total,planned,remaining,reasonCodes,action,noExec,snap,result,
    blockRef:first ?? snap};
}
// Reason text with the numbers the agent measured. Only values present in the events are printed.
function reasonDetail(code,d,dep,settings,short=false) {
  const levels=Array.isArray(dep?.levels) ? dep.levels : [];
  const lv=levels.find(v=>has(d?.desired) && Number(v.amountIn)===Number(d.desired)) || levels.at(-1);
  const limit=dep?.impactLimitBps ?? settings.maxImpactBps;
  const out=[];
  if(code==="WITHIN_LIMITS" && has(lv?.impactBps) && has(limit)) out.push("Impact "+mono(lv.impactBps)+" bps ≤ limit "+mono(limit)+" bps at "+mono(lv.amountIn)+" size");
  if(code==="IMPACT_OVER_LIMIT" && has(lv?.impactBps) && has(limit)) {
    out.push("Impact "+mono(lv.impactBps)+" bps > limit "+mono(limit)+" bps at "+mono(lv.amountIn)+" size");
    if(!short && has(dep?.maxAmountInWithinLimit)) out.push("Largest size within limit: "+mono(dep.maxAmountInWithinLimit));
  }
  if(code==="PART_LIMIT" && has(d?.maxParts)) out.push("More than "+mono(d.maxParts)+" slices needed; capped at "+mono(d.maxParts));
  if(code==="EDGE_BELOW_COST" && has(d?.edgeUsedBps)) {
    const fee=has(dep?.fee) ? mono(Number(dep.fee)/100)+" bps pool fee + " : "";
    const used=mono(d.edgeUsedBps), min=has(settings.minEdgeBps) ? mono(settings.minEdgeBps) : null;
    const budget=min!==null ? mono(Number(d.edgeUsedBps)-Number(settings.minEdgeBps)) : used;
    out.push(fee+"slice impact > budget "+budget+" bps"+(min!==null ? " (= expected profit (edge) "+used+" − min "+min+")" : " (expected profit (edge) "+used+")"));
  }
  return out;
}
function reasonHtml(m) {
  const settings=state.settings || {};
  const box=(title,lines)=>'<div class="rline"><span>'+esc(title)+'</span>'+(lines.length?'<code>'+lines.map(esc).join("<br>")+'</code>':"")+'</div>';
  // Main: the first reason with its first measured line. Everything else goes under Details.
  const codes=m.reasonCodes;
  const detailOf=code=>m.first ? reasonDetail(code,m.first,m.depth,settings) : [];
  const more=[];
  let main="";
  if(codes.length) {
    const lines=detailOf(codes[0]);
    main=box(reasons[codes[0]] || codes[0],lines.slice(0,1));
    if(lines.length>1) more.push('<code>'+lines.slice(1).map(esc).join("<br>")+'</code>');
    codes.slice(1).forEach(code=>more.push(box(reasons[code] || code,detailOf(code))));
  }
  m.decisions.slice(1).forEach(d=>{
    const dep=m.depths.find(e=>e.revision===d.revision && e.pair===d.pair);
    const k=m.fills.filter(f=>f.seq<d.seq).length;
    const lines=[];
    if(has(d.adverseMoveBps)) lines.push("Pool moved "+mono(d.adverseMoveBps)+" bps against you · expected profit (edge) left "+mono(d.edgeUsedBps)+" of "+mono(d.expectedEdgeBps)+" bps");
    reasonList(d.reasons).forEach(code=>reasonDetail(code,d,dep,settings,true).forEach(x=>lines.push(x)));
    more.push(box("Re-measured after slice "+k+(d.action==="SKIP"?": rest skipped":": "+d.action),lines));
  });
  if(!more.length) return main;
  return main+'<details class="more"'+(detailsOpen?" open":"")+'><summary>Details</summary><div class="more-body">'+more.join("")+'</div></details>';
}
function timelineRows(m) {
  const U=m.unit, f=v=>mono(v,m.digits);
  // The pool fee is part of the per-slice number below (price move + fee), so say so when the fee is known.
  const feeBps=has(m.depth?.fee) ? mono(Number(m.depth.fee)/100) : null;
  const row=(label,kind,cls,sub,help="",subHelp="",subTail="")=>'<div class="execution '+cls+'"><span class="mark">'+(cls==="hold"?"–":cls==="note"?"↻":cls==="plan"?"•":"✓")+'</span><span class="exec-label">'+esc(label)+help+'</span><small>'+kind+'</small>'+(sub?'<em class="exec-sub">'+esc(sub)+subHelp+esc(subTail)+'</em>':"")+'</div>';
  const rows=[];
  if(m.first && Array.isArray(m.first.legs) && m.first.legs.length && m.first.action!=="SKIP") {
    const legs=m.first.legs.filter(l=>has(l.amountIn));
    rows.push(legs.length>1 ? row("Plan · "+legs.length+" slices","PLANNED","plan",legs.map(l=>f(l.amountIn)).join(" + ")+" "+U,helpBtn("slice"))
      : row("Plan · 1 trade · "+f(legs[0]?.amountIn)+" "+U,"PLANNED","plan",""));
  }
  const fillRow=(e,n)=>row("Slice "+n+(has(e.amountIn)?" · "+f(e.amountIn)+" "+U:""),"FILLED","",has(e.slippageVsStartMidBps)?mono(e.slippageVsStartMidBps)+" bps vs start mid price":"","",n===1&&has(e.slippageVsStartMidBps)?helpBtn("mid price"):"",has(e.slippageVsStartMidBps)&&feeBps?" · incl. "+feeBps+" bps pool fee":"");
  let n=0;
  const decs=m.decisions;
  const before=d=>m.fills.filter(e=>e.seq<d.seq);
  const mine=(d,i)=>m.fills.filter(e=>(e.decisionHash?e.decisionHash===d.decisionHash:Number(e.revision||0)===Number(d.revision||0)));
  if(!decs.length) m.fills.forEach(e=>rows.push(fillRow(e,++n)));
  decs.forEach((d,i)=>{
    if(i>0) {
      const sub=has(d.adverseMoveBps)?" · pool moved "+mono(d.adverseMoveBps)+" bps against you":"";
      rows.push(row("Re-measured the rest · "+f(d.desired)+" "+U,"RE-MEASURED","note","after slice "+before(d).length+sub));
      if(d.action!=="SKIP") rows.push(row("New plan · "+d.action+(has(d.count)?" · "+d.count+" slices":""),"PLANNED","plan",""));
    }
    mine(d,i).forEach(e=>rows.push(fillRow(e,++n)));
  });
  const matched=new Set(decs.flatMap((d,i)=>mine(d,i)));
  m.fills.filter(e=>decs.length && !matched.has(e)).forEach(e=>rows.push(fillRow(e,++n)));
  const lastDec=m.last;
  const whyOf=(codes,rest)=>rest && codes.includes("EDGE_BELOW_COST") ? "expected profit (edge) used up" : codes.map(c=>(reasons[c]||c).toLowerCase()).join(" · ");
  if(lastDec?.action==="SKIP") {
    const rest=lastDec.revision>0, why=whyOf(reasonList(lastDec.reasons),rest);
    rows.push(row((has(lastDec.desired)?f(lastDec.desired)+" "+U+" ":"")+"not traded","SKIPPED","hold",(rest?"rest skipped":"trade skipped")+(why?": "+why:"")));
  } else if(m.skip) {
    const codes=reasonList(m.skip.reasons ?? m.skip.reason);
    rows.push(row((has(m.skip.remaining)?f(m.skip.remaining)+" "+U+" not traded":"Trade skipped"),"SKIPPED","hold",codes.length?codes.map(c=>(reasons[c]||c).toLowerCase()).join(" · "):""));
  }
  if(m.stop) {
    rows.push(row("Staged stop-loss"+(m.stopFills.length?" · "+m.stopFills.length+" sold":""),"ACTIVE","hold",""));
  }
  return rows;
}
function render() {
  const m=model();
  const settings=state.settings || {};
  const f=v=>mono(v,m.digits);
  $("limit-summary").textContent=[has(settings.maxImpactBps)?mono(settings.maxImpactBps)+" bps limit":"",has(settings.maxTradesPerHour)?mono(settings.maxTradesPerHour)+" trades/h":""].filter(Boolean).join("  ·  ");
  $("pool").value=selectedPair;
  $("coin").textContent=selectedPair===whsk?"H":"Ξ";
  $("chart-pair").textContent=selectedPair;
  const unit=m.unit;
  $("requested-label").textContent=m.sell?"Requested sell":"Requested buy";
  $("requested").innerHTML=money(m.desired,m.desiredUnit,m.digits);
  const sliceNote=m.first && has(m.remaining) && m.fills.length && Number(m.remaining)>0 && Number(m.remaining)<Number(m.desired) ? f(m.remaining)+" "+unit+" left after slice "+m.fills.length : "";
  $("req-note").textContent=sliceNote;
  $("maximum").innerHTML=money(m.depth?.maxAmountInWithinLimit,unit,m.digits);
  const slice=m.fills.at(-1)?.amountIn;
  $("executed").innerHTML=m.noExec ? "None <small>(skipped)</small>" : money(slice,unit,m.digits);
  lastChart={...m,slice,unit};
  drawChart(lastChart);
  $("fee-note").textContent=has(m.depth?.fee) && m.depth.levels?.length ? "Curve = price move only; the "+mono(Number(m.depth.fee)/100)+" bps pool fee comes on top" : "";
  const levels=Array.isArray(m.depth?.levels)?m.depth.levels:[];
  $("measures").innerHTML=levels.length?'<tbody><tr><th class="rowgroup" scope="rowgroup" rowspan="2">Measured sizes</th><th scope="row">Size ('+esc(unit)+')</th>'+levels.map(v=>'<td>'+(has(v.amountIn)?mono(v.amountIn,m.digits):"—")+'</td>').join("")+'</tr><tr><th scope="row">Impact (bps)</th>'+levels.map(v=>'<td>'+(has(v.impactBps)?mono(v.impactBps):"—")+'</td>').join("")+'</tr></tbody>':'<tbody><tr><th>Measured sizes</th><td>Awaiting depth data</td></tr></tbody>';
  $("action").textContent=m.action || "—";
  $("badges").innerHTML=actions.map(a=>'<span class="'+(a===m.action?"selected":"")+'"'+(a===m.action?' aria-current="true"':"")+'>'+a+'</span>').join("");
  // The hero is the first decision. If the run was re-measured, say what the re-check ended with.
  const redo=m.decisions.slice(1);
  if(redo.length && m.last) {
    const k=m.fills.length;
    $("rev-note").textContent="Re-checked after slice "+k+" → "+(m.last.action==="SKIP"?"the rest was skipped":"new plan "+m.last.action);
    $("rev-note").hidden=false;
  } else $("rev-note").hidden=true;
  const formula=[];
  if(has(m.desired)) formula.push(f(m.desired)+" requested");
  if(m.fills.length && has(m.total)) formula.push('<em>'+f(m.total)+" filled</em>");
  else if(m.first && Array.isArray(m.first.legs) && m.first.legs.length && m.first.action!=="SKIP") formula.push('<em>'+(m.first.legs.length>1?m.first.legs.length+" × "+f(m.first.legs[0].amountIn):f(m.first.legs[0].amountIn))+" planned</em>");
  if(has(m.remaining) && Number(m.remaining)>0) formula.push(f(m.remaining)+" not traded");
  $("formula").innerHTML=formula.join(" · ").replace(" · <em>"," → <em>") || "Awaiting decision";
  const accounted=has(m.total)&&m.fills.length&&has(m.remaining)&&has(m.desired)&&m.desired>0 && Math.abs(m.total+Number(m.remaining)-Number(m.desired))<0.000001;
  $("allocation").hidden=!accounted;
  if(accounted){
    const percent=100*m.total/m.desired;
    document.querySelector(".allocation-track i").style.width=percent+"%";
    $("allocated").textContent=mono(percent,2)+"% filled";
    $("withheld").textContent=mono(100-percent,2)+"% not traded";
  }
  $("reason").innerHTML=reasonHtml(m);
  const planned=m.planned;
  const nFill=m.fills.length;
  $("fill-count").textContent=!nFill && !m.first ? "" : planned>1 ? nFill+" of "+planned+" slices filled" : planned===1 ? nFill+" of 1 trade filled" : nFill+" filled";
  const rows=timelineRows(m);
  $("executions").innerHTML=rows.join("") || '<span class="empty">Awaiting execution events</span>';
  const ref=[];
  const br=m.blockRef;
  if(has(br?.block)) ref.push("Block "+mono(br.block,0));
  if(br?.decisionHash) ref.push(shortHash(String(br.decisionHash)));
  $("decision-ref").textContent=ref.join("  /  ");
  const p=state.positions?.[selectedPair];
  $("holdings").innerHTML=money(p?.qty,p?.token || selectedPair.split("/")[0],has(p?.qty)&&Number(p.qty)<10?4:2);
  $("cash").innerHTML=has(p?.cashUsdt)?"Pool cash<b>"+mono(p.cashUsdt)+" USDT</b>":"";
  $("pnl").innerHTML=(Number(state.pnlUsdt)>0?"+":"")+money(state.pnlUsdt);
  $("pnl").className="metric-value "+(Number(state.pnlUsdt)<0?"negative":Number(state.pnlUsdt)>0?"positive":"");
  $("pnl-note").textContent=Number(state.pnlUsdt)<0?"Cost of fees and price impact so far":Number(state.pnlUsdt)>0?"Gain so far":"";
  const trades=state.trades || {};
  $("fills").innerHTML=(has(trades.lastHour)?mono(trades.lastHour):"—")+' <small>/ '+(has(trades.max)?mono(trades.max):"—")+'</small>';
  document.querySelector(".fill-meter").innerHTML=Array.from({length:has(trades.lastHour)&&has(trades.max)&&trades.max<=20?trades.max:0},(_,i)=>'<i class="'+(i<trades.lastHour?"on":"")+'"></i>').join("");
  flow(m.fills.length||m.skip||m.stop?3:m.action?2:m.depth?1:m.signal?0:-1);
  nextHint();
}
// Start here: once the three steps are done, say what to try next.
function nextHint() {
  const el=$("next-hint");
  if(stepNow<3){el.hidden=true;return}
  const other=selectedPair===whsk?weth:whsk;
  const otherRan=events.some(e=>e.kind==="SIGNAL" && e.pair===other);
  el.dataset.pool=otherRan?"":other;
  el.textContent=otherRan?"Next: tighten a limit in the chat ↓, then run again":"Next: try the other pool ("+other+")";
  el.hidden=false;
}
function niceStep(v) {
  const scale=10**Math.floor(Math.log10(v));
  return ([1,2,5,10].find(n=>n*scale>=v-1e-12)||10)*scale;
}
function drawChart(m) {
  const holder=$("chart"), w=holder.clientWidth, h=holder.clientHeight;
  if(!w || !h) return;
  const clean=src=>(Array.isArray(src?.levels)?src.levels:[]).filter(p=>has(p.amountIn)&&has(p.impactBps)).sort((a,b)=>a.amountIn-b.amountIn);
  const levels=clean(m.depth);
  if(!levels.length){holder.innerHTML='<div class="chart-empty empty">Waiting for the pool depth check</div>';return}
  const left=40,right=w-12,bottom=h-44;
  const xRaw=Math.max(1e-9,...levels.map(p=>Number(p.amountIn)),Number(m.desired)||0,Number(m.depth.maxAmountInWithinLimit)||0,Number(m.slice)||0);
  const xStep=niceStep(xRaw/(w<440?4:8));
  const xMax=Math.ceil(xRaw/xStep-1e-9)*xStep;
  const xDigits=xStep<0.01?4:xStep<1?3:2;
  const limit=m.depth.impactLimitBps;
  const peak=Math.max(1,...levels.map(p=>Number(p.impactBps)),Number(limit)||0);
  const scale=10**Math.floor(Math.log10(peak/4));
  const step=([1,2,2.5,5,10].find(n=>n*scale>=peak/5)||10)*scale;
  const yMax=Math.ceil(peak/step)*step;
  // Where a size sits on the drawn line: a measured point as is, otherwise a straight line between its neighbours
  // (the same line the curve is drawn with, starting from 0).
  const impactAt=v=>{
    const pts=[{amountIn:0,impactBps:0},...levels];
    for(let i=1;i<pts.length;i++){
      const a=Number(pts[i-1].amountIn), b=Number(pts[i].amountIn);
      if(v<=b) return Number(pts[i-1].impactBps)+(Number(pts[i].impactBps)-Number(pts[i-1].impactBps))*(b>a?(v-a)/(b-a):0);
    }
    return Number(pts.at(-1).impactBps);
  };
  // Leave room above the curve for a label only when a marked measured point sits near the top.
  const markVals=[m.desired,m.depth.maxAmountInWithinLimit,m.slice].filter(has).map(Number);
  const top=markVals.some(v=>levels.some(p=>Number(p.amountIn)===v) && impactAt(v)/yMax>.8) ? 40 : 14;
  const x=v=>left+(right-left)*Number(v)/xMax;
  const y=v=>bottom-(bottom-top)*(Number(v)/yMax);
  const txt=(px,py,value,fill="var(--text2_17)",anchor="middle",size=12,extra="")=>'<text x="'+px+'" y="'+py+'" style="fill:'+fill+'" text-anchor="'+anchor+'" font-size="'+size+'" '+extra+'>'+esc(value)+'</text>';
  const line=(x1,y1,x2,y2,stroke,dash="")=>'<line x1="'+x1+'" y1="'+y1+'" x2="'+x2+'" y2="'+y2+'" style="stroke:'+stroke+'" stroke-dasharray="'+dash+'"/>';
  const parts=['<svg role="img" aria-label="'+esc(selectedPair+' price impact by order size, '+levels.length+' measured sizes')+'" viewBox="0 0 '+w+' '+h+'"><defs><linearGradient id="under" x1="0" y1="0" x2="0" y2="1"><stop style="stop-color:var(--curve-fill-top_1)" stop-opacity=".33"/><stop offset="1" style="stop-color:var(--curve-fill-bottom_1)" stop-opacity=".08"/></linearGradient></defs>'];
  for(let v=0;v<=yMax+.00001;v+=step) {
    parts.push(line(left,y(v),right,y(v),"var(--line2_9)","3 4"),txt(left-8,y(v)+4,mono(v),"var(--text2_18)","end",12));
  }
  for(let v=0;v<=xMax+xStep*1e-6;v+=xStep){
    parts.push(line(x(v),top,x(v),bottom,"var(--line1_2)","3 4"),txt(x(v),bottom+18,mono(v,xDigits),"var(--text2_18)","middle",12));
  }
  const last=levels.at(-1);
  const path="M"+x(0)+" "+bottom+levels.map(p=>" L"+x(p.amountIn)+" "+y(p.impactBps)).join("");
  parts.push('<path d="'+path+" L"+x(last.amountIn)+" "+bottom+' Z" fill="url(#under)"/>');
  if(has(limit)) {
    const ly=y(limit), label="Limit · "+mono(limit)+" bps", lw=label.length*7+16;
    parts.push(line(left,ly,right,ly,"var(--limit_1)","6 5"),'<rect x="'+(right-lw)+'" y="'+(ly-10)+'" width="'+lw+'" height="20" rx="4" style="fill:var(--limit-bg_1);stroke:var(--limit-line_1)"/>',txt(right-lw/2,ly+4,label,"var(--limit-text_1)","middle",12));
  }
  parts.push('<path d="'+path+'" fill="none" style="stroke:var(--curve_1)" stroke-width="2.7" '+(levels.length===1?'stroke-dasharray="5 4"':'')+'/>');
  // What the agent itself quoted for a planned slice of exactly this size, if it did.
  const quoted=v=>{
    const leg=(Array.isArray(m.first?.legs)?m.first.legs:[]).find(l=>Number(l.amountIn)===v && has(l.impactBps));
    return leg ? Number(leg.impactBps) : null;
  };
  const marks=new Map();
  for(const [value,name] of [[m.desired,"Requested"],[m.depth.maxAmountInWithinLimit,"Max within limit"],[m.slice,"Executed slice"]]){
    if(has(value)){const n=Number(value);marks.set(n,[...(marks.get(n)||[]),name])}
  }
  const boxes=[];
  for(const [v,labels] of marks){
    const measured=levels.find(p=>Number(p.amountIn)===v);
    const bps=measured ? Number(measured.impactBps) : (quoted(v) ?? impactAt(v));
    const markY=y(measured ? measured.impactBps : impactAt(v));
    const isMax=labels.includes("Max within limit");
    parts.push(line(x(v),markY,x(v),bottom,isMax?"var(--mark-max-line_1)":"var(--mark-line_1)","3 4"));
    if(!measured) parts.push('<circle cx="'+x(v)+'" cy="'+markY+'" r="9" style="fill:'+(isMax?"var(--mark-fill-max_1)":"var(--mark-fill_1)")+'" opacity=".2"/><circle cx="'+x(v)+'" cy="'+markY+'" r="5.2" style="fill:'+(isMax?"var(--mark-fill-max_1)":"var(--mark-fill_1)")+';stroke:var(--ring_1)" stroke-width="1.6"><title>'+esc(labels.join(" / ")+" · "+mono(v,m.digits)+" "+m.unit)+'</title></circle>');
    const atRight=x(v)>w*.75;
    const caption=labels.join(" / ");
    const value=mono(v,m.digits)+" "+m.unit+" · "+(measured||quoted(v)!==null?"":"≈")+mono(bps)+" bps";
    const boxWidth=Math.max(caption.length*6.9,value.length*7.8)+20;
    const bx=Math.max(left,Math.min(right-boxWidth,x(v)+(atRight?-boxWidth-10:10)));
    // A measured point (e.g. the requested size at the top right) gets its box above it; a point between two measured
    // sizes (e.g. the max within the limit) gets its box right next to it, under the curve, so the point and label read together.
    const by=measured ? Math.max(0,markY-44) : Math.min(bottom-40,markY+16);
    boxes.push('<rect x="'+bx+'" y="'+by+'" width="'+boxWidth+'" height="36" rx="5" style="fill:var(--surf3_5);stroke:'+(isMax?"var(--label-line-max_1)":"var(--label-line_1)")+'"/>'+
      txt(bx+9,by+14,caption,"var(--label-text_1)","start",11.5)+txt(bx+9,by+29.5,value,isMax?"var(--label-val-max_1)":"var(--label-val_1)","start",13,'font-weight="600"'));
  }
  for (const p of levels) {
    const px=x(p.amountIn),py=y(p.impactBps);
    if(p===last) parts.push('<circle cx="'+px+'" cy="'+py+'" r="8" style="fill:var(--curve-halo_1)" opacity=".18"/>');
    parts.push('<circle cx="'+px+'" cy="'+py+'" r="'+(p===last?4.5:3.3)+'" style="fill:var(--curve-pt_1);stroke:var(--curve-pt-edge_1)" stroke-width="1.5"><title>'+esc(mono(p.amountIn,m.digits)+" "+m.unit+" · "+mono(p.impactBps)+" bps")+'</title></circle>');
  }
  parts.push(...boxes);
  if(m.noExec) parts.push(txt(left+8,top+12,"No trade executed (skipped)","var(--limit-text_1)","start",12));
  parts.push(txt((left+right)/2,h-4,"Order size ("+m.unit+")","var(--text2_19)","middle",12));
  if(levels.length===1) parts.push(txt(left,h-4,"Dashed curve: guide","var(--text3_5)","start",10));
  holder.innerHTML=parts.join("")+"</svg>";
}
new ResizeObserver(()=>{if(lastChart)drawChart(lastChart)}).observe($("chart"));

async function api(path, body) {
  const options=body===undefined?{}:{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)};
  const response=await fetch("/api/"+path,{...options,cache:"no-store"});
  if(!response.ok) throw new Error("HTTP "+response.status);
  return response.json();
}
const offline="Could not reach the agent. Is the local server running?";
function applyState(snapshot) {
  if(!snapshot?.settings) throw new Error("Missing state");
  state=snapshot;
  if([whsk,weth].includes(snapshot.settings.pair)) selectedPair=snapshot.settings.pair;
}
async function refresh(initial=false) {
  const version=++snapshotVersion;
  try {
    const snapshot=await api("state");
    if(version!==snapshotVersion) return;
    applyState(snapshot);issue("state","");
    if(initial && snapshot.lastDecision) setStep(2);
    render();
  } catch {if(version===snapshotVersion)issue("state",offline)}
}
function stream() {
  const source=new EventSource("/api/events");
  source.onopen=()=>{$("connection").textContent="Event stream connected";issue("events","")};
  source.onerror=()=>{$("connection").textContent="Reconnecting";issue("events","Event stream interrupted. Reconnecting to the local agent…")};
  function receive(e) {
    try{
      const item=JSON.parse(e.data);
      if(!record(item))return;
      if(item.kind==="SIGNAL" && item.pair===latestResult?.pair && resultBoundary!==null){
        const signals=events.filter(e=>e.kind==="SIGNAL" && e.pair===item.pair && e.seq>resultBoundary);
        if(signals.length>1 || (item.id && latestResult.signal?.id && item.id!==latestResult.signal.id)){
          latestResult=null;resultBoundary=null;
        }
      }
      render();
      if(["FILL","SKIP","STOPLOSS","SETTINGS","DECISION"].includes(item.kind)){
        clearTimeout(refreshTimer);refreshTimer=setTimeout(()=>{if(!busy&&!talking)refresh()},180);
      }
    }catch{issue("eventData","Could not read an event from the local agent.")}
  }
  source.onmessage=receive;
  for(const k of ["SETTINGS","SIGNAL","DEPTH","DECISION","FILL","SKIP","STOPLOSS"]) source.addEventListener(k,receive);
}
function lock() {
  $("pool").disabled=busy||talking;$("run").disabled=busy||talking;$("send").disabled=busy||talking;
  $("run").querySelector("span").textContent=busy?"Running…":"Run once";
  $("run").setAttribute("aria-busy",String(busy));
}
function mockChat(input){
  const settings={...state.settings},changes=[],rejected=[];
  const pair=input.match(/\btrade\s+(WHSK|WETH)\/USDT\b/i);
  const impact=input.match(/\b(?:under|max(?:imum)?(?: impact)?|limit(?: of)?)\s+(\d+(?:\.\d+)?)\s*bps\b/i);
  const hourly=input.match(/\b(?:at most|max(?:imum)?)\s+(\d+)\s+(?:trades|times)\s+(?:an|per|a)\s+hour\b/i);
  const updates=[];
  function change(key,value,label) {
    if(settings[key]!==value)changes.push({key,from:settings[key],to:value});
    settings[key]=value;updates.push(label);
  }
  if(pair) change("pair",pair[1].toUpperCase()+"/USDT","pool "+pair[1].toUpperCase()+"/USDT");
  if(impact) change("maxImpactBps",Number(impact[1]),"max impact "+impact[1]+" bps");
  if(hourly) change("maxTradesPerHour",Number(hourly[1]),"max "+hourly[1]+" trades/hour");
  if(!updates.length)rejected.push(input);
  return {settings,changes,understood:!!updates.length,rejected,reply:updates.length?"Updated: "+updates.join(", ")+".":"Try a pool, an impact limit in bps, or a trades-per-hour limit."};
}
async function chat(input) {
  input=input.trim();
  if(!input||busy||talking)return;
  talking=true;++snapshotVersion;lock();message("You",input);
  try{
    const response=mock?mockChat(input):await api("chat",{text:input});
    if(!response || typeof response.reply!=="string") throw new Error("Missing reply");
    const settings=response.settings;
    if(settings){
      if(mock&&settings.pair!==selectedPair)mockLoad(settings.pair,settings);
      else {
        state.settings=settings;
        if([whsk,weth].includes(settings.pair))selectedPair=settings.pair;
        if(mock&&state.trades)state.trades.max=settings.maxTradesPerHour;
      }
    }
    message("Fathom",response.reply,response.changes);issue("chat","");
    if(response.understood!==false)setStep(/^trade\s/i.test(input)?1:2);
    render();
    if(!mock) await refresh();
  }catch{issue("chat",offline)}
  finally{talking=false;lock();$("pool").value=selectedPair}
}
async function run() {
  if(busy||talking)return;
  busy=true;++snapshotVersion;lock();setStep(2);
  try {
    if(mock){
      const f=fixture(selectedPair,state.settings);
      // Replay the recorded run, preserving its measured limit.
      events=[];seen.clear();latestResult=null;state={...state,lastDecision:null};
      render();
      // Replay in seq order, one event at a time, so a re-measured run appears in the same order as the real one.
      for(const e of f.replay) {
        record(e);render();if(e.kind!=="SETTINGS")await wait(180);
      }
      latestResult=f.result;applyState(f.state);
    }else{
      const beforeRun=events.at(-1)?.seq ?? -1;
      const response=await api("run",{});
      applyState(response.state);latestResult=response.result;resultBoundary=beforeRun;
    }
    setStep(3);
    issue("run","");issue("state","");render();
  }catch{issue("run",offline)}
  finally{busy=false;lock()}
}
$("pool").addEventListener("change",e=>chat("trade "+e.target.value));
$("chat-form").addEventListener("submit",e=>{e.preventDefault();if(busy||talking)return;const text=$("prompt").value;$("prompt").value="";chat(text)});
$("run").addEventListener("click",run);
$("next-hint").addEventListener("click",()=>{
  if(busy||talking)return;
  const pool=$("next-hint").dataset.pool;
  if(pool)chat("trade "+pool);else{nudgePrompt();setStep(1)}
});
// "Next: tighten a limit" points at the chat: bring it into view, focus the box and mark it for a moment.
let nudgeTimer;
function nudgePrompt() {
  const box=$("prompt");
  document.querySelector(".conversation")?.scrollIntoView?.({block:"nearest",behavior:"smooth"});
  box.focus({preventScroll:true});
  box.placeholder="Try: Keep impact under 30 bps";
  box.classList?.add("nudge");
  clearTimeout(nudgeTimer);
  nudgeTimer=setTimeout(()=>{box.classList?.remove("nudge");box.placeholder="Tell the agent your limits…"},3500);
}
document.querySelectorAll(".examples button").forEach(b=>b.addEventListener("click",()=>{$("prompt").value=b.textContent;$("prompt").focus();setStep(1)}));
document.querySelectorAll("[data-step]").forEach((b,i)=>b.addEventListener("click",()=>{
  if(busy||talking)return;
  if(i===0){setStep(0);$("pool").focus();try{$("pool").showPicker()}catch{}}
  if(i===1){setStep(1);$("prompt").focus()}
  if(i===2)run();
}));
function hideTip() {
  $("tooltip").hidden=true;
  document.querySelector('[aria-describedby="tooltip"]')?.removeAttribute("aria-describedby");
}
// "?" buttons are also created inside re-rendered rows, so listen on the document instead of on each button.
document.querySelectorAll(".help").forEach(b=>b.setAttribute("aria-label","Explain "+b.dataset.help));
document.addEventListener("click",e=>{
  const b=e.target?.closest?.(".help");
  if(!b)return;
  e.stopImmediatePropagation();
  const wasOpen=b.hasAttribute("aria-describedby");hideTip();if(wasOpen)return;
  const tip=$("tooltip");tip.textContent=help[b.dataset.help] || "";tip.hidden=false;
  b.setAttribute("aria-describedby","tooltip");
  const rect=b.getBoundingClientRect();
  tip.style.left=Math.max(8,Math.min(rect.left,innerWidth-tip.offsetWidth-8))+"px";
  tip.style.top=(rect.bottom+tip.offsetHeight+8>innerHeight?rect.top-tip.offsetHeight-6:rect.bottom+6)+"px";
});
document.addEventListener("click",hideTip);
window.addEventListener("resize",hideTip);
window.addEventListener("scroll",hideTip);
document.addEventListener("keydown",e=>{if(e.key==="Escape")hideTip()});
$("api-button").addEventListener("click",()=>{$("api-dialog").showModal();$("api-button").setAttribute("aria-expanded","true")});
$("close-api").addEventListener("click",()=>$("api-dialog").close());
$("api-dialog").addEventListener("close",()=>$("api-button").setAttribute("aria-expanded","false"));
$("api-dialog").addEventListener("click",e=>{if(e.target===$("api-dialog")&&!e.target.matches(":hover"))$("api-dialog").close()});
$("reason").addEventListener("toggle",e=>{if(e.target?.matches?.("details"))detailsOpen=!!e.target.open},true);
ridgeArt();
if(mock){
  mockLoad(whsk,sampleSettings);setStep(2);
  $("connection").textContent="Mock replay";
  message("You","Keep impact under 50 bps");message("Fathom",mockChat("Keep impact under 50 bps").reply);
  render();
}else{
  setStep(0);render();refresh(true);stream();
}

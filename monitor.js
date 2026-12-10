const fs = require("node:fs");

const token = process.env.TELEGRAM_BOT_TOKEN;
const chat = process.env.TELEGRAM_CHAT_ID;
const key = process.env.TWELVE_DATA_API_KEY;

const frames = {
  M5: 300,
  M15: 900,
  M30: 1800,
  H1: 3600,
  H4: 14400,
  D1: 86400
};

const intervals = {
  M5: "5min",
  M15: "15min",
  M30: "30min",
  H1: "1h",
  H4: "4h",
  D1: "1day"
};

const file = "signal-state.json";

const state = fs.existsSync(file)
  ? JSON.parse(fs.readFileSync(file, "utf8"))
  : {};

const mean = a =>
  a.reduce((s,x) => s+x,0)/a.length;

const sma = (a,n) =>
  a.slice(n-1).map((_,i) =>
    mean(a.slice(i,i+n)));

async function json(url) {
  const r = await fetch(url,{
    signal: AbortSignal.timeout(20000)
  });

  if(!r.ok) throw Error("HTTP "+r.status);
  return r.json();
}

async function candles(symbol,tf) {

  const sec = frames[tf];
  const now = Date.now()/1000;
  let bars;

  if(symbol === "BTC/USD") {

    const base = sec === 1800 ? 900 :
                 sec === 14400 ? 3600 : sec;

    const a = await json(
      "https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity="+base
    );

    const groups = new Map();

    for(const c of a.sort((a,b)=>a[0]-b[0])) {

      const t = Math.floor(c[0]/sec)*sec;

      if(t+sec>now) continue;

      const g = groups.get(t)||[];
      g.push(c);
      groups.set(t,g);
    }

    bars = [...groups]
      .filter(([t,g]) =>
        g.length===sec/base &&
        g.every((c,i)=>c[0]===t+i*base))
      .map(([t,g])=>({
        t,
        high:Math.max(...g.map(c=>c[2])),
        low:Math.min(...g.map(c=>c[1])),
        close:g.at(-1)[4]
      }));

  } else {

    const q = new URLSearchParams({
      symbol:"XAU/USD",
      interval:intervals[tf],
      outputsize:"150",
      timezone:"UTC",
      apikey:key
    });

    const a = await json(
      "https://api.twelvedata.com/time_series?"+q
    );

    if(!Array.isArray(a.values))
      throw Error("Gold data unavailable");

    bars = a.values.map(c=>({
      t:Date.parse(
        c.datetime.replace(" ","T")+"Z"
      )/1000,
      high:+c.high,
      low:+c.low,
      close:+c.close
    }))
    .filter(c=>c.t+sec<=now)
    .sort((a,b)=>a.t-b.t);
  }

  if(bars.length<60 ||
    bars.some(c=>
      ![c.t,c.high,c.low,c.close]
        .every(Number.isFinite) ||
      c.high<c.low ||
      c.close>c.high ||
      c.close<c.low))
    throw Error("Invalid candle history");

  if(now-bars.at(-1).t-sec>sec+60)
    throw Error("Stale "+tf);

  for(let i=bars.length-9;i<bars.length;i++){
    if(bars[i].t-bars[i-1].t!==sec)
      throw Error("Recent candle gap "+tf);
  }

  return bars;
}

function indicators(b) {

  const c=b.map(x=>x.close);
  const h=b.map(x=>x.high);
  const l=b.map(x=>x.low);

  const raw=b.slice(2).map((x,i)=>{

    const w=b.slice(i,i+3);
    const hi=Math.max(...w.map(y=>y.high));
    const lo=Math.min(...w.map(y=>y.low));

    return hi===lo ? 50 :
      100*(x.close-lo)/(hi-lo);
  });

  const ks=sma(raw,3);
  const ds=sma(ks,3);

  const k=ks.at(-1);
  const d=ds.at(-1);
  const pk=ks.at(-2);
  const pd=ds.at(-2);

  let ema=mean(c.slice(0,50));

  for(const x of c.slice(50))
    ema+=(x-ema)*2/51;

  const mid=mean(c.slice(-20));
  const prev=mean(c.slice(-21,-1));

  const sd=Math.sqrt(
    mean(c.slice(-20).map(x=>(x-mid)**2))
  );

  const wma=(a,n)=>
    a.slice(-n).reduce(
      (s,x,i)=>s+x*(i+1),0
    )/(n*(n+1)/2);

  const hi5=wma(h,5);
  const hi10=wma(h,10);
  const lo5=wma(l,5);
  const lo10=wma(l,10);

  const last=b.at(-1);

  const trend=
    last.close>ema &&
    mid>prev &&
    hi5>hi10 &&
    lo5>lo10 ? 1 :

    last.close<ema &&
    mid<prev &&
    hi5<hi10 &&
    lo5<lo10 ? -1 : 0;

  return {
    t:last.t,
    k,d,pk,
    up:pk<=pd && k>d,
    down:pk>=pd && k<d,
    trend,
    mid,
    upper:mid+2*sd,
    lower:mid-2*sd,
    hi5,hi10,lo5,lo10,last
  };
}

function decide(r,s) {

  const score=
    20*r.D1.trend+
    30*r.H4.trend+
    25*r.H1.trend+
    15*r.M30.trend;

  const candidate=
    score>=45 &&
    r.H4.trend===1 &&
    r.H1.trend===1 ? 1 :

    score<=-45 &&
    r.H4.trend===-1 &&
    r.H1.trend===-1 ? -1 : 0;

  // Trend lock protection

  if(candidate && candidate!==s.lock){

    if(s.pending!==candidate){
      s.pending=candidate;
      s.count=0;
      s.pendingTime=null;
    }

    if(s.pendingTime!==r.H1.t){
      s.count++;
      s.pendingTime=r.H1.t;
    }

    if(!s.lock || s.count>=2){
      s.lock=candidate;
      s.pending=0;
      s.count=0;
      delete s.setup;
    }

  }else{
    s.pending=0;
    s.count=0;
  }

  const dir=s.lock||0;
  let signal="WAIT";

  const m=r.M15;
  const f=r.M5;

  if(!candidate || candidate!==dir){
    delete s.setup;
    return {signal,score,dir};
  }

  const pull=dir===1 ?

    m.last.low<=Math.max(m.lo5,m.lo10) &&
    m.last.close>=Math.min(m.lo5,m.lo10) :

    m.last.high>=Math.min(m.hi5,m.hi10) &&
    m.last.close<=Math.max(m.hi5,m.hi10);

  if(pull)
    s.setup={dir,t:m.t};

  if(s.setup &&
    (s.setup.dir!==dir ||
     m.t-s.setup.t>1800))
    delete s.setup;

  if(s.setup && r.M30.trend!==-dir){

    if(dir===1 &&
       f.up &&
       f.k<80 &&
       m.k<80)
      signal="BUY RE-ENTRY WATCH";

    if(dir===-1 &&
       f.down &&
       f.k>15 &&
       m.k>15)
      signal="SELL RE-ENTRY WATCH";
  }

  return {signal,score,dir};
}

function save(){
  fs.writeFileSync(
    file,
    JSON.stringify(state,null,2)
  );
}

async function run(symbol){

  const r={};

  for(const tf of Object.keys(frames)){
    r[tf]=indicators(
      await candles(symbol,tf)
    );
  }

  const s=state[symbol]??={};
  const d=decide(r,s);

  const id=d.signal+":"+r.M5.t;

  console.log(symbol,d);

  save();

  if(d.signal==="WAIT" ||
     s.lastAlert===id ||
     s.lastSetup===s.setup?.t)
    return;

  const msg=[
    "AI TREND PRO V1.0",
    symbol,
    "",
    "Trend lock: "+
      (d.dir===1?"BUY ONLY":"SELL ONLY"),
    "Trend score: "+d.score+" / 90",
    "Score is not win probability",
    "",
    ...Object.entries(r).map(([tf,x])=>
      `${tf}: K ${x.k.toFixed(1)} / D ${x.d.toFixed(1)} | BBMA ${x.trend===1?"UP":x.trend===-1?"DOWN":"MIXED"}`
    ),
    "",
    "Signal: "+d.signal,
    "Closed candles only",
    "Research signal, not an order"
  ].join("\n");

  const a=await jsonTelegram(msg);

  if(!a.ok)
    throw Error("Telegram rejected message");

  s.lastAlert=id;
  s.lastSetup=s.setup.t;

  delete s.setup;

  save();
}

async function jsonTelegram(text){

  const r=await fetch(
    `https://api.telegram.org/bot${token}/sendMessage`,
    {
      method:"POST",
      headers:{
        "Content-Type":"application/json"
      },
      body:JSON.stringify({
        chat_id:chat,
        text
      }),
      signal:AbortSignal.timeout(20000)
    }
  );

  if(!r.ok)
    throw Error("Telegram delivery failed");

  return r.json();
}

async function main(){

  if(!token || !chat)
    throw Error("Missing Telegram secrets");

  for(const symbol of key ?
    ["BTC/USD","XAU/USD"] :
    ["BTC/USD"]){

    try{
      await run(symbol);
    }catch(e){
      console.error(
        symbol+": monitor failed; check data/configuration"
      );
      process.exitCode=1;
    }
  }
}

if(require.main===module)
  main().catch(()=>{
    console.error("Monitor failed");
    process.exitCode=1;
  });

module.exports={indicators,decide};

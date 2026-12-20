import { Database } from "bun:sqlite";
import { randomBytes, scryptSync, timingSafeEqual, createHash } from "crypto";
import { mkdirSync, existsSync, unlinkSync } from "fs";
import { join, extname } from "path";

const PORT = Number(process.env.PORT || 3000);
const DATA = process.env.DATA_DIR || join(import.meta.dir, "data");
mkdirSync(join(DATA, "uploads"), { recursive: true });
const db = new Database(join(DATA, "tracker.db"));
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, email TEXT UNIQUE, name TEXT, pass TEXT, salt TEXT, created INTEGER);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER, created INTEGER);
CREATE TABLE IF NOT EXISTS tracks(id INTEGER PRIMARY KEY, user_id INTEGER, name TEXT, color TEXT, icon TEXT, created INTEGER);
CREATE TABLE IF NOT EXISTS goals(id INTEGER PRIMARY KEY, user_id INTEGER, track_id INTEGER, title TEXT, target REAL, unit TEXT, current REAL DEFAULT 0, deadline TEXT, start_proof INTEGER, created INTEGER);
CREATE TABLE IF NOT EXISTS subgoals(id INTEGER PRIMARY KEY, user_id INTEGER, goal_id INTEGER, title TEXT, done INTEGER DEFAULT 0, proof_id INTEGER, created INTEGER);
CREATE TABLE IF NOT EXISTS proofs(id INTEGER PRIMARY KEY, user_id INTEGER, goal_id INTEGER, subgoal_id INTEGER, kind TEXT, file_name TEXT, mime TEXT, size INTEGER, hash TEXT, path TEXT, amount REAL DEFAULT 0, note TEXT, points INTEGER DEFAULT 0, created INTEGER);
CREATE TABLE IF NOT EXISTS challenges(id INTEGER PRIMARY KEY, user_id INTEGER, track_id INTEGER, title TEXT, target_count INTEGER, week_start TEXT, reward INTEGER DEFAULT 50, claimed INTEGER DEFAULT 0, created INTEGER);
CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, user_id INTEGER, text TEXT, deliver_at INTEGER, seen INTEGER DEFAULT 0, created INTEGER);
CREATE TABLE IF NOT EXISTS rewards(id INTEGER PRIMARY KEY, user_id INTEGER, title TEXT, points INTEGER, claimed INTEGER DEFAULT 0, created INTEGER);
`);
// Safe migrations for existing databases (categories = tracks table, kept for compatibility)
function addCol(table:string, col:string, ddl:string){
  const cols:any[] = db.query(`PRAGMA table_info(${table})`).all();
  if(!cols.some(c=>c.name===col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}
addCol("goals","kind","kind TEXT DEFAULT 'numeric'");
addCol("proofs","percent_after","percent_after REAL");
addCol("proofs","current_after","current_after REAL");
const pctOf=(g:any)=>g&&g.target>0?Math.min(100,Math.round(g.current/g.target*100)):0;

const QUOTES = [
 ["النجاح مجموع خطوات صغيرة تتكرر كل يوم.","Success is small steps repeated every day."],
 ["لا تنتظر الدافع، ابدأ وسيأتي الدافع.","Don't wait for motivation; start and it will come."],
 ["كل إثبات ترفعه اليوم هو دليل أنك تتقدم.","Every proof you upload today is evidence you are progressing."],
 ["الانضباط أقوى من الحماس المؤقت.","Discipline beats temporary enthusiasm."],
 ["ركز على الخطوة التالية فقط.","Focus only on the next step."],
 ["ما لا يُقاس لا يتحسن.","What gets measured gets improved."],
 ["يوم واحد سيئ لا يمحو أسابيع من التقدم.","One bad day does not erase weeks of progress."],
 ["ابدأ صغيرًا، لكن ابدأ الآن.","Start small, but start now."],
 ["أنت لا تحتاج وقتًا أكثر، تحتاج أولوية أوضح.","You don't need more time, you need clearer priorities."],
 ["الاستمرارية تصنع النتائج التي لا تصنعها الشدة.","Consistency creates results intensity cannot."],
 ["اجعل هدفك واضحًا وخطوتك اليوم صغيرة.","Make the goal clear and today's step small."],
 ["كل يوم تلتزم فيه تقترب من النسخة التي تريدها.","Every day you commit, you approach who you want to be."],
];

const json = (o:any, s=200, h:any={}) => new Response(JSON.stringify(o), {status:s, headers:{"content-type":"application/json",...h}});
const hashPass = (p:string, salt:string) => scryptSync(p, salt, 64).toString("hex");
function auth(req:Request){
  const c = req.headers.get("cookie")||"";
  const m = c.match(/session=([a-f0-9]+)/); if(!m) return null;
  const s:any = db.query("SELECT user_id FROM sessions WHERE token=?").get(m[1]);
  if(!s) return null;
  return db.query("SELECT id,email,name FROM users WHERE id=?").get(s.user_id) as any;
}
const today = () => new Date().toISOString().slice(0,10);
function weekStart(d=new Date()){ const x=new Date(d); const day=(x.getDay()+6)%7; x.setDate(x.getDate()-day); return x.toISOString().slice(0,10); }
function stats(uid:number){
  const proofs:any[] = db.query("SELECT * FROM proofs WHERE user_id=? AND kind IN ('proof','focus') ORDER BY created").all(uid);
  const days = [...new Set(proofs.map(p=>new Date(p.created).toISOString().slice(0,10)))].sort();
  let streak=0; const d=new Date();
  if(!days.includes(today())) d.setDate(d.getDate()-1);
  while(days.includes(d.toISOString().slice(0,10))){ streak++; d.setDate(d.getDate()-1); }
  const badges=[7,30,100].filter(b=>streak>=b);
  const points = proofs.reduce((a,p)=>a+(p.points||0),0) +
    (db.query("SELECT COALESCE(SUM(reward),0) s FROM challenges WHERE user_id=? AND claimed=1").get(uid) as any).s -
    (db.query("SELECT COALESCE(SUM(points),0) s FROM rewards WHERE user_id=? AND claimed=1").get(uid) as any).s;
  const level = Math.floor(Math.sqrt(Math.max(points,0)/100))+1;
  const heat:any={}; proofs.forEach(p=>{const k=new Date(p.created).toISOString().slice(0,10); heat[k]=(heat[k]||0)+1;});
  return {streak,badges,points,level,heat,totalProofs:proofs.length};
}

const server = Bun.serve({ port: PORT, async fetch(req){
  const url = new URL(req.url); const path = url.pathname;
  try{
  if(path==="/api/quote"){
    const slot = new Date().getHours()<12?0:new Date().getHours()<18?1:2;
    const idx = (Math.floor(Date.now()/86400000)*3+slot)%QUOTES.length;
    return json({ar:QUOTES[idx][0], en:QUOTES[idx][1]});
  }
  if(path==="/api/register" && req.method==="POST"){
    const {email,password,name}=await req.json();
    if(!email||!password||password.length<8) return json({error:"email and password (8+) required"},400);
    if(db.query("SELECT id FROM users WHERE email=?").get(email.toLowerCase())) return json({error:"email already registered"},409);
    const salt=randomBytes(16).toString("hex");
    const r=db.query("INSERT INTO users(email,name,pass,salt,created) VALUES(?,?,?,?,?)").run(email.toLowerCase(),name||"",hashPass(password,salt),salt,Date.now());
    const token=randomBytes(32).toString("hex");
    db.query("INSERT INTO sessions VALUES(?,?,?)").run(token,r.lastInsertRowid,Date.now());
    return json({ok:true},200,{ "set-cookie":`session=${token}; HttpOnly; Path=/; Max-Age=2592000; SameSite=Lax`});
  }
  if(path==="/api/login" && req.method==="POST"){
    const {email,password}=await req.json();
    const u:any=db.query("SELECT * FROM users WHERE email=?").get((email||"").toLowerCase());
    if(!u) return json({error:"invalid credentials"},401);
    const h=hashPass(password||"",u.salt);
    if(!timingSafeEqual(Buffer.from(h),Buffer.from(u.pass))) return json({error:"invalid credentials"},401);
    const token=randomBytes(32).toString("hex");
    db.query("INSERT INTO sessions VALUES(?,?,?)").run(token,u.id,Date.now());
    return json({ok:true},200,{ "set-cookie":`session=${token}; HttpOnly; Path=/; Max-Age=2592000; SameSite=Lax`});
  }
  if(path==="/api/logout" && req.method==="POST"){
    const m=(req.headers.get("cookie")||"").match(/session=([a-f0-9]+)/);
    if(m) db.query("DELETE FROM sessions WHERE token=?").run(m[1]);
    return json({ok:true},200,{ "set-cookie":"session=; HttpOnly; Path=/; Max-Age=0"});
  }
  if(path.startsWith("/api/")){
    const user=auth(req); if(!user) return json({error:"unauthorized"},401);
    const uid=user.id;
    if(path==="/api/me") return json({user, stats:stats(uid)});
    if(path==="/api/data"){
      const tracksRaw:any[]=db.query("SELECT * FROM tracks WHERE user_id=? ORDER BY id").all(uid);
      const goalsRaw:any[]=db.query("SELECT * FROM goals WHERE user_id=? ORDER BY id").all(uid);
      const goals=goalsRaw.map(g=>({...g,category_id:g.track_id,kind:g.kind||"numeric",percent:pctOf(g)}));
      const tracks=tracksRaw.map(tr=>{const gs=goals.filter(g=>g.track_id===tr.id);
        return {...tr,goal_count:gs.length,percent:gs.length?Math.round(gs.reduce((a,g)=>a+g.percent,0)/gs.length):0};});
      const subgoals=db.query("SELECT * FROM subgoals WHERE user_id=? ORDER BY id").all(uid);
      const proofs=db.query(`SELECT p.id,p.goal_id,p.subgoal_id,p.kind,p.file_name,p.mime,p.size,p.amount,p.note,p.points,p.created,p.percent_after,p.current_after,
        g.title AS goal_title,g.track_id AS category_id,g.unit AS goal_unit,tr.name AS category_name
        FROM proofs p LEFT JOIN goals g ON g.id=p.goal_id LEFT JOIN tracks tr ON tr.id=g.track_id
        WHERE p.user_id=? ORDER BY p.created DESC LIMIT 1000`).all(uid);
      const challenges=db.query("SELECT * FROM challenges WHERE user_id=? ORDER BY id DESC").all(uid);
      const msgs=db.query("SELECT * FROM messages WHERE user_id=? AND deliver_at<=? ORDER BY deliver_at DESC").all(uid,Date.now());
      const rewards=db.query("SELECT * FROM rewards WHERE user_id=? ORDER BY id").all(uid);
      // weekly review + idle alerts
      const ws=weekStart(); const weekProofs=(proofs as any[]).filter(p=>new Date(p.created).toISOString().slice(0,10)>=ws && p.kind!=="start");
      const byTrack:any={};
      weekProofs.forEach(p=>{const g=(goals as any[]).find(g=>g.id===p.goal_id); if(g) byTrack[g.track_id]=(byTrack[g.track_id]||0)+1;});
      const idle=(tracks as any[]).map(t=>{
        const gs=(goals as any[]).filter(g=>g.track_id===t.id).map(g=>g.id);
        const last=(proofs as any[]).filter(p=>gs.includes(p.goal_id)).sort((a,b)=>b.created-a.created)[0];
        const daysIdle=last?Math.floor((Date.now()-last.created)/86400000):999;
        return {track_id:t.id,name:t.name,daysIdle};
      }).filter(x=>x.daysIdle>=3);
      return json({user,stats:stats(uid),tracks,categories:tracks,goals,subgoals,proofs,challenges,messages:msgs,rewards,weekly:{count:weekProofs.length,byTrack},idle});
    }
    if((path==="/api/tracks"||path==="/api/categories")&&req.method==="POST"){
      const b=await req.json(); const name=String(b.name||"").trim();
      if(!name) return json({error:"category_name_required",message:"Category name is required"},400);
      const r=db.query("INSERT INTO tracks(user_id,name,color,icon,created) VALUES(?,?,?,?,?)").run(uid,name,b.color||"#7c3aed",b.icon||"📁",Date.now());
      return json({id:r.lastInsertRowid});}
    if(path==="/api/goals"&&req.method==="POST"){
      const b=await req.json();
      const categoryId=Number(b.category_id??b.track_id);
      const title=String(b.title||"").trim();
      const kind=b.kind==="steps"?"steps":"numeric";
      if(!title) return json({error:"goal_title_required",message:"Goal title is required"},400);
      const cat:any=db.query("SELECT id FROM tracks WHERE id=? AND user_id=?").get(categoryId,uid);
      if(!cat) return json({error:"category_required",message:"Choose a category first"},400);
      const steps:string[]=(Array.isArray(b.steps)?b.steps:String(b.steps||"").split("\n")).map((s:any)=>String(s).trim()).filter(Boolean);
      let target=Number(b.target);
      if(kind==="steps"){ if(!steps.length) return json({error:"steps_required",message:"Add at least one step"},400); target=steps.length; }
      else if(!isFinite(target)||target<=0) return json({error:"target_required",message:"Target must be a number greater than zero"},400);
      if(b.deadline && !/^\d{4}-\d{2}-\d{2}$/.test(b.deadline)) return json({error:"deadline_invalid",message:"Invalid deadline"},400);
      const r=db.query("INSERT INTO goals(user_id,track_id,title,target,unit,deadline,kind,created) VALUES(?,?,?,?,?,?,?,?)")
        .run(uid,categoryId,title,target,kind==="steps"?(b.unit||"خطوة"):String(b.unit||"").trim(),b.deadline||null,kind,Date.now());
      steps.forEach(s=>db.query("INSERT INTO subgoals(user_id,goal_id,title,created) VALUES(?,?,?,?)").run(uid,r.lastInsertRowid,s,Date.now()));
      return json({id:r.lastInsertRowid});}
    if(path==="/api/subgoals"&&req.method==="POST"){
      const b=await req.json(); const title=String(b.title||"").trim();
      const goal:any=db.query("SELECT * FROM goals WHERE id=? AND user_id=?").get(Number(b.goal_id),uid);
      if(!goal) return json({error:"goal not found"},404);
      if(!title) return json({error:"step_title_required",message:"Step title is required"},400);
      const r=db.query("INSERT INTO subgoals(user_id,goal_id,title,created) VALUES(?,?,?,?)").run(uid,goal.id,title,Date.now());
      if(goal.kind==="steps"){const n=(db.query("SELECT COUNT(*) c FROM subgoals WHERE goal_id=?").get(goal.id) as any).c;
        const done=(db.query("SELECT COUNT(*) c FROM subgoals WHERE goal_id=? AND done=1").get(goal.id) as any).c;
        db.query("UPDATE goals SET target=?,current=? WHERE id=?").run(n,done,goal.id);}
      return json({id:r.lastInsertRowid});}
    if(path==="/api/challenges"&&req.method==="POST"){const b=await req.json();const r=db.query("INSERT INTO challenges(user_id,track_id,title,target_count,week_start,reward,created) VALUES(?,?,?,?,?,?,?)").run(uid,b.track_id,b.title,Number(b.target_count)||3,weekStart(),Number(b.reward)||50,Date.now());return json({id:r.lastInsertRowid});}
    if(path==="/api/messages"&&req.method==="POST"){const b=await req.json();const days=Number(b.days)||7;db.query("INSERT INTO messages(user_id,text,deliver_at,created) VALUES(?,?,?,?)").run(uid,b.text,Date.now()+days*86400000,Date.now());return json({ok:true});}
    if(path==="/api/rewards"&&req.method==="POST"){const b=await req.json();const r=db.query("INSERT INTO rewards(user_id,title,points,created) VALUES(?,?,?,?)").run(uid,b.title,Number(b.points)||100,Date.now());return json({id:r.lastInsertRowid});}
    const del=path.match(/^\/api\/(tracks|categories|goals|subgoals)\/(\d+)$/);
    if(del&&req.method==="DELETE"){const tbl=del[1]==="categories"?"tracks":del[1];
      db.query(`DELETE FROM ${tbl} WHERE id=? AND user_id=?`).run(Number(del[2]),uid);return json({ok:true});}
    const claim=path.match(/^\/api\/(challenges|rewards)\/(\d+)\/claim$/);
    if(claim&&req.method==="POST"){
      if(claim[1]==="rewards"){
        const r:any=db.query("SELECT * FROM rewards WHERE id=? AND user_id=?").get(Number(claim[2]),uid);
        if(!r||r.claimed) return json({error:"not claimable"},400);
        if(stats(uid).points<r.points) return json({error:"not enough points"},400);
      }
      db.query(`UPDATE ${claim[1]} SET claimed=1 WHERE id=? AND user_id=?`).run(Number(claim[2]),uid);return json({ok:true});
    }
    // Proof upload: the ONLY way progress increases
    if(path==="/api/proofs"&&req.method==="POST"){
      const form=await req.formData();
      const goalId=Number(form.get("goal_id")); let amount=Number(form.get("amount")||0);
      const mode=String(form.get("mode")||"increase"); // increase | set (new total)
      const note=String(form.get("note")||""); const kind=String(form.get("kind")||"proof");
      const subgoalId=form.get("subgoal_id")?Number(form.get("subgoal_id")):null;
      const confirm=form.get("confirm")==="1";
      const goal:any=db.query("SELECT * FROM goals WHERE id=? AND user_id=?").get(goalId,uid);
      if(!goal) return json({error:"goal not found"},404);
      const percentBefore=pctOf(goal);
      if(mode==="set" && String(form.get("kind")||"proof")!=="start") amount=amount-goal.current;
      if(subgoalId){const sg:any=db.query("SELECT * FROM subgoals WHERE id=? AND goal_id=? AND user_id=?").get(subgoalId,goalId,uid);
        if(!sg) return json({error:"step not found"},404); if(sg.done) return json({error:"step_already_done",message:"This step is already done"},400);}
      const file=form.get("file") as File|null;
      if(kind!=="focus" && (!file || file.size===0)) return json({error:"proof_required",message:"Proof file is required to increase progress"},400);
      let fname="",mime="",size=0,hash="",fpath="";
      if(file && file.size>0){
        if(file.size>50*1024*1024) return json({error:"file too large (50MB max)"},413);
        mime=file.type||""; fname=file.name;
        const ok=/^(image\/|video\/|application\/pdf)/.test(mime);
        if(!ok) return json({error:"only image, video or PDF allowed"},415);
        const buf=Buffer.from(await file.arrayBuffer()); size=buf.length;
        hash=createHash("sha256").update(buf).digest("hex");
        const dup:any=db.query("SELECT id,file_name,created FROM proofs WHERE user_id=? AND hash=?").get(uid,hash);
        if(dup && !confirm) return json({error:"duplicate_proof",duplicate:dup,message:"This exact file was uploaded before"},409);
        const ext=extname(fname).slice(0,10)||".bin";
        fpath=`${uid}-${Date.now()}-${randomBytes(4).toString("hex")}${ext}`;
        await Bun.write(join(DATA,"uploads",fpath),buf);
      }
      const points = kind==="start"?0: kind==="focus"?15: mime.startsWith("video")?20: mime==="application/pdf"?15:10;
      const suggested = note || `${goal.title} — ${kind==="focus"?"focus session":mime.startsWith("image")?"photo proof":mime.startsWith("video")?"video proof":"document proof"} ${today()}`;
      const r=db.query("INSERT INTO proofs(user_id,goal_id,subgoal_id,kind,file_name,mime,size,hash,path,amount,note,points,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(uid,goalId,subgoalId,kind,fname,mime,size,hash,fpath,amount,suggested,points,Date.now());
      if(subgoalId) db.query("UPDATE subgoals SET done=1,proof_id=? WHERE id=? AND user_id=?").run(r.lastInsertRowid,subgoalId,uid);
      if(kind==="start") db.query("UPDATE goals SET start_proof=? WHERE id=?").run(r.lastInsertRowid,goalId);
      else if(goal.kind==="steps"){
        const n=(db.query("SELECT COUNT(*) c FROM subgoals WHERE goal_id=?").get(goalId) as any).c;
        const done=(db.query("SELECT COUNT(*) c FROM subgoals WHERE goal_id=? AND done=1").get(goalId) as any).c;
        db.query("UPDATE goals SET target=?,current=? WHERE id=?").run(Math.max(n,1),done,goalId);
      }
      else if(amount!==0) db.query("UPDATE goals SET current=MAX(0,current+?) WHERE id=?").run(amount,goalId);
      const g2:any=db.query("SELECT * FROM goals WHERE id=?").get(goalId);
      const percentAfter=pctOf(g2);
      db.query("UPDATE proofs SET percent_after=?,current_after=? WHERE id=?").run(percentAfter,g2.current,r.lastInsertRowid);
      return json({ok:true,id:r.lastInsertRowid,points,suggestedNote:suggested,current:g2.current,percent:percentAfter,percentBefore,percentAfter});
    }
    const pf=path.match(/^\/api\/proofs\/(\d+)\/file$/);
    if(pf){
      const p:any=db.query("SELECT * FROM proofs WHERE id=? AND user_id=?").get(Number(pf[1]),uid);
      if(!p||!p.path) return json({error:"not found"},404);
      const f=Bun.file(join(DATA,"uploads",p.path));
      return new Response(f,{headers:{"content-type":p.mime||"application/octet-stream","content-disposition":`inline; filename="${encodeURIComponent(p.file_name)}"`}});
    }
    return json({error:"not found"},404);
  }
  // static
  const file = path==="/" ? "index.html" : path.slice(1);
  if(file.includes("..")) return new Response("bad",{status:400});
  const f=Bun.file(join(import.meta.dir,"public",file));
  if(await f.exists()) return new Response(f);
  return new Response(Bun.file(join(import.meta.dir,"public","index.html")));
  }catch(e:any){ return json({error:String(e.message||e)},500); }
}});
console.log("Goal Tracker on", PORT);

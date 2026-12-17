const {randomUUID}=require("node:crypto");
const check = ok => {if(!ok) throw new Error("invalid feedback")};
function parse(b,author) {
  check(author && b && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(b.key));
  check(["指定なし","操作方法","不具合","改善要望","その他"].includes(b.type));
  for(const k of ["page","path","tab","size","device","text"])check(typeof b[k]==="string"&&b[k].length<=(k==="text"?2000:240));
  check(/^\/(?:register|candidates(?:\/\d+)?|jobs(?:\/\d+)?|vacancies(?:\/\d+)?|expenses|stats|job-marketing)?(?:\?(?:scope|revision|posting|vacancy|category|tab|sw|rev)=[a-z0-9-]+(?:&(?:scope|revision|posting|vacancy|category|tab|sw|rev)=[a-z0-9-]+)*)?$/.test(b.path));
  check(Array.isArray(b.notes)&&b.notes.length<=20&&(b.notes.length||b.text.trim()));
  const notes=b.notes.map(m=>{
    check(["丸","線","矢印","×"].includes(m.tool)&&typeof m.note==="string"&&m.note.trim()&&m.note.length<=500);
    return {tool:m.tool,note:m.note.trim()};
  });
  let image=null;
  if(b.image!=null){
    check(typeof b.image==="string"&&b.image.length<880000&&/^data:image\/jpeg;base64,[a-zA-Z0-9+/]+={0,2}$/.test(b.image));
    image=Buffer.from(b.image.slice(23),"base64");
    check(image.length>32 && image.readUInt16BE(0)===0xffd8&&image.readUInt16BE(image.length-2)===0xffd9);
  }
  check(!notes.length||image);
  const {page,path,tab,size,device,type,text}=b;
  return {author,key:b.key,content:{page,path,tab,size,device,type,text:text.trim(),modal:b.modal===true,notes},image};
}

function handler(save, preview=false) {
  return async (body,author)=>{
    let record;
    try{record=parse(body,author)}catch{return [400,{error:"入力内容または画像を確認してください。"}]}
    try{return [200,{id:await save(record),preview}]}catch{return [503,{error:"現在受付できません。"}]}
  };
}
function memory(){
  const rows=new Map();
  return handler(async row=>{
    const k=row.author+"/"+row.key;
    if(!rows.has(k))rows.set(k,{...row,id:rows.size+1});
    return rows.get(k).id;
  },true);
}
function install(app,db,actor,ready){
  const limit=require("express-rate-limit").rateLimit({windowMs:60000,limit:12,keyGenerator:actor});
  const handle=handler(async ({author,key,content,image})=>{
    const result=await db.query(
      "INSERT INTO public.recruit_feedback(author,request_id,content,image) VALUES($1,$2,$3,$4) ON CONFLICT(author,request_id) DO NOTHING RETURNING id",
      [author,key,content,image]);
    return result.rows[0]?.id ?? (await db.query("SELECT id FROM public.recruit_feedback WHERE author=$1 AND request_id=$2",[author,key])).rows[0].id;
  });
  app.post("/api/feedback",limit,async(req,res)=>{
    if(!ready())return res.status(503).json({error:"受付開始前です"});
    if(!req.is("application/json")||req.get("Sec-Fetch-Site")==="cross-site")return res.sendStatus(403);
    const [status,data]=await handle(req.body,actor(req));
    res.status(status).json(data);
  });
}
const jst=d=>new Date(+new Date(d)+9*3600000).toISOString().slice(0,16).replace("T"," ").replaceAll("-","/");
function cutoff(now){
  const d=new Date(+new Date(now)-8*3600000);
  return new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth(),d.getUTCDate(),8));
}
function compose(rows){
  if(!rows.length)return null;
  const attachments=[], entries=rows.map(({id,author,received_at,content:b,image})=>{
    const filename="NKS-"+id+".jpg";
    if(image)attachments.push({filename,content:image.toString("base64")});
    return ["#"+id+"　"+b.type+"　"+jst(received_at)+"　"+author,
      [b.page,b.tab,b.modal?"ダイアログ表示中":"",b.device,b.size].filter(Boolean).join(" ／ "),
      "https://recruit-manager-system.onrender.com"+b.path,
      b.text,...b.notes.map((m,i)=>String.fromCodePoint(0x2460+i)+" "+m.tool+"　"+m.note),
      image?"添付画像　"+filename:""].filter(Boolean).join("\n");
  });
  const day=jst(rows[0].digest_started_at).slice(0,10);
  return {subject:"【NKS採用管理】"+day+" お問い合わせ・改善要望 "+rows.length+"件",
    text:entries.join("\n\n────────────────\n\n"),attachments};
}
async function run(db,deliver,now=new Date()){
  const conn=await db.connect();
  try{
    const lock=await conn.query("SELECT pg_try_advisory_lock(72121709) AS ok");
    if(!lock.rows[0].ok)return 0;
    let count=0;
    for(;;){
      const pending=await conn.query("SELECT digest_id,digest_started_at FROM public.recruit_feedback WHERE sent_at IS NULL AND digest_id IS NOT NULL ORDER BY digest_started_at LIMIT 1");
      let id=pending.rows[0]?.digest_id;
      if(id && now-pending.rows[0].digest_started_at>=23*3600000)throw Error("前回の送信結果を確認してください。重複防止のため保留");
      if(!id){
        id=randomUUID();
        const claim=await conn.query("UPDATE public.recruit_feedback SET digest_id=$1,digest_started_at=$2 WHERE id IN (SELECT id FROM public.recruit_feedback WHERE sent_at IS NULL AND digest_id IS NULL AND received_at < $3 ORDER BY received_at,id LIMIT 20) AND digest_id IS NULL",[id,now,cutoff(now)]);
        if(!claim.rowCount)return count;
      }
      const rows=(await conn.query("SELECT * FROM public.recruit_feedback WHERE digest_id=$1 AND sent_at IS NULL ORDER BY received_at,id",[id])).rows;
      if(!rows.length)throw Error("empty batch");
      const receipt=await deliver(compose(rows),id);
      if(!receipt)throw Error("missing receipt");
      await conn.query("UPDATE public.recruit_feedback SET sent_at=clock_timestamp(), receipt=$2 WHERE digest_id=$1 AND sent_at IS NULL",[id,receipt]);
      count+=rows.length;
    }
  }finally{conn.release(true)}
}
module.exports={parse,memory,install,jst,cutoff,compose,run};

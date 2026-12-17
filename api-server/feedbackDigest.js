// Run from the scheduler at 08:00 UTC (17:00 Asia/Tokyo). Disabled by default.
const {run,compose}=require("./feedback");
function delivery(env,request){
  const {FEEDBACK_TO:to="s.takemura@n-kankyo.co.jp",FEEDBACK_FROM:from,FEEDBACK_RESEND_KEY:key}=env;
  if(![to,from].every(address=>address&&/^[A-Za-z0-9_.+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(address))||!key)throw Error("Missing mail settings");
  return async (message,batch)=>{
    const res=await request("https://api.resend.com/emails",{
      method:"POST",redirect:"error",signal:AbortSignal.timeout(20000),
      headers:{"Authorization":"Bearer "+key,"Content-Type":"application/json","Idempotency-Key":"feedback/"+batch},
      body:JSON.stringify({...message,to:[to],from})
    });
    if(!res.ok)throw Error("feedback mail failed "+res.status);
    return (await res.json()).id;
  };
}
async function main(){
  if(!process.argv.includes("--send")){
    const at=new Date();
    console.log(compose([{id:"DEMO",author:"preview",received_at:at,digest_started_at:at,
      content:{type:"改善要望",page:"求人分析",path:"/job-marketing",device:"PC",size:"1280×720",notes:[{tool:"丸",note:"架空の例"}]}}]));
    return;
  }
  if(process.env.FEEDBACK_MAIL_ENABLED!=="true")throw Error("Mail disabled");
  const send=delivery(process.env,fetch);
  const db=require("./db");
  try{console.log("Delivered records:",await run(db,send))}finally{await db.end()}
}
if(require.main===module)main().catch(()=>{console.error("Feedback digest failed. Verify batch and delivery status.");process.exitCode=1});
module.exports={delivery};

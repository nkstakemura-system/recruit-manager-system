const {test}=require("node:test");
const assert=require("node:assert/strict");
const {parse,cutoff,compose,run,memory}=require("../feedback");
const {delivery}=require("../feedbackDigest");
const now=new Date("2026-12-17T08:00:00Z");
const image="data:image/jpeg;base64,"+Buffer.from("ffd8"+"00".repeat(60)+"ffd9","hex").toString("base64");
const body={type:"改善要望",key:require("node:crypto").randomUUID(),page:"求人分析",tab:"月別推移",path:"/job-marketing?scope=v1",device:"PC",size:"123×456",text:"補足",notes:["丸","線","矢印","×"].map(tool=>({tool,note:tool+"を確認"})),image};
const record={...parse(body,"user"),id:3,received_at:new Date(+now-1000),digest_started_at:now};
test("JPEG and numbered annotations stay together",()=>{
 const m=compose([record]);assert.match(m.text,/① 丸.*\n② 線.*\n③ 矢印.*\n④ ×/);
 assert.match(m.text,/2026\/12\/17 16:59/);assert.match(m.text,/NKS-3.jpg/);
 assert.equal(m.attachments[0].content,image.slice(23));assert.equal(m.attachments[0].filename,"NKS-3.jpg");
});
test("17:00 JST boundary and next day carryover",()=>{
 assert.equal(+cutoff(now),+now);assert.equal(+cutoff(+now-1),+now-86400000);
 assert.equal(+cutoff(+now+86400000-1),+now);assert.equal(+cutoff(+now+86400000),+now+86400000);
});
test("text only, no attachments, no empty digest",()=>{
 assert.equal(compose([]),null);
 const row=parse({...body,notes:[],image:null},"preview");
 assert.deepEqual(compose([{...record,...row}]).attachments,[]);
});
test("reject empty, invalid screenshot, invalid annotation, arbitrary routes",()=>{
 for(const invalid of [{text:" ",notes:[]},{image:null},{notes:[{tool:"丸",note:""}]},{image:"bad"},{path:"//other.example"},{path:"/jobs?email=x"},{notes:Array(21).fill(body.notes[0])}])assert.throws(()=>parse({...body,...invalid},"user"));
});
test("retries deduplicate by authenticated author",async()=>{
 const save=memory();
 assert.deepEqual(await save(body,"abc"),[200,{id:1,preview:true}]);
 assert.deepEqual(await save(body,"abc"),[200,{id:1,preview:true}]);
 assert.deepEqual(await save(body,"def"),[200,{id:2,preview:true}]);
 assert.equal((await save(null,"abc"))[0],400);
});
test("single configured recipient and same retry key, fake transport",async()=>{
 const config={FEEDBACK_FROM:"a@example.invalid",FEEDBACK_TO:"b@example.invalid",FEEDBACK_RESEND_KEY:"fake"};
 const fake=delivery(config,async (_,opts)=>{
  assert.deepEqual(JSON.parse(opts.body).to,[config.FEEDBACK_TO]);assert.equal(opts.headers["Idempotency-Key"],"feedback/test");
  return {ok:true,json:async()=>({id:"fake-id"})};
 });
 assert.equal(await fake(compose([record]),"test"),"fake-id");
 const defaultDelivery=delivery({...config,FEEDBACK_TO:undefined},async (_,opts)=>{
  assert.deepEqual(JSON.parse(opts.body).to,["s.takemura@n-kankyo.co.jp"]);
  return {ok:true,json:async()=>({id:"mock"})};
 });
 assert.equal(await defaultDelivery(compose([record]),"test"),"mock");
 assert.throws(()=>delivery({...config,FEEDBACK_TO:"a@b.co,c@d.co"}));
});
function mock(empty=false,lock=true){
 let batch, sent=false;
 const connection={release(){},async query(sql,args){
  if(sql.startsWith("SELECT pg_try"))return {rows:[{ok:lock}]};
  if(sql.startsWith("SELECT digest_id"))return {rows:batch&&!sent?[batch]:[]};
  if(sql.includes("SET digest_id")){
    assert.match(sql,/received_at < \$3/);
    if(empty||sent)return {rowCount:0};
    batch={digest_id:args[0],digest_started_at:args[1]};return {rowCount:1};
  }
  if(sql.startsWith("SELECT *"))return {rows:[record]};
  if(sql.includes("SET sent_at")){assert.equal(args[0],batch.digest_id);sent=true;return {rowCount:1}}
  throw Error("unexpected statement");
 }};
 return {connect:async()=>connection};
}
test("skip empty and competing execution",async()=>{
 for(const db of [mock(true),mock(false,false)])assert.equal(await run(db,()=>assert.fail(),now),0);
});
test("retain failed batch then accept once and suppress repeat",async()=>{
 const db=mock();let key;
 await assert.rejects(run(db,async(_,id)=>{key=id;throw Error("timeout")},now),/timeout/);
 assert.equal(await run(db,async(_,id)=>{assert.equal(id,key);return "ok"},now),1);
 assert.equal(await run(db,()=>assert.fail(),now),0);
});
test("uncertain old delivery never sent again automatically",async()=>{
 const db=mock();
 await assert.rejects(run(db,async()=>null,now),/missing receipt/);
 await assert.rejects(run(db,()=>assert.fail(),new Date(+now+86400000)),/保留/);
});

const test=require("node:test");
const assert=require("node:assert/strict");
const {prepare}=require("../feedbackRelease.cjs");
const sha="a".repeat(40);
const env={RENDER_SERVICE_ID:"srv-d7ndsogg4nts73b435f0",RENDER_GIT_COMMIT:sha,FEEDBACK_ENABLED:"true",FEEDBACK_CREATE_ONCE:sha+"-11-12"};
async function check(overrides={},present=false,n=0) {
  const queries=[];
  const client={release(){},async query(q){
    queries.push(q);
    const row=q.startsWith("SHOW")?{transaction_read_only:"on"}:
      q.startsWith("SELECT to_regclass")?{present,people:11,jobs:12,ready:true,can_create:true}:
      q.startsWith("SELECT relrowsecurity")?{rls:true,private:true,fields:10,writable:true}:{n};
    return {rows:[row]};
  }};
  const ok=await prepare({connect:async()=>client},{...env,...overrides},()=>{});
  return [ok,queries.some(q=>q.includes("CREATE TABLE")),queries.at(-1)];
}
test("disabled or wrong target cannot create",async()=>{
  for(const patch of [{FEEDBACK_ENABLED:"false"},{FEEDBACK_CREATE_ONCE:"wrong"}])
    assert.deepEqual(await check(patch),[false,false,"ROLLBACK"]);
});
test("existing table only verified",async()=>assert.deepEqual(await check({},true),[true,false,"ROLLBACK"]));
test("only an empty verified table commits",async t=>{
  t.mock.method(Date,"now",()=>Date.parse("2026-12-17T08:00:00Z"));
  assert.deepEqual(await check(),[true,true,"COMMIT"]);
  assert.deepEqual(await check({},false,1),[false,true,"ROLLBACK"]);
});

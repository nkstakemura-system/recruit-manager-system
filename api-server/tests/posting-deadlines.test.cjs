const test = require("node:test");
const assert = require("node:assert/strict");
const { nextMonth, daysBetween, rowsOf, list, save } = require("../postingDeadlines");

const fixtures = () => ({
  postings: [{ id:"1",category_id:"1",media:"ｲﾝﾃﾞｨｰﾄﾞ",title:"元求人" },{ id:"2",category_id:"1",media:"AirWORK",title:"他媒体" }],
  revisions: [{posting_id:"1",revision_no:1,title:"新求人"}],
  visibility: [{posting_id:"1",seq:1,visibility:"public",effective_date:"2026-11-18"},{posting_id:"2",seq:1,visibility:"public",effective_date:"2026-11-20"}],
  planEvents: [{id:"1",kind:"change",category_id:"1",posting_id:null,status:"free",effective_date:"2026-11-01"}],
  deadlines: []
});
function memory(data) {
  const tx = { lock: async () => {}, listPostings: async()=>data.postings, listRevisions:async()=>data.revisions, listVisibility:async()=>data.visibility,
    listPlanEvents:async()=>data.planEvents, listDeadlines:async()=>data.deadlines, insertDeadline:async r=>{data.deadlines.push({...r,id:String(data.deadlines.length+1)});} };
  return { ready:async()=>true, transaction:fn=>fn(tx) };
}
test("calendar month clamps leap and non-leap month ends and year boundary",()=>{
  assert.equal(nextMonth("2024-01-31"),"2024-02-29");
  assert.equal(nextMonth("2026-01-31"),"2026-02-28");
  assert.equal(nextMonth("2026-12-31"),"2027-01-31");
  assert.equal(daysBetween("2026-12-31","2027-01-01"),1);
});
test("free Indeed default and four warning boundaries; other media excluded",async()=>{
  for(const [today,remaining,alert] of [["2026-12-14",4,false],["2026-12-15",3,true],["2026-12-17",1,true],["2026-12-18",0,true],["2026-12-19",-1,true]]){
    const rows=await rowsOf(fixtures(),today), r=rows.find(x=>x.id==="1"), other=rows.find(x=>x.id==="2");
    assert.deepEqual([r.deadline,r.remaining,r.alert,r.title],["2026-12-18",remaining,alert,"新求人"]);
    assert.equal(other.deadline,null);assert.equal(other.alert,false);
  }
});
test("paid, unknown or no plan has no automatic deadline",async()=>{
  for(const status of ["paid","unknown","stopped",null]){
    const data=fixtures();data.planEvents=status?[{...data.planEvents[0],status}]:[];
    assert.equal((await rowsOf(data,"2026-12-19")).find(x=>x.id==="1").deadline,null);
  }
});
test("manual changes persist, stale changes rejected, reset returns automatic and no original data changes",async()=>{
  const data=fixtures();const store=memory(data);
  const original=JSON.stringify({...data,deadlines:[]});
  const body={deadline:"2026-12-30",expected_version:null,expected_seq:1};
  await save(store,"1",body,"test","2026-12-19");
  const first=(await list(store,"2026-12-19")).deadlines.find(x=>x.id==="1");
  assert.equal(first.deadline,"2026-12-30");assert.equal(first.manual,true);assert.equal(first.alert,false);
  await assert.rejects(save(store,"1",body,"test","2026-12-19"),{status:409});
  await save(store,"1",{...body,deadline:null,expected_version:first.version},"test","2026-12-19");
  const reset=(await list(store,"2026-12-19")).deadlines.find(x=>x.id==="1");
  assert.equal(reset.deadline,"2026-12-18");assert.equal(reset.manual,false);assert.equal(reset.alert,true);
  assert.equal(JSON.stringify({...data,deadlines:[]}),original);
});
test("date validation and wrong posting period fail without write",async()=>{
  const data=fixtures(),store=memory(data);
  for(const deadline of ["2026-02-30","202612-12-30","2026-11-17",undefined])await assert.rejects(save(store,"1",{deadline,expected_version:null,expected_seq:1},"test"),{status:400});
  await assert.rejects(save(store,"1",{deadline:"2026-12-30",expected_version:null,expected_seq:2},"test"),{status:409});
  assert.equal(data.deadlines.length,0);
});
test("private and ended are excluded, new public period does not reuse old override",async()=>{
  const data=fixtures();data.deadlines=[{id:"1",posting_id:"1",visibility_seq:1,deadline:"2026-12-30"}];
  for(const visibility of ["private","ended"]){
    data.visibility[2]={posting_id:"1",seq:2,visibility,effective_date:"2026-12-17"};
    assert.equal((await rowsOf(data,"2026-12-19")).some(x=>x.id==="1"),false);
  }
  data.visibility.push({posting_id:"1",seq:3,visibility:"public",effective_date:"2026-12-19"});
  const r=(await rowsOf(data,"2026-12-19")).find(x=>x.id==="1");
  assert.equal(r.deadline,"2027-01-19");assert.equal(r.version,null);
});

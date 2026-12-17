import {useState,useRef,useEffect,useLayoutEffect} from "react";
import {createPortal} from "react-dom";
import {apiFetch} from "../api";
import {capture,paint,number,jpeg} from "./capture";
import "./feedback.css";

const tools=[["丸","◯"],["線","╱"],["矢印","↗"],["×","×"],["隠す","■"]];
const clamp=v=>Math.max(0,Math.min(1,v));
const pages={"":"ダッシュボード",jobs:"求人一覧",vacancies:"募集案件","job-marketing":"求人分析",expenses:"採用経費",stats:"統計",register:"新規受付",candidates:"応募者一覧"};
function context(){
  const [,section,id]=location.pathname.split("/");
  const tab=document.querySelector('[role=tab][aria-selected=true]')?.innerText.trim();
  const search=new URLSearchParams(location.search), safe=new URLSearchParams();
  for(const key of ["scope","revision","posting","vacancy","category","tab","sw","rev"])
    if(/^(?:[vpc]?\d{1,12}|month|plan|revision|\d{4}-\d\d-\d\d)$/.test(search.get(key)||"")) safe.set(key,search.get(key));
  return {page:(pages[section]||"採用管理")+(id?" 詳細":""),path:location.pathname+(safe.size?"?"+safe:""),
    tab:["月別推移","無料・有料","原稿更新","公開中","非公開","すべて"].includes(tab)?tab:"",
    modal:!!document.querySelector('dialog[open],[role=dialog],[aria-modal=true]'),
    size:innerWidth+"×"+innerHeight, device:navigator.maxTouchPoints>0?"タッチ対応":"PC"};
}

export default function Feedback(){
  const [draft,setDraft]=useState(null),[host,setHost]=useState(document.body);
  const [notice,setNotice]=useState("");
  const [enabled,enable]=useState(false);
  useEffect(()=>{
    let live=true;
    apiFetch("/api/feedback/status").then(r=>r.ok?r.json():null).then(s=>{if(live&&s?.enabled)enable(true)}).catch(()=>{});
    return ()=>{live=false};
  },[]);
  useEffect(()=>{
    const sync=()=>setHost([...document.querySelectorAll("dialog[open]:not([data-feedback])")].at(-1)||document.body);
    const observer=new MutationObserver(sync);
    observer.observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:["open"]});
    sync();return ()=>observer.disconnect();
  },[]);
  useEffect(()=>{if(notice){const t=setTimeout(()=>setNotice(""),5000);return ()=>clearTimeout(t)}},[notice]);
  if(!enabled)return null;
  function open(e){
    e.stopPropagation();
    const info=context();
    let shot;
    try{shot=capture()}catch{shot=null}
    setDraft({info,shot,key:crypto.randomUUID()});setNotice("");
  }
  return <>
    {!draft && createPortal(<div className="fb-anchor" data-feedback="" onClick={e=>e.stopPropagation()}>
      {notice && <span role="status">{notice}</span>}
      <button type="button" className="fb-help" aria-label="この画面について質問する" title="質問・改善要望" onClick={open}>？</button>
    </div>,host)}
    {draft && createPortal(<Editor draft={draft} close={msg=>{setDraft(null);setNotice(msg)}}/>,document.body)}
  </>;
}
function Editor({draft,close}){
  const dialog=useRef(null),canvas=useRef(null),drag=useRef(null),seq=useRef(0);
  const [attached,attach]=useState(false),[tool,choose]=useState("丸"),[marks,set]=useState([]);
  const [type,kind]=useState("指定なし"),[text,write]=useState(""),[active,select]=useState(null);
  const [busy,pending]=useState(false),[error,warn]=useState(""),[review,reviewing]=useState(false);
  const [confirmed,confirm]=useState(false);
  useLayoutEffect(()=>{
    const box=dialog.current?.querySelector(".fb-notes");
    const note=box?.querySelector('[data-note="'+active+'"]');
    if(!review&&note&&box.scrollHeight>box.clientHeight) {
      const a=note.getBoundingClientRect(), b=box.getBoundingClientRect();
      if(a.bottom>b.bottom)box.scrollTop+=a.bottom-b.bottom;
      if(a.top<b.top)box.scrollTop-=b.top-a.top;
    }
  },[active,review]);
  const notes=marks.filter(m=>m.tool!=="隠す");
  useEffect(()=>{
    const el=dialog.current;el.showModal();
    return ()=>el.close();
  },[]);
  useLayoutEffect(()=>{if(attached)paint(canvas.current,draft.shot,marks,review?null:active)},[marks,attached,active,review,draft]);
  function point(e){
    const b=e.currentTarget.getBoundingClientRect();
    return {u:clamp((e.clientX-b.left)/b.width),v:clamp((e.clientY-b.top)/b.height)};
  }
  function start(e){
    if(review||busy||drag.current||e.button!==0||!e.isPrimary)return;
    if(marks.length>=30 || (tool!=="隠す"&&notes.length>=20)){warn("番号は20件、黒塗りを含めて30件までです。");return}
    warn("");confirm(false);
    const {u,v}=point(e),id=++seq.current;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current={id,p:e.pointerId,u,v};
    const line=tool==="線"||tool==="矢印",rect=e.currentTarget.getBoundingClientRect();
    const dx=Math.min(.16,42/rect.width),dy=Math.min(.16,25/rect.height);
    const m=line?{x:clamp(u-2*dx),y:clamp(v+(tool==="矢印"?2*dy:0)),u,v}
      :{x:clamp(u-dx),y:clamp(v-dy),u:clamp(u+dx),v:clamp(v+dy)};
    if(line&&u<2*dx)m.x=clamp(u+2*dx);
    set(prev=>[...prev,{...m,id,tool,note:""}]);select(id);
  }
  function move(e){
    const d=drag.current;if(!d||d.p!==e.pointerId)return;
    const {u,v}=point(e);
    if(Math.hypot(u-d.u,v-d.v)<.01)return;
    set(prev=>prev.map(m=>m.id===d.id?{...m,x:d.u,y:d.v,u,v}:m));
  }
  function remove(id){set(prev=>prev.filter(m=>m.id!==id));select(null);confirm(false)}
  function cancel(){
    if(busy)return;
    if((text||marks.length)&&!window.confirm("入力した内容を破棄しますか？"))return;
    close("");
  }
  async function submit(){
    if(busy||!review||(attached&&!confirmed))return;
    pending(true);warn("");
    try{
      const payload={...draft.info,key:draft.key,type,text:text.trim(),
        notes:notes.map(m=>({tool:m.tool,note:m.note.trim()})),image:attached?jpeg(draft.shot,marks):null};
      const res=await apiFetch("/api/feedback",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)});
      const data=await res.json();
      if(!res.ok||!data.id)throw Error(data.error||"受付を確認できません。");
      close((data.preview?"練習用・メール送信なし　":"")+"受付番号 #"+data.id+" で受け付けました");
    }catch(e){warn(e.message.startsWith("画像")?e.message:"受付を確認できません。入力内容は残っています。再送してください。");pending(false)}
  }
  return <dialog data-feedback="" ref={dialog} className={"fb-panel"+(attached?" fb-wide":"")} aria-label="質問・改善要望"
    onCancel={e=>{e.preventDefault();cancel()}} onKeyDown={e=>e.stopPropagation()}>
    <header><div><b>{review?"送信内容の確認":"質問・改善要望"}</b><small>{draft.info.page}{"　"}{draft.info.tab}</small></div>
      <button type="button" aria-label="閉じる" disabled={busy} onClick={cancel}>×</button></header>
    <div className="fb-body">
      {attached && <section>
        {!review&&<div className="fb-tools">{tools.map(([key,icon])=><button key={key} onClick={()=>choose(key)} aria-pressed={tool===key}>
          <strong>{icon}</strong>{key==="×"?"バツ":key}</button>)}
          <button disabled={!marks.length} onClick={()=>remove(marks.at(-1).id)}>↶ 戻す</button>
          <button onClick={()=>{if(!marks.length||window.confirm("画像と番号別のコメントを削除しますか？")){set([]);attach(false);confirm(false)}}}>画像を外す</button></div>}
        <canvas aria-label="画面のプレビュー" ref={canvas} onPointerDown={start} onPointerMove={move}
          onPointerUp={e=>{if(drag.current?.p===e.pointerId){move(e);drag.current=null}}}
          onLostPointerCapture={()=>{drag.current=null}} className={review?"":"fb-draw"}/>
        {!review&&<small>クリックで配置、ドラッグで大きさを指定。個人情報は「隠す」で黒塗りにできます。</small>}
      </section>}
      <section className="fb-notes">
        {!attached&&!review&&<button disabled={!draft.shot} onClick={()=>attach(true)}>{draft.shot?"＋ この画面を添付して書き込む":"画像を取得できませんでした"}</button>}
        <label>種類<select disabled={review} value={type} onChange={e=>kind(e.target.value)}>{["指定なし","操作方法","不具合","改善要望","その他"].map(t=><option key={t}>{t}</option>)}</select></label>
        {notes.map((m,i)=><div data-note={m.id} key={m.id} className={active===m.id&&!review?"fb-selected":""}>
          <div className="fb-row"><b>{number(i)} {m.tool}</b>{!review&&<button onClick={()=>remove(m.id)} aria-label={number(i)+"を削除"}>削除</button>}</div>
          <textarea aria-label={number(i)+"の内容"} maxLength={500} placeholder={number(i)+" ここをどうしたいですか？"} readOnly={review} value={m.note}
            onFocus={()=>select(m.id)} onChange={e=>set(prev=>prev.map(a=>a.id===m.id?{...a,note:e.target.value}:a))}/>
        </div>)}
        {(!review||text)&&<label>{notes.length?"補足（任意）":"内容"}<textarea readOnly={review} rows={notes.length?2:4} placeholder="困ったことや、変えてほしいこと" maxLength={2000} value={text} onChange={e=>write(e.target.value)}/></label>}
        {review&&attached&&<label><input type="checkbox" disabled={busy} checked={confirmed} onChange={e=>confirm(e.target.checked)}/> 画像に個人情報が残っていないことを確認しました</label>}
      </section>
    </div>
    {error&&<p role="alert">{error}</p>}
    <footer><small style={{marginRight:"auto"}}>個人情報は記入しないでください</small><button disabled={busy} onClick={()=>review?reviewing(false):cancel()}>{review?"編集に戻る":"キャンセル"}</button>
      {review?<button className="fb-main" disabled={busy||(attached&&!confirmed)} onClick={submit}>{busy?"送信中…":"送信する"}</button>:
        <button className="fb-main" disabled={notes.length?notes.some(m=>!m.note.trim()):!text.trim()} onClick={()=>{reviewing(true);warn("")}}>内容を確認</button>}</footer>
  </dialog>
}

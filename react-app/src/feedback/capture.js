// Only render the app viewport. Never request access to the desktop or other tabs.
const labels = new Set(("応募者一覧 新規受付 応募者詳細 応募者情報 氏名 お名前 フリガナ 性別 年齢 生年月日 住所 電話番号 メールアドレス メール 連絡先 職種 希望職種 求人 選考状況 選考履歴 履歴書 面接 面接日 内定 入社予定日 受付日 受付日順 受付 応募日 応募経路 備考 担当者 最終更新日 検索 詳細 編集 戻る 登録 更新 変更 追加 削除 取消 印刷 保存 保存する 閉じる キャンセル 個人 協力業者 すべて 選考中 選考終了 求人一覧 求人分析 募集案件 ログアウト 連絡履歴 ダッシュボード 採用経費 統計ダッシュボード 操作 状態 対応状況 新規 名前 選考を更新").split(" "));
const sensitive = /@|(?:\d[ ー()（）+-]*){9}|〒|https?:|[都道府県].{0,12}[市区町村]/;
export function capture() {
  const w = innerWidth, h = innerHeight;
  const strict = !/^\/(job-marketing|jobs|vacancies)(\/\d+)?$/.test(location.pathname)
    || !!document.querySelector("dialog[open], [role=dialog], [aria-modal=true]");
  const scale = Math.min(2, 1920/w, 1920/h);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(w*scale); canvas.height = Math.round(h*scale);
  const ctx = canvas.getContext("2d");
  ctx.scale(scale,scale);
  ctx.fillStyle = "#fff"; ctx.fillRect(0,0,w,h);
  const block = (r, color = "#b7c5d4") => {
    ctx.fillStyle = color; ctx.fillRect(r.x,r.y,r.width,r.height);
  };
  function draw(el) {
    if (el.matches("script,style,template,link,[data-feedback],dialog:not([open])")) return;
    const s = getComputedStyle(el), r = el.getBoundingClientRect();
    if (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) === 0) return;
    const visible = r.bottom>0 && r.top<h && r.right>0 && r.left<w;
    const clip = s.overflowX!=="visible" || s.overflowY!=="visible";
    if (!visible && clip) return;
    ctx.save();
    ctx.globalAlpha *= Number(s.opacity);
    if (visible) {
      const border = parseFloat(s.borderTopWidth);
      ctx.beginPath(); ctx.roundRect(r.x,r.y,r.width,r.height,Math.min(parseFloat(s.borderTopLeftRadius)||0,24));
      ctx.fillStyle=s.backgroundColor; ctx.fill();
      if (border) { ctx.strokeStyle=s.borderTopColor; ctx.lineWidth=border; ctx.stroke(); }
      if (parseFloat(s.borderBottomWidth) && !border) block({x:r.x,y:r.bottom-1,width:r.width,height:1},s.borderBottomColor);
    }
    if (clip) { ctx.beginPath(); ctx.rect(r.x,r.y,r.width,r.height); ctx.clip(); }
    if (el.matches("input,textarea,select,img,canvas,video,svg,iframe,[contenteditable=true],[data-private]")) {
      if (visible) block(r,"#cad4df");
      ctx.restore(); return;
    }
    for (const node of el.childNodes) {
      if (node.nodeType===1) { draw(node); continue; }
      if (!visible || node.nodeType!==3 || !node.data.trim()) continue;
      const text = node.data.trim(), range = document.createRange();
      range.selectNodeContents(node);
      const rects = [...range.getClientRects()];
      const safe = labels.has(text) || (!strict && !sensitive.test(text) && text.length<=42 &&
        !el.closest("pre,article,[role=dialog],.jp-history,details") && !/応募者|氏名|住所|電話|メール/.test(text));
      ctx.font = [s.fontWeight,s.fontSize,s.fontFamily].join(" ");
      ctx.textBaseline="middle";
      for (const box of rects) {
        if (!safe || rects.length>1) block(box);
        else { ctx.fillStyle=s.color;ctx.fillText(text,box.x,box.y+box.height/2,box.width); }
      }
    }
    ctx.restore();
  }
  draw(document.body);
  return canvas;
}

export const number = i => String.fromCodePoint(0x2460+i);
export function paint(canvas, source, shapes, selected=null) {
  if (!canvas || !source) return;
  canvas.width=source.width; canvas.height=source.height;
  const c=canvas.getContext("2d"), w=canvas.width,h=canvas.height;
  c.drawImage(source,0,0);
  const unit=Math.max(1,Math.min(w/650,h/390)), rad=11*unit;
  for (const m of shapes.filter(m=>m.tool==="隠す")) {
    c.fillStyle="#101820";c.fillRect(m.x*w,m.y*h,(m.u-m.x)*w,(m.v-m.y)*h);
  }
  shapes.filter(m=>m.tool!=="隠す").forEach((m,i)=>{
    const x=m.x*w,y=m.y*h,u=m.u*w,v=m.v*h;
    c.save(); c.lineCap="round"; c.lineJoin="round";
    c.strokeStyle="#db1629";c.lineWidth=2.7*unit;
    if(selected===m.id){c.shadowColor="#e3272a88";c.shadowBlur=8;}
    c.beginPath();
    if(m.tool==="丸") c.ellipse((x+u)/2,(y+v)/2,Math.abs(u-x)/2,Math.abs(v-y)/2,0,0,2*Math.PI);
    else {
      c.moveTo(x,y);c.lineTo(u,v);
      if(m.tool==="×"){c.moveTo(x,v);c.lineTo(u,y);}
      if(m.tool==="矢印"){
        const a=Math.atan2(v-y,u-x),len=Math.min(Math.hypot(v-y,u-x)*.48,15*unit);
        for(const d of [-.5,.5]){c.moveTo(u,v);c.lineTo(u-len*Math.cos(a+d),v-len*Math.sin(a+d));}
      }
    }
    c.stroke();
    const bx=Math.max(rad+2,Math.min(w-rad-2,x)),by=Math.max(rad+2,Math.min(h-rad-2,y));
    c.beginPath();c.arc(bx,by,rad,0,7);c.fillStyle="#cd1123";c.fill();
    c.strokeStyle="#fff";c.lineWidth=1.5*unit;c.stroke();
    c.fillStyle="white";c.font="bold "+(14*unit)+"px Arial";c.textAlign="center";c.textBaseline="middle";
    c.fillText(String(i+1),bx,by+unit*.6);c.restore();
  });
}

export function jpeg(source, shapes) {
  const out=document.createElement("canvas");
  paint(out,source,shapes);
  for (const q of [.88,.76,.6,.45]) {
    const data=out.toDataURL("image/jpeg",q);
    if(data.length < 880000 && data.startsWith("data:image/jpeg;base64,"))return data;
  }
  throw Error("画像が大きすぎます。画像を外して送信してください。");
}

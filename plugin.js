export const inject = ["react", "relay", "pages"];

const size = 24;
const accepted = "image/png,image/gif,image/jpeg,image/webp";
const suggest = name => name.replace(/\.[^.]+$/, "").toLowerCase()
  .replace(/[^a-z0-9_-]+/g,"_").replace(/^[_-]+|[_-]+$/g,"").slice(0,64);
const capable = api => api?.addSupportsNoReplace === true && api.add && api.upload;
const ready = catalog => catalog.status === "ready" && !catalog.error;
const taken = catalog => new Set([...catalog.entries,...catalog.mine].map(e => e.shortcode.toLowerCase()));
const field = {border:"1px solid #8887",padding:"8px 10px",borderRadius:8,
  background:"transparent",font:"inherit",color:"inherit",minWidth:0};
const line = {display:"flex",flexWrap:"wrap",alignItems:"center",gap:10};

// Keep the original compressed pixels and APNG frames. Buzz rejects metadata.
async function prepare(file) {
  if (file.type !== "image/png") return file;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const view = new DataView(bytes.buffer);
  if (view.getUint32(0)!==0x89504e47 || view.getUint32(4)!==0x0d0a1a0a)
    throw Error("Invalid PNG");
  const keep = new Set(["IHDR","PLTE","IDAT","IEND","tRNS","acTL","fcTL","fdAT"]);
  const parts = [bytes.slice(0,8)];
  for (let i=8; i+12<=bytes.length;) {
    const end = i+12+view.getUint32(i);
    if (end>bytes.length) throw Error("Truncated PNG");
    const type = String.fromCharCode(...bytes.subarray(i+4,i+8));
    if (keep.has(type)) parts.push(bytes.slice(i,end));
    if (type==="IEND") return new File(parts,file.name,{type:file.type});
    i=end;
  }
  throw Error("Missing PNG end");
}

export function apply(ctx) {
  const R = ctx.react, h = R.createElement;
  const button = (label, onClick, disabled=false, primary=false) =>
    h("button",{type:"button",disabled,onClick,style:{...field,
      cursor:disabled?"default":"pointer",opacity:disabled ? .48 : 1,
      ...(primary?{background:"#ffae83",color:"#201525",fontWeight:650}:{})}},label);
  const relay = ctx.relay;
  function Preview({file, checked}) {
    const image = R.useRef(null);
    R.useEffect(()=>{
      const url = URL.createObjectURL(file);
      image.current.src = url;
      return ()=>URL.revokeObjectURL(url);
    },[file]);
    return h("img",{ref:image,alt:file.name,width:40,height:40,
      style:{objectFit:"contain"},onLoad:e=>checked(e.target.naturalWidth * e.target.naturalHeight <= 25000000),
      onError:()=>checked(false)});
  }

  function Editor({connection}) {
    const api = connection.session.emoji;
    const catalog = R.useSyncExternalStore(api.subscribe,api.snapshot);
    const [rows,setRows] = R.useState([]), [page,setPage] = R.useState(0);
    const [query,search] = R.useState(""), [busy,running] = R.useState(false);
    const [message,tell] = R.useState(""), [approved,confirm] = R.useState(false);
    const [serial,reset] = R.useState(0);
    const task = R.useRef(null);
    const live = ()=> {
      const now = relay.snapshot();
      return now.status==="ready" && now.session.emoji===api &&
        now.viewer===connection.viewer && now.origin===connection.origin;
    };
    R.useEffect(()=>{
      api.ensure("foreground").catch(()=>tell("Couldn’t load emoji. Refresh the catalog."));
      return ()=>task.current?.abort();
    },[api]);

    function choose(e) {
      const files=Array.from(e.target.files);
      e.target.value="";
      if (!files.length || task.current) return;
      const valid=files.filter(f=>accepted.split(",").includes(f.type) && f.size>0 && f.size<=8*1024*1024);
      setRows(valid.map((file,id)=>({file,id,name:suggest(file.name),selected:true})));
      reset(v=>v+1);setPage(0);search("");confirm(false);
      tell((files.length-valid.length)+" skipped (unsupported, empty or over 8 MiB).");
    }
    const update=(id,patch)=>setRows(old=>old.map(r=>r.id===id?{...r,...patch}:r));
    const filtered=rows.filter(r=>r.file.name.toLowerCase().includes(query.trim().toLowerCase()));
    const slice=filtered.slice(page*size,(page+1)*size);
    const used=taken(catalog);
    const review=slice.map(row=>{
      let reason=row.result;
      if (!reason && !/^[a-z0-9_-]{1,64}$/.test(row.name)) reason="Invalid name";
      if (!reason && used.has(row.name)) reason="Name taken";
      if (!reason && row.valid!==true) reason=row.valid===false?"Invalid image":"Checking…";
      if (!reason && row.selected) used.add(row.name);
      return {...row,reason};
    });
    const selected=review.filter(r=>r.selected && !r.reason);

    const selection=JSON.stringify(selected.map(row=>[row.id,row.name]));
    const confirmed=approved===selection;
    async function publish() {
      if (task.current || !confirmed || !selected.length || !live() || !ready(api.snapshot())) return;
      const ctrl=new AbortController();
      task.current=ctrl;running(true);confirm(false);
      let done=0, skipped=0, reason="";
      try {
        for (const row of selected) {
          if (!live() || ctrl.signal.aborted) {reason="Stopped.";break;}
          const blocked=()=>!ready(api.snapshot()) || taken(api.snapshot()).has(row.name);
          if (blocked()) {skipped++;continue;}
          tell("Publishing "+row.name+" · "+done+" saved");
          let adding=false;
          try {
            const file=await prepare(row.file);
            if (!live() || ctrl.signal.aborted) break;
            const image=await api.upload(file,ctrl.signal);
            if (!live() || ctrl.signal.aborted) {reason="Stopped.";break;}
            if (!image.url || !image.type?.startsWith("image/")) throw Error("Invalid upload");
            if (blocked()) {skipped++;continue;}
            adding=true;
            await api.add(row.name,image.url,{replace:false});
            update(row.id,{result:"Saved",selected:false});done++;
          } catch (error) {
            if (error?.code==="emoji_name_taken") {skipped++;continue;}
            reason=ctrl.signal.aborted?"Stopped.":"Check "+row.name+" in Custom emoji before retrying.";
            if (adding) update(row.id,{result:"Unconfirmed",selected:false});
            break;
          }
        }
      } finally {
        task.current=null;running(false);
        tell(done+" saved · "+skipped+" skipped. "+reason);
      }
    }
    const move=p=>{confirm(false);setPage(p)};
    return h("div",{style:{maxWidth:920,margin:"auto",padding:20,fontSize:14,lineHeight:1.45}},
      h("h2",null,"Emoji Batch"),
      h("p",null,"Share under your account in ",h("strong",null,connection.origin),
        ". Each page is a separate batch. Use images you can share, with any required credits. PNG metadata is removed. Other files may include metadata."),
      h("div",{style:line},
        h("input",{type:"file",multiple:true,accept:accepted,disabled:busy,onChange:choose,
          "aria-label":"Choose emoji files",style:{maxWidth:"100%"}}),
        button("Refresh catalog",()=>{confirm(false);api.refresh().catch(()=>tell("Refresh failed."))},busy)),
      h("p",null,"Choose PNG, animated PNG, GIF, JPEG or WebP files up to 8 MiB each. Names may use letters, numbers, underscores and hyphens."),
      !ready(catalog) && h("p",{role:"alert"},catalog.error || "Loading community emoji…"),
      rows.length>0 && h("div",{style:line},
        h("input",{type:"search",placeholder:"Filter filenames",value:query,disabled:busy,style:field,
          onChange:e=>{search(e.target.value);move(0)}}),
        button("Previous",()=>move(page-1),busy||!page),
        h("span",null,filtered.length?(page*size+1)+"–"+(page*size+slice.length)+" of "+filtered.length:"No matches"),
        button("Next",()=>move(page+1),busy||(page+1)*size>=filtered.length)),
      h("p",{role:"status"},message),
      h("div",{style:{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(min(100%,300px),1fr))",gap:8}},
        review.map(r=>h("div",{key:serial+"-"+r.id,style:{...line,flexWrap:"nowrap",border:"1px solid #8885",borderRadius:12,padding:10}},
          h("input",{type:"checkbox",checked:r.selected&&!r.reason,disabled:busy||!!r.reason,
            "aria-label":"Include "+r.file.name,onChange:e=>{update(r.id,{selected:e.target.checked});confirm(false)}}),
          h(Preview,{file:r.file,checked:valid=>{if(r.valid!==valid)update(r.id,{valid})}}),
          h("div",{style:{flex:1,minWidth:0}},
            h("input",{value:r.name,disabled:busy||!!r.result,"aria-label":"Name for "+r.file.name,
              style:{...field,width:"100%",boxSizing:"border-box"},onChange:e=>{update(r.id,{name:e.target.value.toLowerCase()});confirm(false)}}),
            h("small",{style:{overflowWrap:"anywhere"}},r.reason || r.file.name))))),
      slice.length>0 && h("div",{style:{...line,marginTop:18}},
        busy?button("Stop after current upload",()=>task.current?.abort()):
        h(R.Fragment,null,
          button("Clear selection",()=>{const ids=new Set(slice.map(r=>r.id));setRows(rows.map(r=>ids.has(r.id)?{...r,selected:false}:r));confirm(false)}),
          h("label",null,h("input",{type:"checkbox",checked:confirmed,disabled:!selected.length,
            onChange:e=>confirm(e.target.checked?selection:false)})," I reviewed this page and its names"),
          button("Publish "+selected.length+" emoji",publish,!confirmed||!ready(catalog)||!selected.length,true))),
      h("p",null,"Existing catalog names are skipped. Stopping keeps saved emoji. Check Custom emoji for any unconfirmed saves before reselecting files."));
  }
  function Page() {
    const c=R.useSyncExternalStore(fn=>relay.subscribe(fn),()=>relay.snapshot());
    if(c.status!=="ready"||!c.origin||!c.viewer) return h("p",null,"Connect to a community to upload emoji.");
    if(!capable(c.session.emoji)) return h("p",null,"This session needs emoji upload permission and a Buzz version with duplicate protection.");
    return h(Editor,{key:c.origin+c.viewer+c.generation,connection:c});
  }
  ctx.pages.register({id:"main",title:"Emoji Batch",primary:true,component:Page});
}

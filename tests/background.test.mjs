// node --test tests/background.test.mjs. No Figma access or production relay.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

function plugin() {
  const page = {type:"PAGE",id:"1:1",name:"Test"};
  const nodes = new Map();
  function add(id,parent,type="RECTANGLE") {
    const node = {id,parent,type,visible:true,annotations:[],remove(){
      this.removed=true;
      nodes.delete(id);
    }};
    nodes.set(id,node);
    return node;
  }
  const frame=add("1:2",page,"FRAME"),a=add("1:3",frame),b=add("1:4",frame),other=add("1:5",page);
  const figma={currentPage:page,root:{name:"Test"},showUI(){},on(){},ui:{postMessage(){}},
    clientStorage:{async getAsync(){return "test"}},async getNodeByIdAsync(id){return nodes.get(id)||null}};
  const ctx=vm.createContext({figma,__html__:"",console,setTimeout,clearTimeout,Uint8Array});
  const code=readFileSync(new URL("../src/cursor_mcp_plugin/code.js",import.meta.url),"utf8");
  vm.runInContext(code,ctx);
  const route={channel:"abcdefgh",nonce:"a".repeat(32)};
  figma.ui.onmessage({type:"background-route",route});
  const scope={channel:route.channel,session:route.nonce+"/1:1",frameId:frame.id};
  return {figma,ctx,nodes,frame,a,b,other,scope,add,call:(name,p)=>ctx.handleCommand(name,{...scope,...p})};
}

test("unsupported commands are rejected",async()=>{
  const {call}=plugin();
  await assert.rejects(call("delete_node",{}),/Unsupported command/);
});

test("unsupported types and a stale destination session fail before creation",async()=>{
  const {call,a,figma}=plugin();
  a.type="WIDGET";
  await assert.rejects(call("email_pack",{nodeId:a.id}),/Unsupported/);
  let writes=0;
  figma.createFrame=()=>writes++;
  await assert.rejects(call("email_unpack",{session:"stale"}),/changed/);
  assert.equal(writes,0);
});

test("matching library paint and text keep inheritance without extra setters",async()=>{
  const {ctx,figma,add,frame,call}=plugin();
  const paint={type:"SOLID",color:{r:1,g:0,b:0}};
  const linked={...paint,boundVariables:{color:{type:"VARIABLE_ALIAS",id:"v"}}};
  const font={family:"Rubik",style:"Regular"};
  const master=add("1:10",frame,"COMPONENT");
  const root=add("1:11",frame,"INSTANCE");
  const label=add("1:12",root,"TEXT");
  const writes=[];
  for(const n of [root,label]) Object.defineProperty(n,"fills",{get:()=>[linked],set:()=>writes.push("fills")});
  Object.assign(root,{children:[label],overrides:[],componentProperties:{},width:40,height:24});
  Object.assign(label,{characters:"Old",width:20,height:12,getRangeAllFontNames:()=>[font],
    getStyledTextSegments:()=>[{fontName:font,fills:[linked]}],
    setRangeFills(){writes.push("range fills")},setRangeFontName(){writes.push("font")}});
  Object.assign(master,{key:"main",remote:true,createInstance:()=>root});
  ctx.rememberLibraryComponent(master);
  figma.createFrame=()=>({appendChild(){},remove(){}});
  let loads=0;
  figma.loadFontAsync=async()=>{loads++};
  Object.assign(frame,{children:[],layoutMode:"NONE",insertChild(_,n){this.children.push(n)}});
  const data={id:"2:1",type:"INSTANCE",key:"main",width:40,height:24,overrides:[],
    props:{visible:true,fills:[paint],relativeTransform:[[1,0,0],[0,1,0]]},
    children:[{id:"2:2",type:"TEXT",text:"New",width:20,height:12,children:[],
      props:{visible:true,fills:[paint]},runs:[{start:0,end:3,fontName:font,fills:[paint]}]}]};
  const result=await call("email_unpack",{parentId:frame.id,x:0,y:0,
    bundle:{root:data,images:{},warnings:[],categories:[],count:2}});
  assert.equal(result.verified,true);
  assert.equal(result.linkedInstances.length,1);
  assert.equal(label.characters,"New");
  assert.deepEqual(writes,[]);
  assert.equal(loads,1);
});

test("one REST subtree supplies nested remote keys without changing source nodes",async()=>{
  const {ctx,add,frame,call}=plugin();
  const item=add("1:20",frame,"INSTANCE"),child=add("1:21",item,"INSTANCE");
  item.children=[child];
  let exports=0;
  item.exportAsync=async()=>{exports++;return {
    document:{id:item.id,type:"INSTANCE",componentId:"7:1",children:[{id:child.id,type:"INSTANCE",componentId:"7:2"}]},
    components:{"7:1":{key:"root-key",remote:true},"7:2":{key:"child-key",remote:true}}
  }};
  for(const instance of [item,child]) {
    instance.overrides=[];
    instance.componentProperties={};
    instance.getMainComponentAsync=async()=>{throw Error("unexpected library call")};
  }
  const packed=await call("email_pack",{nodeId:item.id});
  assert.equal(packed.root.key,"root-key");
  assert.equal(packed.root.children[0].key,"child-key");
  assert.equal(exports,1);
  assert.equal(item.children[0],child);
  assert.equal(item.removed,undefined);
});

test("raw reads keep hidden vectors, scope and original fill bytes",async()=>{
  const {call,figma,frame,a}=plugin();
  frame.children=[a];
  a.visible=false; a.type="VECTOR";
  const raw={document:{id:frame.id,children:[{id:a.id,visible:false,type:a.type}]},components:{}};
  frame.exportAsync=async settings=>{assert.equal(settings.format,"JSON_REST_V1");return raw};
  assert.equal(await call("get_full_node_data",{nodeId:frame.id}),raw);
  await assert.rejects(call("get_full_node_data",{nodeId:frame.id,session:"stale"}));
  a.fills=[{type:"SOLID"},{type:"IMAGE",imageHash:"abc"}];
  figma.getImageByHash=hash=>({getBytesAsync:async()=>Buffer.from(hash)});
  figma.base64Encode=bytes=>Buffer.from(bytes).toString("base64");
  await assert.rejects(call("get_original_image",{nodeId:a.id}));
  assert.equal((await call("get_original_image",{nodeId:a.id,fillIndex:1})).imageData,"YWJj");
  figma.skipInvisibleInstanceChildren=true;
  const tree=await call("get_email_structure",{nodeId:frame.id,idsOnly:true});
  assert.equal(tree.layers[1].visible,false);
  assert.equal(figma.skipInvisibleInstanceChildren,true);
});

test("export forwards exact formats, order and raster scale",async()=>{
  const {call,figma,a}=plugin();
  figma.base64Encode=bytes=>Buffer.from(bytes).toString("base64");
  const actual=[];
  a.exportAsync=async s=>{actual.push(s);return Buffer.from("ok")};
  const items=["JPG","PNG","SVG","PDF"].map(format=>({nodeId:a.id,format,scale:2}));
  const r=await call("export_email_assets",{items});
  assert.deepEqual(actual.map(s=>s.format),items.map(i=>i.format));
  assert.deepEqual(actual.map(s=>s.constraint?.value),[2,2,undefined,undefined]);
  assert.equal(r.images[0].mimeType,"image/jpeg");
  await assert.rejects(call("export_multiple_nodes",{items:Array(17).fill(items[0])}));
});

test("font runs, URLs, variables and structural differences are read without writes",async()=>{
  const {call,figma,a,b}=plugin();
  a.type="TEXT";a.characters="Hello";
  a.annotations=[{label:"https://example.com/a"}];
  a.getStyledTextSegments=()=>[{fontName:{family:"Rubik",style:"Bold"},hyperlink:{type:"URL",value:"https://example.com/b"}}];
  a.boundVariables={fills:[{type:"VARIABLE_ALIAS",id:"v"}]};
  figma.variables={getVariableByIdAsync:async id=>({id,name:"Text",valuesByMode:{day:1}})};
  assert.equal((await call("get_fonts",{nodeId:a.id})).fonts[0].style,"Bold");
  assert.equal((await call("get_all_links",{nodeId:a.id})).links.length,2);
  assert.equal((await call("get_design_variables",{nodeId:a.id})).variables[0].name,"Text");
  for (const n of [a,b]) n.exportAsync=async()=>({document:{id:n.id,type:n.type}});
  const r=await call("compare_frames",{nodeId:a.id,otherNodeId:b.id});
  assert.equal(r.changes[0].fields[0],"type");
});

test("batch preflight checks route, frame, locks, supported ops, size and conflicting properties",async()=>{
  const {call,a,b,other}=plugin();
  const first={op:"visible",nodeId:a.id,visible:false};
  b.locked=true;
  const apply=(changes,p={})=>call("apply_frame_changes",{changes,...p});
  for(const nodeId of [a.id,b.id,other.id,"1:99"])
    await assert.rejects(apply([first,{...first,nodeId}]));
  await assert.rejects(apply([first],{session:"stale"}));
  await assert.rejects(apply([first,{op:"delete",nodeId:a.id}]));
  await assert.rejects(apply(Array(101).fill(first)));
  assert.equal(a.visible,true);
  assert.equal((await call("probe_node",{nodeId:a.id})).present,true);
  assert.equal((await call("probe_node",{nodeId:"5:6"})).present,false);
});

test("one request verifies text, hidden layer, image, rename and transparent fill",async()=>{
  const {figma,call,a,b,frame,add}=plugin();
  const t=add("1:8",frame,"TEXT");
  t.fontName={family:"A",style:"Regular"};
  figma.loadFontAsync=async font=>assert.equal(font,t.fontName);
  a.fills=[{type:"IMAGE",imageHash:"test",scaleMode:"FIT"}]; b.fills=[];
  const changes=[{op:"image",nodeId:b.id,sourceId:a.id},{op:"visible",nodeId:b.id,visible:false},
    {op:"rename",nodeId:b.id,name:"batch"},{op:"text",nodeId:t.id,text:"Тест"},
    {op:"fill",nodeId:a.id,r:0,b:0,g:1,a:0}];
  const r=await call("apply_frame_changes",{changes});
  assert.equal(r.verified,true);assert.equal(r.results.length,5);
  assert.equal(b.name,"batch");assert.equal(b.visible,false);assert.equal(t.characters,"Тест");
  assert.equal(b.fills[0].imageHash,"test");assert.equal(a.fills[0].opacity,0);
  assert.equal(figma.skipInvisibleInstanceChildren,undefined);
});

test("batch reports the completed prefix and stops on a failed assignment",async()=>{
  const {call,a,b,frame}=plugin();
  Object.defineProperty(b,"name",{get:()=>"old",set:()=>{}});
  const changes=[a,b,frame].map(n=>({op:"rename",nodeId:n.id,name:"new"}));
  const result=await call("apply_frame_changes",{changes});
  assert.equal(result.verified,false);assert.equal(result.failedIndex,1);
  assert.equal(result.results.length,1);assert.equal(a.name,"new");assert.equal(frame.name,undefined);
});

test("exports overlap in groups of at most four, with deterministic output order",async()=>{
  const {figma,call,frame,add}=plugin();
  figma.base64Encode=bytes=>Buffer.from(bytes).toString("base64");
  let active=0,peak=0;
  const items=Array.from({length:9},(_,i)=>{
    const node=add("1:"+(20+i),frame);
    node.exportAsync=async()=>{
      active++;
      peak=Math.max(peak,active);
      await new Promise(resolve=>setTimeout(resolve,i%4===0 ? 10 : 1));
      active--;
      return Buffer.from(node.id);
    };
    return {nodeId:node.id,format:"PNG",scale:2};
  });
  const result=await call("export_email_assets",{items});
  assert.equal(peak,4);
  assert.deepEqual(Array.from(result.images,x=>Buffer.from(x.imageData,"base64").toString()),items.map(x=>x.nodeId));
});

test("incomplete or stale render state cannot populate the cache",async()=>{
  const {call,figma,frame,a}=plugin();
  frame.children=[a];
  const p={stateOnly:true,items:[{nodeId:frame.id,format:"JPG",scale:2}]};
  figma.skipInvisibleInstanceChildren=true;
  frame.exportAsync=async()=>({document:{id:frame.id}});
  await assert.rejects(call("export_email_assets",p),/Incomplete export state/);
  assert.equal(figma.skipInvisibleInstanceChildren,true);
  frame.exportAsync=async()=>({document:{id:frame.id,children:[{id:a.id,visible:false}]}});
  const result=await call("export_email_assets",p);
  assert.equal(result.states[0].document.children[0].visible,false);
  assert.equal(figma.skipInvisibleInstanceChildren,true);
  await assert.rejects(call("export_email_assets",{...p,session:"wrong"}));
});

test("local photo batches preserve operation order and reject mixed sources",async()=>{
  const {preparePhotos}=await import("../src/talk_to_figma_mcp/photos.mjs");
  const {fileURLToPath}=await import("node:url");
  const imagePath=fileURLToPath(import.meta.url);
  const a={op:"image",nodeId:"1:2",imagePath};
  await assert.rejects(preparePhotos([a]),/Invalid photo/);
  await assert.rejects(preparePhotos([{...a,sourceId:"1:3"}]),/one image source/);
  await assert.rejects(preparePhotos([{...a,imagePath:"file.png"}]),/absolute local/);
  const items=[{op:"visible",visible:false,nodeId:"1:3"},{op:"image",sourceId:"1:4",nodeId:"1:2"}];
  assert.deepEqual(await preparePhotos(items),items);
});

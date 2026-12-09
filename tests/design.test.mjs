import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import vm from "node:vm";
import {z} from "zod";
import {registerDesignTools} from "../src/talk_to_figma_mcp/design.mjs";
import {preparePhotos} from "../src/talk_to_figma_mcp/photos.mjs";

function harness(write=true) {
  const page={type:"PAGE",id:"1:1",name:"Page",children:[],selection:[],loadAsync:async()=>{},
    findAllWithCriteria:()=>Array.from(nodes.values()).filter(n=>n.type==="COMPONENT")};
  const nodes=new Map([[page.id,page]]);
  let index=1;
  function insertChild(i,n) {
    if(n.parent)n.parent.children=n.parent.children.filter(a=>a!==n);
    n.parent=this;
    this.children.splice(i,0,n);
  }
  function appendChild(n){this.insertChild(this.children.length,n);}
  Object.assign(page,{appendChild,insertChild});
  function add(type,parent=page) {
    const n={id:"1:"+(++index),type,x:0,y:0,name:type,annotations:[],width:100,height:100,children:[],
      layoutMode:"NONE",paddingLeft:0,paddingTop:0,paddingBottom:0,paddingRight:0,itemSpacing:0,
      layoutSizingHorizontal:"FIXED",layoutSizingVertical:"FIXED",primaryAxisAlignItems:"MIN",counterAxisAlignItems:"MIN",
      visible:true,fills:[],strokes:[],strokeWeight:1,cornerRadius:0,appendChild,insertChild,
      resize(w,h){this.width=w;this.height=h;},resizeWithoutConstraints(w,h){this.resize(w,h);},
      clone(){const copy=add(type,this.parent);copy.name=this.name;copy.text={fontName:"Inter",characters:""};return copy;},
      remove(){this.removed=true;nodes.delete(this.id);this.parent.children=this.parent.children.filter(a=>a!==this);}};
    nodes.set(n.id,n);parent.appendChild(n);return n;
  }
  const frame=add("FRAME"), rect=add("RECTANGLE",frame),other=add("FRAME");
  const messages=[];
  const figma={currentPage:page,root:{name:"Sample",children:[page]},ui:{postMessage:m=>messages.push(m)},
    showUI(){},getNodeByIdAsync:async id=>nodes.get(id),loadFontAsync:async()=>{},
    createFrame:()=>add("FRAME"),createSection:()=>add("SECTION"),createRectangle:()=>add("RECTANGLE"),
    createText:()=>add("TEXT"),createPage:()=>({id:"9:1"}),viewport:{scrollAndZoomIntoView(){}},
    createImage:()=>({hash:"photo"}),base64Decode:()=>new Uint8Array([0])};
  for(const name of ["Paint","Text","Effect","Grid"])figma["getLocal"+name+"StylesAsync"]=async()=>[{id:"s:1",name}];
  const ctx=vm.createContext({figma,__html__:"",console,setTimeout,clearTimeout,Uint8Array});
  vm.runInContext(readFileSync(new URL("../src/cursor_mcp_plugin/code.js",import.meta.url),"utf8"),ctx);
  const channel="aaaaaaaa",nonce="b".repeat(32);
  figma.ui.onmessage({type:"background-route",route:{channel,nonce}});
  const scope={channel,session:nonce+"/"+page.id,frameId:frame.id};
  const tools=new Map(),id=z.string().regex(/^\d+:\d+$/);
  registerDesignTools({write,id,preparePhotos,route:{channel:z.string(),session:z.string()},
    tool:(name,description,schema,fn)=>tools.set(name,p=>fn(z.object(schema).parse(p))),
    send:(cmd,p)=>ctx.handleCommand(cmd,p)});
  const call=async (name,p={})=>tools.get(name)({...scope,...p});
  const batch=(changes,frameId=frame.id)=>call("apply_frame_changes",{frameId,changes});
  const approve=async accepted=>{
    await new Promise(resolve=>setImmediate(resolve));
    const msg=messages.at(-1);assert.equal(msg.type,"confirm-removal");
    await figma.ui.onmessage({type:"removal-decision",token:msg.token,accepted});
    return msg.summary;
  };
  return {page,frame,rect,other,figma,ctx,nodes,add,call,batch,tools,approve};
}

test("read-only mode excludes design mutations and reads the selection and exact page",async()=>{
  const {tools,call,rect,page,ctx}=harness(false);
  assert.equal(tools.size,14);
  assert.equal(tools.has("create_frame"),false);
  page.selection=[rect];
  assert.equal((await call("read_my_design")).selection[0].id,rect.id);
  assert.equal((await call("get_selection")).selection.length,1);
  assert.equal((await call("get_document_info")).pageId,page.id);
  assert.equal((await call("get_styles")).Text[0].name,"Text");
  assert.equal((await call("get_node_snapshot",{nodeId:rect.id})).id,rect.id);
  await assert.rejects(call("get_node_info",{nodeId:rect.id,session:"stale"}));
  await assert.rejects(ctx.handleCommand("design_read",{...ctx.channelContext(),action:"create_page"}));
});

test("one page-scoped packet creates and styles a design and uses earlier IDs",async()=>{
  const {batch,page,nodes,call}=harness();
  const result=await batch([
    {op:"create_section",as:"section",name:"Launch",width:800,height:600},
    {op:"create_frame",parentId:"$section",as:"hero",x:20,y:10,name:"Hero",width:640,height:320},
    {op:"create_rectangle",parentId:"$hero",as:"pic",width:160,height:120},
    {op:"image",nodeId:"$pic",imageBase64:"AA=="},
    {op:"create_text",as:"title",parentId:"$hero",text:"Sale",fontSize:24},
    {op:"move",nodeId:"$title",x:24,y:88},
    {op:"resize",nodeId:"$pic",width:180,height:140},
    {op:"stroke",nodeId:"$pic",r:1,b:0,g:0,weight:3},
    {op:"radius",nodeId:"$pic",radius:8},
    {op:"clone",nodeId:"$pic",as:"extra",parentId:"$hero",x:200,y:15},
    {op:"annotation",nodeId:"$title",label:"Review"}
  ],page.id);
  assert.equal(result.verified,true,result.error);assert.equal(result.results.length,11);
  const hero=nodes.get(result.ids.$hero),pic=nodes.get(result.ids.$pic),title=nodes.get(result.ids.$title);
  assert.equal(title.parent,hero);assert.equal(title.characters,"Sale");assert.equal(title.y,88);
  assert.equal(pic.width,180);assert.equal(pic.fills[0].imageHash,"photo");assert.equal(pic.cornerRadius,8);
  assert.equal(pic.strokeWeight,3);assert.equal(nodes.get(result.ids.$extra).x,200);
  assert.equal((await call("get_annotations",{nodeId:hero.id})).nodes[0].id,title.id);
  assert.equal((await call("scan_text_nodes",{nodeId:hero.id})).nodes[0].characters,"Sale");
  assert.equal((await call("scan_nodes_by_types",{types:["FRAME"]})).nodes.length,3);
});

test("standalone tools share the batch path, including auto layout and ordering",async()=>{
  const {frame,rect,nodes,call,batch}=harness();
  const nodeId=(await call("create_frame",{name:"Stack",width:200,height:200})).nodeId;
  const n=nodes.get(nodeId);
  assert.equal(n.parent,frame);
  const r=await batch([{op:"layout",nodeId,mode:"VERTICAL"},{op:"padding",nodeId,left:1,right:2,top:3,bottom:4},
    {op:"spacing",nodeId,spacing:10},{op:"align",nodeId,primary:"CENTER",counter:"MAX"},
    {op:"sizing",nodeId,horizontal:"FIXED",vertical:"HUG"},{op:"parent",nodeId:rect.id,parentId:nodeId,index:0}]);
  assert.ok(r.verified,r.error);assert.equal(n.layoutMode,"VERTICAL");assert.equal(n.paddingBottom,4);
  assert.equal(n.itemSpacing,10);assert.equal(n.counterAxisAlignItems,"MAX");assert.equal(n.layoutSizingVertical,"HUG");
  assert.equal(n.children[0],rect);
  const move=await call("move_node",{nodeId:rect.id,x:2,y:4});
  assert.equal(move.verified,false);assert.equal(rect.x,0);
  assert.equal((await call("set_selections",{nodeIds:[nodeId]})).nodes[0].id,nodeId);
  assert.equal((await call("create_page",{name:"Layouts"})).name,"Layouts");
});

test("100 ordered operations create and style 50 new layers",async()=>{
  const {batch,nodes}=harness();
  const packet=Array.from({length:50},(_,i)=>[
    {op:"create_rectangle",as:"card"+i,width:100,height:100},
    {op:"move",nodeId:"$card"+i,x:i*110,y:0}
  ]).flat();
  const result=await batch(packet);
  assert.equal(result.verified,true,result.error);
  assert.equal(result.results.length,100);
  for(let i=0;i<50;i++)assert.equal(nodes.get(result.ids['$card'+i]).x,i*110);
});

test("unknown aliases, locks, cross-frame targets and destructive batch op fail before mutation",async()=>{
  const {frame,rect,page,batch,other}=harness();
  const first={op:"rename",nodeId:rect.id,name:"Changed"};
  for(const bad of [{op:"move",nodeId:"$later",x:0,y:0},{op:"resize",nodeId:other.id,width:1,height:2},
    {op:"parent",nodeId:rect.id,parentId:other.id},{op:"delete",nodeId:rect.id},{op:"layout",nodeId:rect.id,mode:"BAD"}])
    await assert.rejects(batch([first,bad]));
  const create={op:"create_rectangle",as:"rect",width:20,height:30};
  await assert.rejects(batch([create,create]));
  await assert.rejects(batch([first],page.id));
  await assert.rejects(batch(Array(101).fill(first)));
  frame.locked=true;await assert.rejects(batch([create]));
  assert.equal(rect.name,"RECTANGLE");assert.equal(frame.children.length,1);
});

test("components can be instantiated from a local ID or published key and edited",async()=>{
  const {frame,call,add,figma,nodes}=harness();
  const main=add("COMPONENT");main.key="published";main.createInstance=()=>{
    const n=add("INSTANCE");n.overrides=[];n.componentProperties={};
    n.getMainComponentAsync=async()=>main;
    n.setProperties=props=>{for(const [k,value] of Object.entries(props))n.componentProperties[k]={value};};
    n.swapComponent=m=>assert.equal(m,main);return n;
  };
  figma.importComponentByKeyAsync=async()=>main;
  assert.equal((await call("get_local_components")).components[0].id,main.id);
  const {nodeId}=await call("create_component_instance",{componentId:main.id});
  const alt=await call("create_component_instance",{componentKey:main.key});
  assert.equal(nodes.get(nodeId).parent,frame);
  assert.ok((await call("set_instance_overrides",{nodeId,properties:{Title:"News"}})).verified);
  assert.ok((await call("set_instance_overrides",{nodeId:alt.nodeId,sourceId:nodeId})).verified);
  assert.equal((await call("get_instance_overrides",{nodeId:alt.nodeId})).properties.Title.value,"News");
});

test("removing a container cannot bypass master or locked layer protection",async()=>{
  const {call,add,frame}=harness();
  const group=add("GROUP",frame),child=add("RECTANGLE",group);
  child.locked=true;
  await assert.rejects(call("delete_node",{nodeId:group.id}),/locked/);
  child.locked=false;add("COMPONENT",group);
  await assert.rejects(call("delete_node",{nodeId:group.id}),/master component/);
  assert.equal(group.removed,undefined);
});

test("removal requires a fresh confirmation, protects the frame and handles cancellation",async()=>{
  const {call,approve,rect,frame,other,nodes}=harness();
  await assert.rejects(call("delete_node",{nodeId:frame.id}));
  await assert.rejects(call("delete_multiple_nodes",{nodeIds:[rect.id,other.id]}));
  const pending=call("delete_node_in_frame",{nodeId:rect.id});
  assert.equal(rect.removed,undefined);
  await approve(false);await assert.rejects(pending,/cancelled/);
  const changed=call("delete_nodes_in_frame",{nodeIds:[rect.id]});
  await new Promise(resolve=>setImmediate(resolve));rect.name="New";
  await approve(true);await assert.rejects(changed,/changed/);
  const accepted=call("delete_node",{nodeId:rect.id});
  const summary=await approve(true);
  assert.match(summary,/New/);assert.ok((await accepted).verified);assert.equal(nodes.has(rect.id),false);
});

test("annotation removal preserves remaining notes and requires confirmation",async()=>{
  const {call,approve,rect}=harness();
  rect.annotations=[{label:"keep"},{label:"remove"}];
  const pending=call("delete_annotation",{nodeId:rect.id,index:1});
  await approve(true);assert.ok((await pending).verified);assert.equal(rect.annotations[0].label,"keep");
});

test("connector template and reactions stay on the selected page",async()=>{
  const {call,add,rect,frame}=harness();
  const line=add("CONNECTOR");line.text={characters:"",fontName:"Inter"};
  await call("set_default_connector",{connectorId:line.id});
  const r=await call("create_connections",{connections:[{from:frame.id,to:rect.id,label:"Next"}]});
  assert.equal(r.results[0].to,rect.id);
  assert.equal((await call("get_reactions",{nodeIds:[rect.id]})).nodes.length,1);
});

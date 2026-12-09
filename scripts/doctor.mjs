import assert from "node:assert/strict";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import {fileURLToPath} from "node:url";
import WebSocket from "ws";

const resolve = file => fileURLToPath(new URL("../src/"+file,import.meta.url));
const readTools = ["get_channel_context","list_open_files","resolve_figma_route","get_full_node_data",
  "get_original_image","get_fonts","get_all_links","get_design_variables","get_email_structure",
  "validate_email","compare_frames","export_multiple_nodes","export_email_assets","get_component_usage",
  "get_design_structure","validate_design","export_assets",
  "get_document_info","get_selection","read_my_design","get_node_info","get_node_snapshot","get_nodes_info",
  "get_local_components","get_styles","get_instance_overrides","get_reactions","get_annotations",
  "scan_text_nodes","scan_nodes_by_types","export_node_as_image"];
const writeTools = ["apply_frame_changes","copy_node_between_files",
  "create_frame","create_rectangle","create_section","create_text","create_component_instance","clone_node",
  "move_node","resize_node","set_parent","set_text_content","set_visibility","rename_node","set_fill_color",
  "set_image_fill","set_stroke_color","set_corner_radius","set_layout_mode","set_padding","set_axis_align",
  "set_layout_sizing","set_item_spacing","set_annotation","set_instance_overrides","set_multiple_text_contents",
  "set_multiple_annotations","create_page","set_focus","set_selections","set_default_connector","create_connections",
  "delete_node","delete_multiple_nodes","delete_node_in_frame","delete_nodes_in_frame","delete_annotation",
  "delete_multiple_annotations","clear_annotations"];
const relay = Bun.spawn([process.execPath,"run",resolve("socket.ts")],{
  env:{...process.env,FIGMA_DESIGN_BRIDGE_PORT:"0"},stdout:"pipe",stderr:"inherit"
});
let plugin;
try {
  const {value} = await relay.stdout.getReader().read();
  const port = new TextDecoder().decode(value).trim().match(/127\.0\.0\.1:(\d+)$/)?.[1];
  assert.ok(Number(port)>0,"Isolated relay failed");
  const host = "127.0.0.1:" + port;
  const url = "http://" + host + "/figma-email/plugins";
  for (const origin of ["https://example.org","null","https://www.figma.com"]) {
    const response = await fetch(url,{headers:{Origin:origin,"X-Figma-Discovery":"1"}});
    assert.equal(response.status,403);
  }
  assert.equal((await fetch(url)).status,403);
  const channel = "testabcd", fileKey = "sample12345", nodeId = "1:2";
  const session = "b".repeat(32)+"/1:1";
  plugin = new WebSocket("ws://"+host,{headers:{Origin:"null"}});
  await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error("Timed out connecting test plugin")),3000);
    plugin.on("error",reject);
    plugin.on("open",()=>plugin.send(JSON.stringify({type:"bridge-join",role:"figma-plugin",channel})));
    plugin.on("message",raw=>{
      const {type,message} = JSON.parse(String(raw));
      if (type==="bridge-system") { clearTimeout(timer); resolve(); return; }
      const {id,command,params} = message;
      assert.ok(["channel_context","probe_node","get_email_structure","export_email_assets","design_read","apply_frame_changes"].includes(command));
      if(command==="apply_frame_changes"){
        assert.equal(params.frameId,nodeId);
        assert.equal(params.session,session);
        assert.equal(params.changes[0].op,"create_frame");
      }
      const result = command==="design_read" ? {action:params.action,selection:[]} :
        command==="apply_frame_changes" ? {verified:true,results:params.changes.map(c=>({op:c.op}))} :
        command==="channel_context" ?
        {protocol:"figma-email-bridge-v1",bridgeVersion:"2.0.0",channel,session,fileKey,pageId:"1:1",fileName:"Example",pageName:"Test"} :
        command==="get_email_structure" ?
        {nodeId,layers:[{id:nodeId,name:"Example",width:800,height:600,visible:true}]} :
        command==="export_email_assets" ?
        {images:[{nodeId,format:"PNG",imageData:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII="}]} :
        {present:params.session===session && params.nodeId===nodeId,id:params.nodeId};
      plugin.send(JSON.stringify({type:"bridge-message",id,channel,message:{id,result}}));
    });
  });

  // Opaque browser origins may be Figma plugin frames, never MCP clients.
  for (const [origin,type] of [["null","bridge-join"],["https://www.figma.com","bridge-join"],[null,"join"]]) {
    const peer = new WebSocket("ws://"+host,{headers:origin ? {Origin:origin} : {}});
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error("Browser or legacy join not rejected")),3000);
      peer.on("error",reject);
      peer.on("open",()=>peer.send(JSON.stringify({type,channel})));
      peer.on("message",()=>reject(Error("Unexpected access to plugin")));
      peer.on("close",code=>{ clearTimeout(timer); if(code===1008) resolve(); else reject(Error("Unexpected close "+code)); });
    });
  }
  for (const writable of [false,true]) {
    const transport = new StdioClientTransport({command:process.execPath,
      args:["run",resolve("talk_to_figma_mcp/server.ts"),...(writable?["--allow-write"]:[])],
      env:{...process.env,FIGMA_DESIGN_BRIDGE_PORT:port},stderr:"pipe"});
    const client = new Client({name:"bridge-doctor",version:"2.0.0"});
    try {
      await client.connect(transport);
      const {tools}=await client.listTools();
      assert.deepEqual(tools.map(t=>t.name).sort(),[...readTools,...(writable?writeTools:[])].sort());
      const route=await client.callTool({name:"resolve_figma_route",arguments:{fileKey,nodeId,openDesktop:false}});
      const text=route.content[0].text;
      assert.ok(!route.isError,text);
      assert.equal(JSON.parse(text).session,session,text);
      const selected=await client.callTool({name:"get_selection",arguments:{channel,session}});
      assert.equal(JSON.parse(selected.content[0].text).action,"get_selection");
      if(writable){
        const args={channel,session,frameId:nodeId};
        const changes=[{op:"create_frame",as:"sample",width:120,height:60},
          {op:"create_text",parentId:"$sample",text:"Title",as:"label"},
          {op:"move",nodeId:"$label",x:10,y:15}];
        const created=await client.callTool({name:"create_frame",arguments:{...args,width:120,height:60}});
        assert.ok(!created.isError,created.content[0].text);
        const batch=await client.callTool({name:"apply_frame_changes",arguments:{...args,changes}});
        assert.ok(!batch.isError,batch.content[0].text);
        assert.equal(JSON.parse(batch.content[0].text).results.length,3);
        const invalid=await client.callTool({name:"apply_frame_changes",arguments:{...args,changes:[{op:"delete",nodeId}]}});
        assert.equal(invalid.isError,true);
      }
      console.log("OK stdio tools/list ("+tools.length+"), local discovery, node probe");
    } finally { await client.close(); }
  }
  const probe=Bun.spawn([process.execPath,"run",resolve("../scripts/setup.mjs"),
    "https://www.figma.com/design/"+fileKey+"/Demo?node-id=1-2"],{
    env:{...process.env,FIGMA_DESIGN_BRIDGE_PORT:port},stdout:"pipe",stderr:"inherit"});
  const report=await new Response(probe.stdout).text();
  assert.equal(await probe.exited,0);
  const summary=JSON.parse(report);
  assert.equal(summary.nodeId,nodeId);
  assert.ok(summary.pngBytes>0 && !report.includes("imageData"));
  console.log("OK simulated frame read and PNG export");
  console.log("OK isolated relay. No real Figma document accessed.");
} finally {
  plugin?.close();
  relay.kill();
  await relay.exited;
}

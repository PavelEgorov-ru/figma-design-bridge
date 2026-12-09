import {test} from "node:test";
import {readFileSync} from "node:fs";
import {webcrypto} from "node:crypto";
import assert from "node:assert/strict";
import vm from "node:vm";

test("the plugin blocks writes until opted in and resets permission on reconnect",()=>{
  const base = new URL("../src/cursor_mcp_plugin/",import.meta.url);
  const html = readFileSync(new URL("ui.html",base),"utf8");
  const manifest = JSON.parse(readFileSync(new URL("manifest.json",base),"utf8"));
  const elements={"#write":{checked:false,disabled:true},"#retry":{},"#status":{}};
  for(const id of ["#accept","#cancel","#removal","#details"]) elements[id]={hidden:true};
  const calls=[], packets=[];
  let socket;
  class WebSocket {
    static OPEN=1;
    constructor(url) {
      assert.deepEqual(manifest.networkAccess.allowedDomains,[url]);
      socket=this;
    }
    send(data) { packets.push(JSON.parse(data)); }
    close() { this.onclose(); }
  }
  const window={},parent={postMessage({pluginMessage}){calls.push(pluginMessage)}};
  vm.runInNewContext(html.match(/<script>([\s\S]+?)<\/script>/)[1],{
    crypto:webcrypto,WebSocket,document:{querySelector:selector=>elements[selector]},
    parent,window,setTimeout,clearTimeout
  });
  const receive = (message,type="bridge-broadcast")=>
    socket.onmessage({data:JSON.stringify({channel:calls.at(0).route.channel,type,message})});
  socket.onopen();
  socket.readyState=1;
  assert.equal(packets[0].type,"bridge-join");
  assert.equal(packets[0].role,"figma-plugin");
  assert.equal(calls[0].route.channel,packets[0].channel);
  assert.match(calls[0].route.nonce,/^[a-f0-9]{32}$/);
  receive({result:"Connected"},"bridge-system");
  assert.equal(elements["#write"].disabled,false);
  for(const command of ["apply_frame_changes","email_unpack","design_write","design_delete","unknown"]){
    receive({command,id:command});
    assert.match(packets.at(-1).message.error,/Enable edits/);
    assert.equal(calls.length,1);
  }
  receive({command:"channel_context",id:"read"});
  assert.equal(calls.at(-1).command,"channel_context");
  const data={pluginMessage:{type:"command-result",id:"read",result:"OK"}};
  window.onmessage({source:{},data});
  assert.notEqual(packets.at(-1).id,"read");
  window.onmessage({source:parent,data});
  assert.equal(packets.at(-1).message.result,"OK");
  elements["#write"].checked=true;
  receive({command:"apply_frame_changes",id:"write"});
  assert.equal(calls.at(-1).command,"apply_frame_changes");
  window.onmessage({source:parent,data:{pluginMessage:{type:"confirm-removal",token:2,summary:"Remove node 1:2?"}}});
  assert.equal(elements["#removal"].hidden,false);
  assert.equal(elements["#details"].textContent,"Remove node 1:2?");
  elements["#cancel"].onclick();
  assert.equal(calls.at(-1).accepted,false);
  window.onmessage({source:parent,data:{pluginMessage:{type:"confirm-removal",token:3,summary:"Remove?"}}});
  elements["#accept"].onclick();
  assert.equal(calls.at(-1).accepted,true);
  assert.equal(calls.at(-1).token,3);
  socket.close();
  assert.equal(elements["#write"].checked,false);
  assert.equal(elements["#write"].disabled,true);
  elements["#retry"].onclick();
  socket.onopen();
  assert.notEqual(calls.at(-1).route.nonce,calls[0].route.nonce);
  socket.close();
});

test("both clients resolve the shared instructions",()=>{
  for (const name of ["figma-design-read","figma-design-edit","figma-design-setup","figma-design-banner"]) {
    const wrapper = new URL("../.agents/skills/"+name+"/SKILL.md",import.meta.url);
    const reference=readFileSync(wrapper,"utf8").match(/\]\(([^)]+SKILL\.md)\)/)[1];
    const full=readFileSync(new URL(reference,wrapper),"utf8");
    assert.ok(full.startsWith("---\nname: "+name+"\n"));
  }
});

import {test} from "node:test";
import assert from "node:assert/strict";
import {selectRoute} from "../src/talk_to_figma_mcp/routing.mjs";

const params={fileKey:"abcdefghijk",fileName:"A",nodeId:"1:2"};
const file={fileName:"A",pageId:"1:1",channel:"abcdefgh"};
const env=(files=[],overrides={})=>({
  list:async()=>({files,unavailable:[]}),probe:async()=>true,
  running:async()=>true,launch:async()=>assert.fail("should not start Desktop"),...overrides
});
test("prefer verified local target, reject wrong key, page, missing node or duplicate",async()=>{
  const route=async (files,options,p=params)=>(await selectRoute(p,env(files,options))).status;
  assert.equal(await route([file]),"local");
  assert.equal(await route([file,file]),"ambiguous");
  assert.equal(await route([{...file,fileKey:"somethingelse"}]),"needs_plugin");
  assert.equal(await route([file],{probe:async()=>false}),"needs_plugin");
  assert.equal(await route([file],{}, {...params,pageId:"9:8"}),"needs_plugin");
  assert.equal(await route([file],{}, {...params,nodeId:undefined}),"needs_plugin");
  assert.equal(await route([file],{list:async()=>({files:[file],unavailable:["slow"]})}),"unresponsive");
});
test("only failed launch plus confirmed closed desktop selects remote",async()=>{
  const run=async (options,p=params)=>(await selectRoute(p,env([],options))).status;
  assert.equal(await run({}),"needs_plugin");
  assert.equal(await run({running:async()=>{throw Error("unknown")}}),"desktop_unknown");
  const closed={running:async()=>false};
  assert.equal(await run(closed,{...params,openDesktop:false}),"desktop_closed");
  assert.equal(await run({...closed,launch:async()=>true}),"desktop_starting");
  assert.equal(await run({...closed,launch:async()=>false}),"remote");
  let calls=0;
  assert.equal(await run({running:async()=>++calls>1,launch:async()=>false}),"desktop_unknown");
});

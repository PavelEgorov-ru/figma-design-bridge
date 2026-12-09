import {test} from "node:test";
import assert from "node:assert/strict";
import {target,verifyFrame} from "../scripts/setup.mjs";

const url="https://www.figma.com/design/abcdefghij/Test?node-id=11-22";
const input=target(url);
const route={status:"local",bridgeVersion:"2.0.0",fileKey:input.fileKey,fileName:"Test",pageName:"Page",channel:"aaaabbbb",session:"s"};
const root={id:"11:22",visible:true,name:"Frame",width:800,height:2048};
const data={nodeId:root.id,layers:[root]};
const png="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
const image={nodeId:root.id,format:"PNG",imageData:png};
function mock(r=route,d=data,im=image) {
  return async (name,p)=>{
    if (name==="resolve_figma_route") return r;
    assert.equal(p.session,route.session);
    assert.equal(p.channel,route.channel);
    if (name==="get_design_structure") {
      assert.equal(p.nodeId,root.id);
      return d;
    }
    assert.equal(name,"export_assets");
    assert.deepEqual(p.items,[{nodeId:root.id,format:"PNG",scale:0.125}]);
    return {images:[im]};
  };
}

test("frame link must have one exact target on Figma",()=>{
  assert.equal(input.nodeId,"11:22");
  assert.equal(input.openDesktop,false);
  assert.equal(target(url.replace("11-22","11%3A22")).nodeId,root.id);
  for (const bad of [url+"&node-id=33-44",url.split("?")[0],url.replace("figma.com","figma.com.example.org")])
    assert.throws(()=>target(bad));
});
test("no reads after wrong, ambiguous, missing or unconfirmed file",async()=>{
  for (const change of [{bridgeVersion:"1.1.0"},{bridgeVersion:undefined},{fileKey:"different123"},{fileKey:null},{status:"ambiguous"},{status:"needs_plugin"},{status:"remote"}]) {
    let count=0;
    await assert.rejects(verifyFrame(async()=>{ count++;return {...route,...change}; },input));
    assert.equal(count,1);
  }
  const summary=await verifyFrame(mock({...route,fileKey:null}),target(url,"Test"));
  assert.equal(summary.name,root.name);
  assert.ok(summary.pngBytes>0 && !JSON.stringify(summary).includes(png));
});
test("wrong node, hidden layer or invalid export fails the live check",async()=>{
  for (const change of [{id:"1:1"},{visible:false},{width:0}])
    await assert.rejects(verifyFrame(mock(route,{...data,layers:[{...root,...change}]}),input));
  for (const change of [{nodeId:"4:5"},{imageData:"bad"},{imageData:png.slice(0,-12)}])
    await assert.rejects(verifyFrame(mock(route,data,{...image,...change}),input),/PNG/);
});

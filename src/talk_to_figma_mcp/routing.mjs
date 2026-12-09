import {execFile, spawn} from "node:child_process";
import {promisify} from "node:util";
import {existsSync} from "node:fs";
import {homedir} from "node:os";
import path from "node:path";

const run = promisify(execFile);

export async function activeChannels(port) {
  const response = await fetch("http://127.0.0.1:"+port+"/figma-email/plugins",{
    headers:{"X-Figma-Discovery":"1"},redirect:"error",signal:AbortSignal.timeout(2500)
  });
  if (!response.ok) throw Error("Figma relay discovery failed: "+response.status);
  const list = await response.json();
  if (!Array.isArray(list) || !list.every(id=>typeof id==="string" && /^[a-z0-9]{8}$/.test(id)))
    throw Error("Update the local Figma relay before discovery");
  return list;
}

export async function desktopRunning() {
  if(process.platform!=="win32") return null;
  const {stdout}=await run("tasklist.exe",["/FI","IMAGENAME eq Figma.exe","/FO","CSV","/NH"],
    {windowsHide:true,timeout:5000});
  return /^"Figma\.exe",/im.test(stdout);
}

export async function launchDesktop({fileKey,nodeId}) {
  const file=path.join(process.env.LOCALAPPDATA||path.join(homedir(),"AppData","Local"),"Figma","Figma.exe");
  if (!existsSync(file)) return false;
  const url="figma://design/"+fileKey+(nodeId ? "/?node-id="+encodeURIComponent(nodeId) : "");
  return new Promise(resolve=>{
    const child=spawn(file,[url],{windowsHide:true,detached:true,stdio:"ignore"});
    child.once("error",()=>resolve(false));
    child.once("spawn",()=>{child.unref();resolve(true)});
  });
}

export async function selectRoute(p, {list,probe,running=desktopRunning,launch=launchDesktop}) {
  const {files,unavailable}=await list();
  const title=p.fileName;
  let candidates=files.filter(c=>c.fileKey ? c.fileKey===p.fileKey : title && p.nodeId && c.fileName===title);
  if(p.pageId) candidates=candidates.filter(c=>c.pageId===p.pageId);
  if(p.nodeId) {
    const matches=await Promise.all(candidates.map(c=>probe(c,p.nodeId)));
    candidates=candidates.filter((_,i)=>matches[i]);
  }
  if(candidates.length>1) return {status:"ambiguous",candidates};
  if(candidates.length===1 && !unavailable.length) {
    const context=candidates[0];
    return {status:"local",server:"figma-design",matchedBy:context.fileKey?"fileKey":"fileName",...context};
  }
  if(unavailable.length) return {status:"unresponsive",unavailable};
  if(files.length) return {status:"needs_plugin",files};
  const state=await running().catch(()=>null);
  if(state===null) return {status:"desktop_unknown"};
  if(state) return {status:"needs_plugin"};
  if(p.openDesktop===false) return {status:"desktop_closed"};
  if(await launch(p)) return {status:"desktop_starting"};
  if(await running().catch(()=>null)!==false) return {status:"desktop_unknown"};
  return {status:"remote",server:"figma-remote",reason:"desktop_unavailable"};
}

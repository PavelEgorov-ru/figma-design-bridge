import type {ServerWebSocket} from "bun";

type Peer = ServerWebSocket<{browser:boolean, plugin?:string, joined:Set<string>}>;
const plugins = new Map<string,Peer>();
const pending = new Map<string,{requester:Peer,plugin:Peer,expires:number}>();
const port = Number(process.env.FIGMA_DESIGN_BRIDGE_PORT || process.env.FIGMA_EMAIL_BRIDGE_PORT || 3056);
const forbidden = () => new Response("Forbidden", {status:403});

function receive(ws:Peer, raw:string | Buffer) {
  let data;
  try { data = JSON.parse(String(raw)); } catch { return ws.close(1008); }
  const {channel, id, type, message} = data || {};
  if (typeof channel !== "string" || !/^[a-z0-9]{8}$/.test(channel)) return ws.close(1008);
  const reply = (payload:object) => ws.send(JSON.stringify({type:"bridge-system",channel,message:{id,...payload}}));
  if (type === "bridge-join") {
    if (ws.data.plugin) return ws.close(1008);
    if (data.role === "figma-plugin") {
      if (plugins.has(channel) || ws.data.joined.size) return ws.close(1008);
      ws.data.plugin = channel;
      plugins.set(channel,ws);
    } else {
      if (ws.data.browser) return ws.close(1008);
      if (!plugins.has(channel)) return reply({error:"Plugin disconnected"});
      ws.data.joined.add(channel);
    }
    return reply({result:"Connected"});
  }
  if (type !== "bridge-message" || typeof id !== "string" || !id || message?.id !== id) return ws.close(1008);
  const packet = JSON.stringify({type:"bridge-broadcast",channel,message});
  if (ws.data.plugin) {
    const target = pending.get(id);
    if (channel !== ws.data.plugin || target?.plugin !== ws) return;
    pending.delete(id);
    target.requester.send(packet);
    return;
  }
  const plugin = plugins.get(channel);
  if (!ws.data.joined.has(channel) || !plugin) return reply({error:"Resolve the local route first"});
  if (pending.has(id) || pending.size >= 256) return reply({error:"Busy"});
  pending.set(id,{requester:ws,plugin,expires:Date.now()+60000});
  plugin.send(packet);
}

setInterval(()=>{
  for (const [id,p] of pending) if (Date.now() > p.expires) pending.delete(id);
},5000).unref();

const server = Bun.serve({
  hostname:"127.0.0.1", port,
  fetch(req,server) {
    const url = new URL(req.url);
    const origin = req.headers.get("origin");
    if (!["127.0.0.1","localhost"].includes(url.hostname) || req.method !== "GET") return forbidden();
    if (url.pathname === "/figma-email/plugins") {
      if (origin !== null || req.headers.get("X-Figma-Discovery") !== "1") return forbidden();
      return Response.json([...plugins.keys()],{headers:{"Cache-Control":"no-store"}});
    }
    // A sandboxed Figma iframe may have an opaque origin. No browser can act as an MCP client.
    if (url.pathname !== "/" || (origin !== null && !["null","https://www.figma.com","https://figma.com"].includes(origin)))
      return forbidden();
    if (server.upgrade(req,{data:{browser:origin !== null,joined:new Set<string>()}})) return;
    return new Response("Figma Design Bridge");
  },
  websocket:{
    maxPayloadLength:32*1024*1024,
    backpressureLimit:32*1024*1024,
    idleTimeout:0,
    message:receive,
    close(ws:Peer) {
      if (ws.data.plugin) plugins.delete(ws.data.plugin);
      for (const [id,p] of pending) {
        if (p.plugin === ws) p.requester.send(JSON.stringify({type:"bridge-system",channel:ws.data.plugin,message:{id,error:"Plugin disconnected. Verify changes before retrying."}}));
        if (p.plugin === ws || p.requester === ws) pending.delete(id);
      }
    },
  },
});
console.log("Figma Design Bridge at 127.0.0.1:" + server.port);

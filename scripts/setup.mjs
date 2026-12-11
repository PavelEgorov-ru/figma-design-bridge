import {fileURLToPath} from "node:url";
import {existsSync} from "node:fs";
import {activeChannels, desktopRunning} from "../src/talk_to_figma_mcp/routing.mjs";

const path = name => fileURLToPath(new URL("../" + name, import.meta.url));
const port = Number(process.env.FIGMA_DESIGN_BRIDGE_PORT || process.env.FIGMA_EMAIL_BRIDGE_PORT || 3056);
const server = path("src/talk_to_figma_mcp/server.ts");

async function prepare() {
  const manifest = path("src/cursor_mcp_plugin/manifest.json");
  const config = await Bun.file(manifest).json();
  for (const file of [server,...[config.main,config.ui].map(name=>path("src/cursor_mcp_plugin/"+name))])
    if (!existsSync(file)) throw Error("Нет файла " + file);
  console.log("Bun", Bun.version, " | Git, Node.js, Claude Code, Codex (нужен один клиент)");
  for (const tool of ["git","node","claude","codex"]) console.log(tool, Bun.which(tool) || "нет в PATH");
  console.log("Манифест Figma",manifest);
  console.log("MCP",process.execPath,"run",server);
  const running=await desktopRunning().catch(()=>null);
  console.log("Figma Desktop", running===true ? "запущена" : running===false ? "не запущена" : "проверьте вручную");
  for (const args of [["install","--frozen-lockfile","--ignore-scripts"],["run","doctor"]]) {
    const child=Bun.spawn([process.execPath,...args],{cwd:path("."),stdout:"inherit",stderr:"inherit"});
    if (await child.exited !== 0) throw Error("Ошибка bun " + args.join(" "));
  }
  console.log("Локальная диагностика завершена. Для проверки документа нужен запущенный плагин.");
  try {
    console.log("Активных подключений плагина", (await activeChannels(port)).length);
  } catch {
    console.log("Проверьте порт",port,"и запустите bun run socket, если он свободен.");
  }
}

export function target(link,fileName) {
  const url = new URL(link);
  const fileKey = url.pathname.match(/^\/(?:design|file)\/([a-zA-Z0-9]{10,128})(?:\/|$)/)?.[1];
  const ids = url.searchParams.getAll("node-id");
  if (!["https://www.figma.com","https://figma.com"].includes(url.origin) ||
      !fileKey || ids.length!==1 || !/^\d+[-:]\d+$/.test(ids[0]))
    throw Error("Нужна ссылка Figma Design на один фрейм с node-id.");
  return {fileKey,nodeId:ids[0].replace("-",":"),fileName,openDesktop:false};
}

export async function verifyFrame(call, input) {
  const route=await call("resolve_figma_route",input);
  if (route.status!=="local") throw Error("Маршрут " + route.status + ". Проверьте файл, страницу, точное имя и запущенный плагин.");
  if (route.fileKey ? route.fileKey!==input.fileKey : !input.fileName || route.fileName!==input.fileName)
    throw Error("Не удалось подтвердить файл.");
  if (!/^2\./.test(route.bridgeVersion || ""))
    throw Error("Проверьте путь к manifest.json и перезапустите плагин Figma Design Bridge 2.x в нужном файле.");
  const {channel,session,fileName,pageName}=route;
  const {nodeId}=input;
  const data=await call("get_design_structure",{channel,session,nodeId});
  const root=data.layers?.[0];
  if (data.nodeId!==nodeId || root?.id!==nodeId || !root.visible ||
      ![root.width,root.height].every(n=>Number.isFinite(n)&&n>0))
    throw Error("Проверьте видимость, ID и размеры целевого слоя.");
  const scale=Math.min(1,256/Math.max(root.width,root.height));
  const result=await call("export_assets",{channel,session,items:[{nodeId,format:"PNG",scale}]});
  const image=result.images?.[0];
  const png=Buffer.from(image?.imageData || "","base64");
  if (result.images?.length!==1 || image?.nodeId!==nodeId || image.format!=="PNG" ||
      png.length<45 || png.subarray(0,16).toString("hex")!=="89504e470d0a1a0a0000000d49484452" ||
      !png.readUInt32BE(16) || !png.readUInt32BE(20) || png.subarray(-8).toString("hex")!=="49454e44ae426082")
    throw Error("Не подтверждён PNG целевого узла.");
  return {fileName,pageName,nodeId,name:root.name,width:root.width,height:root.height,pngBytes:png.length};
}

async function live(input) {
  let channels;
  try { channels=await activeChannels(port); }
  catch { throw Error("Нет ответа от Figma Design Bridge на порту "+port+". Проверьте bun run socket."); }
  if (!channels.length) throw Error("Запустите Figma Design Bridge на странице макета.");
  const {Client}=await import("@modelcontextprotocol/sdk/client/index.js");
  const {StdioClientTransport}=await import("@modelcontextprotocol/sdk/client/stdio.js");
  const client=new Client({name:"figma-design-setup",version:"2.0.1"});
  try {
    await client.connect(new StdioClientTransport({command:process.execPath,args:["run",server],
      env:{FIGMA_DESIGN_BRIDGE_PORT:String(port)},stderr:"ignore"}));
    const summary=await verifyFrame(async(name,args)=>{
      const result=await client.callTool({name,arguments:args});
      if (result.isError) throw Error("Ошибка "+name+". Проверьте подключение и доступ к фрейму.");
      return JSON.parse(result.content[0].text);
    },input);
    console.log(JSON.stringify(summary));
  } finally { await client.close(); }
}

if (import.meta.main) {
  try {
    const args=process.argv.slice(2);
    if (args.length>2) throw Error('bun run setup "URL" "Имя файла"');
    if (!args.length) await prepare();
    else await live(target(...args));
  } catch (e) { console.error(e.message); process.exitCode=1; }
}

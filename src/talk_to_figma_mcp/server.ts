#!/usr/bin/env bun

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import WebSocket from "ws";
import { randomUUID as uuidv4 } from "node:crypto";
import { createHash } from "node:crypto";
import { preparePhotos } from "./photos.mjs";
import { activeChannels, selectRoute } from "./routing.mjs";


// Custom logging functions that write to stderr instead of stdout to avoid being captured
const logger = {
  info: (message: string) => process.stderr.write(`[INFO] ${message}\n`),
  debug: (message: string) => process.stderr.write(`[DEBUG] ${message}\n`),
  warn: (message: string) => process.stderr.write(`[WARN] ${message}\n`),
  error: (message: string) => process.stderr.write(`[ERROR] ${message}\n`),
  log: (message: string) => process.stderr.write(`[LOG] ${message}\n`)
};

// WebSocket connection and request tracking
let ws: WebSocket | null = null;
const pendingRequests = new Map<string, {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timeout: ReturnType<typeof setTimeout>;
  channel: string;
}>();

// Track which channel each client is in
let currentChannel: string | null = null;

// Create MCP server
const server = new McpServer({
  name: "figma-email-bridge",
  version: "1.1.0",
});

const allowWrite = process.argv.slice(2).includes("--allow-write");
type FigmaCommand = string;

const channelId = z.string().regex(/^[a-z0-9]{8}$/);
const exactId = z.string().regex(/^(?:\d+:\d+|I\d+:\d+(?:;\d+:\d+)+)$/);
const sessionId = z.string().regex(/^[a-f0-9]{32}\/\d+:\d+$/);
const routeSchema = { channel:channelId, session:sessionId };
const scopeSchema = { ...routeSchema, frameId:exactId };


async function contextFor(channel:string, session?:string) {
  await sendCommandToFigma("join", {channel}, 5000);
  const c:any = await sendCommandToFigma("channel_context", {}, 7000, channel);
  if (c.protocol !== "figma-email-bridge-v1" || c.channel !== channel || !sessionId.safeParse(c.session).success ||
      (session && c.session !== session)) throw new Error("Unverified plugin, session or page: " + channel);
  return c;
}

function backgroundTool(name:string, description:string, schema:z.ZodRawShape, run:(p:any)=>Promise<any>) {
  server.tool(name,description,schema,async (p:any) => {
    try {
      const result = await run(p);
      return {content:[{type:"text" as const,text:JSON.stringify(result)}],isError:result.verified === false};
    } catch (e) {
      return {content:[{type:"text" as const,text:String(e)}],isError:true};
    }
  });
}

backgroundTool("get_channel_context","Read plugin connection, file name and current page without switching the default channel.",
  {channel:channelId}, p => contextFor(p.channel));

async function openFiles() {
  const channels = await activeChannels(Number(process.env.FIGMA_EMAIL_BRIDGE_PORT || 3056));
  const results = await Promise.allSettled(channels.map((c:string)=>contextFor(c)));
  const files:any[] = [], unavailable:string[] = [];
  results.forEach((v,i)=>v.status==="fulfilled" ? files.push(v.value) : unavailable.push(channels[i]));
  return {files,unavailable};
}

backgroundTool("list_open_files","List live Figma Email Bridge documents and pages, without reading their content or switching the joined channel.",{},openFiles);
backgroundTool("resolve_figma_route","Choose a connection before work. Prefer a unique local plugin. If Desktop is closed, try opening it. Use figma-remote only for status remote. Never retry a write when switching.",
  {fileKey:z.string().regex(/^[A-Za-z0-9]{10,128}$/),fileName:z.string().min(1).optional(),
   pageId:exactId.optional(),nodeId:exactId.optional(),openDesktop:z.boolean().default(true)},
  async p=>{
    const route = await selectRoute(p,{list:openFiles,probe:async (c:any,nodeId:string)=>{
      const result:any=await sendCommandToFigma("probe_node",{channel:c.channel,session:c.session,nodeId},7000,c.channel);
      return result.present===true && result.id===nodeId;
    }});
    if(route.status==="local") await joinChannel(route.channel);
    return route;
  });

const batchItem=z.discriminatedUnion("op",[
  z.object({op:z.literal("text"),nodeId:exactId,text:z.string()} ).strict(),
  z.object({op:z.literal("visible"),nodeId:exactId,visible:z.boolean()}).strict(),
  z.object({op:z.literal("rename"),nodeId:exactId,name:z.string().min(1)}).strict(),
  z.object({op:z.literal("fill"),nodeId:exactId,r:z.number().min(0).max(1),g:z.number().min(0).max(1),
    b:z.number().min(0).max(1),a:z.number().min(0).max(1).optional()}).strict(),
  z.object({op:z.literal("image"),nodeId:exactId,sourceId:exactId.optional(),imagePath:z.string().min(1).optional(),imageBase64:z.string().min(1).optional(),
    scaleMode:z.enum(["FIT","FILL"]).optional()}).strict(),
]);
if (allowWrite) backgroundTool("apply_frame_changes","Apply up to 100 scoped changes in order. Image uses one of sourceId in the same frame, absolute local imagePath or imageBase64. Check verified, results and failedIndex. Never blindly replay.",
  {...scopeSchema,changes:z.array(batchItem).min(1).max(100)},async p=>{
    p.changes = await preparePhotos(p.changes);
    if(JSON.stringify(p).length>12000000) throw Error("Batch too large");
    return sendCommandToFigma("apply_frame_changes",p,50000,p.channel);
  });


const emailRoot = {...routeSchema,nodeId:exactId};
const exportItems = z.array(z.object({nodeId:exactId,format:z.enum(["PNG","JPG","SVG","PDF"]),
  scale:z.number().positive().max(4).default(1)})).min(1).max(16);
function emailRead(name:FigmaCommand, description:string, schema:z.ZodRawShape = emailRoot) {
  backgroundTool(name,description,schema,p=>sendCommandToFigma(name,p,50000,p.channel));
}
// Figma may omit lazy instance children on its first JSON export.
// Traverse the live subtree before exporting, then verify every ID in order.
async function fullEmailNode(p:any) {
  const tree:any = await sendCommandToFigma("get_email_structure",{...p,idsOnly:true},25000,p.channel);
  const raw:any = await sendCommandToFigma("get_full_node_data",p,25000,p.channel);
  let index = 0;
  function verify(n:any,parentId:string|null) {
    const layer = tree.layers[index++];
    if (!layer || layer.id !== n.id || layer.parentId !== parentId)
      throw Error("Figma JSON subtree differs from the live layer tree at " + n.id);
    for (const child of n.children || []) verify(child,n.id);
  }
  verify(raw.document,null);
  if (index !== tree.layers.length || raw.document.id !== p.nodeId)
    throw Error("Incomplete Figma JSON subtree");
  return raw;
}
backgroundTool("get_full_node_data","Verified JSON_REST_V1 export of one exact design node on this page.",emailRoot,fullEmailNode);
emailRead("get_original_image","Read original image bytes as base64 from an image fill by zero-based index.",
  {...emailRoot,fillIndex:z.number().int().nonnegative().default(0)});
emailRead("get_fonts","List font families and styles used by text runs.");
emailRead("get_all_links","Read text hyperlinks and URLs in annotations, including hidden layers.");
emailRead("get_design_variables","Read variable definitions referenced by layer bindings.");
emailRead("get_email_structure","List layers in order with parent IDs, dimensions, visibility, links, fonts and basic issues.");
emailRead("validate_email","Check empty visible text, missing fonts and empty image fills. No network checks.");
emailRead("compare_frames","Compare ordered JSON layers by path ignoring node IDs and normalizing absolute bounds.",
  {...emailRoot,otherNodeId:exactId});
emailRead("export_multiple_nodes","Export 1–16 exact nodes in order, at most 12 MiB base64.",{...routeSchema,items:exportItems});
backgroundTool("export_email_assets","Export exact assets, or request live state hashes for the local render cache.",
  {...routeSchema,items:exportItems,stateOnly:z.boolean().optional()}, async p=>{
    const data:any = await sendCommandToFigma("export_email_assets",p,50000,p.channel);
    if (!p.stateOnly) return data;
    if (!Array.isArray(data.states) || data.states.length !== p.items.length)
      throw Error("Missing export state. Restart the Figma Email Bridge plugin");
    return {states:data.states.map((document:any,i:number)=>{
      if (!document || document.id !== p.items[i].nodeId) throw Error("Export state ID mismatch");
      return {nodeId:document.id,hash:createHash("sha256").update(JSON.stringify(document)).digest("hex")};
    })};
  });

backgroundTool("get_component_usage","Group instances under this root by main component, with library keys and overrides.",emailRoot,
  async p => {
    const raw = await fullEmailNode(p);
    const groups = new Map<string,any>();
    function visit(n:any,visible:boolean) {
      visible = visible && n.visible !== false;
      if (n.type === "INSTANCE") {
        const id = n.componentId || null;
        const key = id || "unresolved:" + n.id;
        if (!groups.has(key)) groups.set(key,{componentId:id,component:raw.components?.[id] || null,instances:[]});
        groups.get(key).instances.push({id:n.id,name:n.name,visible,properties:n.componentProperties,
          overrides:n.overrides || []});
      }
      for (const child of n.children || []) visit(child,visible);
    }
    visit(raw.document,true);
    return {nodeId:p.nodeId,groups:Array.from(groups.values())};
  });

if (allowWrite) backgroundTool("copy_node_between_files","Rebuild editable layers on a second plugin connection. Use get_channel_context for both sessions. In Auto Layout index selects flow order, otherwise x/y are parent-local.",
  {sourceChannel:channelId,sourceSession:sessionId,sourceNodeId:exactId,
   targetChannel:channelId,targetSession:sessionId,parentId:exactId,
   x:z.number().finite(),y:z.number().finite(),index:z.number().int().nonnegative().optional()},
  async p => {
    if (p.sourceChannel === p.targetChannel || p.sourceSession.split("/")[0] === p.targetSession.split("/")[0])
      throw new Error("Two distinct plugin connections required");
    const [source,target] = await Promise.all([contextFor(p.sourceChannel,p.sourceSession),contextFor(p.targetChannel,p.targetSession)]);
    if (source.fileKey && source.fileKey === target.fileKey) throw new Error("Same file");
    const bundle:any = await sendCommandToFigma("email_pack", {
      channel:p.sourceChannel, session:p.sourceSession, nodeId:p.sourceNodeId
    }, 45000,p.sourceChannel);
    if (!bundle.root || bundle.root.id !== p.sourceNodeId || JSON.stringify(bundle).length > 15000000)
      throw new Error("Invalid or oversized subtree. Transfer smaller blocks.");
    await contextFor(p.targetChannel,p.targetSession);
    return sendCommandToFigma("email_unpack", { channel:p.targetChannel,session:p.targetSession,
      parentId:p.parentId,x:p.x,y:p.y,index:p.index,bundle }, 60000,p.targetChannel);
  });

// Update the connectToFigma function
function connectToFigma(port: number = Number(process.env.FIGMA_EMAIL_BRIDGE_PORT || 3056)) {
  // If already connected, do nothing
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    logger.info('Already connected to Figma');
    return;
  }

  const wsUrl = `ws://127.0.0.1:${port}`;
  logger.info(`Connecting to Figma socket server at ${wsUrl}...`);
  ws = new WebSocket(wsUrl);

  ws.on('open', () => {
    logger.info('Connected to Figma socket server');
    // Reset channel on new connection
    currentChannel = null;
  });

  ws.on("message", (data: any) => {
    try {
      const json = JSON.parse(data);
      if (!["bridge-system","bridge-broadcast"].includes(json.type)) return;
      const myResponse = json.message;

      // Handle response to a request
      if (
        myResponse.id &&
        pendingRequests.has(myResponse.id) &&
        (myResponse.error || Object.hasOwn(myResponse, "result"))
      ) {
        const request = pendingRequests.get(myResponse.id)!;
        if (json.channel !== request.channel) return;
        clearTimeout(request.timeout);

        if (myResponse.error) {

          request.reject(new Error(myResponse.error));
        } else {
          request.resolve(myResponse.result);
        }

        pendingRequests.delete(myResponse.id);
      } else {
        // Handle broadcast messages or events
      }
    } catch (error) {
      logger.error(`Error parsing message: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  ws.on('error', (error) => {
    logger.error(`Socket error: ${error}`);
  });

  ws.on('close', () => {
    logger.info('Disconnected from Figma socket server');
    ws = null;

    // Reject all pending requests
    for (const [id, request] of pendingRequests.entries()) {
      clearTimeout(request.timeout);
      request.reject(new Error("Connection closed"));
      pendingRequests.delete(id);
    }

    // Attempt to reconnect
    logger.info('Attempting to reconnect in 2 seconds...');
    setTimeout(() => connectToFigma(port), 2000);
  });
}

// Function to join a channel
async function joinChannel(channelName: string): Promise<void> {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    throw new Error("Not connected to Figma");
  }

  try {
    await sendCommandToFigma("join", { channel: channelName });
    currentChannel = channelName;

  } catch (error) {
    logger.error(`Failed to join channel: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
}

// Function to send commands to Figma
function sendCommandToFigma(
  command: FigmaCommand,
  params: unknown = {},
  timeoutMs: number = 30000,
  explicitChannel?: string
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    // If not connected, try to connect first
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      connectToFigma();
      reject(new Error("Not connected to Figma. Attempting to connect..."));
      return;
    }

    // Check if we need a channel for this command
    const requiresChannel = command !== "join";
    const channel = requiresChannel ? (explicitChannel || currentChannel) : (params as any).channel;
    if (!channel) {
      reject(new Error("Must join a channel before sending commands"));
      return;
    }

    const id = uuidv4();
    const request = {
      id,
      type: command === "join" ? "bridge-join" : "bridge-message",
      channel,
      message: {
        id,
        command,
        params: {
          ...(params as any),
          commandId: id, // Include the command ID in params
        },
      },
    };

    // Set timeout for request
    const timeout = setTimeout(() => {
      if (pendingRequests.has(id)) {
        pendingRequests.delete(id);
        logger.error(`Request ${id} to Figma timed out after ${timeoutMs / 1000} seconds`);
        reject(new Error('Request to Figma timed out'));
      }
    }, timeoutMs);

    // Store the promise callbacks to resolve/reject later
    pendingRequests.set(id, {
      channel,
      resolve,
      reject,
      timeout
    });

    // Send the request
    logger.info(`Sending command to Figma: ${command}`);
    ws.send(JSON.stringify(request));
  });
}

// Start the server
async function main() {
  try {
    // Try to connect to Figma socket server
    connectToFigma();
  } catch (error) {
    logger.warn(`Could not connect to Figma initially: ${error instanceof Error ? error.message : String(error)}`);
    logger.warn('Will try to connect when the first command is sent');
  }

  // Start the MCP server with stdio transport
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stdin.once("end", () => process.exit(0));
  logger.info('FigmaMCP server running on stdio');
}

// Run the server
main().catch(error => {
  logger.error(`Error starting FigmaMCP server: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});

figma.showUI(__html__, { width: 350, height: 225 });

figma.ui.onmessage = async (msg) => {
  switch (msg.type) {
    case "background-route":
      backgroundRoute = msg.route;
      break;
    case "execute-command":
      // Execute commands received from UI (which gets them from WebSocket)
      try {
        const result = await handleCommand(msg.command, msg.params);
        figma.ui.postMessage({
          type: "command-result",
          id: msg.id,
          result,
        });
      } catch (error) {
        figma.ui.postMessage({
          type: "command-error",
          id: msg.id,
          error: error.message || String(error),
        });
      }
      break;
  }
};

async function handleCommand(command, params) {
  switch (command) {
    case "probe_node": return probeNode(params);
    case "apply_frame_changes": return applyFrameChanges(params);
    case "get_full_node_data":
    case "get_original_image":
    case "get_fonts":
    case "get_all_links":
    case "get_design_variables":
    case "get_email_structure":
    case "validate_email":
    case "compare_frames":
      return readEmailDesign(command,params);
    case "export_multiple_nodes":
    case "export_email_assets":
      return exportEmailAssets(params);
    case "channel_context":
      return channelContext();
    case "email_pack":
      return packEmailNode(params);
    case "email_unpack":
      return unpackEmailNode(params);
    default: throw Error("Unsupported command");
  }
}

async function resolveExactNode(nodeId) {
  const match = /^I(\d+:\d+)(?:;\d+:\d+)+$/.exec(nodeId);
  try {
    const direct = await figma.getNodeByIdAsync(nodeId);
    if (direct) return direct;
  } catch (error) {
    if (!match) throw error;
  }
  if (!match) return null;
  const instance = await figma.getNodeByIdAsync(match[1]);
  if (!instance || instance.type !== "INSTANCE") return null;
  const pending = [instance];
  let count = 0;
  while (pending.length) {
    if (++count > 2000) throw new Error("Exact instance lookup exceeds 2000 nodes");
    const node = pending.pop();
    if (node.id === nodeId) return node;
    if ("children" in node) pending.push(...node.children);
  }
  return null;
}

async function exportNodeAsImage(params, resolvedNode) {
  const { nodeId, scale = 1 } = params || {};

  const format = params.format || "PNG";
  if (!["PNG","JPG","SVG","PDF"].includes(format)) throw Error("Unsupported export format");

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  const node = resolvedNode || await resolveExactNode(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  if (!("exportAsync" in node)) {
    throw new Error(`Node does not support exporting: ${nodeId}`);
  }

  try {
    const settings = {
      format: format,
    };
    if (format === "PNG" || format === "JPG") settings.constraint = { type: "SCALE", value: scale };
    const bytes = await node.exportAsync(settings);

    let mimeType;
    switch (format) {
      case "PNG":
        mimeType = "image/png";
        break;
      case "JPG":
        mimeType = "image/jpeg";
        break;
      case "SVG":
        mimeType = "image/svg+xml";
        break;
      case "PDF":
        mimeType = "application/pdf";
        break;
      default:
        mimeType = "application/octet-stream";
    }

    // Proper way to convert Uint8Array to base64
    const base64 = figma.base64Encode(bytes);

    return {
      nodeId,
      format,
      scale,
      mimeType,
      imageData: base64,
    };
  } catch (error) {
    throw new Error(`Error exporting node as image: ${error.message}`);
  }
}

let backgroundRoute = null;

const backgroundVersion = "figma-email-bridge-v1";

const knownLibraryComponents = new Map();

function rememberLibraryComponent(main) {
  if (main && main.type === "COMPONENT" && main.remote && main.key)
    knownLibraryComponents.set(main.key,main.id);
}

async function resolveLibraryComponent(key) {
  const localId = knownLibraryComponents.get(key);
  if (localId) {
    const main = await figma.getNodeByIdAsync(localId);
    if (main && main.type === "COMPONENT" && main.remote && main.key === key) return main;
    knownLibraryComponents.delete(key);
  }
  const main = await libraryRead(figma.importComponentByKeyAsync(key), "library " + key);
  if (!main || main.key !== key) throw new Error("Library key mismatch");
  rememberLibraryComponent(main);
  return main;
}

function channelContext() {
  if (!backgroundRoute) throw new Error("Reconnect the development plugin");
  const page = figma.currentPage;
  return { protocol: backgroundVersion, channel: backgroundRoute.channel,
    session: backgroundRoute.nonce + "/" + page.id, fileName: figma.root.name,
    fileKey: figma.fileKey || null, pageId: page.id, pageName: page.name };
}

function checkRoute(p) {
  const actual = channelContext();
  if (actual.channel !== p.channel || actual.session !== p.session)
    throw new Error("Channel, connection or page changed. Read get_channel_context again.");
}

function onPage(node) {
  while (node && node.type !== "PAGE") node = node.parent;
  return node && node.id === figma.currentPage.id;
}

async function exactDesignNode(id) {
  const n = await resolveExactNode(id);
  if (!n || n.id !== id || !onPage(n) || n.type === "PAGE")
    throw new Error("Missing exact node on current page: " + id);
  return n;
}

async function readEmailDesign(command, p) {
  checkRoute(p);
  const root = await exactDesignNode(p.nodeId);
  let result;
  if (command === "get_full_node_data") {
    const raw = await root.exportAsync({format:"JSON_REST_V1"});
    if (!raw.document || raw.document.id !== p.nodeId) throw Error("Unexpected export root");
    result = raw;
  } else if (command === "get_original_image") {
    const paint = root.fills && root.fills[p.fillIndex || 0];
    const image = paint && paint.type === "IMAGE" && paint.imageHash && figma.getImageByHash(paint.imageHash);
    if (!image) throw Error("No image at the requested fill index");
    const bytes = await image.getBytesAsync();
    result = {nodeId:root.id, imageHash:paint.imageHash, imageData:figma.base64Encode(bytes)};
  } else if (command === "compare_frames") {
    const other = await exactDesignNode(p.otherNodeId);
    const a = (await root.exportAsync({format:"JSON_REST_V1"})).document;
    const b = (await other.exportAsync({format:"JSON_REST_V1"})).document;
    const changes = [];
    function compare(x,y,path) {
      if (!x || !y) {
        changes.push({path,missing:x ? "right" : "left"});
        return;
      }
      const fields = Array.from(new Set(Object.keys(x).concat(Object.keys(y)))).filter(k =>
        !["children","id","absoluteBoundingBox","absoluteRenderBounds"].includes(k) &&
        JSON.stringify(x[k]) !== JSON.stringify(y[k]));
      for (const k of ["absoluteBoundingBox","absoluteRenderBounds"]) {
        function relative(n,r) {
          const box = n[k], base = r.absoluteBoundingBox;
          return box && base ? [box.x-base.x,box.y-base.y,box.width,box.height] : box;
        }
        if (JSON.stringify(relative(x,a)) !== JSON.stringify(relative(y,b))) fields.push(k);
      }
      if (fields.length) changes.push({path,left:x.id,right:y.id,fields});
      const l = x.children || [], r = y.children || [];
      for (let i=0;i<Math.max(l.length,r.length);i++) compare(l[i],r[i],path+"/"+i);
    }
    compare(a,b,"root");
    result = {left:a.id,right:b.id,changes};
  } else {
    result = await inspectEmail(root,command,p.idsOnly);
  }
  checkRoute(p);
  return result;
}

async function inspectEmail(root,command,idsOnly) {
  const fonts = new Map(), variableIds = new Set(), links = [], issues = [], layers = [];
  function bindings(value) {
    if (!value || typeof value !== "object") return;
    if (value.type === "VARIABLE_ALIAS") variableIds.add(value.id);
    else Object.values(value).forEach(bindings);
  }
  function visit(n,parentId,visible) {
    if (layers.length >= 5000) throw Error("Select a subtree of at most 5000 layers");
    visible = visible && n.visible !== false;
    layers.push({id:n.id,parentId,name:n.name,type:n.type,visible,width:n.width,height:n.height});
    if (idsOnly) {
      for (const child of n.children || []) visit(child,n.id,visible);
      return;
    }
    const add = (kind,value) => links.push({nodeId:n.id,kind,value,visible});
    for (const annotation of n.annotations || []) {
      const label = annotation.labelMarkdown || annotation.label || "";
      for (const url of label.match(/(?:[a-z][a-z0-9+.-]*:\/\/|mailto:)[^\s<>"\]]+/gi) || [])
        add("annotation",url.replace(/[),.]+$/,""));
    }
    bindings(n.boundVariables);
    if (n.type === "TEXT") {
      if (visible && !n.characters.trim()) issues.push({nodeId:n.id,issue:"empty_text"});
      if (n.hasMissingFont) issues.push({nodeId:n.id,issue:"missing_font"});
      for (const run of n.getStyledTextSegments(["fontName","hyperlink"])) {
        fonts.set(JSON.stringify(run.fontName),run.fontName);
        if (run.hyperlink) add("text",{target:run.hyperlink,start:run.start,end:run.end});
      }
    }
    if (visible && n.fills && Array.isArray(n.fills) &&
        n.fills.some(f=>f.type==="IMAGE" && f.visible!==false && !f.imageHash))
      issues.push({nodeId:n.id,issue:"missing_image"});
    for (const child of n.children || []) visit(child,n.id,visible);
  }
  const skipHidden = figma.skipInvisibleInstanceChildren;
  try {
    figma.skipInvisibleInstanceChildren = false;
    visit(root,null,true);
  } finally {
    figma.skipInvisibleInstanceChildren = skipHidden;
  }
  if (command === "get_fonts") return {fonts:Array.from(fonts.values())};
  if (command === "get_all_links") return {links};
  if (command === "get_design_variables") {
    const variables = [];
    for (const id of variableIds) {
      const v = await figma.variables.getVariableByIdAsync(id);
      variables.push(v ? {id,name:v.name,type:v.resolvedType,collectionId:v.variableCollectionId,
        valuesByMode:v.valuesByMode} : {id,unresolved:true});
    }
    return {variables};
  }
  if (command === "validate_email") return {nodeId:root.id,checked:layers.length,issues};
  return {nodeId:root.id,layers,links,fonts:Array.from(fonts.values()),issues};
}

async function exportState(node) {
  const ids = [], details = [];
  function visit(n) {
    ids.push(n.id);
    // REST snapshots can omit path geometry and local font availability.
    if (n.type === "VECTOR") details.push([n.id,n.vectorPaths]);
    if (n.type === "TEXT") details.push([n.id,!!n.hasMissingFont]);
    for (const child of n.children || []) visit(child);
  }
  visit(node);
  const raw = await node.exportAsync({format:"JSON_REST_V1"});
  let index = 0;
  function verify(n) {
    if (!n || ids[index++] !== n.id) throw Error("Incomplete export state for " + node.id);
    for (const child of n.children || []) verify(child);
  }
  verify(raw.document);
  if (index !== ids.length) throw Error("Incomplete export state for " + node.id);
  return {id:node.id,document:raw.document,details};
}

async function exportEmailAssets(p) {
  checkRoute(p);
  if (!Array.isArray(p.items) || !p.items.length || p.items.length > 16) throw Error("Expected 1–16 exports");
  const hidden = figma.skipInvisibleInstanceChildren;
  try {
    if (p.stateOnly) figma.skipInvisibleInstanceChildren = false;
    const images = [];
    let size = 0;
    for (let start=0; start<p.items.length; start+=4) {
      checkRoute(p);
      const group = await Promise.all(p.items.slice(start,start+4).map(async item=>{
        const node = await exactDesignNode(item.nodeId);
        checkRoute(p);
        const image = p.stateOnly ? await exportState(node) : await exportNodeAsImage(item,node);
        checkRoute(p);
        return image;
      }));
      for (const image of group) {
        size += p.stateOnly ? JSON.stringify(image).length : image.imageData.length;
        if (size > 12*1024*1024) throw Error("Export exceeds 12 MiB. Request a smaller batch");
        images.push(image);
      }
    }
    return p.stateOnly ? {states:images} : {images};
  } finally {
    if (p.stateOnly) figma.skipInvisibleInstanceChildren = hidden;
  }
}

async function probeNode(p) {
  checkRoute(p);
  const previous=figma.skipInvisibleInstanceChildren;
  try {
    figma.skipInvisibleInstanceChildren=false;
    const n=await resolveExactNode(p.nodeId);
    checkRoute(p);
    return {id:p.nodeId,present:!!(n && n.id===p.nodeId && onPage(n))};
  }finally{figma.skipInvisibleInstanceChildren=previous}
}

let writingBatch=false;

async function applyFrameChanges(p) {
  if(writingBatch) throw Error("Another batch is running");
  checkRoute(p);
  if(!Array.isArray(p.changes)||!p.changes.length||p.changes.length>100) throw Error("Expected 1–100 changes");
  writingBatch=true;
  const previous=figma.skipInvisibleInstanceChildren;
  const results=[], prepared=[], seen=new Set();
  try {
    figma.skipInvisibleInstanceChildren=false;
    const frame=await exactDesignNode(p.frameId);
    for(const c of p.changes) {
      const n=await exactDesignNode(c.nodeId);
      checkScope(frame, n);
      const key=n.id+"/"+(["image","fill"].includes(c.op)?"fills":c.op);
      if(seen.has(key)) throw Error("Duplicate property: "+key);
      seen.add(key);
      let field, value, font;
      if(c.op==="text" && n.type==="TEXT" && typeof c.text==="string"){
        field="characters"; value=c.text; font=n.fontName;
        if(typeof font==="symbol") throw Error("Mixed fonts require a separate text edit");
        await figma.loadFontAsync(font);
      }else if(c.op==="visible" && typeof c.visible==="boolean"){
        field="visible";value=c.visible;
      }else if(c.op==="rename" && typeof c.name==="string" && c.name.trim()){
        field="name";value=c.name;
      }else if(c.op==="fill" && "fills" in n){
        const alpha=c.a===undefined?1:c.a;
        if(![c.r,c.g,c.b,alpha].every(x=>Number.isFinite(x)&&x>=0&&x<=1))throw Error("Invalid RGBA");
        field="fills";value=[{type:"SOLID",color:{r:c.r,g:c.g,b:c.b},opacity:alpha}];
      }else if(c.op==="image" && "fills" in n){
        if(!!c.sourceId===!!c.imageBase64)throw Error("Specify one image source");
        let hash,mode=c.scaleMode;
        if(c.sourceId){
          const source=await exactDesignNode(c.sourceId);
          checkScope(frame, source);
          const paints=Array.isArray(source.fills)?source.fills.filter(f=>f.type==="IMAGE"&&f.visible!==false):[];
          if(paints.length!==1||!paints[0].imageHash)throw Error("Expected a single image fill");
          hash=paints[0].imageHash;
          mode=mode||paints[0].scaleMode;
        }else hash=figma.createImage(figma.base64Decode(c.imageBase64)).hash;
        mode=mode||"FILL";
        if(!["FIT","FILL"].includes(mode))throw Error("Expected FIT or FILL");
        field="fills";value=[{type:"IMAGE",imageHash:hash,scaleMode:mode}];
      }else throw Error("Unsupported operation or target: "+c.op+" "+n.id);
      prepared.push({c,n,field,value});
    }
    checkRoute(p);
    for(const item of prepared) checkScope(frame, item.n);
    for(const {c,n,field,value} of prepared){
      try{
        checkRoute(p);
        checkScope(frame, n);
        const same=()=>{
          if(field!=="fills")return n[field]===value;
          if(!Array.isArray(n.fills))return false;
          const a=n.fills[0], b=value[0];
          if(n.fills.length!==1||!a||a.type!==b.type||a.visible===false)return false;
          if(b.type==="IMAGE")return a.imageHash===b.imageHash&&a.scaleMode===b.scaleMode;
          return ["r","g","b"].every(k=>Math.abs(a.color[k]-b.color[k])<0.00001)&&
            Math.abs((a.opacity===undefined?1:a.opacity)-b.opacity)<0.00001;
        };
        const skipped=same();
        if(!skipped)n[field]=value;
        if(!same())throw Error("Readback mismatch");
        results.push({nodeId:n.id,op:c.op,skipped,verified:true});
      }catch(e){
        return {verified:false,results,failedIndex:results.length,nodeId:c.nodeId,error:String(e),rereadRequired:true};
      }
    }
    return {verified:true,results};
  }finally{figma.skipInvisibleInstanceChildren=previous;writingBatch=false}
}

function checkScope(frame, node) {
  if (!frame || frame.type !== "FRAME" || !onPage(frame) || frame.removed)
    throw new Error("Expected an existing FRAME on the bound page");
  let inside = false;
  for (let n = node; n && n.type !== "PAGE"; n = n.parent) {
    if (n.locked)
      throw new Error("Locked or protected ancestor: " + n.id);
    if (n.id === frame.id) inside = true;
  }
  if (!inside)
    throw new Error("Outside permitted frame or protected root: " + node.id);
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = stableValue(value[key]);
  return out;
}

function equalValue(a, b) { return JSON.stringify(stableValue(a)) === JSON.stringify(stableValue(b)); }

function writableNotes(notes) {
  return notes.map(note => {
    const copy = Object.assign({}, note);
    if (copy.labelMarkdown !== undefined) delete copy.label;
    return copy;
  });
}

const rangeKeys = ["fontName","fontSize","hyperlink","textCase","textDecoration","letterSpacing",
  "lineHeight","fills","listOptions","listSpacing","indentation","paragraphIndent","paragraphSpacing"];

const visualKeys = ("name visible opacity blendMode fills strokes strokeWeight strokeAlign strokeJoin strokeCap " +
  "strokeTopWeight strokeRightWeight strokeBottomWeight strokeLeftWeight strokeMiterLimit dashPattern " +
  "cornerRadius topLeftRadius topRightRadius bottomLeftRadius bottomRightRadius cornerSmoothing effects " +
  "clipsContent isMask maskType arcData pointCount innerRadius textAlignHorizontal textAlignVertical " +
  "textTruncation maxLines autoRename").split(" ");

const layoutKeys = ("layoutMode layoutWrap primaryAxisAlignItems counterAxisAlignItems counterAxisAlignContent " +
  "paddingLeft paddingRight paddingTop paddingBottom itemSpacing counterAxisSpacing itemReverseZIndex " +
  "strokesIncludedInLayout minWidth maxWidth minHeight maxHeight primaryAxisSizingMode counterAxisSizingMode").split(" ");

const positionKeys = ["layoutPositioning","layoutAlign","layoutGrow","constraints","layoutSizingHorizontal","layoutSizingVertical"];

const nodeFactories = { FRAME:"createFrame", RECTANGLE:"createRectangle", ELLIPSE:"createEllipse",
  VECTOR:"createVector", LINE:"createLine", POLYGON:"createPolygon", STAR:"createStar", TEXT:"createText",
  COMPONENT:"createComponent", INSTANCE:"createFrame", GROUP:"createFrame", BOOLEAN_OPERATION:"createFrame" };

async function instanceReferences(node) {
  const refs = new Map();
  if (node.type !== "INSTANCE" || !node.exportAsync) return refs;
  try {
    const data = await libraryRead(node.exportAsync({format:"JSON_REST_V1"}),"instance metadata " + node.id);
    if (!data.document || data.document.id !== node.id || !data.components) return refs;
    function visit(n) {
      const component = n.type === "INSTANCE" && data.components[n.componentId];
      if (component && component.key && component.remote) {
        const main = {id:n.componentId,key:component.key,name:component.name,remote:true,type:"COMPONENT"};
        refs.set(n.id,main);
        rememberLibraryComponent(main);
      }
      for (const child of n.children || []) visit(child);
    }
    visit(data.document);
  } catch (_) { /* Fall back to the live Plugin API for missing references. */ }
  return refs;
}

async function libraryRead(promise, operation) {
  let timer;
  try {
    return await Promise.race([promise,new Promise((_,reject) => {
      timer = setTimeout(() => reject(new Error("Timed out reading " + operation)), 10000);
    })]);
  } finally { clearTimeout(timer); }
}

async function packEmailNode(p) {
  checkRoute(p);
  const images = {}, warnings = [], hashes = new Set();
  const categories = new Map();
  let count = 0;
  function clean(value) {
    return JSON.parse(JSON.stringify(value, (k, v) => {
      if (k === "imageHash" && v) hashes.add(v);
      if (k === "boundVariables") return undefined;
      return v;
    }));
  }
  async function pack(n,refs) {
    if (n.type === "INSTANCE" && !refs) refs = await instanceReferences(n);
    if (++count > 2000 || !nodeFactories[n.type] || n.layoutMode === "GRID")
      throw new Error("Unsupported type, grid or over 2000 layers: " + n.type + " " + n.id);
    const props = {};
    for (const k of visualKeys.concat(layoutKeys, positionKeys, ["relativeTransform","locked","textAutoResize"])) {
      if (!(k in n)) continue;
      const v = n[k];
      if (typeof v !== "symbol" && v !== undefined) props[k] = clean(v);
    }
    const d = { id:n.id, type:n.type, width:n.width, height:n.height, props, children:[] };
    if (n.boundVariables && Object.keys(n.boundVariables).length) d.hasVariables = true;
    if (n.type === "VECTOR") d.paths = clean(n.vectorPaths);
    if (n.type === "BOOLEAN_OPERATION") d.operation = n.booleanOperation;
    if (n.type === "TEXT") {
      d.text = n.characters;
      d.runs = clean(n.getStyledTextSegments(rangeKeys));
      if (!d.text) { d.font = clean(n.fontName); d.size = n.fontSize; }
    }
    if (n.type === "INSTANCE") {
      const main = refs.get(n.id) || await libraryRead(n.getMainComponentAsync(), "main component " + n.id);
      d.key = main && main.key;
      try { d.values = clean(n.componentProperties); } catch (_) { warnings.push(n.id + ": component properties unavailable"); }
      d.overrides = clean(n.overrides);
    }
    if (n.type === "COMPONENT") {
      d.key = n.key;
      warnings.push(n.id + ": new local component, property definitions and library key not cloned");
    }
    if ("annotations" in n && n.annotations.length) {
      d.notes = clean(n.annotations);
      for (const a of d.notes) if (a.categoryId) categories.set(a.categoryId, null);
    }
    if ("reactions" in n && n.reactions.length) d.reactions = clean(n.reactions);
    if ("children" in n) for (const child of n.children) d.children.push(await pack(child,refs));
    return d;
  }
  const root = await pack(await exactDesignNode(p.nodeId));
  if (categories.size) for (const c of await figma.annotations.getAnnotationCategoriesAsync())
    if (categories.has(c.id)) categories.set(c.id, c.label);
  let length = 0;
  for (const hash of hashes) {
    const image = figma.getImageByHash(hash);
    if (!image) throw new Error("Missing source image: " + hash);
    images[hash] = figma.base64Encode(await libraryRead(image.getBytesAsync(), "image " + hash));
    length += images[hash].length;
    if (length > 12 * 1024 * 1024) throw new Error("Over 12 MiB encoded images. Copy smaller blocks.");
  }
  checkRoute(p);
  return { root, images, categories: Array.from(categories.entries()), count, warnings };
}

async function unpackEmailNode(p) {
  checkRoute(p);
  const parent = await exactDesignNode(p.parentId);
  checkScope(parent, parent);
  for (let a = parent; a; a = a.parent)
    if (a.type === "INSTANCE" || a.type === "COMPONENT") throw new Error("Protected destination");
  const { root, images, categories, warnings } = p.bundle;
  const fonts = new Map(), imageMap = new Map(), components = new Map(), categoryMap = new Map();
  const ids = {}, created = [], linkedInstances = [], detachedInstances = [], pairs = [];
  function scan(d) {
    for (const f of (d.runs || []).map(r => r.fontName).concat(d.font || []))
      fonts.set(JSON.stringify(f), f);
    d.children.forEach(scan);
  }
  scan(root);
  const loadedFonts = new Map();
  function loadFontOnce(font) {
    const key = JSON.stringify(stableValue(font));
    if (!loadedFonts.has(key))
      loadedFonts.set(key,libraryRead(figma.loadFontAsync(font),"font " + font.family + " " + font.style));
    return loadedFonts.get(key);
  }
  await Promise.all(Array.from(fonts.values()).map(loadFontOnce));
  if (categories.length) {
    const local = await figma.annotations.getAnnotationCategoriesAsync();
    for (const [id,label] of categories) {
      const match = local.filter(c => c.label === label);
      if (match.length === 1) categoryMap.set(id, match[0].id);
      else warnings.push("Unmapped annotation category " + id + ": label retained");
    }
  }
  checkRoute(p);
  for (const hash of Object.keys(images))
    imageMap.set(hash, figma.createImage(figma.base64Decode(images[hash])).hash);
  function rewrite(value) {
    return JSON.parse(JSON.stringify(value, (k,v) => {
      if (k === "imageHash" && v) {
        if (!imageMap.has(v)) throw new Error("Missing image " + v);
        return imageMap.get(v);
      }
      if (k === "categoryId") return categoryMap.get(v);
      if ((k === "destinationId" && v) || (v && v.type === "NODE" && v.value)) {
        const old = k === "destinationId" ? v : v.value;
        if (!ids[old]) throw new Error("External node link " + old);
        return k === "destinationId" ? ids[old] : { type:"NODE", value:ids[old] };
      }
      return v;
    }));
  }
  // Paint variable IDs are local to the document. Reassigning an equal resolved
  // color breaks the inherited library binding and creates a spurious override.
  function sameResolved(a,b) {
    if (equalValue(a,b)) return true;
    if (!a || typeof a !== "object") return false;
    return equalValue(JSON.parse(JSON.stringify(a,(k,v) => k === "boundVariables" ? undefined : v)),b);
  }
  function apply(n,d,keys) {
    for (const k of keys) {
      if (!(k in d.props) || !(k in n)) continue;
      const v = rewrite(d.props[k]);
      if (sameResolved(n[k],v)) continue;
      try { n[k] = v; }
      catch (e) {
        if (["fills","strokes","effects","visible","isMask","layoutMode"].includes(k)) throw e;
        warnings.push(d.id + " " + k + ": " + e.message);
      }
    }
  }
  function track(n) { created.push(n); return n; }
  function resize(n,d) {
    if (n.resizeWithoutConstraints && (n.width !== d.width || n.height !== d.height))
      n.resizeWithoutConstraints(d.width, d.height);
  }
  function position(n,d,container) {
    if (container.layoutMode && container.layoutMode !== "NONE") {
      apply(n,d,positionKeys);
      if (n.layoutPositioning !== "ABSOLUTE") return;
    } else apply(n,d,["constraints"]);
    apply(n,d,["relativeTransform"]);
  }
  async function populate(n,d,instanceChild) {
    ids[d.id] = n.id;
    pairs.push({ n,d });
    if (d.type === "TEXT") {
      if (instanceChild && n.characters.length)
        for (const f of n.getRangeAllFontNames(0,n.characters.length)) await loadFontOnce(f);
      if (!instanceChild || !d.text) n.fontName = d.font || d.runs[0].fontName;
      if (n.characters !== d.text) n.characters = d.text;
      if (!d.text && n.fontSize !== d.size) n.fontSize = d.size;
      for (const run of d.runs) {
        const inherited = instanceChild ? n.getStyledTextSegments(rangeKeys,run.start,run.end) : [];
        for (const k of rangeKeys) {
          if (k === "hyperlink" || run[k] === undefined) continue;
          const value = rewrite(run[k]);
          if (inherited.length && inherited.every(part => sameResolved(part[k],value))) continue;
          const setter = "setRange" + k[0].toUpperCase() + k.slice(1);
          n[setter](run.start,run.end,value);
        }
      }
    }
    if (d.paths && !equalValue(n.vectorPaths,d.paths)) n.vectorPaths = d.paths;
    if (d.type !== "GROUP" && d.type !== "BOOLEAN_OPERATION") resize(n,d);
    apply(n,d,visualKeys);
    if (d.type === "TEXT") apply(n,d,["textAutoResize"]);
    if (d.type === "INSTANCE" && n.type === "FRAME" && !("fills" in d.props)) n.fills = [];
    if (!["GROUP","BOOLEAN_OPERATION"].includes(d.type)) {
      if (instanceChild || n.type === "INSTANCE") {
        const children = n.children || [];
        if (children.length !== d.children.length) throw new Error("Instance structure changed");
        for (let i=0; i<children.length; i++) {
          const child = children[i], source = d.children[i];
          if (child.type !== source.type) throw new Error("Instance child type changed");
          await populate(child,source,true);
        }
      } else {
        for (const child of d.children) await build(child,n);
      }
      apply(n,d,layoutKeys);
      // Enabling Auto Layout can contract a fixed axis to its content.
      if (d.props.layoutMode && d.props.layoutMode !== "NONE") {
        resize(n,d);
        apply(n,d,["primaryAxisSizingMode","counterAxisSizingMode"]);
      }
      for (let i=0; i<d.children.length; i++) position(n.children[i],d.children[i],n);
    } else if (instanceChild) {
      if (n.children.length !== d.children.length) throw new Error("Instance group changed");
      for (let i=0; i<d.children.length; i++) await populate(n.children[i],d.children[i],true);
    }
    apply(n,d,["locked"]);
  }
  async function build(d,container) {
    checkRoute(p);
    let n;
    if (d.type === "INSTANCE" && d.key) {
      const mark = pairs.length;
      try {
        const component = components.get(d.key) || await resolveLibraryComponent(d.key);
        checkRoute(p);
        n = track(component.createInstance());
        container.appendChild(n);
        const values = {};
        for (const [key,prop] of Object.entries(d.values || {}))
          if (prop.type !== "INSTANCE_SWAP" && key in n.componentProperties &&
              n.componentProperties[key].value !== prop.value) values[key] = prop.value;
        if (Object.keys(values).length) n.setProperties(values);
        await populate(n,d,false);
        linkedInstances.push(d.id);
        return n;
      } catch (e) {
        if (n && !n.removed) n.remove();
        for (const pair of pairs.splice(mark)) delete ids[pair.d.id];
        if (String(e.message).indexOf("Timed out reading ") === 0) throw e;
        warnings.push(d.id + ": editable frame instead of instance: " + e.message);
        checkRoute(p);
      }
    }
    if (d.type === "INSTANCE") detachedInstances.push(d.id);
    if (d.type === "GROUP" || d.type === "BOOLEAN_OPERATION") {
      const children = [];
      for (const child of d.children) {
        const c = await build(child,container);
        position(c,child,container);
        children.push(c);
      }
      const op = d.operation ? {UNION:"union",SUBTRACT:"subtract",INTERSECT:"intersect",EXCLUDE:"exclude"}[d.operation] : "group";
      n = track(figma[op](children,container));
    } else {
      n = track(figma[nodeFactories[d.type]]());
      container.appendChild(n);
      if (d.type === "COMPONENT") components.set(d.key,n);
    }
    await populate(n,d,false);
    return n;
  }
  try {
    // Stage on this page so target Auto Layout cannot rearrange a half-built group.
    const stage = track(figma.createFrame());
    stage.visible = false;
    const copy = await build(root,stage);
    for (const {n,d} of pairs) {
      if (d.notes) {
        const notes = rewrite(d.notes);
        if (!equalValue(n.annotations,notes)) n.annotations = writableNotes(notes);
      }
      if (d.reactions) {
        try {
          const reactions = rewrite(d.reactions);
          if (!reactions.every(r => r.actions && r.actions.every(a => ["URL","NODE","BACK","CLOSE"].includes(a.type))))
            throw new Error("Unsupported prototype actions");
          await n.setReactionsAsync(reactions);
        } catch (e) { warnings.push(d.id + " reactions: " + e.message); }
      }
      for (const r of d.runs || []) if (r.hyperlink) {
        try {
          n.setRangeHyperlink(r.start,r.end,rewrite(r.hyperlink));
          for (const k of ["fills","textDecoration"])
            n[k === "fills" ? "setRangeFills" : "setRangeTextDecoration"](r.start,r.end,rewrite(r[k]));
        } catch (e) { warnings.push(d.id + " hyperlink: " + e.message); }
      }
    }
    checkRoute(p);
    checkScope(parent, parent);
    if (p.index !== undefined && p.index > parent.children.length) throw new Error("Invalid insertion index");
    parent.insertChild(p.index === undefined ? parent.children.length : p.index,copy);
    if (parent.layoutMode !== "NONE" && p.index !== undefined) {
      apply(copy,root,["layoutAlign","layoutGrow","layoutSizingHorizontal","layoutSizingVertical"]);
    } else {
      if (parent.layoutMode !== "NONE") copy.layoutPositioning = "ABSOLUTE";
      const m = root.props.relativeTransform;
      copy.relativeTransform = [[m[0][0],m[0][1],p.x],[m[1][0],m[1][1],p.y]];
    }
    stage.remove();
    const read = await exactDesignNode(copy.id);
    if (read.parent.id !== parent.id || pairs.length !== p.bundle.count)
      throw new Error("Readback mismatch");
    for (const {n,d} of pairs) {
      if (d.hasVariables && (!n.boundVariables || !Object.keys(n.boundVariables).length))
        warnings.push(d.id + ": variable bindings not retained");
      if (n.type === "INSTANCE" && d.overrides) {
        const expected = d.overrides.map(o => [ids[o.id],o.overriddenFields.slice().sort()]).sort();
        const actual = n.overrides.map(o => [o.id,o.overriddenFields.slice().sort()]).sort();
        if (!equalValue(expected,actual)) warnings.push(d.id + ": verify changed override fields");
      }
      if (n.removed || n.visible !== d.props.visible || (d.type === "TEXT" && n.characters !== d.text))
        throw new Error("Content readback mismatch: " + d.id);
      if (Math.abs(n.width-d.width) > 0.02 || Math.abs(n.height-d.height) > 0.02)
        warnings.push(d.id + ": dimensions changed after layout");
      if (d.notes && !equalValue(n.annotations,rewrite(d.notes))) warnings.push(d.id + ": annotation normalized or changed");
    }
    return { verified:true, id:read.id, parentId:parent.id, ids, layers:pairs.length,
      images:imageMap.size, fonts:Array.from(fonts.values()), linkedInstances, detachedInstances,
      annotations:pairs.reduce((sum,pair) => sum + (pair.d.notes || []).length,0), warnings };
  } catch (e) {
    const remaining = [];
    for (const n of created.reverse()) {
      try { if (!n.removed) n.remove(); } catch (_) { remaining.push(n.id); }
    }
    throw new Error(e.message + (remaining.length ? " Check remaining IDs: " + remaining.join(",") : ""));
  }
}

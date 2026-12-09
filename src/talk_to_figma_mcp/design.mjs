import {z} from "zod";

// Standalone tools and batch operations share the same fields.
export function registerDesignTools({tool,send,write,route,id,preparePhotos}) {
  const ref=z.union([id,z.string().regex(/^\$[A-Za-z][A-Za-z0-9_]{0,39}$/)]);
  const alias=z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,39}$/).optional();
  const ids=z.array(id).min(1).max(100);
  const name=z.string().min(1), num=z.number(), size=num.min(0.01).max(100000);
  const index=z.number().int().nonnegative(), list=s=>z.array(z.strictObject(s)).min(1).max(100);
  const one={nodeId:id}, many={nodeIds:ids}, root={nodeId:id.optional()};
  const reads={
    get_document_info:["Current file, pages and current top-level layers",{}],
    get_selection:["Selected node IDs on this page",{}],
    read_my_design:["Inspect selected layers, including text and geometry",{}],
    get_node_info:["Inspect one layer and list its children",one],
    get_node_snapshot:["Read layer properties, component identity, layout and overrides",one],
    get_nodes_info:["Inspect multiple exact layers in order",many],
    get_local_components:["Find local components in the file, optionally filter by name",{query:name.optional()}],
    get_styles:["List local styles and their values",{}],
    get_instance_overrides:["Read instance properties and overridden fields",one],
    get_reactions:["Read prototype interactions",many],
    get_annotations:["Read annotations below a node or on this page",root],
    scan_text_nodes:["Find text layers under a node or on this page",root],
    scan_nodes_by_types:["Find layer types under a node or on this page",{...root,types:z.array(name).min(1)}]
  };
  const exec=(cmd,p)=>send(cmd,p,50000,p.channel);
  for(const [action,[description,fields]] of Object.entries(reads))
    tool(action,description,{...route,...fields},p=>exec("design_read",{...p,action}));
  tool("export_node_as_image","Export a layer to PNG, JPG, SVG or PDF",{...route,...one,
    format:z.enum(["PNG","JPG","SVG","PDF"]).default("PNG"),scale:num.positive().max(4).default(1)},
    async p=>(await exec("export_multiple_nodes",{channel:p.channel,session:p.session,
      items:[{nodeId:p.nodeId,format:p.format,scale:p.scale}]})).images[0]);
  if(!write)return;
  const rgba={r:num.min(0).max(1),g:num.min(0).max(1),b:num.min(0).max(1),a:num.min(0).max(1).optional()};
  const place={parentId:ref.optional(),x:num.optional(),y:num.optional(),name:name.optional(),as:alias};
  const dims={width:size,height:size}, rect={...place,...dims};
  const target={nodeId:ref}, align=z.enum(["MIN","CENTER","MAX"]);
  const sizing=z.enum(["FIXED","HUG","FILL"]);
  const note={label:name,categoryId:name.optional(),index:index.optional()};
  const component={componentKey:name.optional(),componentId:id.optional()};
  const ops={
    create_frame:["create_frame",rect,"Create an editable frame"],
    create_rectangle:["create_rectangle",rect,"Create a rectangle"],
    create_section:["create_section",rect,"Create a section on a page or in another section"],
    create_text:["create_text",{...place,text:z.string(),fontFamily:name.optional(),fontStyle:name.optional(),fontSize:size.optional()},"Create an editable text layer"],
    create_component_instance:["instance",{...place,...component},"Insert a component by local ID or published key"],
    clone_node:["clone",{...place,...target},"Clone a layer into its parent or an explicit destination"],
    move_node:["move",{...target,x:num,y:num},"Position a layer in parent coordinates"],
    resize_node:["resize",{...target,...dims},"Resize a layer"],
    set_parent:["parent",{...target,parentId:ref,index:index.optional()},"Move a layer to a new parent or reorder it"],
    set_text_content:["text",{...target,text:z.string()},"Replace text with a single font"],
    set_visibility:["visible",{...target,visible:z.boolean()},"Show or hide a layer"],
    rename_node:["rename",{...target,name},"Rename a layer"],
    set_fill_color:["fill",{...target,...rgba},"Replace fills with a solid RGBA paint (0–1)"],
    set_image_fill:["image",{...target,sourceId:ref.optional(),imagePath:name.optional(),imageBase64:name.optional(),scaleMode:z.enum(["FIT","FILL"]).optional()},"Replace fills using one local imagePath, imageBase64 or sourceId"],
    set_stroke_color:["stroke",{...target,...rgba,weight:num.nonnegative().optional()},"Set stroke paint and optional weight"],
    set_corner_radius:["radius",{...target,radius:num.nonnegative()},"Set uniform corner radius"],
    set_layout_mode:["layout",{...target,mode:z.enum(["HORIZONTAL","VERTICAL","NONE"])},"Set auto layout direction or disable it"],
    set_padding:["padding",{...target,top:num,right:num,bottom:num,left:num},"Set four auto layout paddings"],
    set_axis_align:["align",{...target,primary:z.enum(["MIN","CENTER","MAX","SPACE_BETWEEN"]),counter:align},"Set primary and counter axis alignment"],
    set_layout_sizing:["sizing",{...target,horizontal:sizing,vertical:sizing},"Set width and height sizing behavior"],
    set_item_spacing:["spacing",{...target,spacing:num},"Set auto layout item spacing"],
    set_annotation:["annotation",{...target,...note},"Append annotation or replace at zero-based index"],
    set_instance_overrides:["overrides",{...target,properties:z.record(name,z.union([z.string(),z.boolean()])).optional(),sourceId:ref.optional(),...component},"Set component properties, swap component, or transfer overrides from another instance"]
  };
  const variants=Object.values(ops).map(([op,fields])=>z.strictObject({op:z.literal(op),...fields}));
  async function batch(p,changes,single=false) {
    const payload={channel:p.channel,session:p.session,frameId:p.frameId,
      changes:await preparePhotos(changes),single};
    if(JSON.stringify(payload).length>12000000)throw Error("Batch too large");
    return exec("apply_frame_changes",payload);
  }
  tool("apply_frame_changes","Apply up to 100 changes in order in one frame. Use as on creation and $alias later. A page scope is only for creating new designs. Inspect verified, results and failedIndex before retrying.",
    {...route,frameId:id,changes:z.array(z.discriminatedUnion("op",variants)).min(1).max(100)},p=>batch(p,p.changes));
  for (const [action,[op,fields,description]] of Object.entries(ops)) {
    tool(action,description+". Supply the containing frameId, or the page ID for top-level creation.",
      {...route,frameId:id,...fields},p=>{
        const {channel,session,frameId,...args}=p;
        return batch(p,[{op,...args}],true);
      });
  }
  for(const [action,op,fields] of [["set_multiple_text_contents","text",{...one,text:z.string()}],
    ["set_multiple_annotations","annotation",{...one,...note}]])
    tool(action,"Apply multiple "+op+" edits in one frame",{...route,frameId:id,items:list(fields)},
      p=>batch(p,p.items.map(item=>({...item,op}))));
  const commands={
    create_page:["Create a named page without switching the active page",{name}],
    set_focus:["Scroll and zoom to a layer",one],
    set_selections:["Select exact layers",many],
    set_default_connector:["Remember an existing connector in this session",{connectorId:id}],
    create_connections:["Draw flow connectors using a template on this page",{connectorId:id.optional(),connections:list({from:id,to:id,label:z.string().optional()})}]
  };
  for (const [action,[description,fields]] of Object.entries(commands))
    tool(action,description,{...route,...fields},p=>exec("design_write",{...p,action}));
  for (const action of ["delete_node","delete_multiple_nodes","delete_node_in_frame","delete_nodes_in_frame",
                        "delete_annotation","delete_multiple_annotations","clear_annotations"]) {
    const notes=action.includes("annotation");
    const fields=notes ? {...one,...(action==="clear_annotations"?{}:action==="delete_annotation"?{index}:{indices:z.array(index).min(1).max(100)})} :
      action.includes("nodes")?many:one;
    tool(action,"Remove only explicit targets inside frameId. Requires confirmation in the plugin.",
      {...route,frameId:id,...fields},p=>exec("design_delete",{...p,action}));
  }
}

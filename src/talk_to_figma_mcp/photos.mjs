import {readFile, stat} from "node:fs/promises";
import {isAbsolute} from "node:path";

// Materialize local photos before issuing a single write. Bound both the
// number of file reads and the total size sent over the plugin socket.
export async function preparePhotos(changes) {
  const result = changes.slice();
  let budget = 12000000 - JSON.stringify(changes).length;
  if (budget < 0) throw Error("Batch too large");
  const jobs = [];
  for (const [index, item] of changes.entries()) {
    if (item.op !== "image") continue;
    const {imagePath, imageBase64, sourceId} = item;
    if ([imagePath, imageBase64, sourceId].filter(Boolean).length !== 1)
      throw Error("Specify one image source");
    if (imagePath) {
      if (!isAbsolute(imagePath) || /^[\\/]{2}/.test(imagePath)) throw Error("Expected an absolute local photo path");
      jobs.push(index);
    }
  }
  for (let i=0; i<jobs.length; i+=4) {
    await Promise.all(jobs.slice(i,i+4).map(async index=>{
      const {imagePath, ...item} = changes[index];
      const info = await stat(imagePath);
      if (!info.isFile() || !info.size) throw Error("Expected a non-empty photo file");
      budget -= 4*Math.ceil(info.size/3);
      if (budget < 0) throw Error("Batch too large");
      const bytes = await readFile(imagePath);
      if (bytes.length !== info.size) throw Error("Photo changed during preparation");
      if (!(bytes.subarray(0,3).toString("hex")==="ffd8ff" ||
            bytes.subarray(0,8).toString("hex")==="89504e470d0a1a0a" ||
            ["GIF87a","GIF89a"].includes(bytes.toString("ascii",0,6)) ||
            (bytes.toString("ascii",0,4)==="RIFF" && bytes.toString("ascii",8,12)==="WEBP")))
        throw Error("Invalid photo header at change " + index);
      result[index] = {...item,imageBase64:bytes.toString("base64")};
    }));
  }
  return result;
}

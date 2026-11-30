"use strict";

const fs = require("fs");

const EXTENSIONS = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/ktx2": ".ktx2", "image/avif": ".avif" };

function readModel(file) {
  if (/\.gltf$/i.test(file)) return { json: JSON.parse(fs.readFileSync(file, "utf8")) };
  const fd = fs.openSync(file, "r");
  try {
    const header = Buffer.alloc(20);
    if (fs.readSync(fd, header) !== 20 || header.readUInt32LE(0) !== 0x46546c67 ||
        header.readUInt32LE(4) !== 2 || header.readUInt32LE(16) !== 0x4e4f534a) return {};
    const length = header.readUInt32LE(12);
    if (length > fs.fstatSync(fd).size - 20) return {};
    const data = Buffer.alloc(length);
    fs.readSync(fd, data, 0, length, 20);
    const bin = Buffer.alloc(8);
    fs.readSync(fd, bin, 0, 8, 20 + length);
    return { json: JSON.parse(data.toString("utf8")), binOffset: 28 + length,
      binLength: bin.readUInt32LE(4) === 0x004e4942 ? bin.readUInt32LE(0) : 0 };
  } finally {
    fs.closeSync(fd);
  }
}

function inspect(file) {
  const { json, binOffset, binLength } = readModel(file);
  if (!json) return { maps: [], external: false };
  const external = [...(json.images || []), ...(json.buffers || [])].some((item) => item.uri && !item.uri.startsWith("data:"));
  const labels = new Map();
  function label(info, name) {
    const texture = json.textures?.[info?.index];
    const image = texture?.extensions?.KHR_texture_basisu?.source ?? texture?.extensions?.EXT_texture_webp?.source ??
      texture?.extensions?.EXT_texture_avif?.source ?? texture?.source;
    if (image !== undefined && !labels.has(image)) labels.set(image, name);
  }
  for (const material of json.materials || []) {
    label(material.pbrMetallicRoughness?.baseColorTexture, "base_color");
    label(material.pbrMetallicRoughness?.metallicRoughnessTexture, "metallic_roughness");
    label(material.normalTexture, "normal");
    label(material.occlusionTexture, "occlusion");
    label(material.emissiveTexture, "emissive");
  }
  const names = new Set();
  const maps = (json.images || []).flatMap((image, index) => {
    const view = json.bufferViews?.[image.bufferView];
    const data = /^data:(image\/[\w.+-]+);base64,(.+)$/s.exec(image.uri || "");
    const ext = EXTENSIONS[image.mimeType || data?.[1]];
    const offset = view?.byteOffset ?? 0;
    const embedded = view?.buffer === 0 && binLength && offset >= 0 && view.byteLength > 0 && offset + view.byteLength <= binLength;
    if (!ext || (!embedded && !data)) return [];
    const label = labels.get(index) || "image_" + (index + 1);
    const name = (names.has(label) ? label + "_" + (index + 1) : label) + ext;
    names.add(label);
    return [{ name, ...(embedded ? { offset: binOffset + offset, length: view.byteLength } : { base64: data[2] }) }];
  });
  return { maps, external };
}

function readMap(file, image) {
  let data;
  if (image.base64) data = Buffer.from(image.base64, "base64");
  else {
    const fd = fs.openSync(file, "r");
    try {
      data = Buffer.alloc(image.length);
      if (fs.readSync(fd, data, 0, data.length, image.offset) !== data.length) throw new Error("Incomplete GLB texture in " + file);
    } finally {
      fs.closeSync(fd);
    }
  }
  return data;
}

function writeMap(file, image, destination) {
  fs.writeFileSync(destination, readMap(file, image), { flag: "wx" });
}

function sameMap(file, image, other) {
  const info = fs.statSync(other, { throwIfNoEntry: false });
  if (!info?.isFile() || (image.length && info.size !== image.length)) return false;
  return fs.readFileSync(other).equals(readMap(file, image));
}

module.exports = { inspect, writeMap, sameMap };

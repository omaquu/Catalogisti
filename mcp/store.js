"use strict";
/**
 * Catalogisti library store — shared by the desktop app (main.js) and the MCP server.
 *
 * Everything lives in one JSON file, library.json, inside the data folder:
 *   CATALOGISTI_DATA env var, or --data-dir <path>, or %APPDATA%/Catalogisti/library.
 * Every change is a read-modify-write of that file with an atomic rename, so the app
 * and any number of agents can work on the same library without a database.
 */
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const embeddedMaps = require("./embedded-maps");
const { createReferenceLookup } = require("./modly-reference");
const { MAP_SUFFIXES: PBR_SUFFIXES, MATERIALS: PBR_MATERIALS } = require("./pbr");

const SCHEMA = 2;

const MODEL_CATEGORIES = [
  "Weapon parts", "Armor", "Accessories", "Characters", "Enemies", "Creatures", "Buildings",
  "Building parts", "Props", "Furniture", "Vehicles", "Railway", "Nature", "Other",
];
const TEXTURE_CATEGORIES = [
  "Walls", "Ground", "Floors", "Roofs", "Stone", "Brick", "Wood", "Metal", "Fabric & leather",
  "Nature", "Decals", "Other",
];
const DECISIONS = ["unreviewed", "approved", "needs_fix", "regenerate", "remove"];
const FLAGS = {
  reduce_tris: "Could try reducing triangles further",
  duplicate_exists: "Another similar asset already exists",
  bad_texture: "Texture problems (seams, blur, wrong colours)",
  bad_scale: "Wrong scale or pivot",
  broken_mesh: "Holes, torn or inverted surfaces",
};
const MODEL_EXT = new Set([".glb", ".gltf"]);
const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".tga", ".bmp"]);
const SKIP_DIRS = new Set([".git", ".godot", "node_modules", "__pycache__", ".import", "Archives", "backups"]);

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function defaultDataDir() {
  const base = process.env.APPDATA || path.join(os.homedir(), ".config");
  return path.join(base, "Catalogisti", "library");
}

let DATA_DIR = process.env.CATALOGISTI_DATA || argValue("--data-dir") || defaultDataDir();

function setDataDir(dir) { DATA_DIR = dir; }
function dataDir() { return DATA_DIR; }
function libraryPath() { return path.join(DATA_DIR, "library.json"); }
function thumbsDir() { return path.join(DATA_DIR, "thumbs"); }

function emptyLibrary() {
  return { schema: SCHEMA, revision: 0, updated: new Date().toISOString(), assets: [], requests: [], projects: [] };
}

function load() {
  try {
    const lib = JSON.parse(fs.readFileSync(libraryPath(), "utf-8"));
    lib.assets ??= []; lib.requests ??= []; lib.projects ??= [];
    for (const a of lib.assets) normalizeCategories(a);
    return lib;
  } catch (error) {
    if (error.code === "ENOENT") return emptyLibrary();
    // A damaged library is never silently replaced: keep a copy and refuse to continue.
    throw new Error("library.json could not be read (" + error.message + "). Fix or restore it; it was not overwritten.");
  }
}

function save(lib, by = "app") {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  lib.schema = SCHEMA;
  lib.revision = (lib.revision || 0) + 1;
  lib.updated = new Date().toISOString();
  lib.updated_by = by;
  const tmp = libraryPath() + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(lib, null, 1) + "\n", "utf-8");
  // Keep one previous copy for recovery.
  if (fs.existsSync(libraryPath())) {
    try { fs.copyFileSync(libraryPath(), libraryPath() + ".bak"); } catch { /* best effort */ }
  }
  fs.renameSync(tmp, libraryPath());
  return lib;
}

/** Read the newest library, apply fn, write it back. Returns fn's result. */
function mutate(fn, by = "app") {
  const lib = load();
  const result = fn(lib);
  save(lib, by);
  return result;
}

// ── Helpers ──

const STOP = new Set(["the", "and", "of", "a", "an", "with", "for", "gr", "lod", "lod0", "final", "new", "copy", "textured",
  "model", "mesh", "glb", "png", "jpg", "webp", "diff", "albedo", "basecolor", "color", "col", "rgba", "2k", "1k", "4k", "8k",
  "front", "views", "view", "moni", "mindflower", "disp", "height16bit", "height", "normal", "orm", "nor", "rough", "ao", "gl"]);

function slugify(text) {
  return String(text).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "asset";
}

function normTag(tag) {
  return String(tag).trim().replace(/^#+/, "").toLowerCase().replace(/[^a-z0-9_\-& ]+/g, "").replace(/\s+/g, "-").slice(0, 40);
}

function prettyName(file) {
  const stem = path.basename(file, path.extname(file));
  return stem.replace(/[_\-]+/g, " ").replace(/\s+/g, " ").trim().replace(/\b\w/g, (c) => c.toUpperCase());
}

function tokens(text) {
  return String(text).toLowerCase().split(/[^a-z0-9]+/)
    .map((t) => (/^[a-z]{3,}\d+$/.test(t) ? t.replace(/\d+$/, "") : t))
    .filter((t) => t.length > 1 && !STOP.has(t) && !/^\d+$/.test(t) && !/^v\d+$/.test(t));
}

const MATERIAL_WORDS = ["brass", "bronze", "copper", "iron", "steel", "gold", "silver", "leather", "wood", "wooden", "stone",
  "marble", "brick", "glass", "fabric", "cloth", "fur", "bone", "crystal", "enamel", "rust", "rusty", "moss", "slate",
  "cobblestone", "granite", "plaster", "gravel", "sand", "mud", "dirt", "grass", "concrete", "tile", "copper"];

function autoTags(name, extra = []) {
  const out = new Set();
  for (const t of tokens(name)) out.add(t === "wooden" ? "wood" : t === "rusty" ? "rust" : t);
  for (const e of extra) if (e) for (const t of tokens(e)) if (MATERIAL_WORDS.includes(t)) out.add(t);
  return [...out].slice(0, 8).map(normTag).filter(Boolean);
}

const MODEL_RULES = [
  ["Weapon parts", /pommel|grip|handle|guard|crossguard|nozzle|barrel|blade|hammer.?head|axe.?head|cartridge|regulator|bellows|scope|trigger|muzzle|weapon|sword|gun|shotgun|rifle|pistol/],
  ["Armor", /armou?r|helmet|helm|cuirass|chest|bracer|gauntlet|glove|boot|greave|pauldron|shoulder|corset|vambrace|shin|thigh/],
  ["Accessories", /backpack|pack|belt|ring|amulet|goggles|hat|cape|cloak|wings|satchel|pouch/],
  ["Enemies", /enemy|robot|automaton|boss|golem|knight/],
  ["Creatures", /bear|wolf|deer|stag|bird|insect|beetle|spider|horse|lion|boar|creature|animal/],
  ["Railway", /rail|train|locomotive|wagon|hopper|brake.?van|carriage|signal|turntable|platform/],
  ["Vehicles", /airship|cart|vehicle|boat|ship|dirigible|balloon/],
  ["Furniture", /chair|table|bed|sofa|cabinet|bookcase|shelf|desk|commode|stool|bench|nightstand|wardrobe/],
  ["Building parts", /wall|roof|door|window|stair|column|pillar|arch|balcony|chimney|gutter|pipe|fence|gate|sign|lamp|lantern/],
  ["Buildings", /house|building|tower|hall|station|shop|tavern|inn|factory|church/],
  ["Nature", /tree|bush|shrub|rock|stone|fern|flower|plant|grass|log|stump|mushroom/],
  ["Characters", /character|npc|human|woman|man|girl|boy|villager|merchant/],
  ["Props", /crate|barrel|box|chest|trunk|bucket|sack|tool|gear|valve|gauge|bottle|book|clock|statue|bust|mirror|frame|lamp/],
];

function classifyModel(text) {
  return classifyModels(text)[0];
}

/** Every model category whose keywords match (an asset can be Railway and Props at once), at most three. */
function classifyModels(text, extra) {
  const t = String(text).toLowerCase().replace(/_/g, " ");
  const out = extra && MODEL_CATEGORIES.includes(extra) ? [extra] : [];
  // Whole words only (plural allowed): "gun" must not match "burgundy", "man" not "mansard", "rock" not "rockingchair".
  for (const [cat, re] of MODEL_RULES) if (new RegExp("\\b(?:" + re.source + ")(?:e?s)?\\b").test(t) && !out.includes(cat)) out.push(cat);
  // Shin/thigh guards are armor, not weapon guards.
  if (out.includes("Armor") && out.includes("Weapon parts") && !/pommel|crossguard|handguard|nozzle|blade|cartridge/.test(t)) out.splice(out.indexOf("Weapon parts"), 1);
  return (out.length ? out : ["Props"]).slice(0, 3);
}

/** categories[] is the source of truth; category mirrors its first entry for older readers. */
function normalizeCategories(a) {
  let list = Array.isArray(a.categories) ? a.categories : [];
  if (!Array.isArray(a.categories) && a.category) list = [a.category]; // older records
  list = [...new Set(list.map((c) => String(c).trim()).filter(Boolean))];
  if (!list.length) list = ["Other"];
  a.categories = list;
  a.category = list[0];
  return a;
}

const TEXTURE_RULES = [
  ["Roofs", /roof|slate|shingle|tile.?roof/],
  ["Ground", /ground|dirt|\bmud|grass|gravel|\bsand|ballast|meadow|soil|\bpath\b|\broad|cobble|paving|forest.?floor|\bsnow|\bash\b/],
  ["Floors", /floor|plank|parquet|deck|carpet/],
  ["Brick", /brick/],
  ["Walls", /wall|facade|plaster|stucco|wallpaper|panel/],
  ["Stone", /stone|marble|ashlar|granite|rock|cliff|concrete/],
  ["Wood", /wood|bark|timber|log/],
  ["Metal", /metal|iron|steel|copper|brass|bronze|rust|rivet|plate/],
  ["Fabric & leather", /fabric|cloth|leather|hide|fur|canvas|rope/],
  ["Nature", /leaf|leaves|moss|foliage|ivy|hedge/],
  ["Decals", /decal|stain|crack|puddle|leak|graffiti|track/],
];

function classifyTexture(text) {
  const t = String(text).toLowerCase().replace(/_/g, " ");
  for (const [cat, re] of TEXTURE_RULES) if (re.test(t)) return cat;
  return "Other";
}

function hasSkin(gltf) {
  return (gltf.nodes || []).some((node) => node.mesh !== undefined && gltf.skins?.[node.skin]?.joints?.length);
}

function measureRig(file) {
  if (/\.glb$/i.test(file)) return measureGlb(file).rigged;
  try { return hasSkin(JSON.parse(fs.readFileSync(file, "utf-8"))); } catch { return false; }
}

/** Triangle count, embedded image count and local-space bounds from a .glb (reads only the JSON chunk). */
function measureGlb(file) {
  const out = { triangles: 0, images: 0, bounds: null, meshes: 0, rigged: false };
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const head = Buffer.alloc(20);
    fs.readSync(fd, head, 0, 20, 0);
    if (head.readUInt32LE(0) !== 0x46546c67) return out; // "glTF"
    const jsonLen = head.readUInt32LE(12);
    const jsonBuf = Buffer.alloc(jsonLen);
    fs.readSync(fd, jsonBuf, 0, jsonLen, 20);
    const gltf = JSON.parse(jsonBuf.toString("utf-8"));
    out.rigged = hasSkin(gltf);
    const acc = gltf.accessors || [];
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (const mesh of gltf.meshes || []) {
      out.meshes += 1;
      for (const prim of mesh.primitives || []) {
        const mode = prim.mode ?? 4;
        const pos = acc[prim.attributes?.POSITION];
        const count = prim.indices !== undefined ? acc[prim.indices]?.count ?? 0 : pos?.count ?? 0;
        if (mode === 4) out.triangles += Math.floor(count / 3);
        else if (mode === 5 || mode === 6) out.triangles += Math.max(0, count - 2);
        if (pos?.min && pos?.max) for (let i = 0; i < 3; i++) { min[i] = Math.min(min[i], pos.min[i]); max[i] = Math.max(max[i], pos.max[i]); }
      }
    }
    out.images = (gltf.images || []).length;
    if (min[0] !== Infinity) out.bounds = max.map((v, i) => Math.round((v - min[i]) * 1000) / 1000);
    // Embedded texture sizes: read each image's header from the binary chunk.
    const binStart = 20 + jsonLen + 8;
    out.textures = (gltf.images || []).map((img, i) => {
      const bv = gltf.bufferViews?.[img.bufferView];
      if (!bv) return { index: i, name: img.name || "", mime: img.mimeType || "", external: img.uri || "" };
      const head = Buffer.alloc(Math.min(bv.byteLength, 65536));
      fs.readSync(fd, head, 0, head.length, binStart + (bv.byteOffset || 0));
      return { index: i, name: img.name || "", mime: img.mimeType || "", bytes: bv.byteLength, ...imageSize(head) };
    });
  } catch { /* unreadable GLB: leave zeros */ } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return out;
}

/** Width/height from PNG, JPEG or WebP header bytes. */
function imageSize(b) {
  try {
    if (b.readUInt32BE(0) === 0x89504e47) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
    if (b[0] === 0xff && b[1] === 0xd8) {
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) { i++; continue; }
        const m = b[i + 1], len = b.readUInt16BE(i + 2);
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
        i += 2 + len;
      }
    }
    if (b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") {
      const kind = b.toString("ascii", 12, 16);
      if (kind === "VP8 ") return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
      if (kind === "VP8L") { const v = b.readUInt32LE(21); return { width: (v & 0x3fff) + 1, height: ((v >> 14) & 0x3fff) + 1 }; }
      if (kind === "VP8X") return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
    }
  } catch { /* unknown */ }
  return {};
}

/** Image file size for a loose texture file. */
function imageFileSize(file) {
  let fd;
  try { fd = fs.openSync(file, "r"); const b = Buffer.alloc(65536); const n = fs.readSync(fd, b, 0, b.length, 0); return imageSize(b.subarray(0, n)); }
  catch { return {}; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

/**
 * Rewrite a GLB with every embedded image passed through resize(buffer, mime) → {data, mime} | null.
 * Buffer views are re-packed (4-byte aligned); everything else is copied unchanged.
 */
function rewriteGlbImages(file, outFile, resize) {
  const buf = fs.readFileSync(file);
  if (buf.readUInt32LE(0) !== 0x46546c67) throw new Error("Not a GLB file");
  const jsonLen = buf.readUInt32LE(12);
  const gltf = JSON.parse(buf.toString("utf-8", 20, 20 + jsonLen));
  const binStart = 20 + jsonLen + 8;
  const binLen = buf.length >= binStart ? buf.readUInt32LE(20 + jsonLen) : 0; // a GLB may have no binary chunk
  const bin = buf.subarray(binStart, binStart + binLen);
  const imageViews = new Map();
  for (const img of gltf.images || []) if (img.bufferView !== undefined) imageViews.set(img.bufferView, img);
  const parts = [];
  let offset = 0, changed = 0;
  (gltf.bufferViews || []).forEach((bv, i) => {
    let data = bin.subarray(bv.byteOffset || 0, (bv.byteOffset || 0) + bv.byteLength);
    const img = imageViews.get(i);
    if (img) {
      const r = resize(Buffer.from(data), img.mimeType || "");
      if (r && r.data) { data = r.data; if (r.mime) img.mimeType = r.mime; changed++; }
    }
    const pad = (4 - (offset % 4)) % 4;
    if (pad) { parts.push(Buffer.alloc(pad)); offset += pad; }
    bv.byteOffset = offset; bv.byteLength = data.length;
    parts.push(data); offset += data.length;
  });
  const tail = (4 - (offset % 4)) % 4;
  if (tail) parts.push(Buffer.alloc(tail));
  const newBin = Buffer.concat(parts);
  if (gltf.buffers?.[0]) gltf.buffers[0].byteLength = newBin.length;
  let json = Buffer.from(JSON.stringify(gltf), "utf-8");
  json = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0); header.writeUInt32LE(2, 4); header.writeUInt32LE(12 + 8 + json.length + 8 + newBin.length, 8);
  const jh = Buffer.alloc(8); jh.writeUInt32LE(json.length, 0); jh.writeUInt32LE(0x4e4f534a, 4);
  const bh = Buffer.alloc(8); bh.writeUInt32LE(newBin.length, 0); bh.writeUInt32LE(0x004e4942, 4);
  const chunks = newBin.length ? [header, jh, json, bh, newBin] : [header, jh, json];
  if (!newBin.length) header.writeUInt32LE(12 + 8 + json.length, 8);
  fs.writeFileSync(outFile, Buffer.concat(chunks));
  return { changed, size: fs.statSync(outFile).size };
}

function fileInfo(file) {
  const st = fs.statSync(file);
  return { size: st.size, mtime: st.mtime.toISOString(), file_stamp: fileStamp(st) };
}

function fileStamp(stat) {
  return [stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino].join(":");
}
function uniqueId(lib, base) {
  const ids = new Set(lib.assets.map((a) => a.id));
  let id = slugify(base), n = 2;
  while (ids.has(id)) id = slugify(base) + "-" + n++;
  return id;
}

function findAsset(lib, id) {
  const a = lib.assets.find((x) => x.id === id);
  if (!a) throw new Error("No asset with id '" + id + "'.");
  return a;
}

// ── Texture map grouping ──
const MAP_SUFFIX = [
  ["normal", /[_\-. ](normal|nrm|nor|norm|n|normalgl|normaldx|nor_gl)$/],
  ["roughness", /[_\-. ](rough|roughness|rgh)$/],
  ["metallic", /[_\-. ](metal|metallic|metalness|mtl)$/],
  ["ao", /[_\-. ](ao|occlusion|ambientocclusion)$/],
  ["height", /[_\-. ](height|disp|displacement|depth|bump|height16bit)$/],
  ["orm", /[_\-. ](orm|arm|mask)$/],
  ["emission", /[_\-. ](emission|emissive)$/],
  ["sheen", /[_\-. ]sheen$/],
  ["sss", /[_\-. ]sss$/],
  ["translucency", /[_\-. ]translucency$/],
  ["flow", /[_\-. ]flow$/],
  ["albedo", /[_\-. ](albedo|diff|diffuse|basecolor|base_color|color|col|rgba|d)$/],
];

function splitMap(stem) {
  const s = stem.toLowerCase().replace(/[_\-. ](\d+k|\d{3,4}px)$/, "");
  for (const [kind, re] of MAP_SUFFIX) {
    const m = s.match(re);
    if (m) return { base: s.slice(0, m.index), map: kind };
  }
  return { base: s, map: "albedo" };
}

// ── Import ──

function readSidecars(dir) {
  const meta = new Map();
  for (const name of ["results.json", "manifest.json", "generated.json", "catalog.json"]) {
    const p = path.join(dir, name);
    if (!fs.existsSync(p)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(p, "utf-8"));
      const list = Array.isArray(data) ? data : Array.isArray(data.items) ? data.items : Array.isArray(data.assets) ? data.assets
        : Array.isArray(data.results) ? data.results : Object.entries(data).map(([k, v]) => (typeof v === "object" && v ? { slug: k, ...v } : null)).filter(Boolean);
      for (const e of list) {
        const keys = [e.slug, e.file_id, e.id, e.name, e.output && path.basename(e.output, path.extname(e.output))].filter(Boolean);
        for (const k of keys) meta.set(String(k).toLowerCase(), e);
      }
    } catch { /* ignore malformed sidecar */ }
  }
  return meta;
}

function walk(root, exts, out = [], excluded) {
  if (excluded && under(root, excluded)) return out;
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(root, e.name);
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) walk(p, exts, out, excluded); }
    else if (exts.has(path.extname(e.name).toLowerCase())) out.push(p);
  }
  return out;
}

/**
 * Import every model (.glb/.gltf) or texture (images, grouped into PBR sets) under a folder.
 * Files already in the library (same path) are skipped. Returns {added, skipped, ids}.
 */
function importFolder(lib, root, { kind = "model", project, by = "app", refresh = false } = {}) {
  root = path.resolve(root);
  const relinked = !refresh && missingCount(lib) ? relinkMoved(lib, [root]) : null;
  // A subfolder of an existing source (e.g. Mindflower\Textures) belongs to that source's project.
  const parent = lib.projects.find((pr) => under(root, pr.path) && path.resolve(pr.path).toLowerCase() !== root.toLowerCase());
  project = project || parent?.name || path.basename(root);
  const added = [], skipped = [];
  const known = new Set(lib.assets.flatMap((a) => kind === "model"
    ? [a.file, ...(a.locations || []), ...(a.versions || []).map((v) => v.file)]
    : [a.file, ...(a.locations || []), ...Object.values(a.maps || {}), ...(a.pbr?.previous_maps || []), ...Object.values(a.texture_files || {}), ...referencesFor(a)]
  ).filter(Boolean).map((f) => path.resolve(f).toLowerCase()));
  const now = new Date().toISOString();
  if (kind === "model") {
    const sidecars = new Map();
    for (const file of walk(root, MODEL_EXT, [], refresh ? lib.settings?.modly_library : undefined)) {
      if (known.has(file.toLowerCase())) { skipped.push(file); continue; }
      const suppressed = lib.refresh_excluded?.[fileKey(file)];
      if (suppressed) {
        const current = fileInfo(file);
        if (refresh && current.size === suppressed.size && current.mtime === suppressed.mtime) { skipped.push(file); continue; }
        delete lib.refresh_excluded[fileKey(file)];
      }
      const dir = path.dirname(file);
      if (!sidecars.has(dir)) sidecars.set(dir, readSidecars(dir));
      const stem = path.basename(file, path.extname(file));
      const meta = sidecars.get(dir).get(stem.toLowerCase()) || {};
      const folder = path.relative(root, dir).replace(/\\/g, "/") || ".";
      const m = path.extname(file).toLowerCase() === ".glb" ? measureGlb(file) : { triangles: 0, images: 0, bounds: null };
      if (refresh && /\.glb$/i.test(file) && !m.triangles) continue;
      const name = meta.name && typeof meta.name === "string" && !/^[a-z0-9_]+$/.test(meta.name) ? meta.name : prettyName(file);
      const categories = classifyModels(stem + " " + (meta.role || "") + " " + folder, meta.category);
      const asset = {
        id: uniqueId(lib, stem), kind: "model", name, category: categories[0], categories,
        tags: autoTags(stem, [meta.role, folder]), project, folder, file,
        triangles: m.triangles, embedded_images: m.images, textures: m.textures || [], bounds: m.bounds || meta.bounds_m || null,
        rigged: m.rigged ?? measureRig(file),
        ...fileInfo(file),
        source: cleanSource({ image: meta.image, prompt: meta.prompt, tool: meta.geom_run_id ? "Modly" : meta.tool, run_ids: [meta.geom_run_id, meta.tex_run_id].filter(Boolean), budget: meta.faces || meta.max_faces }),
        versions: [], review: { decision: "unreviewed", flags: [], notes: "", updated: null, by: null },
        created: now, updated: now, added_by: by,
      };
      const set = importedSet(file, libraryRoot(lib));
      if (set) asset.asset_set = set;
      normalizeCategories(asset);
      restoreArchived(lib, asset);
      lib.assets.push(asset); added.push(asset.id); known.add(file.toLowerCase());
    }
  } else {
    const groups = new Map();
    for (const file of walk(root, IMAGE_EXT)) {
      if (known.has(file.toLowerCase())) { skipped.push(file); continue; }
      let { base, map } = splitMap(path.basename(file, path.extname(file)));
      // A folder per texture with files named just "albedo.jpg", "normal.jpg"…: the folder is the texture's name.
      const bare = /^(albedo|diffuse|diff|basecolor|base_color|color|col|normal|nrm|nor|normal_gl|rough|roughness|metal|metallic|metalness|ao|occlusion|height|disp|displacement|orm|arm|mask)$/i;
      if (bare.test(path.basename(file, path.extname(file)))) {
        base = path.basename(path.dirname(file));
        map = splitMap("x_" + path.basename(file, path.extname(file))).map;
      }
      const key = path.join(path.dirname(file), base).toLowerCase();
      if (!groups.has(key)) groups.set(key, { dir: path.dirname(file), base, maps: {} });
      const g = groups.get(key);
      if (!g.maps[map]) g.maps[map] = file;
    }
    for (const g of groups.values()) {
      const main = g.maps.albedo || Object.values(g.maps)[0];
      const folder = path.relative(root, g.dir).replace(/\\/g, "/") || ".";
      const asset = {
        id: uniqueId(lib, "tex-" + g.base), kind: "texture", name: prettyName(g.base), category: classifyTexture(g.base + " " + folder),
        tags: autoTags(g.base, [folder]), project, folder, file: main, maps: g.maps, ...fileInfo(main),
        tiling: true, versions: [], review: { decision: "unreviewed", flags: [], notes: "", updated: null, by: null },
        created: now, updated: now, added_by: by,
      };
      const set = importedSet(main, libraryRoot(lib));
      if (set) asset.asset_set = set;
      normalizeCategories(asset);
      restoreArchived(lib, asset);
      lib.assets.push(asset); added.push(asset.id);
    }
  }
  const existing = lib.projects.find((p) => p.path.toLowerCase() === root.toLowerCase());
  if (!refresh) {
    if (existing) delete existing.enabled;
    else if (parent) delete parent.enabled;
    else lib.projects.push({ name: project, path: root, kind, imported: now });
  }
  if (kind === "model" && added.length) linkRiggedVariants(lib);
  const duplicates = added.length ? findDuplicates(lib, added) : [];
  for (const d of duplicates) lib.assets.find((x) => x.id === d.id).possible_duplicate_of = d.matches.map((m) => m.id);
  return { added: added.length, skipped: skipped.length, ids: added, duplicates, relinked };
}

function refreshModel(a, force = false) {
  const stat = fs.statSync(a.file, { throwIfNoEntry: false });
  if (!stat?.isFile()) {
    if (force) throw new Error("Model file is missing: " + a.file);
    return false;
  }
  const mtime = stat.mtime.toISOString();
  const stamp = fileStamp(stat);
  const changed = a.size !== stat.size || a.mtime !== mtime ||
    (a.file_stamp ? a.file_stamp !== stamp : stat.ctimeMs > Date.parse(a.updated || a.mtime) + 1000);
  if (!force && !changed) { a.file_stamp = stamp; return false; }
  if (changed) {
    if (/\.glb$/i.test(a.file)) {
      const m = measureGlb(a.file);
      if (!m.triangles) {
        if (force) throw new Error("Could not read a complete model from " + a.file);
        return false;
      }
      Object.assign(a, { triangles: m.triangles, bounds: m.bounds, embedded_images: m.images, textures: m.textures || [], rigged: m.rigged });
      delete a.texture_files;
      delete a.texture_source;
    } else a.rigged = measureRig(a.file);
    a.size = stat.size;
    a.mtime = mtime;
    delete a.sha256;
    a.updated = new Date().toISOString();
  }
  a.file_stamp = stamp;
  a.thumbnail = null;
  a.preview_token = crypto.randomUUID();
  return true;
}

function refreshCopiedModel(lib, a) {
  if (!/\.glb$/i.test(a.file) || !under(a.file, libraryRoot(lib))) return false;
  const current = fileStat(a.file);
  if (!current) return false;
  const watched = a.organized_source;
  if (watched === null) return false;
  const legacy = (a.locations || []).filter((file) => !samePath(file, a.file) && path.basename(file).toLowerCase() === path.basename(a.file).toLowerCase());
  const source = watched?.file || (legacy.length === 1 ? legacy[0] : null);
  if (!source || (lib.settings?.modly_library && under(source, lib.settings.modly_library))) return false;
  const stat = fileStat(source);
  if (!stat || (watched ? watched.stamp === fileStamp(stat) : Math.max(stat.mtimeMs, stat.ctimeMs) <= Math.max(current.mtimeMs, current.ctimeMs))) return false;
  const measured = measureGlb(source);
  if (!measured.triangles || embeddedMaps.inspect(source).external) return false;
  const hash = stat.size === current.size ? fileHash(source) : null;
  if (hash && hash === fileHash(a.file)) {
    a.organized_source = { file: source, stamp: fileStamp(stat) };
    return false;
  }
  const dir = fs.mkdtempSync(path.join(path.dirname(a.file), ".catalogisti-refresh-"));
  const backup = path.join(dir, path.basename(a.file));
  const next = path.join(dir, "incoming.tmp");
  try {
    fs.copyFileSync(a.file, backup, fs.constants.COPYFILE_EXCL);
    fs.copyFileSync(source, next, fs.constants.COPYFILE_EXCL);
    if (fileStamp(fs.statSync(source)) !== fileStamp(stat)) throw new Error("Source model changed while it was being copied.");
    fs.renameSync(next, a.file);
  } catch (error) {
    fs.rmSync(next, { force: true });
    fs.rmSync(backup, { force: true });
    fs.rmdirSync(dir);
    throw error;
  }
  (a.versions ??= []).push({ file: backup, triangles: a.triangles, size: a.size, review: { ...a.review },
    source: a.source, replaced: new Date().toISOString(), note: "Previous file before refreshing copied source" });
  a.organized_source = { file: source, stamp: fileStamp(stat) };
  return refreshModel(a, true);
}

function refreshSources(lib) {
  const updated = [], failed = [];
  for (const a of visibleAssets(lib).filter((a) => a.kind === "model")) {
    try {
      if (refreshModel(a) || refreshCopiedModel(lib, a)) updated.push(a.id);
    } catch (error) { failed.push({ file: a.file, error: error.message }); }
  }
  const reviewFolder = lib.settings?.modly_library;
  const sources = lib.projects.filter((p) => p.enabled !== false &&
    (!reviewFolder || !under(p.path, reviewFolder)) &&
    ["model", "organized"].includes(p.kind) && fs.statSync(p.path, { throwIfNoEntry: false })?.isDirectory());
  const ids = [];
  for (const source of sources) {
    ids.push(...importFolder(lib, source.path, { project: source.name, refresh: true }).ids);
  }
  if (updated.length) linkRiggedVariants(lib);
  return { updated, ids, sources: sources.length, failed };
}

function modlyModelFile(lib, file) {
  const root = lib.settings?.modly_library;
  if (!root || typeof file !== "string" || !path.isAbsolute(file) || !/\.glb$/i.test(file)) {
    throw new Error("Choose a GLB from the Modly Library folder.");
  }
  const resolved = fs.realpathSync(file);
  if (!under(resolved, root) || !fileStat(resolved)) throw new Error("The model is outside the Modly Library folder.");
  return resolved;
}

function knownModlyModels(lib) {
  const paths = new Set();
  const approved = new Map();
  for (const a of lib.assets) {
    if (a.kind !== "model") continue;
    for (const file of [a.file, ...(a.locations || []), ...(a.versions || []).map((v) => v.file)].filter(Boolean)) paths.add(fileKey(file));
    for (const source of a.modly_imports || []) {
      const key = fileKey(source.file);
      if (!approved.has(key)) approved.set(key, []);
      approved.get(key).push(source);
    }
  }
  return ({ file, file_stamp }) => paths.has(fileKey(file)) ||
    approved.get(fileKey(file))?.some((a) => a.file_stamp === file_stamp);
}

function modlyReferenceLookup(lib) {
  const recorded = lib.assets.flatMap((asset) => [asset.source?.image, ...(asset.source?.references || [])]).filter(Boolean);
  const lookup = createReferenceLookup(recorded);
  const sidecars = new Map();
  return (file) => {
    const dir = path.dirname(file);
    if (!sidecars.has(dir)) sidecars.set(dir, readSidecars(dir));
    const stem = path.basename(file, path.extname(file)).toLowerCase();
    const reference = lookup(file, sidecars.get(dir).get(stem) || {});
    if (!reference.files.length && !reference.expected) reference.files = referencesFor({ kind: "model", file });
    return reference;
  };
}

function listModlyModels(lib) {
  const root = lib.settings?.modly_library || null;
  if (!root) return { root, models: [] };
  if (!fs.existsSync(root)) return { root, missing: true, models: [] };
  const known = knownModlyModels(lib);
  const findReference = modlyReferenceLookup(lib);
  const models = [];
  for (const file of walk(root, new Set([".glb"]))) {
    const stat = fileStat(file);
    if (!stat) continue;
    const model = { file, name: prettyName(file), relative: path.relative(root, file), size: stat.size, mtime: stat.mtime.toISOString(), file_stamp: fileStamp(stat) };
    if (!known(model)) {
      const sourceImage = findReference(file).files[0];
      const sourceStat = sourceImage && fileStat(sourceImage);
      if (sourceStat) Object.assign(model, { source_image: sourceImage, source_image_stamp: fileStamp(sourceStat) });
      models.push(model);
    }
  }
  models.sort((a, b) => b.mtime.localeCompare(a.mtime) || a.relative.localeCompare(b.relative));
  return { root, models };
}

function inspectModlyModel(lib, selected) {
  const file = modlyModelFile(lib, selected);
  const m = measureGlb(file);
  if (!m.triangles) throw new Error("Could not read a complete mesh from this GLB.");
  const stem = path.basename(file, path.extname(file));
  const reference = modlyReferenceLookup(lib)(file);
  return { file, ...fileInfo(file), triangles: m.triangles, images: m.images, textures: m.textures, rigged: m.rigged,
    category: classifyModel(stem), source_images: reference.files, expected_image: reference.expected, run_ids: reference.run_ids };
}

function approveModlyModel(options) {
  const lib = load();
  const model = inspectModlyModel(lib, options.file);
  if (model.size !== options.size || model.file_stamp !== options.file_stamp) throw new Error("The GLB changed. Preview it again before approving.");
  if (knownModlyModels(lib)(model)) throw new Error("This model is already in the catalog.");
  const name = String(options.name || "").trim();
  const project = String(options.project || "").trim();
  if (!name || !project) throw new Error("Enter a model name and destination project.");
  const chosen = options.source_image;
  if (chosen && (!path.isAbsolute(chosen) || !IMAGE_EXT.has(path.extname(chosen).toLowerCase()) || !fileStat(chosen))) {
    throw new Error("The selected source image could not be found.");
  }
  const image = chosen || model.source_images[0];
  const refs = [...new Set([image, ...model.source_images].filter(Boolean))];
  return registerInto(lib, { file: model.file, name, project, category: options.category || model.category,
    asset_set: options.asset_set, kind: "model", tool: "Modly Library", tags: options.tags,
    source_image: image, source_references: refs, run_ids: model.run_ids }, "owner", true, model);
}

/** Import tiling surface textures (walls, ground…) from a shared texture library catalog.json. */
function importTextureLibrary(lib, catalogFile, { by = "app" } = {}) {
  const cat = JSON.parse(fs.readFileSync(catalogFile, "utf-8"));
  const root = cat.library || path.dirname(catalogFile);
  const known = new Set(lib.assets.flatMap((a) => [a.file, ...(a.locations || [])]).filter(Boolean).map((f) => f.toLowerCase()));
  const now = new Date().toISOString();
  // Group separate map files (x_diff_2k, x_nor_gl_1k, x_ao_1k…) into one texture set.
  const groups = new Map();
  for (const [key, t] of Object.entries(cat.textures || {})) {
    if (!t.tiling || t.class === "skip") continue;
    const rel = t.file || key;
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) continue;
    const stem = path.basename(file, path.extname(file)).replace(/[_\-](\d+k)$/i, "").replace(/[_\-](gl|dx)$/i, "");
    const { base, map } = splitMap(stem);
    const gkey = path.join(path.dirname(file), base).toLowerCase();
    if (!groups.has(gkey)) groups.set(gkey, { base, rel, maps: {}, tags: new Set(), size: null });
    const g = groups.get(gkey);
    if (!g.maps[map] || map === "albedo") g.maps[map] = file;
    for (const [k, v] of Object.entries(t.maps || {})) if (!g.maps[k]) g.maps[k] = path.join(root, v);
    for (const tag of t.tags || []) g.tags.add(tag);
    if (map === "albedo") { g.size = t.size || g.size; g.rel = rel; }
  }
  let added = 0;
  for (const g of groups.values()) {
    const file = g.maps.albedo || Object.values(g.maps)[0];
    if (known.has(file.toLowerCase())) continue;
    lib.assets.push({
      id: uniqueId(lib, "tex-" + g.base), kind: "texture", name: prettyName(g.base.replace(/[_\-]rgba$/i, "")),
      category: classifyTexture(g.base + " " + [...g.tags].join(" ") + " " + path.dirname(g.rel)),
      tags: [...new Set([...[...g.tags].flatMap(tokens), ...autoTags(g.base)])].map(normTag).filter(Boolean).slice(0, 10),
      project: "Texture Library", folder: path.dirname(g.rel).replace(/\\/g, "/"), file, maps: g.maps, ...fileInfo(file),
      tiling: true, pixel_size: g.size, versions: [], review: { decision: "unreviewed", flags: [], notes: "", updated: null, by: null },
      created: now, updated: now, added_by: by,
    });
    known.add(file.toLowerCase());
    added++;
  }
  if (added && !lib.projects.some((p) => p.path.toLowerCase() === String(root).toLowerCase()))
    lib.projects.push({ name: "Texture Library", path: root, kind: "texture-library", imported: now });
  return { added };
}

// ── Import sources (the folders models and textures are read from) ──

function under(file, dir) {
  if (!file || !dir) return false;
  const f = path.resolve(file).toLowerCase(), d = path.resolve(dir).toLowerCase().replace(/[\\/]+$/, "");
  return f === d || f.startsWith(d + path.sep);
}

/** Every folder the library reads from, with how many assets each holds. Assets added one by one are grouped by project. */
function listSources(lib) {
  const out = lib.projects.map((p) => ({ name: p.name, path: p.path, kind: p.kind, imported: p.imported, enabled: p.enabled !== false, missing: !exists(p.path),
    count: lib.assets.filter((a) => [a.file, ...(a.locations || [])].some((f) => under(f, p.path))).length }));
  const loose = new Map();
  for (const a of lib.assets) {
    if (lib.projects.some((p) => under(a.file, p.path))) continue;
    loose.set(a.project || "Unsorted", (loose.get(a.project || "Unsorted") || 0) + 1);
  }
  for (const [name, count] of loose) out.push({ name, path: null, kind: "files", count, enabled: !(lib.hidden_projects || []).includes(name) });
  return out;
}

/** Tick or untick a source. Unticked sources stay in the library (with their reviews) but their assets are hidden. */
function setSourceEnabled(lib, { path: dir, project } = {}, enabled = true) {
  if (dir) {
    const p = lib.projects.find((x) => path.resolve(x.path).toLowerCase() === path.resolve(dir).toLowerCase());
    if (!p) throw new Error("No source " + dir);
    if (enabled) delete p.enabled; else p.enabled = false;
  } else if (project) {
    const hidden = new Set(lib.hidden_projects || []);
    if (enabled) hidden.delete(project); else hidden.add(project);
    lib.hidden_projects = [...hidden];
    if (!lib.hidden_projects.length) delete lib.hidden_projects;
  } else throw new Error("setSourceEnabled needs a path or a project name.");
  return listSources(lib);
}

/**
 * Is the asset in a ticked source? An asset is shown when any of its files lies in a ticked folder source,
 * or when it was added on its own (no folder source) and its project is not hidden.
 */
function isVisible(lib, a) {
  const files = [a.file, ...(a.locations || [])];
  let inSource = false;
  for (const p of lib.projects) {
    if (!files.some((f) => under(f, p.path))) continue;
    if (p.enabled !== false) return true;
    inSource = true;
  }
  return !inSource && !(lib.hidden_projects || []).includes(a.project || "Unsorted");
}

function visibleAssets(lib) {
  return lib.assets.filter((a) => isVisible(lib, a));
}

function archiveAsset(lib, a) {
  lib.archive ??= {};
  const keep = { name: a.name, tags: a.tags, categories: a.categories, review: a.review, versions: a.versions, source: a.source, removed: new Date().toISOString() };
  for (const f of [a.file, ...(a.locations || [])]) if (f) lib.archive[f.toLowerCase()] = keep;
  const keys = Object.keys(lib.archive);
  if (keys.length > 5000) for (const k of keys.slice(0, keys.length - 5000)) delete lib.archive[k];
}

/** A file that comes back after its source was removed gets its old review, tags and categories again. */
function restoreArchived(lib, asset) {
  const old = lib.archive?.[String(asset.file).toLowerCase()];
  if (!old) return asset;
  Object.assign(asset, { name: old.name || asset.name, tags: old.tags || asset.tags, categories: old.categories || asset.categories,
    review: old.review || asset.review, versions: old.versions || asset.versions, source: asset.source || old.source });
  normalizeCategories(asset);
  delete lib.archive[String(asset.file).toLowerCase()];
  return asset;
}

/**
 * Stop reading from a source: removes its folder entry and every asset whose files are all inside it.
 * An asset that also lives elsewhere keeps its other location. Files on disk are never touched; reviews
 * are archived and come back if the same files are imported again.
 * Pass {path} for a folder source, or {project} for assets added one by one.
 */
function removeSource(lib, { path: dir, project } = {}) {
  if (!dir && !project) throw new Error("removeSource needs a path or a project name.");
  const inside = (f) => (dir ? under(f, dir) : false);
  let removed = 0, kept = 0;
  const survivors = [];
  for (const a of lib.assets) {
    const match = dir ? [a.file, ...(a.locations || [])].some(inside)
      : (a.project || "Unsorted") === project && !lib.projects.some((p) => under(a.file, p.path));
    if (!match) { survivors.push(a); continue; }
    const elsewhere = dir ? [a.file, ...(a.locations || [])].filter((f) => !inside(f)) : [];
    if (elsewhere.length) {
      a.file = elsewhere[0];
      a.locations = elsewhere.slice(1);
      if (!a.locations.length) delete a.locations;
      try { Object.assign(a, fileInfo(a.file)); } catch { /* missing */ }
      a.updated = new Date().toISOString();
      survivors.push(a);
      kept++;
    } else {
      archiveAsset(lib, a);
      removed++;
    }
  }
  const gone = new Set(lib.assets.filter((a) => !survivors.includes(a)).map((a) => a.id));
  lib.assets = survivors;
  // Drop references to removed assets: variant groups of one, same-name hints.
  for (const g of new Set(lib.assets.map((a) => a.group).filter(Boolean))) {
    const members = lib.assets.filter((a) => a.group === g);
    if (members.length === 1) delete members[0].group;
  }
  for (const a of lib.assets) if (a.possible_duplicate_of) {
    a.possible_duplicate_of = a.possible_duplicate_of.filter((id) => !gone.has(id));
    if (!a.possible_duplicate_of.length) delete a.possible_duplicate_of;
  }
  if (dir) lib.projects = lib.projects.filter((p) => path.resolve(p.path).toLowerCase() !== path.resolve(dir).toLowerCase());
  return { removed, kept_elsewhere: kept, removed_ids: [...gone] };
}

/** Empty the whole library (every source). Reviews are archived the same way. */
function clearLibrary(lib) {
  for (const a of lib.assets) archiveAsset(lib, a);
  const removed = lib.assets.length;
  lib.assets = [];
  lib.projects = [];
  return { removed };
}

// ── Moved folders: find files again after a folder was moved or renamed ──

function exists(p) { try { return !!p && fs.existsSync(p); } catch { return false; } }

function applyPathMap(lib, p) {
  for (const m of lib.path_map || []) if (under(p, m.from)) return path.join(m.to, path.relative(m.from, p));
  return null;
}

/** Folders worth searching: every source folder that exists, their parents, folders the owner pointed at, and learned targets. */
function searchRoots(lib, extra = []) {
  const roots = new Set();
  const add = (d) => { if (d && exists(d)) roots.add(path.resolve(d)); };
  for (const d of extra) { add(d); add(path.dirname(d)); }
  for (const p of lib.projects) if (exists(p.path)) { add(p.path); add(path.dirname(p.path)); add(path.dirname(path.dirname(p.path))); }
  for (const d of lib.search_roots || []) { add(d); add(path.dirname(d)); }
  for (const m of lib.path_map || []) add(m.to);
  return [...roots];
}

/**
 * Where is this (missing) file now? Tries learned folder moves first, then looks for the same trailing
 * folder structure under the search roots: .../source_art/optimized/chair.glb is found again as
 * <root>/optimized/chair.glb. A match on two or more path parts teaches a folder move, so every other
 * file from the same old folder resolves instantly.
 */
/** Every file under the given folders by lower-case name (for files reorganized into new folders). */
function fileIndex(dirs) {
  const index = new Map(), seen = new Set();
  let budget = 300000;
  const walk = (d, depth) => {
    const key = path.resolve(d).toLowerCase();
    if (seen.has(key) || depth > 10 || budget <= 0) return;
    seen.add(key);
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (--budget <= 0) return;
      const full = path.join(d, e.name);
      if (e.isDirectory()) { if (!/^(node_modules|\.git|\.godot)$/i.test(e.name)) walk(full, depth + 1); }
      else {
        // Keyed by name with any "_2"-style suffix removed, so renamed copies are found too.
        const k = e.name.toLowerCase().replace(/_\d+(\.[^.]+)$/, "$1");
        if (!index.has(k)) index.set(k, []);
        index.get(k).push(full);
      }
    }
  };
  for (const d of dirs) if (d && exists(d)) walk(d, 0);
  return index;
}

/**
 * The same file somewhere under the library. Files another asset already uses are never taken.
 * With a known size the match must have that size; without one, only a unique exact name counts.
 */
function findByName(index, p, size, used, excluded) {
  const name = path.basename(p).toLowerCase();
  const list = (index?.get(name.replace(/_\d+(\.[^.]+)$/, "$1")) || []).filter((f) =>
    !used?.has(fileKey(f)) && !(excluded && under(f, excluded)));
  if (size) {
    const same = list.filter((f) => { try { return fs.statSync(f).size === size; } catch { return false; } });
    return same.length === 1 ? same[0] : null;
  }
  const exact = list.filter((f) => path.basename(f).toLowerCase() === name);
  return exact.length === 1 ? exact[0] : null;
}

function resolveMoved(lib, p, roots, index, size, used) {
  if (!p || exists(p)) return p;
  const excluded = MODEL_EXT.has(path.extname(p).toLowerCase()) ? lib.settings?.modly_library : null;
  const mapped = applyPathMap(lib, p);
  if (mapped && !(excluded && under(mapped, excluded)) && exists(mapped)) return mapped;
  const segs = path.resolve(p).split(/[\\/]+/).filter(Boolean);
  for (let k = Math.min(segs.length - 1, 6); k >= 1; k--) {
    const tail = segs.slice(-k);
    for (const r of roots) {
      const cand = path.join(r, ...tail);
      if ((excluded && under(cand, excluded)) || !exists(cand)) continue;
      if (k >= 2) {
        const from = segs.slice(0, segs.length - k).join(path.sep).replace(/^([A-Za-z]:)(?=[^\\/]|$)/, "$1" + path.sep);
        lib.path_map = (lib.path_map || []).filter((m) => path.resolve(m.from).toLowerCase() !== path.resolve(from).toLowerCase());
        lib.path_map.push({ from, to: r, learned: new Date().toISOString() });
      }
      return cand;
    }
  }
  return findByName(index, p, size, used, excluded) || p;
}

/** Repair every stored path (models, other locations, maps, source images, old versions, source folders). */
function relinkMoved(lib, extraRoots = []) {
  const roots = searchRoots(lib, extraRoots);
  const stats = { files: 0, source_images: 0, sources: 0, still_missing: 0 };
  // Files reorganized into new folders (e.g. by Organize in another copy of the library) are found by name.
  let index = null;
  const lazyIndex = () => (index ??= fileIndex([...new Set([...lib.projects.map((pr) => pr.path), libraryRoot(lib), ...(lib.search_roots || [])])]));
  const used = new Set(lib.assets.filter((a) => exists(a.file)).map((a) => path.resolve(a.file).toLowerCase()));
  const fix = (p, key, size) => {
    if (!p || exists(p)) return p;
    const q = resolveMoved(lib, p, roots, lazyIndex(), size, key === "files" ? used : null);
    if (q !== p) { stats[key]++; if (key === "files") used.add(path.resolve(q).toLowerCase()); }
    return q;
  };
  for (const pr of lib.projects) {
    if (exists(pr.path)) continue;
    const mapped = applyPathMap(lib, pr.path);
    if (mapped && exists(mapped)) { pr.path = mapped; stats.sources++; }
  }
  for (const a of lib.assets) {
    a.file = fix(a.file, "files", a.size);
    if (a.locations) a.locations = a.locations.map((f) => fix(f, "files"));
    if (a.maps) for (const k of Object.keys(a.maps)) a.maps[k] = fix(a.maps[k], "files");
    if (a.source?.image) a.source.image = fix(a.source.image, "source_images");
    if (a.source?.references) a.source.references = a.source.references.map((f) => fix(f, "source_images"));
    for (const v of a.versions || []) v.file = fix(v.file, "files");
    if (!exists(a.file)) stats.still_missing++;
  }
  // Sources whose folder moved resolve once a file inside them taught the move.
  for (const pr of lib.projects) {
    if (exists(pr.path)) continue;
    const mapped = applyPathMap(lib, pr.path);
    if (mapped && exists(mapped)) { pr.path = mapped; stats.sources++; }
  }
  // Two entries can now point at the same folder: keep one.
  const seen = new Set();
  lib.projects = lib.projects.filter((pr) => { const k = path.resolve(pr.path).toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
  return stats;
}

/** The owner points at the new place of a missing source folder. */
function locateSource(lib, oldPath, newPath) {
  if (!exists(newPath)) throw new Error("Folder not found: " + newPath);
  lib.path_map = (lib.path_map || []).filter((m) => path.resolve(m.from).toLowerCase() !== path.resolve(oldPath).toLowerCase());
  lib.path_map.push({ from: path.resolve(oldPath), to: path.resolve(newPath), learned: new Date().toISOString() });
  lib.search_roots = [...new Set([...(lib.search_roots || []), path.resolve(newPath)])];
  return relinkMoved(lib, [newPath]);
}

function missingCount(lib) {
  return lib.assets.filter((a) => !exists(a.file)).length + lib.projects.filter((p) => !exists(p.path)).length;
}

// ── Organize: real Windows folders by project, kind and category ──
//   <root>\<Project>\Models\<Category>\chair.glb
//   <root>\<Project>\Textures\<Category>\<Texture name>\albedo/normal/... files
// Files already under <root> are moved; files elsewhere (e.g. a shared texture library) are copied,
// so other projects keep working. Every run is logged and can be undone.

function libraryRoot(lib) {
  return lib.settings?.library_root || path.join(os.homedir(), "Documents", "Catalogisti");
}

function safeName(name) {
  const segment = String(name).replace(/[<>:"/\\|?*\x00-\x1f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 100).replace(/[. ]+$/, "") || "Other";
  return /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(\.|$)/i.test(segment) ? "_" + segment : segment;
}

function assetSet(a) {
  return typeof a.asset_set === "string" ? a.asset_set : "";
}

// Import an existing Catalogisti folder layout. Filenames do not set membership.
function importedSet(file, root) {
  if (!under(file, root)) return "";
  const segments = path.relative(root, file).split(path.sep);
  if (segments[1]?.toLowerCase() === "sets" && /^(models|textures)$/i.test(segments[3])) return segments[2];
  return "";
}

function setName(lib, project, value) {
  if (typeof value !== "string") throw new Error("Enter the asset set name.");
  const name = value.trim();
  if (!name) return "";
  if (safeName(name) !== name || name === "." || name === "..") throw new Error("Enter an asset set name that is valid as a Windows folder.");
  const existing = lib.assets.find((a) => a.project === project && assetSet(a).toLowerCase() === name.toLowerCase());
  return existing ? assetSet(existing) : name;
}

function listAssetSets(lib, project, includeHidden = false) {
  const sets = new Map();
  for (const a of includeHidden ? lib.assets : visibleAssets(lib)) {
    if (project && a.project !== project) continue;
    const name = assetSet(a);
    if (!name) continue;
    const key = (a.project + "\0" + name).toLowerCase();
    if (!sets.has(key)) sets.set(key, { project: a.project, name, models: 0, textures: 0, exported_maps: 0 });
    const set = sets.get(key);
    set[a.kind === "model" ? "models" : "textures"]++;
    set.exported_maps += Object.keys(a.texture_files || {}).length;
  }
  return [...sets.values()].sort((a, b) => a.project.localeCompare(b.project) || a.name.localeCompare(b.name));
}

function setRoot(a, root) {
  const name = assetSet(a);
  return name ? path.join(root, safeName(a.project || "Unsorted"), "Sets", safeName(name)) : null;
}

function organizeTarget(a, root) {
  const grouped = setRoot(a, root);
  const kind = a.kind === "texture" ? "Textures" : "Models";
  if (grouped && a.kind === "model") return path.join(grouped, kind);
  if (grouped) return path.join(grouped, kind, safeName(a.name));
  const project = path.join(root, safeName(a.project || "Unsorted"));
  const category = safeName(cats(a)[0]);
  if (a.kind === "model") return path.join(project, "Assets", category, safeName(a.name), "Models");
  return path.join(project, kind, category, safeName(a.name));
}

function pbrSource(a) {
  if (a.kind !== "texture") throw new Error("Select a texture to generate PBR maps.");
  const file = a.maps ? a.maps.albedo : a.file;
  const stat = file && IMAGE_EXT.has(path.extname(file).toLowerCase()) && fileStat(file);
  if (!stat) throw new Error("This texture needs an existing albedo image.");
  return { file, stamp: fileStamp(stat) };
}

function savePbrMaps(id, source, result, chosenMaterial) {
  const lib = load();
  const a = findAsset(lib, id);
  const current = pbrSource(a);
  if (!samePath(current.file, source.file) || current.stamp !== source.stamp) {
    throw new Error("The source image changed while PBR maps were generating. Generate again with the current image.");
  }
  const entries = Object.entries(result.maps);
  if (!entries.length || entries.some(([name]) => !Object.hasOwn(PBR_SUFFIXES, name))) throw new Error("No valid PBR maps were produced.");
  const dir = organizeTarget(a, libraryRoot(lib));
  const name = safeName(a.name);
  fs.mkdirSync(dir, { recursive: true });
  const taken = new Set(fs.readdirSync(dir).map((file) => file.toLowerCase()));
  let stem = name;
  for (let i = 2; entries.some(([type]) => taken.has((stem + PBR_SUFFIXES[type]).toLowerCase())); i++) stem = name + " " + i;

  const copied = [];
  const maps = {};
  try {
    for (const [type, from] of entries) {
      const to = path.join(dir, stem + PBR_SUFFIXES[type]);
      fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
      copied.push({ op: "copy", from, to });
      maps[type] = to;
    }
    const active = { ...a.maps, albedo: source.file };
    const priorMaps = new Set(a.pbr?.previous_maps || []);
    for (const type of new Set([...(a.pbr?.generated_maps || []), ...Object.keys(maps)])) {
      if (active[type]) priorMaps.add(active[type]);
      delete active[type];
    }
    a.maps = { ...active, ...maps };
    a.pbr = { material: result.material, generated_maps: Object.keys(maps), previous_maps: [...priorMaps] };
    if (chosenMaterial) editTags(lib, a.id, [chosenMaterial], PBR_MATERIALS.filter((type) => type !== chosenMaterial));
    a.updated = new Date().toISOString();
    save(lib, "app");
  } catch (error) {
    reverseFileOps(copied);
    throw error;
  }
  return { material: result.material, maps: Object.keys(maps) };
}

function cats(a) { return a.categories?.length ? a.categories : [a.category || "Other"]; }

function freeName(dir, file, taken, name = path.basename(file)) {
  const ext = path.extname(name), stem = path.basename(name, ext);
  let cand = path.join(dir, stem + ext), n = 2;
  while ((exists(cand) && path.resolve(cand).toLowerCase() !== path.resolve(file).toLowerCase()) || taken.has(cand.toLowerCase())) cand = path.join(dir, stem + "_" + n++ + ext);
  taken.add(cand.toLowerCase());
  return cand;
}

function textureStamp(file) {
  const { size, mtimeMs } = fs.statSync(file);
  return size + ":" + mtimeMs;
}

/** Plan filesystem operations for files and exported maps that are not already in place. */
function planOrganize(lib, { root = libraryRoot(lib), ids, setsOnly = false, skipped = [], modelName, relocateSet = false, keepOriginal = false } = {}) {
  const ops = [], taken = new Set(), claimedMoves = new Map(), claimedCopies = new Map();
  const owners = new Map();
  for (const asset of lib.assets) {
    for (const file of new Set([asset.file, ...(asset.locations || []), ...(asset.versions || []).map((v) => v.file),
      ...Object.values(asset.maps || {}), ...Object.values(asset.texture_files || {})].filter(Boolean).map((f) => path.resolve(f).toLowerCase()))) {
      owners.set(file, (owners.get(file) || 0) + 1);
    }
  }
  function planFile(id, from, dir, copy, name) {
    if (!exists(from) || (samePath(path.dirname(from), dir) && (!name || samePath(from, path.join(dir, name))))) return;
    const key = path.resolve(from).toLowerCase();
    const copyKey = key + "\0" + dir.toLowerCase();
    const prior = claimedMoves.get(key) || claimedCopies.get(copyKey);
    const to = prior || freeName(dir, from, taken, name);
    const op = prior ? "alias" : copy || keepOriginal || !under(from, root) || owners.get(key) > 1 ? "copy" : "move";
    if (op === "move") claimedMoves.set(key, to);
    if (op === "copy") claimedCopies.set(copyKey, to);
    ops.push({ id, from, to, op });
    return to;
  }
  for (const a of lib.assets) {
    if (ids && !ids.includes(a.id)) continue;
    if (!exists(a.file)) {
      skipped.push({ id: a.id, file: a.file, reason: "File is missing" });
      continue;
    }
    const grouped = setRoot(a, root);
    if (setsOnly && !grouped) continue;
    const placeInSeries = relocateSet || !!grouped;
    // A file already in the folder of any of its categories stays there (several categories, one folder).
    const homes = cats(a).map((c) => organizeTarget({ ...a, categories: [c] }, root));
    const current = path.dirname(a.file);
    const dir = homes.find((h) => samePath(h, current)) || homes[0];
    let model;
    if (a.kind === "model") {
      try { model = embeddedMaps.inspect(a.file); } catch (error) {
        if (["EACCES", "EPERM"].includes(error.code)) throw error;
        skipped.push({ id: a.id, file: a.file, reason: "Could not read the model" });
        continue;
      }
      if (model.external && !samePath(dir, current)) {
        skipped.push({ id: a.id, file: a.file, reason: "Model uses external glTF dependencies" });
        continue;
      }
    }
    const files = a.kind === "texture" ? [...new Set(Object.values(a.maps || {}).concat(a.file))] : [a.file];
    let modelFile = a.file;
    for (const f of files) modelFile = planFile(a.id, f, dir, !placeInSeries && a.kind === "model",
      a.kind === "model" && modelName ? modelName : undefined) || modelFile;
    if (a.kind === "model") {
      const stem = path.basename(modelFile, path.extname(modelFile));
      const refDir = path.join(dir, stem + "_sources");
      for (const r of referencesFor(a)) planFile(a.id, r, refDir, true);
      if (model?.maps.length) {
        const textureDir = path.join(grouped || path.dirname(dir), "Textures", stem);
        const fresh = a.texture_source === textureStamp(a.file);
        const oldTextureDir = path.join(current, path.basename(a.file, path.extname(a.file)) + "_textures");
        for (const image of model.maps) {
          const existing = fresh && a.texture_files?.[image.name];
          if (existing && samePath(path.dirname(existing), textureDir) && exists(existing)) continue;
          const legacy = path.join(oldTextureDir, image.name);
          const reusable = existing && exists(existing) ? existing : legacy;
          if (placeInSeries && ((existing && reusable === existing) || embeddedMaps.sameMap(a.file, image, legacy))) {
            planFile(a.id, reusable, textureDir, false);
            ops.at(-1).textureMap = image.name;
            continue;
          }
          const to = freeName(textureDir, path.join(path.dirname(a.file), image.name), taken);
          ops.push({ id: a.id, from: a.file, to, op: "export", image, textureMap: image.name });
        }
      }
    }
  }
  return ops;
}

function samePath(a, b) { return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase(); }

function reverseFileOps(ops) {
  for (const o of [...ops].reverse()) {
    if (!exists(o.to) || o.op === "alias") continue;
    if (o.op === "move") {
      fs.mkdirSync(path.dirname(o.from), { recursive: true });
      fs.copyFileSync(o.to, o.from, fs.constants.COPYFILE_EXCL);
    }
    fs.unlinkSync(o.to);
  }
}

function organizeLibrary(lib, { root = libraryRoot(lib), ids, setsOnly, modelName, priorSets, keepOriginal } = {}) {
  const skipped = [];
  const ops = planOrganize(lib, { root, ids, setsOnly, skipped, modelName, relocateSet: !!priorSets, keepOriginal });
  if (priorSets && skipped.length) throw new Error(skipped.map((item) => path.basename(item.file) + ": " + item.reason).join("\n"));
  if (!ops.length) return { moved: 0, copied: 0, exported: 0, skipped, root };
  const snapshot = {};
  const affected = new Set([...ops.map((o) => o.id), ...Object.keys(priorSets || {})]);
  for (const a of lib.assets.filter((a) => affected.has(a.id))) {
    snapshot[a.id] = JSON.parse(JSON.stringify({ file: a.file, maps: a.maps, source: a.source, locations: a.locations ?? null,
      versions: a.versions, texture_files: a.texture_files, texture_source: a.texture_source, organized_source: a.organized_source }));
    if (priorSets) snapshot[a.id].asset_set = priorSets[a.id];
  }
  const projectsBefore = JSON.parse(JSON.stringify(lib.projects));
  const enabledByAsset = new Map(lib.assets.map((a) => [a.id, isVisible(lib, a)]));
  const done = [], movedFiles = new Map();
  // Freeze reference images before files move away from their neighbours.
  for (const a of lib.assets) if (a.kind === "model" && ops.some((o) => o.id === a.id)) {
    const refs = referencesFor(a);
    if (refs.length) a.source = { ...(a.source || {}), references: refs };
  }
  try {
    for (const o of ops) {
      fs.mkdirSync(path.dirname(o.to), { recursive: true });
      if (o.op === "export") {
        embeddedMaps.writeMap(movedFiles.get(o.from) || o.from, o.image, o.to);
      } else if (o.op !== "alias") {
        fs.copyFileSync(o.from, o.to, fs.constants.COPYFILE_EXCL);
        if (o.op === "move") {
          try { fs.unlinkSync(o.from); }
          catch (error) { fs.unlinkSync(o.to); throw error; }
          movedFiles.set(o.from, o.to);
        }
      }
      const { image, ...record } = o;
      done.push(record);
    }
  } catch (error) {
    reverseFileOps(done);
    throw error;
  }
  for (const o of ops) {
    const a = lib.assets.find((x) => x.id === o.id);
    if (o.textureMap) {
      if (a.texture_source !== textureStamp(a.file)) a.texture_files = {};
      a.texture_source = textureStamp(a.file);
      (a.texture_files ??= {})[o.textureMap] = o.to;
      continue;
    }
    if (a.file === o.from) {
      a.file = o.to;
      Object.assign(a, fileInfo(o.to));
      if (a.kind === "model" && o.op === "copy") {
        a.locations = [...new Set([...(a.locations || []), o.from])].filter((f) => !samePath(f, o.to));
        if (!keepOriginal && !a.organized_source) a.organized_source = { file: o.from, stamp: fileStamp(fs.statSync(o.from)) };
      }
      if (o.op === "move") for (const v of a.versions || []) if (v.file === o.from) v.file = o.to;
    }
    if (a.maps) for (const k of Object.keys(a.maps)) if (a.maps[k] === o.from) a.maps[k] = o.to;
    if (a.source?.image === o.from) a.source.image = o.to;
    if (a.source?.references) a.source.references = a.source.references.map((r) => (r === o.from ? o.to : r));
    a.updated = new Date().toISOString();
  }
  // Sources follow the new layout: one per project folder; folders left without assets are dropped.
  const projectNames = new Set(lib.assets.filter((a) => under(a.file, root)).map((a) => safeName(a.project || "Unsorted")));
  for (const name of projectNames) {
    const dir = path.join(root, name);
    if (lib.projects.some((p) => path.resolve(p.path).toLowerCase() === dir.toLowerCase())) continue;
    const anyShown = lib.assets.some((a) => under(a.file, dir) && enabledByAsset.get(a.id));
    lib.projects.push({ name, path: dir, kind: "organized", imported: new Date().toISOString(), ...(anyShown ? {} : { enabled: false }) });
  }
  lib.projects = lib.projects.filter((p) => lib.assets.some((a) => under(a.file, p.path)));
  // Nested sources would count assets twice: keep the outermost organized one.
  lib.projects = lib.projects.filter((p) => !lib.projects.some((q) => q !== p && q.kind === "organized" && under(p.path, q.path)));
  lib.organize_log = { at: new Date().toISOString(), root, ops: done, snapshot, projects: projectsBefore };
  return { moved: done.filter((o) => o.op === "move").length, copied: done.filter((o) => o.op === "copy").length,
    exported: done.filter((o) => o.op === "export").length, skipped, root };
}

/** Put every file back where the last organize found it and restore the old paths and sources. */
function undoOrganize(lib) {
  const log = lib.organize_log;
  if (!log) throw new Error("Nothing to undo.");
  reverseFileOps(log.ops);
  for (const a of lib.assets) {
    const snap = log.snapshot[a.id];
    if (!snap) continue;
    a.file = snap.file; if (snap.maps) a.maps = snap.maps; a.source = snap.source;
    if (Object.hasOwn(snap, "asset_set")) {
      if (snap.asset_set === null) delete a.asset_set;
      else a.asset_set = snap.asset_set;
    }
    if (Object.hasOwn(snap, "locations")) a.locations = snap.locations ?? undefined;
    if (snap.versions) a.versions = snap.versions;
    a.texture_files = snap.texture_files;
    a.texture_source = snap.texture_source;
    if (Object.hasOwn(snap, "organized_source")) a.organized_source = snap.organized_source;
    else if (a.organized_source?.file === snap.file) delete a.organized_source;
    try { Object.assign(a, fileInfo(a.file)); } catch { /* missing */ }
  }
  lib.projects = log.projects;
  delete lib.organize_log;
  return { restored: log.ops.length };
}

function cleanSource(s) {
  const out = {};
  for (const [k, v] of Object.entries(s)) if (v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && !v.length)) out[k] = v;
  return Object.keys(out).length ? out : undefined;
}

/** Register one file (model or texture) — used by agents after generating an asset. */
function addAsset(lib, opts, by = "agent") {
  const file = path.resolve(opts.file);
  if (!fs.existsSync(file)) throw new Error("File not found: " + file);
  const request = opts.request_id ? lib.requests.find((r) => r.id === opts.request_id) : null;
  if (opts.request_id && !request) throw new Error("No request '" + opts.request_id + "'.");
  if (request) opts = {
    ...opts, project: opts.project || request.project, asset_set: opts.asset_set ?? request.asset_set,
    max_triangles: opts.max_triangles ?? request.max_triangles, replaces: opts.replaces || request.replaces,
  };
  if (opts.group_with) {
    const variant = findAsset(lib, opts.group_with);
    opts = { ...opts, project: opts.project || variant.project, asset_set: opts.asset_set ?? (assetSet(variant) || undefined) };
  }
  const ext = path.extname(file).toLowerCase();
  const kind = opts.kind || (MODEL_EXT.has(ext) ? "model" : "texture");
  if (opts.replaces) {
    const asset = findAsset(lib, opts.replaces);
    // A replacement may come from outside the set, so capture inferred membership first.
    const name = opts.asset_set ?? (assetSet(asset) || undefined);
    replaceFile(lib, opts.replaces, file, opts.note || "Fixed version", by);
    if (typeof name === "string") asset.asset_set = setName(lib, opts.project || asset.project, name);
    if (opts.project) asset.project = opts.project;
    asset.source = cleanSource({
      ...asset.source, ...cleanSource({ image: opts.source_image, tool: opts.tool, run_ids: opts.run_ids, budget: opts.max_triangles }),
    });
    if (opts.request_id) completeRequest(lib, opts.request_id, asset.id, by);
    return asset;
  }
  const stem = path.basename(file, ext);
  const now = new Date().toISOString();
  const m = kind === "model" && ext === ".glb" ? measureGlb(file) : {};
  const asset = {
    id: uniqueId(lib, (kind === "texture" ? "tex-" : "") + (opts.name || stem)), kind,
    name: opts.name || prettyName(stem),
    category: opts.category || (kind === "model" ? classifyModel(stem) : classifyTexture(stem)),
    categories: opts.categories || (opts.category ? [opts.category] : kind === "model" ? classifyModels(stem) : [classifyTexture(stem)]),
    tags: [...new Set([...(opts.tags || []).map(normTag), ...autoTags(stem)])].filter(Boolean),
    project: opts.project || "Unsorted", folder: opts.folder || path.basename(path.dirname(file)), file,
    ...(kind === "model" ? { triangles: m.triangles || 0, embedded_images: m.images || 0, textures: m.textures || [], bounds: m.bounds || null,
      rigged: m.rigged ?? measureRig(file) } : { maps: { albedo: file, ...(opts.maps || {}) }, tiling: opts.tiling ?? true }),
    ...fileInfo(file),
    source: cleanSource({ image: opts.source_image, references: opts.source_references, prompt: opts.prompt, tool: opts.tool, run_ids: opts.run_ids, budget: opts.max_triangles }),
    versions: [], review: { decision: "unreviewed", flags: [], notes: opts.note || "", updated: null, by: null },
    created: now, updated: now, added_by: by,
  };
  if (typeof opts.asset_set === "string") asset.asset_set = setName(lib, asset.project, opts.asset_set);
  normalizeCategories(asset);
  lib.assets.push(asset);
  if (opts.group_with) linkAssets(lib, [opts.group_with, asset.id]);
  if (kind === "model") linkRiggedVariants(lib);
  const dup = findDuplicates(lib, [asset.id])[0];
  if (dup) {
    const same = dup.matches.find((m) => {
      const other = findAsset(lib, m.id);
      if (opts.sameProjectOnly && other.project !== asset.project) return false;
      if (opts.catalogFilename && !samePath(other.file, path.join(organizeTarget(asset, libraryRoot(lib)), opts.catalogFilename))) return false;
      return m.identical && ((!assetSet(asset) && !assetSet(other)) ||
        (asset.project === other.project && assetSet(asset).toLowerCase() === assetSet(other).toLowerCase()));
    });
    if (same) {
      // Byte-identical file under the same name: one model in two places.
      const kept = resolveDuplicate(lib, asset.id, same.id, "merge");
      if (opts.request_id) completeRequest(lib, opts.request_id, kept.id, by);
      return { ...kept, merged_into_existing: true };
    }
    asset.possible_duplicate_of = dup.matches.map((m) => m.id);
  }
  if (opts.request_id) completeRequest(lib, opts.request_id, asset.id, by);
  return asset;
}

/** Register a file and give generated models and set members a permanent catalog path. */
function registerAsset(opts, by = "agent", generated = false) {
  return registerInto(load(), opts, by, generated);
}

function registerInto(lib, opts, by, generated, intake) {
  const catalogFilename = intake ? safeName(opts.name.replace(/\.glb$/i, "")) + ".glb" : undefined;
  const added = addAsset(lib, { ...opts, sameProjectOnly: !!intake, catalogFilename }, by);
  const asset = findAsset(lib, added.id);
  const previous = lib.organize_log;
  let log;
  try {
    if (intake && added.merged_into_existing) {
      const source = asset.source || {};
      asset.source = cleanSource({ ...source, image: opts.source_image || source.image,
        references: [...new Set([...(opts.source_references || []), source.image, ...(source.references || [])].filter(Boolean))],
        run_ids: [...new Set([...(source.run_ids || []), ...(opts.run_ids || [])])] });
    }
    if (intake || (!added.merged_into_existing && (asset.kind === "model" || assetSet(asset)))) {
      const modelName = catalogFilename || (generated ? slugify(asset.name) + ".glb" : undefined);
      const result = organizeLibrary(lib, { ids: [asset.id], modelName, keepOriginal: !!intake });
      if (lib.organize_log !== previous) log = lib.organize_log;
      if (intake && result.skipped.length) throw new Error(result.skipped[0].reason);
    }
    if (intake) {
      const { file, file_stamp } = intake;
      (asset.modly_imports ??= []).push({ file, file_stamp });
      if (asset.locations) asset.locations = asset.locations.filter((location) => !samePath(location, file));
      setReview(lib, asset.id, { decision: "approved" }, by);
    }
    if (previous) lib.organize_log = previous;
    else delete lib.organize_log;
    save(lib, by);
  } catch (error) {
    if (log) reverseFileOps(log.ops);
    throw error;
  }
  return summary(asset);
}

/** Swap an asset to a corrected file; the previous file is kept in versions[]. */
function replaceFile(lib, id, file, note, by = "app") {
  const a = findAsset(lib, id);
  file = path.resolve(file);
  if (!fs.existsSync(file)) throw new Error("File not found: " + file);
  a.versions = a.versions || [];
  a.versions.push({ file: a.file, triangles: a.triangles, size: a.size, replaced: new Date().toISOString(), review: a.review, source: a.source, note: note || "" });
  a.file = file;
  a.organized_source = null;
  delete a.sha256;
  delete a.texture_files;
  delete a.texture_source;
  Object.assign(a, fileInfo(file));
  if (a.kind === "model" && path.extname(file).toLowerCase() === ".glb") {
    const m = measureGlb(file);
    a.triangles = m.triangles; a.embedded_images = m.images; a.textures = m.textures || []; a.bounds = m.bounds; a.rigged = m.rigged;
  } else if (a.kind === "model") {
    a.rigged = measureRig(file);
  } else if (a.kind === "texture") {
    a.maps = { ...(a.maps || {}), albedo: file };
  }
  a.thumbnail = null;
  a.review = { decision: "unreviewed", flags: [], notes: "Replaced: " + (note || "new version") + ". Previous review kept in versions.", updated: new Date().toISOString(), by };
  a.preview_token = crypto.randomUUID();
  a.updated = new Date().toISOString();
  return a;
}

function validateCategory(kind, category) {
  // Categories work like tags: the standard lists are suggestions, owners may add their own.
  if (!category || String(category).trim().length > 40) throw new Error("A category needs a name of 1-40 characters.");
}

/** Add/remove categories like tags. Removing the last one leaves "Other". */
function editCategories(lib, id, add = [], remove = []) {
  const a = findAsset(lib, id);
  for (const c of add) validateCategory(a.kind, c);
  const rm = new Set(remove.map((c) => String(c).toLowerCase()));
  a.categories = [...(a.categories || []).filter((c) => !rm.has(c.toLowerCase())), ...add.map((c) => String(c).trim())];
  normalizeCategories(a);
  a.updated = new Date().toISOString();
  return a;
}

function setCategory(lib, id, category) {
  const a = findAsset(lib, id);
  validateCategory(a.kind, category);
  a.categories = [category]; normalizeCategories(a); a.updated = new Date().toISOString();
  return a;
}

function editTags(lib, id, add = [], remove = []) {
  const a = findAsset(lib, id);
  const rm = new Set(remove.map(normTag));
  a.tags = [...new Set([...(a.tags || []).filter((t) => !rm.has(t)), ...add.map(normTag).filter(Boolean)])];
  a.updated = new Date().toISOString();
  return a;
}

function setReview(lib, id, { decision, flags, notes, append_note } = {}, by = "app") {
  const a = findAsset(lib, id);
  const r = a.review || { decision: "unreviewed", flags: [], notes: "" };
  if (decision !== undefined) {
    if (!DECISIONS.includes(decision)) throw new Error("decision must be one of " + DECISIONS.join(", "));
    r.decision = decision;
  }
  if (flags !== undefined) r.flags = flags.filter((f) => FLAGS[f]);
  if (notes !== undefined) r.notes = String(notes).slice(0, 8000);
  if (append_note) r.notes = (r.notes ? r.notes + "\n" : "") + "[" + by + " " + new Date().toISOString().slice(0, 10) + "] " + String(append_note).slice(0, 2000);
  r.updated = new Date().toISOString(); r.by = by;
  a.review = r; a.updated = r.updated;
  return a;
}

function approveAssets(lib, ids, by = "owner") {
  if (!Array.isArray(ids) || !ids.length) throw new Error("Select at least one asset.");
  const assets = [...new Set(ids)].map((id) => findAsset(lib, id));
  return assets.map((a) => setReview(lib, a.id, { decision: "approved" }, by));
}

function updateAsset(lib, id, fields) {
  const a = findAsset(lib, id);
  for (const k of ["name", "project", "folder"]) if (typeof fields[k] === "string" && fields[k].trim()) a[k] = fields[k].trim();
  if (typeof fields.asset_set === "string") a.asset_set = setName(lib, a.project, fields.asset_set);
  if (Array.isArray(fields.categories) && fields.categories.length) { a.categories = fields.categories; normalizeCategories(a); }
  else if (fields.category) { validateCategory(a.kind, fields.category); a.categories = [fields.category, ...(a.categories || []).filter((c) => c !== fields.category)]; normalizeCategories(a); }
  a.updated = new Date().toISOString();
  return a;
}

/** Assign selected assets together and place their files in the corresponding Windows folders. */
function assignAssetSet(ids, name, by = "app") {
  if (!Array.isArray(ids) || !ids.length) throw new Error("Select at least one asset.");
  const lib = load();
  const assets = [...new Set(ids)].map((id) => findAsset(lib, id));
  const project = assets[0].project;
  if (assets.some((a) => a.project !== project)) throw new Error("Select assets from one project when assigning a series.");
  const series = setName(lib, project, name);
  const priorSets = Object.fromEntries(assets.map((a) => [a.id, a.asset_set ?? null]));
  for (const a of assets) updateAsset(lib, a.id, { asset_set: series });
  const previous = lib.organize_log;
  const result = organizeLibrary(lib, { ids: assets.map((a) => a.id), priorSets });
  try {
    save(lib, by);
  } catch (error) {
    if (lib.organize_log !== previous) reverseFileOps(lib.organize_log.ops);
    throw error;
  }
  return { ...result, project, asset_set: series, folder: setRoot(assets[0], result.root), assets: assets.map(summary) };
}

/** Files that belong to one catalog entry: the model file, or every map of a texture set. Never source images. */
function ownedFiles(a) {
  const files = new Set([a.file, ...(a.locations || []), ...(a.kind === "texture" ? Object.values(a.maps || {}) : [])].filter(Boolean));
  return [...files];
}

function fileKey(file) {
  return path.resolve(file).toLowerCase();
}

function fileStat(file) {
  try {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    return stat?.isFile() ? stat : null;
  } catch {
    return null;
  }
}

function deletionTargets(lib, ids) {
  if (!Array.isArray(ids) || !ids.length) throw new Error("Select at least one asset to delete.");
  return [...new Set(ids)].map((id) => findAsset(lib, id));
}

function recyclableFiles(lib, targets) {
  const selected = new Set(targets.map((a) => a.id));
  const candidates = new Map(targets.flatMap(ownedFiles).map((file) => [fileKey(file), file]));
  const hasImages = [...candidates.values()].some((file) => IMAGE_EXT.has(path.extname(file).toLowerCase()));
  for (const a of lib.assets) {
    if (!selected.has(a.id)) {
      const used = [...ownedFiles(a), ...Object.values(a.texture_files || {}), ...(a.versions || []).map((v) => v.file)];
      for (const file of used.filter(Boolean)) candidates.delete(fileKey(file));
    }
    if (hasImages) {
      const references = [a.source?.image, ...referencesFor(a), ...(a.versions || []).flatMap((v) =>
        [v.source?.image, ...(v.source?.references || [])])];
      for (const file of references.filter(Boolean)) candidates.delete(fileKey(file));
    }
  }
  return [...candidates.values()].filter(fileStat);
}

function previewDeleteAssets(lib, ids) {
  return recyclableFiles(lib, deletionTargets(lib, ids));
}

function deleteAssets(lib, ids) {
  const removed = deletionTargets(lib, ids);
  const keys = new Set(removed.map((a) => a.id));
  const groups = new Set(removed.map((a) => a.group).filter(Boolean));
  lib.assets = lib.assets.filter((a) => !keys.has(a.id));
  const time = new Date().toISOString();
  lib.deleted = [...(lib.deleted || []), ...removed.map((r) => ({ id: r.id, name: r.name, file: r.file, deleted: time }))].slice(-200);
  for (const a of removed) if (a.kind === "model") {
    const files = new Set([...ownedFiles(a), ...(a.versions || []).map((v) => v.file)]);
    for (const file of files) {
      const stat = file && fileStat(file);
      if (stat) (lib.refresh_excluded ??= {})[fileKey(file)] = { size: stat.size, mtime: stat.mtime.toISOString() };
    }
  }
  for (const group of groups) {
    const rest = lib.assets.filter((a) => a.group === group);
    if (rest.length === 1) delete rest[0].group;
  }
  return removed;
}

/**
 * Remove catalog entries. wholeGroup=false removes just this one model/texture set;
 * wholeGroup=true removes every variant linked to it. Returns the removed records.
 */
function deleteAsset(lib, id, { wholeGroup = false } = {}) {
  const a = findAsset(lib, id);
  return deleteAssets(lib, wholeGroup ? groupMembers(lib, a).map((member) => member.id) : [id]);
}

// ── Variant groups: the same model in several versions (e.g. TripoSG and TRELLIS, raw and reduced) ──

function groupMembers(lib, a) {
  return a.group ? lib.assets.filter((x) => x.group === a.group) : [a];
}

function linkAssets(lib, ids) {
  const assets = [...new Set(ids)].map((id) => findAsset(lib, id));
  if (assets.length < 2) throw new Error("Link needs at least two assets.");
  const kinds = new Set(assets.map((a) => a.kind));
  if (kinds.size > 1) throw new Error("Only assets of the same kind (model or texture) can be linked.");
  const group = assets.find((a) => a.group)?.group || "grp-" + assets[0].id;
  const oldGroups = new Set(assets.map((a) => a.group).filter(Boolean));
  for (const x of lib.assets) if (assets.includes(x) || (x.group && oldGroups.has(x.group))) { x.group = group; x.updated = new Date().toISOString(); }
  return lib.assets.filter((x) => x.group === group);
}

function unlinkAsset(lib, id) {
  const a = findAsset(lib, id);
  const g = a.group;
  if (g && a.kind === "model") {
    const opposite = groupMembers(lib, a).filter((member) => member.id !== a.id && member.rigged !== a.rigged);
    if (opposite.length) a.not_duplicate_of = [...new Set([...(a.not_duplicate_of || []), ...opposite.map((member) => member.id)])];
  }
  delete a.group;
  if (g) {
    const rest = lib.assets.filter((x) => x.group === g);
    if (rest.length === 1) delete rest[0].group;
  }
  return a;
}

function linkRiggedVariants(lib) {
  const models = lib.assets.filter((a) => a.kind === "model" && typeof a.rigged === "boolean");
  const cleanKey = (text) => String(text).toLowerCase().replace(/[\s_.(-]+rigged\)?$/i, "").replace(/[^a-z0-9]+/g, " ").trim();
  const keys = (a) => [cleanKey(a.name), cleanKey(path.basename(a.file, path.extname(a.file)))];
  const bases = new Map();
  const scope = (a) => a.project + "\0" + assetSet(a).toLowerCase() + "\0";
  for (const a of models.filter((a) => !a.rigged)) {
    for (const key of new Set(keys(a).filter(Boolean))) {
      const scoped = scope(a) + key;
      if (!bases.has(scoped)) bases.set(scoped, []);
      bases.get(scoped).push(a);
    }
  }
  let linked = 0;
  for (const rig of models.filter((a) => a.rigged)) {
    const candidates = [...new Set(keys(rig).flatMap((key) => bases.get(scope(rig) + key) || []))].filter((base) =>
      !rig.not_duplicate_of?.includes(base.id) && !base.not_duplicate_of?.includes(rig.id));
    if (candidates.length !== 1) continue;
    const base = candidates[0];
    if (base.group && rig.group) continue;
    linkAssets(lib, [base.id, rig.id]);
    linked++;
  }
  return linked;
}

function refreshRiggedVariants(lib) {
  let changed = false;
  for (const a of lib.assets) {
    if (a.kind !== "model" || typeof a.rigged === "boolean" || !exists(a.file)) continue;
    a.rigged = measureRig(a.file);
    changed = true;
  }
  if (changed) linkRiggedVariants(lib);
  return changed;
}

const VARIANT_SUFFIX = /([_\-. ](v\d+|gr|game[_-]?ready|textured|texture|tex|baked|bake|optimized|optimised|opt|reduced|decimated|lod\d|final|fixed|fix|triposg|trellis\d?|hunyuan|raw|high|low|hi|lo|\d{1,2}k|copy|new|old))+$/i;
const VIEW_SUFFIX = /[_\-. ](front|back|left|right|top|bottom|side|front45|rear45|input|source|ref|reference|view|views)\d*$/i;

function variantKey(a) {
  let stem = path.basename(a.file || "", path.extname(a.file || "")).toLowerCase();
  // Texture sets often name files just "albedo.jpg": compare those by their set name instead.
  if (a.kind === "texture") stem = String(a.name || stem).toLowerCase().replace(/[^a-z0-9]+/g, "_");
  return a.kind + ":" + stem.replace(VARIANT_SUFFIX, "");
}

/** Link assets that are clearly versions of one model: same base name, or made from the same source image. */
function autoGroup(lib, onlyIds) {
  const scope = onlyIds ? new Set(onlyIds) : null;
  const buckets = new Map();
  const add = (k, a) => { if (!buckets.has(k)) buckets.set(k, []); buckets.get(k).push(a); };
  for (const a of lib.assets) {
    add("name|" + variantKey(a), a);
    if (a.source?.image) add("src|" + a.kind + "|" + a.source.image.toLowerCase(), a);
  }
  let linked = 0;
  for (const list of buckets.values()) {
    if (list.length < 2 || list.length > 12) continue;
    if (scope && !list.some((a) => scope.has(a.id))) continue;
    const groups = new Set(list.map((a) => a.group || a.id));
    if (groups.size < 2 && list.every((a) => a.group)) continue;
    linkAssets(lib, list.map((a) => a.id));
    linked += list.length;
  }
  return { linked };
}

// ── Same-name check: identical copies are merged, different files may be linked as variants ──

function fileHash(file) {
  try { return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"); } catch { return null; }
}

function identicalFiles(a, b) {
  if (!a.file || !b.file || a.size !== b.size) return false;
  a.sha256 ??= fileHash(a.file);
  b.sha256 ??= fileHash(b.file);
  return !!a.sha256 && a.sha256 === b.sha256;
}

function sameNameKey(a) {
  return a.kind + ":" + String(a.name || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** For the given (new) ids: other assets with the same name, and whether the file is byte-identical. */
function findDuplicates(lib, ids) {
  const byKey = new Map();
  for (const a of lib.assets) {
    for (const k of new Set([sameNameKey(a), variantKey(a)])) { if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(a); }
  }
  const order = new Map(lib.assets.map((a, i) => [a.id, i]));
  const fresh = new Set(ids);
  const out = [];
  for (const id of ids) {
    const a = lib.assets.find((x) => x.id === id);
    if (!a) continue;
    const seen = new Set();
    const matches = [];
    for (const k of new Set([sameNameKey(a), variantKey(a)])) {
      for (const b of byKey.get(k) || []) {
        if (b.id === a.id || seen.has(b.id)) continue;
        // Report each pair once: a new asset against older ones, or against new ones earlier in the batch.
        if (fresh.has(b.id) && order.get(b.id) > order.get(a.id)) continue;
        if ((a.not_duplicate_of || []).includes(b.id) || (b.not_duplicate_of || []).includes(a.id)) continue;
        if (a.group && a.group === b.group) continue;
        seen.add(b.id);
        matches.push({ id: b.id, name: b.name, file: b.file, identical: identicalFiles(a, b) });
      }
    }
    if (matches.length) out.push({ id: a.id, name: a.name, file: a.file, matches });
  }
  return out;
}

/**
 * action "merge": one model in two places — keep `into`, record this file as another location, drop this entry.
 * action "link": keep both as variants of one model. action "keep": separate assets, do not ask again.
 */
function resolveDuplicate(lib, id, into, action) {
  const a = findAsset(lib, id), b = findAsset(lib, into);
  delete a.possible_duplicate_of;
  if (action === "link") return linkAssets(lib, [into, id]).find((x) => x.id === into);
  if (action === "keep") {
    a.not_duplicate_of = [...new Set([...(a.not_duplicate_of || []), into])];
    return a;
  }
  if (action !== "merge") throw new Error("action must be merge, link or keep");
  b.locations = [...new Set([...(b.locations || []), a.file, ...(a.locations || [])])].filter((f) => f !== b.file);
  b.tags = [...new Set([...(b.tags || []), ...(a.tags || [])])];
  b.categories = [...new Set([...(b.categories || []), ...(a.categories || [])])];
  normalizeCategories(b);
  if ((b.review?.decision || "unreviewed") === "unreviewed" && a.review?.decision && a.review.decision !== "unreviewed") b.review = a.review;
  b.updated = new Date().toISOString();
  lib.assets = lib.assets.filter((x) => x.id !== id);
  return b;
}

// ── Source / reference images that a model was made from ──

const dirCache = new Map();
function listImages(dir) {
  if (dirCache.has(dir)) return dirCache.get(dir);
  let out = [];
  try { out = fs.readdirSync(dir).filter((f) => IMAGE_EXT.has(path.extname(f).toLowerCase())).map((f) => path.join(dir, f)); } catch { /* missing */ }
  dirCache.set(dir, out);
  setTimeout(() => dirCache.delete(dir), 30000).unref?.();
  return out;
}

function containsWord(hay, needle) {
  const i = hay.indexOf(needle);
  if (i < 0 || needle.length < 4) return false;
  const before = hay[i - 1], after = hay[i + needle.length];
  return (!before || !/[a-z0-9]/.test(before)) && (!after || !/[a-z]/.test(after));
}

/** Reference images for an asset: its recorded source image, the other views of it, and images named after the model. */
function referencesFor(a) {
  if (a.kind !== "model") return [];
  const refs = new Set(a.source?.image && fs.existsSync(a.source.image) ? [a.source.image] : []);
  // References recorded when the model was moved into the organized folders.
  for (const r of a.source?.references || []) if (fs.existsSync(r)) refs.add(r);
  const keys = new Set();
  const stem = path.basename(a.file, path.extname(a.file)).toLowerCase().replace(VARIANT_SUFFIX, "");
  keys.add(stem);
  if (a.source?.image) keys.add(path.basename(a.source.image, path.extname(a.source.image)).toLowerCase().replace(VIEW_SUFFIX, ""));
  const dir = path.dirname(a.file);
  const dirs = new Set([dir, path.join(dir, path.basename(a.file, path.extname(a.file)) + "_sources"), path.join(dir, "references"), path.join(dir, "refs"), path.join(dir, "..", "references"), path.join(dir, "source")]);
  if (a.source?.image) dirs.add(path.dirname(a.source.image));
  for (const d of dirs) {
    for (const img of listImages(d)) {
      const s = path.basename(img, path.extname(img)).toLowerCase();
      if ([...keys].some((k) => s === k || containsWord(s, k))) refs.add(img);
    }
  }
  return [...refs].slice(0, 24);
}

/** Make an older version current again; the current file goes into the history. */
function restoreVersion(lib, id, index, by = "app") {
  const a = findAsset(lib, id);
  const v = (a.versions || [])[index];
  if (!v) throw new Error("No version " + index + ".");
  if (!fs.existsSync(v.file)) throw new Error("That version's file no longer exists: " + v.file);
  a.versions.splice(index, 1);
  replaceFile(lib, id, v.file, "Restored earlier version", by);
  if (v.source) a.source = v.source;
  if (v.review) a.review = { ...v.review, notes: (v.review.notes ? v.review.notes + "\n" : "") + "[restored " + new Date().toISOString().slice(0, 10) + "]" };
  return a;
}

function needsFix(a) {
  const d = a.review?.decision;
  return d === "needs_fix" || d === "regenerate" || (a.review?.flags || []).length > 0;
}

function summary(a) {
  return {
    id: a.id, kind: a.kind, name: a.name, categories: a.categories || [a.category], tags: a.tags, locations: a.locations?.length ? [a.file, ...a.locations] : undefined, project: a.project, folder: a.folder,
    file: a.file, asset_set: assetSet(a) || undefined, texture_files: a.texture_files,
    group: a.group || undefined, triangles: a.kind === "model" ? a.triangles : undefined, rigged: a.kind === "model" ? a.rigged : undefined,
    maps: a.kind === "texture" ? Object.keys(a.maps || {}) : undefined,
    pbr_material: a.pbr?.material,
    review: a.review?.decision || "unreviewed", flags: a.review?.flags || [], notes: a.review?.notes || "",
  };
}

function search(lib, q = {}) {
  const words = String(q.query || "").toLowerCase().split(/\s+/).filter(Boolean);
  const want = (q.tags || []).map(normTag).filter(Boolean);
  const anyTags = (q.any_tags || []).map(normTag).filter(Boolean);
  let list = lib.assets.filter((a) => {
    if (!q.include_hidden && !isVisible(lib, a)) return false;
    if (q.kind && q.kind !== "all" && a.kind !== q.kind.replace(/s$/, "")) return false;
    if (q.category && !(a.categories || [a.category]).some((c) => c.toLowerCase() === String(q.category).toLowerCase())) return false;
    if (q.project && a.project !== q.project) return false;
    if (q.asset_set && assetSet(a).toLowerCase() !== String(q.asset_set).toLowerCase()) return false;
    if (q.review && (a.review?.decision || "unreviewed") !== q.review) return false;
    if (q.needs_fix && !needsFix(a)) return false;
    if (want.length && !want.every((t) => a.tags.includes(t))) return false;
    if (anyTags.length && !anyTags.some((t) => a.tags.includes(t))) return false;
    if (words.length) {
      const hay = [a.id, a.name, ...(a.categories || [a.category]), a.project, a.folder, assetSet(a), ...(a.tags || []), a.review?.notes].join(" ").toLowerCase();
      if (!words.every((w) => hay.includes(w))) return false;
    }
    return true;
  });
  const rank = (a) => (a.review?.decision === "approved" ? 0 : a.review?.decision === "unreviewed" ? 1 : 2);
  list.sort((x, y) => rank(x) - rank(y) || x.name.localeCompare(y.name));
  const total = list.length;
  list = list.slice(0, Math.min(Number(q.limit) || 25, 200));
  return { total, results: list.map(summary) };
}

function tagCounts(lib, { kind, prefix } = {}) {
  const counts = new Map();
  for (const a of visibleAssets(lib)) {
    if (kind && a.kind !== kind) continue;
    for (const t of a.tags || []) counts.set(t, (counts.get(t) || 0) + 1);
  }
  const p = prefix ? normTag(prefix) : "";
  // One letter: tags that start with it. Longer: starts-with matches first, then tags containing it.
  return [...counts.entries()].filter(([t]) => !p || t.startsWith(p) || (p.length > 1 && t.includes(p)))
    .sort((a, b) => (p ? Number(!a[0].startsWith(p)) - Number(!b[0].startsWith(p)) : 0) || b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([tag, count]) => ({ tag, count }));
}

// ── Generation requests ──

function createRequest(lib, r, by = "agent") {
  const kind = r.kind === "texture" ? "texture" : "model";
  if (r.category) validateCategory(kind, r.category);
  const req = {
    id: "req-" + Date.now().toString(36) + crypto.randomBytes(2).toString("hex"), kind,
    name: r.name || "", prompt: r.prompt || "", category: r.category || "", tags: (r.tags || []).map(normTag),
    replaces: r.replaces || null, max_triangles: r.max_triangles || null, note: r.note || "",
    status: "open", created: new Date().toISOString(), by, result_asset: null,
  };
  const target = req.replaces ? findAsset(lib, req.replaces) : null;
  req.project = r.project || target?.project || undefined;
  req.asset_set = r.asset_set || (target && assetSet(target)) || undefined;
  lib.requests.push(req);
  return req;
}

function completeRequest(lib, id, assetId, by) {
  const r = lib.requests.find((x) => x.id === id);
  if (!r) throw new Error("No request '" + id + "'.");
  r.status = "done"; r.result_asset = assetId; r.completed = new Date().toISOString(); r.completed_by = by;
  return r;
}

function updateRequest(lib, id, { status, note, asset_id } = {}, by = "agent") {
  const r = lib.requests.find((x) => x.id === id);
  if (!r) throw new Error("No request '" + id + "'.");
  if (asset_id) return completeRequest(lib, id, asset_id, by);
  if (status) {
    if (!["open", "in_progress", "done", "cancelled"].includes(status)) throw new Error("status must be open, in_progress, done or cancelled");
    r.status = status;
  }
  if (note) r.note = (r.note ? r.note + "\n" : "") + note;
  r.updated = new Date().toISOString();
  return r;
}

module.exports = {
  SCHEMA, MODEL_CATEGORIES, TEXTURE_CATEGORIES, DECISIONS, FLAGS, MODEL_EXT, IMAGE_EXT,
  setDataDir, dataDir, libraryPath, thumbsDir, load, save, mutate, emptyLibrary, pbrSource, savePbrMaps,
  slugify, normTag, autoTags, classifyModel, classifyTexture, measureGlb, splitMap,
  importFolder, importTextureLibrary, addAsset, replaceFile, setCategory, editTags, setReview, updateAsset,
  assetSet, listAssetSets, registerAsset, assignAssetSet, refreshModel, refreshSources, refreshRiggedVariants,
  deleteAssets, previewDeleteAssets, listModlyModels, inspectModlyModel, approveModlyModel, approveAssets,
  libraryRoot, planOrganize, organizeLibrary, undoOrganize, imageSize, imageFileSize, rewriteGlbImages, relinkMoved, locateSource, resolveMoved, missingCount, listSources, setSourceEnabled, isVisible, visibleAssets, removeSource, clearLibrary, classifyModels, normalizeCategories, findDuplicates, resolveDuplicate, identicalFiles, editCategories, deleteAsset, ownedFiles, groupMembers, linkAssets, unlinkAsset, autoGroup, referencesFor, restoreVersion, findAsset, search, summary, needsFix, tagCounts, createRequest, updateRequest, completeRequest,
};

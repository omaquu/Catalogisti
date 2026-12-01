"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const pbr = require("../mcp/pbr");
const store = require("../mcp/store");

assert.equal(pbr.materialFromTags(["kangas"]), "cloth");
assert.equal(pbr.materialFromTags(["brushed-teräs"]), "metal");
assert.equal(pbr.materialFromTags(["copper", "cloth"]), "cloth");
assert.equal(pbr.materialFromTags(["fabric", "metal", "canvas"]), "metal");
assert.equal(pbr.materialFromTags(["striped"]), "");
assert.deepEqual(store.splitMap("sample_sheen"), { base: "sample", map: "sheen" });

const work = fs.mkdtempSync(path.join(os.tmpdir(), "catalogisti-pbr-test-"));
try {
  store.setDataDir(path.join(work, "data"));
  const lib = store.emptyLibrary();
  const root = path.join(work, "library");
  lib.settings = { library_root: root };
  const albedo = path.join(work, "albedo.png");
  fs.writeFileSync(albedo, "source image");
  const asset = store.addAsset(lib, { file: albedo, name: "Velvet Tile", kind: "texture", project: "Market",
    asset_set: "Interiors", tags: ["kangas", "striped"] });
  const source = store.pbrSource(asset);
  store.save(lib);
  const map = (type) => {
    const file = path.join(work, "generated" + pbr.MAP_SUFFIXES[type]);
    fs.writeFileSync(file, type);
    return file;
  };
  const height = map("height"), sheen = map("sheen");
  const dest = path.join(root, "Market", "Sets", "Interiors", "Textures", "Velvet Tile");
  store.savePbrMaps(asset.id, source, { material: "cloth", maps: { height, sheen } }, "cloth");
  const cloth = store.findAsset(store.load(), asset.id);
  assert.equal(cloth.maps.albedo, albedo);
  assert.equal(cloth.maps.height, path.join(dest, "Velvet Tile_height.png"));
  assert.equal(cloth.maps.sheen, path.join(dest, "Velvet Tile_sheen.png"));
  assert.equal(pbr.materialFromTags(cloth.tags), "cloth");

  store.savePbrMaps(asset.id, source, { material: "metal", maps: { height } }, "metal");
  const current = store.findAsset(store.load(), asset.id);
  assert.equal(current.maps.height, path.join(dest, "Velvet Tile 2_height.png"));
  assert.equal(current.maps.sheen, undefined);
  assert.ok(fs.existsSync(cloth.maps.sheen));
  assert.ok(current.tags.includes("kangas") && current.tags.includes("striped"));
  assert.equal(pbr.materialFromTags(current.tags), "metal");
  assert.equal(store.summary(current).pbr_material, "metal");
  fs.appendFileSync(albedo, "changed");
  assert.throws(() => store.savePbrMaps(asset.id, source, { material: "cloth", maps: { height } }, "cloth"), /source image changed/);
  console.log("PBR tags and map placement tests passed");
} finally {
  const target = fs.realpathSync(work);
  assert.equal(path.dirname(target), fs.realpathSync(os.tmpdir()));
  fs.rmSync(target, { recursive: true, force: true });
}

"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const store = require("../mcp/store");
const { runWorkflow, runRetexture, optimizeWithApi } = require("../mcp/modly");

function fixture(dir, name, triangles, rigged = false) {
  const file = path.join(dir, name);
  const json = JSON.stringify({
    asset: { version: "2.0" }, buffers: [{ byteLength: 4 }], bufferViews: [{ buffer: 0, byteLength: 4 }],
    images: [{ mimeType: "image/png", bufferView: 0 }], textures: [{ source: 0 }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    accessors: [{ count: triangles * 3 }, { count: triangles * 3 }],
    ...(rigged ? { nodes: [{ mesh: 0, skin: 0 }, {}], skins: [{ joints: [1] }] } : {}),
  });
  const body = Buffer.from(json.padEnd(Math.ceil(json.length / 4) * 4));
  const glb = Buffer.alloc(28 + body.length + 4);
  glb.write("glTF");
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(glb.length, 8);
  glb.writeUInt32LE(body.length, 12);
  glb.write("JSON", 16);
  body.copy(glb, 20);
  glb.writeUInt32LE(4, 20 + body.length);
  glb.write("BIN\0", 24 + body.length);
  glb.write("maps", 28 + body.length);
  fs.writeFileSync(file, glb);
  return file;
}

async function test() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "catalogisti-set-test-"));
  try {
    const root = path.join(dir, "library");
    const workspace = path.join(dir, "workspace");
    fs.mkdirSync(workspace);
    store.setDataDir(path.join(dir, "data"));
    const lib = store.emptyLibrary();
    lib.settings = { library_root: root };
    const teal = fixture(workspace, "teal_boot.glb", 7000);
    const chest = store.addAsset(lib, { file: teal, project: "Mindflower", category: "Armor" });
    assert.equal(store.assetSet(chest), "");
    const set = "Windwalker Series";
    store.updateAsset(lib, chest.id, { asset_set: set });
    const lantern = store.addAsset(lib, { file: fixture(workspace, "lamp.glb", 1200), project: "Mindflower", category: "Props" });
    const map = path.join(workspace, "paint.png");
    fs.writeFileSync(map, "paint");
    store.addAsset(lib, { file: map, project: "Mindflower", kind: "texture", asset_set: set });
    assert.equal(store.search(lib, { project: "Mindflower", asset_set: set.toLowerCase() }).total, 2);
    const result = store.organizeLibrary(lib);
    assert.equal(result.exported, 2);
    assert.ok(chest.file.startsWith(path.join(root, "Mindflower", "Sets", set, "Models") + path.sep));
    assert.ok(lantern.file.startsWith(path.join(root, "Mindflower", "Assets", "Props", lantern.name, "Models") + path.sep));
    assert.equal(fs.readFileSync(chest.texture_files["base_color.png"], "utf8"), "maps");
    assert.equal(fs.readFileSync(lantern.texture_files["base_color.png"], "utf8"), "maps");
    assert.ok(fs.existsSync(teal), "legacy Modly references still work");
    assert.equal(store.planOrganize(lib).length, 0);
    assert.equal(store.listAssetSets(lib, "Mindflower")[0].exported_maps, 1);
    const textureFiles = Object.values(chest.texture_files);
    store.undoOrganize(lib);
    assert.equal(chest.file, teal);
    assert.ok(textureFiles.every((file) => !fs.existsSync(file)));
    store.save(lib);

    const image = path.join(workspace, "front.png");
    fs.writeFileSync(image, "reference");
    const shape = path.basename(fixture(workspace, "shape.glb", 19000));
    const textured = path.basename(fixture(workspace, "textured.glb", 6500));
    const messages = [];
    const mcp = { async call(tool, args) {
      messages.push({ tool, args });
      switch (tool) {
        case "modly.config.paths.get": return { paths: { workspace_dir: workspace } };
        case "modly.workflowRun.createFromImage":
          return { run: { runId: args.modelId === "trellis2/refine" ? "texture" : "shape", status: "pending" } };
        case "modly.workflowRun.status":
          return { run: { status: "done", sceneCandidate: { workspace_path: args.runId === "texture" ? textured : shape } } };
        case "modly.processRun.create":
          fixture(workspace, args.outputPath, args.params.target_faces);
          return { run: { runId: "opt", status: "queued" } };
        case "modly.processRun.status": return { run: { status: "succeeded" } };
        default: throw new Error("Unexpected call: " + tool);
      }
    } };
    const generated = await runWorkflow(mcp, image, 7000, () => {}, async () => {});
    const optimize = messages.find((m) => m.tool === "modly.processRun.create").args;
    const texture = messages.find((m) => m.args?.modelId === "trellis2/refine").args;
    assert.equal(optimize.params.target_faces, 7000);
    assert.equal(texture.params.mesh_path, optimize.outputPath);
    assert.equal(texture.params.texture_resolution, 1024);
    assert.equal(texture.params.texture_size, 2048);
    assert.equal(texture.imagePath, image);
    assert.deepEqual(generated.runs, ["shape", "opt", "texture"]);
    messages.length = 0;
    const fallbackCalls = [];
    const fallback = {
      call(tool, args) {
        if (tool === "modly.processRun.create") throw new Error("GET /automation/capabilities failed.");
        return mcp.call(tool, args);
      },
      async optimize(file, target) {
        fallbackCalls.push({ file, target });
        fixture(workspace, "fallback.glb", target);
        return optimizeWithApi(file, target, async (url, options) => {
          assert.equal(url.pathname, "/optimize/op/decimate");
          assert.equal(options.method, "POST");
          assert.deepEqual(JSON.parse(options.body), { path: shape, params: { target_faces: 7000 } });
          return Response.json({ path: "fallback.glb" });
        });
      },
    };
    const resumed = await runWorkflow(fallback, image, 7000, () => {}, async () => {}, { resumeMesh: path.join(workspace, shape), shapeRunId: "previous-shape" });
    assert.deepEqual(fallbackCalls, [{ file: shape, target: 7000 }]);
    assert.equal(messages.find((m) => m.args?.modelId === "trellis2/refine").args.params.mesh_path, "fallback.glb");
    assert.ok(!messages.some((m) => m.args?.modelId === "hunyuan3d-21-lowvram/generate"));
    assert.deepEqual(resumed.runs, ["previous-shape", "texture"]);
    messages.length = 0;
    const painted = await runRetexture(mcp, image, teal, () => {}, async () => {});
    assert.deepEqual(painted.runs, ["texture"]);
    assert.equal(messages.filter((m) => m.tool === "modly.workflowRun.createFromImage").length, 1);
    assert.equal(messages.some((m) => m.tool === "modly.processRun.create"), false);
    assert.equal(messages.find((m) => m.args?.modelId === "trellis2/refine").args.params.mesh_path, fs.realpathSync(teal));
    const registered = store.registerAsset({
      file: generated.file, kind: "model", name: "Teal Cuirass Trial", project: "Mindflower",
      asset_set: set, category: "Armor", max_triangles: 7000, source_image: image, run_ids: generated.runs,
    }, "app", true);
    assert.equal(registered.triangles, 6500);
    assert.equal(path.basename(registered.file), "teal-cuirass-trial.glb");
    assert.ok(fs.existsSync(registered.texture_files["base_color.png"]));
    assert.equal(store.findAsset(store.load(), registered.id).source.budget, 7000);
    assert.equal(store.load().organize_log, undefined);
    const replacement = store.registerAsset({ file: painted.file, replaces: registered.id, source_image: image, tool: "Modly Texture Mesh" }, "app", true);
    assert.equal(replacement.id, registered.id);
    const old = store.findAsset(store.load(), registered.id).versions.at(-1);
    assert.equal(old.file, registered.file);
    assert.ok(fs.existsSync(old.file));
    assert.equal(old.source.budget, 7000);
    await assert.rejects(runWorkflow(mcp, image, 6000, () => {}, async () => {}), /6500 triangles/);

    const managed = path.join(root, "Mindflower", "Incoming");
    fs.mkdirSync(managed, { recursive: true });
    const boots = fixture(managed, "a.glb", 2500);
    const helmet = fixture(managed, "b.glb", 4500);
    const standaloneMap = path.join(managed, "trim.png");
    fs.writeFileSync(standaloneMap, "trim");
    const legacy = path.join(managed, "a_textures");
    fs.mkdirSync(legacy);
    const oldMap = path.join(legacy, "base_color.png");
    fs.writeFileSync(oldMap, "maps");
    const ids = store.mutate((l) => [
      store.addAsset(l, { file: boots, project: "Mindflower", category: "Armor" }).id,
      store.addAsset(l, { file: helmet, project: "Mindflower", category: "Accessories" }).id,
      store.addAsset(l, { file: standaloneMap, project: "Mindflower", kind: "texture" }).id,
    ]);
    const assigned = store.assignAssetSet(ids, "North Watch");
    assert.equal(assigned.asset_set, "North Watch");
    assert.ok(assigned.assets.slice(0, 2).every((a) => path.dirname(a.file) === path.join(assigned.folder, "Models")));
    assert.ok(assigned.assets[2].file.startsWith(path.join(assigned.folder, "Textures") + path.sep));
    assert.ok(![boots, helmet, oldMap, standaloneMap].some((f) => fs.existsSync(f)));
    assert.equal(assigned.exported, 1);
    assert.equal(store.assignAssetSet(ids, "north watch").moved, 0);
    const movedAgain = store.assignAssetSet(ids, "Northern Patrol");
    assert.equal(movedAgain.exported, 0, "previously exported maps move together with the model");
    const restored = store.mutate((l) => { store.undoOrganize(l); return store.search(l, { asset_set: "North Watch" }); });
    assert.equal(restored.total, 3);
    assert.ok(restored.results.every((a) => fs.existsSync(a.file)));

    const watched = path.join(dir, "watched");
    fs.mkdirSync(watched);
    fixture(watched, "watched.glb", 1000);
    const fresh = store.emptyLibrary();
    const { ids: [watchedId] } = store.importFolder(fresh, watched, { project: "Watch" });
    const model = store.findAsset(fresh, watchedId);
    model.thumbnail = "thumbs/original.png";
    model.review.decision = "approved";
    fixture(watched, "watched.glb", 21000);
    fixture(watched, "new-model.glb", 9000);
    const refreshed = store.refreshSources(fresh);
    assert.deepEqual(refreshed.updated, [watchedId]);
    assert.equal(refreshed.ids.length, 1);
    assert.equal(model.review.decision, "approved");
    assert.equal(model.triangles, 21000);
    assert.equal(model.thumbnail, null);
    const activeStat = fs.statSync(model.file);
    const replacementFile = fixture(watched, "replacement.glb", 22000);
    fs.utimesSync(replacementFile, activeStat.atime, activeStat.mtime);
    fs.renameSync(replacementFile, model.file);
    assert.deepEqual(store.refreshSources(fresh).updated, [watchedId]);
    assert.equal(model.triangles, 22000, "a same-size atomic replacement invalidates the model and thumbnail");
    const token = model.preview_token;
    assert.equal(store.refreshModel(model, true), true);
    assert.notEqual(model.preview_token, token);
    assert.deepEqual(store.refreshSources(fresh).ids, []);

    const models = store.emptyLibrary();
    const base = store.addAsset(models, { file: fixture(workspace, "walker.glb", 1500), name: "Walker", project: "Skyport" });
    const rigged = store.addAsset(models, { file: fixture(workspace, "walker_rigged.glb", 1500, true), name: "Walker", project: "Skyport" });
    assert.equal(base.rigged, false);
    assert.equal(rigged.rigged, true);
    assert.ok(base.group && base.group === rigged.group);
    const outsider = store.addAsset(models, { file: fixture(workspace, "walker_other.glb", 1600, true), name: "Walker", project: "Other" });
    assert.equal(outsider.group, undefined);
    store.unlinkAsset(models, rigged.id);
    delete base.rigged;
    assert.equal(store.refreshRiggedVariants(models), true);
    assert.equal(rigged.group, undefined);
    base.review.notes = "Keep the review note";
    assert.throws(() => store.approveAssets(models, [base.id, "missing"]), /No asset/);
    assert.equal(base.review.decision, "unreviewed");
    assert.equal(store.approveAssets(models, [base.id, rigged.id, base.id]).length, 2);
    assert.equal(base.review.notes, "Keep the review note");
    assert.equal(base.review.decision, "approved");
    assert.equal(rigged.review.decision, "approved");
    assert.equal(outsider.review.decision, "unreviewed");

    const sync = store.emptyLibrary();
    const input = fixture(workspace, "old_stem.glb", 3300);
    const asset = store.addAsset(sync, { file: input, name: "Old name", project: "Sync" });
    sync.settings = { library_root: root };
    store.organizeLibrary(sync);
    const canonical = asset.file;
    assert.equal(asset.organized_source.file, input);
    fixture(workspace, "old_stem.glb", 7400);
    const resultSync = store.refreshSources(sync);
    assert.deepEqual(resultSync.updated, [asset.id]);
    assert.equal(asset.file, canonical);
    assert.equal(asset.triangles, 7400);
    assert.equal(store.measureGlb(asset.versions.at(-1).file).triangles, 3300);
    store.updateAsset(sync, asset.id, { name: "New name" });
    assert.equal(store.findAsset(sync, asset.id).name, "New name");

    // The review folder is browse-only until the owner approves a specific GLB.
    const reviewRoot = path.join(dir, "review-root");
    const queue = path.join(reviewRoot, "Modly Workflows");
    fs.mkdirSync(queue, { recursive: true });
    const poster = fixture(queue, "poster.glb", 1000);
    const keepWaiting = fixture(queue, "wait.glb", 1500);
    const images = path.join(reviewRoot, "Images");
    fs.mkdirSync(images);
    const source = path.join(images, "poster-original.png");
    fs.writeFileSync(source, "original reference image");
    fs.writeFileSync(path.join(reviewRoot, ".modly-run-history.json"), JSON.stringify({ runs: [
      { id: "poster-texture", status: "done", output_path: "Modly Workflows/poster.glb", inputs: { image: "poster-original.png" } },
      { id: "wait-optimize", status: "done", output_path: "Modly Workflows/wait.glb", inputs: { mesh: "Modly Workflows/earlier.glb" } },
      { id: "wait-generate", status: "done", output_path: "Modly Workflows/earlier.glb", inputs: { image: source } },
    ] }));
    store.setDataDir(path.join(dir, "review-data"));
    const intake = store.emptyLibrary();
    intake.settings = { library_root: reviewRoot, modly_library: queue };
    intake.projects.push({ name: "Mindflower", path: reviewRoot, kind: "model" });
    intake.projects.push({ name: "Old Modly source", path: queue, kind: "model" });
    store.save(intake);
    const listed = store.listModlyModels(intake).models;
    assert.equal(listed.length, 2);
    assert.ok(listed.every((model) => model.source_image === source && model.source_image_stamp));
    assert.equal(store.refreshSources(intake).ids.length, 0, "parent and overlapping imported folders skip the review folder");
    assert.equal(store.search(intake).total, 0);
    assert.throws(() => store.inspectModlyModel(intake, teal), /outside the Modly Library/);
    const inspected = store.inspectModlyModel(intake, poster);
    assert.deepEqual(inspected.source_images, [source]);
    assert.deepEqual(store.inspectModlyModel(intake, keepWaiting).run_ids, ["wait-optimize", "wait-generate"]);
    const approval = { ...inspected, name: "Poster Frame Ä", project: "Mindflower", asset_set: "Market Props", tags: ["Paper", "Print Shop"] };
    assert.throws(() => store.approveModlyModel({ ...approval, size: 0 }), /changed/);
    const promoted = store.approveModlyModel(approval);
    assert.equal(promoted.review, "approved");
    const market = path.join(reviewRoot, "Mindflower", "Sets", "Market Props");
    assert.equal(promoted.file, path.join(market, "Models", "Poster Frame Ä.glb"));
    assert.ok(promoted.tags.includes("paper") && promoted.tags.includes("print-shop"));
    assert.deepEqual(fs.readFileSync(promoted.file), fs.readFileSync(poster));
    const colorMap = path.join(market, "Textures", "Poster Frame Ä", "base_color.png");
    assert.equal(fs.readFileSync(colorMap, "utf8"), "maps");
    const promotedAsset = store.findAsset(store.load(), promoted.id);
    assert.equal(promotedAsset.source.image, path.join(market, "Models", "Poster Frame Ä_sources", path.basename(source)));
    assert.deepEqual(fs.readFileSync(promotedAsset.source.image), fs.readFileSync(source));
    assert.ok(fs.existsSync(poster) && fs.existsSync(keepWaiting) && fs.existsSync(promoted.file));
    assert.equal(store.search(store.load()).total, 1);
    assert.deepEqual(store.listModlyModels(store.load()).models.map((m) => m.file), [keepWaiting]);
    assert.throws(() => store.approveModlyModel(approval), /already in the catalog/);
    assert.ok(!store.ownedFiles(store.findAsset(store.load(), promoted.id)).includes(poster));
    fs.appendFileSync(poster, "new bytes");
    assert.ok(store.listModlyModels(store.load()).models.some((m) => m.file === poster), "a changed source must be reviewed again");
    const refreshedIntake = store.load();
    assert.deepEqual(store.refreshSources(refreshedIntake).updated, []);
    assert.equal(store.search(refreshedIntake).total, 1, "a new intake revision must not enter the main catalog via refresh");

    const manualImage = path.join(images, "chosen-front.png");
    fs.writeFileSync(manualImage, "manually chosen image");
    const manualApproval = { ...store.inspectModlyModel(refreshedIntake, keepWaiting), name: "Shop Table", project: "Mindflower", category: "Furniture" };
    assert.throws(() => store.approveModlyModel({ ...manualApproval, source_image: path.join(images, "missing.png") }), /source image/);
    const manual = store.approveModlyModel({ ...manualApproval, source_image: manualImage });
    const table = path.join(reviewRoot, "Mindflower", "Assets", "Furniture", "Shop Table", "Models");
    assert.equal(manual.file, path.join(table, "Shop Table.glb"));
    const manualSource = store.findAsset(store.load(), manual.id).source;
    assert.equal(manualSource.image, path.join(table, "Shop Table_sources", path.basename(manualImage)));
    assert.deepEqual(fs.readFileSync(manualSource.image), fs.readFileSync(manualImage));
    assert.ok(manualSource.references.some((reference) => path.basename(reference) === path.basename(source)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test().then(() => console.log("asset set and Modly workflow tests passed")).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

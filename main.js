"use strict";
/**
 * Catalogisti desktop app (Electron main process).
 * The library lives in library.json (see mcp/store.js); the MCP server edits the same
 * file, so this process watches it and tells the window to refresh.
 */
const { app, BrowserWindow, ipcMain, dialog, shell, protocol, net, clipboard, nativeImage } = require("electron");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { pathToFileURL } = require("url");

protocol.registerSchemesAsPrivileged([
  { scheme: "asset", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

const MCP_DIR = app.isPackaged ? path.join(process.resourcesPath, "mcp") : path.join(__dirname, "mcp");
const store = require(path.join(MCP_DIR, "store.js"));
const modly = require(path.join(MCP_DIR, "modly.js"));
const pbr = require(path.join(MCP_DIR, "pbr.js"));

let win;
let lastOwnRevision = -1;
let relinkNote = null;
let modlyRunning = false;
let pbrRunning = false;

function mutate(fn) {
  const result = store.mutate(fn, "app");
  lastOwnRevision = store.load().revision;
  return result;
}

/** asset://local/C/Users/.../file.glb  →  C:/Users/.../file.glb */
function urlToPath(url) {
  const u = new URL(url);
  const parts = decodeURIComponent(u.pathname).split("/").filter(Boolean);
  if (process.platform === "win32") return parts[0] + ":/" + parts.slice(1).join("/");
  return "/" + parts.join("/");
}

function createWindow() {
  win = new BrowserWindow({
    width: 1480, height: 920, minWidth: 980, minHeight: 620, title: "Catalogisti", backgroundColor: "#141518",
    icon: path.join(__dirname, "src", "icon.png"),
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, "src", "index.html"));
  // Developer self-test: CATALOGISTI_SELFTEST=<out.png> [CATALOGISTI_SELFTEST_JS=<script>] saves a screenshot and quits.
  if (process.env.CATALOGISTI_SELFTEST) {
    win.webContents.on("console-message", (_e, level, message) => console.log("[renderer]", message));
    win.webContents.once("did-finish-load", async () => {
      await new Promise((r) => setTimeout(r, Number(process.env.CATALOGISTI_SELFTEST_WAIT || 6000)));
      if (process.env.CATALOGISTI_SELFTEST_JS) {
        try { console.log("[selftest]", JSON.stringify(await win.webContents.executeJavaScript(fs.readFileSync(process.env.CATALOGISTI_SELFTEST_JS, "utf-8")))); }
        catch (error) { console.log("[selftest error]", error.message); }
        await new Promise((r) => setTimeout(r, 2500));
      }
      fs.writeFileSync(process.env.CATALOGISTI_SELFTEST, (await win.webContents.capturePage()).toPNG());
      app.quit();
    });
  }
}

function watchLibrary() {
  let timer;
  fs.mkdirSync(store.dataDir(), { recursive: true });
  fs.watchFile(store.libraryPath(), { interval: 800 }, () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      let lib;
      try { lib = store.load(); } catch { return; }
      if (lib.revision !== lastOwnRevision && win && !win.isDestroyed()) win.webContents.send("library:changed", lib.updated_by || "");
    }, 150);
  });
}

function mcpConfig() {
  const server = path.join(MCP_DIR, "server.js");
  return {
    mcpServers: {
      catalogisti: { command: "node", args: [server], env: { CATALOGISTI_DATA: store.dataDir() } },
    },
  };
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try { return { ok: true, value: await fn(...args) }; } catch (error) { return { ok: false, error: String(error.message || error) }; }
  });
}

// If the graphics process dies, 3D views go blank: tell the window so it can offer a restart.
app.on("child-process-gone", (_e, details) => {
  if (details.type === "GPU" && win && !win.isDestroyed()) win.webContents.send("gpu:lost", details.reason);
});

app.whenReady().then(() => {
  protocol.handle("asset", (request) => net.fetch(pathToFileURL(urlToPath(request.url)).toString(), { cache: "no-store" }));
  fs.mkdirSync(store.thumbsDir(), { recursive: true });

  // The window only sees assets of ticked sources; unticked ones keep their reviews in the file.
  handle("library:get", () => {
    // Files that moved with their folder are found again before the window sees the library.
    let lib = store.load();
    // Older records lack embedded texture sizes: measure them once.
    const unmeasured = lib.assets.filter((a) => a.kind === "model" && !a.textures && /\.glb$/i.test(a.file) && fs.existsSync(a.file));
    if (unmeasured.length) {
      for (const a of unmeasured) a.textures = store.measureGlb(a.file).textures || [];
      store.save(lib, "app"); lastOwnRevision = lib.revision;
    }
    if (store.missingCount(lib)) {
      const stats = store.relinkMoved(lib);
      if (stats.files || stats.source_images || stats.sources) { store.save(lib, "app"); lastOwnRevision = lib.revision; relinkNote = stats; }
    }
    if (store.refreshRiggedVariants(lib)) { store.save(lib, "app"); lastOwnRevision = lib.revision; }
    const total = lib.assets.length;
    lib.assets = store.visibleAssets(lib).map((asset) => ({ ...asset, asset_set: store.assetSet(asset) }));
    lib.hidden_count = total - lib.assets.length;
    return lib;
  });
  // Shrink embedded GLB textures to at most `max` pixels on the longest side. The result is a new file
  // next to the original ("<name>_1024px.glb"); the asset switches to it and keeps the original as a version.
  handle("asset:shrinkTextures", (id, max, toJpeg) => {
    const lib = store.load();
    const a = store.findAsset(lib, id);
    if (!/\.glb$/i.test(a.file)) throw new Error("Only .glb models can be shrunk.");
    const out = path.join(path.dirname(a.file), path.basename(a.file, path.extname(a.file)).replace(/_\d+px$/, "") + "_" + max + "px.glb");
    const before = fs.statSync(a.file).size;
    const r = store.rewriteGlbImages(a.file, out, (data, mime) => {
      if (!/png|jpe?g/i.test(mime)) return null; // WebP/KTX2 are left as they are
      const img = nativeImage.createFromBuffer(data);
      if (img.isEmpty()) return null;
      const { width, height } = img.getSize();
      const scale = Math.min(1, max / Math.max(width, height));
      const small = scale < 1 ? img.resize({ width: Math.round(width * scale), height: Math.round(height * scale), quality: "best" }) : img;
      const jpeg = toJpeg && /png/i.test(mime) ? true : /jpe?g/i.test(mime);
      if (scale === 1 && !(toJpeg && /png/i.test(mime))) return null;
      return jpeg ? { data: small.toJPEG(90), mime: "image/jpeg" } : { data: small.toPNG(), mime: "image/png" };
    });
    if (!r.changed) { fs.rmSync(out, { force: true }); return { changed: 0, before, after: before }; }
    mutate((l) => store.replaceFile(l, id, out, "Textures shrunk to " + max + " px" + (toJpeg ? " (JPEG)" : ""), "owner"));
    return { changed: r.changed, before, after: r.size, file: out };
  });
  // ── Mesh clean-up: loose floating pieces and small holes ──
  const meshclean = require(path.join(MCP_DIR, "meshclean.js"));
  const glbOf = (id) => { const a = store.findAsset(store.load(), id); if (!/\.glb$/i.test(a.file)) throw new Error("Only .glb models can be cleaned."); return a; };
  handle("mesh:analyze", (id, opts) => meshclean.analyzeGlb(glbOf(id).file, opts));
  handle("mesh:preview", (id, opts) => {
    const a = glbOf(id);
    const dir = path.join(require("os").tmpdir(), "catalogisti-preview");
    fs.mkdirSync(dir, { recursive: true });
    for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { force: true });
    const out = path.join(dir, a.id + "_" + Date.now() + ".glb");
    const r = meshclean.cleanGlb(a.file, out, { ...opts, highlight: true });
    return { ...r, file: r.changed ? out : null };
  });
  handle("mesh:clean", (id, opts) => {
    const a = glbOf(id);
    const stem = path.basename(a.file, ".glb").replace(/_clean(_\d+)?$/, "");
    let out = path.join(path.dirname(a.file), stem + "_clean.glb"), n = 2;
    while (fs.existsSync(out)) out = path.join(path.dirname(a.file), stem + "_clean_" + n++ + ".glb");
    const r = meshclean.cleanGlb(a.file, out, opts);
    if (!r.changed) return r;
    const note = [r.removedPieces ? "removed " + r.removedPieces + " loose piece(s), " + r.removedTriangles + " triangles" : "", r.filledHoles ? "filled " + r.filledHoles + " small hole(s)" : ""].filter(Boolean).join("; ");
    mutate((l) => store.replaceFile(l, id, out, "Cleaned up: " + note, "owner"));
    return { ...r, file: out };
  });
  handle("organize:plan", (setsOnly) => {
    const lib = store.load();
    const skipped = [];
    const ops = store.planOrganize(lib, { setsOnly: !!setsOnly, skipped });
    return { root: store.libraryRoot(lib), move: ops.filter((o) => o.op === "move").length, copy: ops.filter((o) => o.op === "copy").length,
      exported: ops.filter((o) => o.op === "export").length, assets: new Set(ops.map((o) => o.id)).size,
      canUndo: !!lib.organize_log, skipped };
  });
  handle("organize:run", (setsOnly) => mutate((lib) => store.organizeLibrary(lib, { setsOnly: !!setsOnly })));
  handle("organize:undo", () => mutate((lib) => store.undoOrganize(lib)));
  handle("organize:root", async () => {
    const { filePaths } = await dialog.showOpenDialog(win, { title: "Library folder (models and textures are organized here)", properties: ["openDirectory", "createDirectory"] });
    if (!filePaths?.length) return null;
    return mutate((lib) => { lib.settings = { ...(lib.settings || {}), library_root: filePaths[0] }; return filePaths[0]; });
  });
  handle("relink:note", () => { const n = relinkNote; relinkNote = null; return n; });
  handle("modly:pick-image", async () => {
    const { filePaths } = await dialog.showOpenDialog(win, { title: "Choose a reference image for Modly",
      properties: ["openFile"], filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp"] }] });
    return filePaths[0] || null;
  });
  handle("modly:pick-mesh", async () => {
    const startingFolder = path.join(app.getPath("documents"), "Modly", "workspace", "Default");
    const { filePaths } = await dialog.showOpenDialog(win, { title: "Choose a GLB to resume Modly generation",
      defaultPath: fs.existsSync(startingFolder) ? startingFolder : app.getPath("documents"),
      properties: ["openFile"], filters: [{ name: "GLB models", extensions: ["glb"] }] });
    return filePaths[0] || null;
  });
  handle("modly:generate", async (options) => {
    if (modlyRunning) throw new Error("A Modly generation is already running in Catalogisti.");
    modlyRunning = true;
    try {
      return await modly.generate(options, (status) => {
        if (win && !win.isDestroyed()) win.webContents.send("modly:progress", status);
      });
    } finally {
      modlyRunning = false;
    }
  });
  handle("pbr:choose", async () => {
    const current = pbr.status(store.load().settings);
    const { filePaths } = await dialog.showOpenDialog(win, { title: "Choose the AI PBR Creator folder", defaultPath: current.folder,
      properties: ["openDirectory"] });
    if (!filePaths?.length) return null;
    const selected = pbr.status({ pbr_creator: filePaths[0] });
    if (!selected.available) throw new Error("Choose the AI PBR Creator folder that contains pbr_core.py.");
    return mutate((lib) => {
      (lib.settings ??= {}).pbr_creator = selected.folder;
      return selected;
    });
  });
  handle("pbr:generate", async (id, material) => {
    if (pbrRunning) throw new Error("AI PBR Creator is already generating maps.");
    if (material !== "" && !pbr.MATERIALS.includes(material)) throw new Error("Choose a supported PBR material.");
    const lib = store.load();
    const tool = pbr.status(lib.settings);
    if (!tool.available) throw new Error("AI PBR Creator was not found. Use PBR folder… to choose its folder.");
    const asset = store.findAsset(lib, id);
    const source = store.pbrSource(asset);
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "catalogisti-pbr-"));
    pbrRunning = true;
    try {
      const result = await pbr.generate({ folder: tool.folder, source: source.file, outputDir,
        material: material || pbr.materialFromTags(asset.tags), tiling: asset.tiling });
      return store.savePbrMaps(id, source, result, material);
    } finally {
      pbrRunning = false;
      try {
        for (const suffix of Object.values(pbr.MAP_SUFFIXES)) fs.rmSync(path.join(outputDir, "texture" + suffix), { force: true });
        fs.rmdirSync(outputDir);
      } catch { /* temporary output can be cleaned after the process exits */ }
    }
  });
  handle("sources:locate", async (oldPath) => {
    const { filePaths } = await dialog.showOpenDialog(win, { title: "Where is " + path.basename(oldPath) + " now?", properties: ["openDirectory"] });
    if (!filePaths?.length) return null;
    return mutate((lib) => store.locateSource(lib, oldPath, filePaths[0]));
  });
  handle("sources:enable", (source, enabled) => mutate((lib) => store.setSourceEnabled(lib, source, enabled)));
  handle("sources:list", () => store.listSources(store.load()));
  handle("sources:refresh", () => mutate((lib) => store.refreshSources(lib)));
  handle("modly-library:list", () => store.listModlyModels(store.load()));
  handle("modly-library:choose", async () => {
    const existing = store.load().settings?.modly_library;
    const workspace = path.join(app.getPath("documents"), "Modly", "workspace");
    const defaultPath = [existing, workspace, app.getPath("documents")].find((dir) => dir && fs.existsSync(dir));
    const { filePaths } = await dialog.showOpenDialog(win, {
      title: "Choose a folder to review in Modly Library", defaultPath, properties: ["openDirectory"],
    });
    if (!filePaths?.length) return null;
    return mutate((lib) => {
      (lib.settings ??= {}).modly_library = fs.realpathSync(filePaths[0]);
      return store.listModlyModels(lib);
    });
  });
  handle("modly-library:inspect", (file) => store.inspectModlyModel(store.load(), file));
  handle("modly-library:approve", (options) => {
    const result = store.approveModlyModel(options);
    lastOwnRevision = store.load().revision;
    return result;
  });
  handle("sources:remove", (source) => mutate((lib) => store.removeSource(lib, source)));
  handle("library:clear", () => mutate((lib) => store.clearLibrary(lib)));
  handle("library:info", () => ({ dataDir: store.dataDir(), libraryFile: store.libraryPath(), mcp: mcpConfig(),
    categories: { model: store.MODEL_CATEGORIES, texture: store.TEXTURE_CATEGORIES }, flags: store.FLAGS, decisions: store.DECISIONS,
    pbr: pbr.status(store.load().settings), pbrMaterials: pbr.MATERIALS,
    textureLibrary: fs.existsSync("C:/TextureLibrary/catalog.json") ? "C:/TextureLibrary/catalog.json" : null }));

  handle("import:folder", async (kind) => {
    const { filePaths } = await dialog.showOpenDialog(win, {
      title: kind === "texture" ? "Import a folder of textures" : "Import a folder of 3D models", properties: ["openDirectory"],
    });
    if (!filePaths?.length) return null;
    return mutate((lib) => store.importFolder(lib, filePaths[0], { kind }));
  });
  handle("import:textureLibrary", async (file) => {
    let target = file;
    if (!target) {
      const { filePaths } = await dialog.showOpenDialog(win, { title: "Texture library catalog.json", filters: [{ name: "catalog.json", extensions: ["json"] }] });
      if (!filePaths?.length) return null;
      target = filePaths[0];
    }
    return mutate((lib) => store.importTextureLibrary(lib, target));
  });
  handle("import:files", async () => {
    const { filePaths } = await dialog.showOpenDialog(win, { title: "Add model or texture files", properties: ["openFile", "multiSelections"],
      filters: [{ name: "Models and textures", extensions: ["glb", "gltf", "png", "jpg", "jpeg", "webp"] }] });
    if (!filePaths?.length) return null;
    return mutate((lib) => filePaths.map((f) => store.addAsset(lib, { file: f, project: "Unsorted" }, "app").id));
  });

  handle("asset:update", (id, fields) => mutate((lib) => {
    const asset = store.updateAsset(lib, id, fields);
    return { ...asset, asset_set: store.assetSet(asset) };
  }));
  handle("asset:assign-set", (ids, name) => {
    const result = store.assignAssetSet(ids, name);
    lastOwnRevision = store.load().revision;
    return result;
  });
  handle("asset:tags", (id, add, remove) => mutate((lib) => store.editTags(lib, id, add, remove)));
  handle("asset:categories", (id, add, remove) => mutate((lib) => store.editCategories(lib, id, add, remove)));
  handle("asset:resolveDuplicate", (id, into, action) => mutate((lib) => store.resolveDuplicate(lib, id, into, action)));
  handle("asset:review", (id, review) => mutate((lib) => store.setReview(lib, id, review, "owner")));
  handle("asset:approveMany", (ids) => mutate((lib) => store.approveAssets(lib, ids).length));
  handle("asset:deletePreview", (ids) => store.previewDeleteAssets(store.load(), ids));
  handle("asset:deleteMany", async (ids, confirmedFiles = []) => {
    const { removed, files } = mutate((lib) => {
      const approved = new Set(confirmedFiles);
      const files = approved.size ? store.previewDeleteAssets(lib, ids).filter((file) => approved.has(file)) : [];
      return { files, removed: store.deleteAssets(lib, ids) };
    });
    const trashed = [], failed = [];
    for (const file of files) {
      if (!fs.existsSync(file)) continue;
      try {
        await shell.trashItem(file);
        trashed.push(file);
      } catch (error) {
        failed.push({ file, error: error.message });
      }
    }
    for (const asset of removed) if (asset.thumbnail) {
      try { fs.rmSync(path.join(store.thumbsDir(), path.basename(asset.thumbnail)), { force: true }); } catch { /* preview cache */ }
    }
    return { removed: removed.map((asset) => asset.id), trashed, failed };
  });
  handle("asset:link", (ids) => mutate((lib) => store.linkAssets(lib, ids).map((a) => a.id)));
  handle("asset:unlink", (id) => mutate((lib) => store.unlinkAsset(lib, id)));
  handle("asset:references", (id) => store.referencesFor(store.findAsset(store.load(), id)));
  handle("asset:restoreVersion", (id, index) => mutate((lib) => store.restoreVersion(lib, id, index, "owner")));
  handle("asset:replace", async (id) => {
    const lib = store.load();
    const a = store.findAsset(lib, id);
    const { filePaths } = await dialog.showOpenDialog(win, { title: "Choose the fixed version of " + a.name, defaultPath: path.dirname(a.file),
      filters: a.kind === "model" ? [{ name: "Model", extensions: ["glb", "gltf"] }] : [{ name: "Image", extensions: ["png", "jpg", "jpeg", "webp"] }] });
    if (!filePaths?.length) return null;
    return mutate((l) => store.replaceFile(l, id, filePaths[0], "Replaced in the app", "owner"));
  });
  handle("asset:refreshThumbnail", (id) => mutate((lib) => {
    const asset = store.findAsset(lib, id);
    if (asset.kind !== "model") throw new Error("Choose a model to refresh its thumbnail.");
    store.refreshModel(asset, true);
    return asset;
  }));
  handle("asset:thumbnail", (id, bytes, ver, source) => mutate((lib) => {
    const a = store.findAsset(lib, id);
    if (a.file !== source.file || a.mtime !== source.mtime || a.preview_token !== source.preview_token) return null;
    const rel = "thumbs/" + a.id + ".png";
    fs.writeFileSync(path.join(store.dataDir(), rel), Buffer.from(bytes));
    a.thumbnail = rel;
    a.thumb_mtime = a.mtime;
    a.thumb_ver = ver;
    return rel;
  }));

  handle("request:create", (r) => mutate((lib) => store.createRequest(lib, r, "owner")));
  handle("request:update", (id, fields) => mutate((lib) => store.updateRequest(lib, id, fields, "owner")));

  handle("app:relaunch", () => {
    // A portable build runs from a temp copy; relaunch the real .exe the user started.
    const exe = process.env.PORTABLE_EXECUTABLE_FILE;
    app.relaunch(exe ? { execPath: exe, args: [] } : undefined);
    setTimeout(() => app.exit(0), 50);
    return true;
  });
  handle("shell:show", (file) => shell.showItemInFolder(file));
  handle("shell:open", (file) => shell.openPath(file));
  handle("clipboard:write", (text) => clipboard.writeText(text));
  handle("export:json", async () => {
    const { filePath } = await dialog.showSaveDialog(win, { defaultPath: "catalogisti-library.json", filters: [{ name: "JSON", extensions: ["json"] }] });
    if (!filePath) return null;
    fs.copyFileSync(store.libraryPath(), filePath);
    return filePath;
  });

  createWindow();
  watchLibrary();
  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });

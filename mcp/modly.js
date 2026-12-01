"use strict";

const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");
const { createRequire } = require("module");
const { setTimeout: delay } = require("timers/promises");
const store = require("./store");

const SHAPE = "hunyuan3d-21-lowvram/generate";
const OPTIMIZE = "mesh-optimizer/optimize";
const TEXTURE = "trellis2/refine";
const DEFAULT_API = "http://127.0.0.1:8765";
const SHAPE_PARAMS = {
  precision: "int8", memory_profile: "low_memory", num_inference_steps: 50, octree_resolution: 384,
  num_chunks: 8000, guidance_scale: 5, remove_background: "on", seed: -1, remesh: "none",
};
const TEXTURE_PARAMS = {
  texture_resolution: 1024, texture_size: 2048, texture_steps: 12, texture_guidance: 1,
  foreground_ratio: 0.85, seed: -1, remesh: "none",
};

async function connect() {
  const paths = (process.env.PATH || "").split(path.delimiter);
  const npm = process.env.APPDATA ? [path.join(process.env.APPDATA, "npm")] : [];
  const entry = process.env.MODLY_MCP_ENTRY || [...npm, ...paths.filter(Boolean)].map((dir) =>
    path.resolve(dir, "node_modules", "modly-cli-mcp", "src", "mcp", "server.mjs")).find((file) => fs.existsSync(file));
  if (!entry || !path.isAbsolute(entry) || !fs.existsSync(entry)) {
    throw new Error("Modly MCP was not found. Install modly-cli-mcp or set MODLY_MCP_ENTRY to its server.mjs.");
  }
  const requireModly = createRequire(entry);
  const { Client } = requireModly("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = requireModly("@modelcontextprotocol/sdk/client/stdio.js");
  const client = new Client({ name: "Catalogisti", version: "1.0.0" });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key, value]) =>
    typeof value === "string" && !/^electron_run_as_node$/i.test(key)));
  const transport = new StdioClientTransport({ command: "node", args: [entry], env, stderr: "ignore" });
  try {
    await client.connect(transport, { timeout: 15000 });
  } catch (error) {
    await transport.close();
    throw new Error("Could not start Modly MCP. Check Node.js and the Modly MCP installation. " + error.message);
  }
  return {
    async call(name, args = {}) {
      const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 30000 });
      const payload = result.structuredContent;
      if (result.isError || !payload?.ok) throw new Error(payload?.error?.message || result.content?.[0]?.text || "Modly MCP returned no data.");
      return payload.data;
    },
    optimize: (mesh, target) => optimizeWithApi(mesh, target),
    close: () => client.close(),
  };
}

async function optimizeWithApi(mesh, target, fetchImpl = fetch) {
  const url = new URL("/optimize/op/decimate", process.env.MODLY_API_URL || DEFAULT_API);
  const response = await fetchImpl(url, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: mesh, params: { target_faces: target } }),
    signal: AbortSignal.timeout(15 * 60 * 1000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error("Modly mesh API (" + response.status + "): " + (body.detail || response.statusText));
  return body;
}

function meshPath(workspace, run, expected) {
  const prefix = "/workspace/";
  const url = run.outputUrl ?? run.output_url;
  const reported = run.sceneCandidate?.workspace_path ?? run.output_path ?? run.outputPath;
  const key = reported || (url?.startsWith(prefix) ? decodeURIComponent(url.slice(prefix.length)) : undefined) || expected;
  if (typeof key !== "string" || !/\.glb$/i.test(key)) throw new Error("Modly did not return a GLB output path.");
  const file = fs.realpathSync(path.resolve(workspace, key));
  const rel = path.relative(workspace, file);
  if (!rel || path.isAbsolute(rel) || rel === ".." || rel.startsWith(".." + path.sep) || !fs.statSync(file).isFile()) {
    throw new Error("Modly returned a mesh outside the active workspace.");
  }
  return { file, relative: rel.split(path.sep).join("/") };
}

async function complete(mcp, kind, start, params, label, report, pause) {
  const { run: initial } = await mcp.call("modly." + kind + "." + start, params);
  const id = initial?.runId || initial?.run_id;
  if (!id) throw new Error(label + " did not return a run ID.");
  const deadline = Date.now() + 45 * 60 * 1000;
  let run = initial, failures = 0;
  do {
    report({ stage: label, status: run.status, progress: run.progress, detail: run.step, runId: id });
    if (["done", "succeeded"].includes(run.status)) return { ...run, id };
    if (["failed", "error", "canceled", "cancelled"].includes(run.status)) {
      const error = run.error?.message || run.error || run.status;
      throw new Error(label + " (" + id + "): " + error);
    }
    await pause(2000);
    try {
      ({ run } = await mcp.call("modly." + kind + ".status", { runId: id }));
      failures = 0;
    } catch (error) {
      if (++failures >= 3) throw new Error(label + " (" + id + "): " + error.message);
    }
  } while (Date.now() < deadline);
  throw new Error(label + " is still running in Modly. Run ID: " + id);
}

async function workspaceFor(mcp) {
  const paths = await mcp.call("modly.config.paths.get");
  if (!paths.paths?.workspace_dir) throw new Error("Modly did not report an active workspace.");
  return fs.realpathSync(paths.paths.workspace_dir);
}

async function textureMesh(mcp, image, mesh, workspace, report, pause, target) {
  const label = "TRELLIS.2 Texture Mesh";
  report({ stage: label, status: "starting" });
  const run = await complete(mcp, "workflowRun", "createFromImage", {
    imagePath: image, modelId: TEXTURE, params: { ...TEXTURE_PARAMS, mesh_path: mesh },
  }, label, report, pause);
  const output = meshPath(workspace, run);
  const measured = store.measureGlb(output.file);
  if (!measured.images || !measured.triangles || (target !== undefined && measured.triangles > target)) {
    const budget = target === undefined ? "" : " for a target of " + target;
    throw new Error("TRELLIS.2 returned " + measured.triangles + " triangles and " + measured.images +
      " embedded textures" + budget + ". Output: " + output.file);
  }
  return { file: output.file, runs: [run.id], triangles: measured.triangles };
}

async function runWorkflow(mcp, image, target, report, pause = delay, { resumeMesh, shapeRunId } = {}) {
  const workspace = await workspaceFor(mcp);
  const runs = [];
  async function model(modelId, params, label) {
    report({ stage: label, status: "starting" });
    const run = await complete(mcp, "workflowRun", "createFromImage", { imagePath: image, modelId, params }, label, report, pause);
    runs.push(run.id);
    return meshPath(workspace, run);
  }
  async function optimize(from, triangles) {
    const label = "Optimize Mesh";
    report({ stage: label, status: "starting" });
    if (from.relative && !useMeshApi) {
      const outputPath = path.posix.join(path.posix.dirname(from.relative), "catalogisti-" + randomUUID() + ".glb");
      try {
        const run = await complete(mcp, "processRun", "create", {
          process_id: OPTIMIZE, workspace_path: from.relative, outputPath,
          params: { mesh_path: from.relative, target_faces: triangles },
        }, label, report, pause);
        runs.push(run.id);
        return meshPath(workspace, run, outputPath);
      } catch (error) {
        if (!/\/automation\/capabilities/i.test(error.message)) throw error;
        useMeshApi = true;
      }
    }
    report({ stage: label, status: "running", detail: "Using the Modly mesh API" });
    const output = await mcp.optimize(from.relative || from.file, triangles);
    return meshPath(workspace, { output_path: output.path, output_url: output.url });
  }
  let useMeshApi = false;
  let shape;
  if (resumeMesh) {
    if (!path.isAbsolute(resumeMesh) || !/\.glb$/i.test(resumeMesh) || !store.measureGlb(resumeMesh).triangles) {
      throw new Error("Choose a valid GLB to continue from.");
    }
    const file = fs.realpathSync(resumeMesh);
    const rel = path.relative(workspace, file);
    const inside = rel && !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
    shape = { file, relative: inside ? rel.split(path.sep).join("/") : undefined };
    if (shapeRunId) runs.push(shapeRunId);
  } else {
    shape = await model(SHAPE, SHAPE_PARAMS, "Hunyuan Shape 2.1");
  }
  report({ stage: "Optimize Mesh", status: "starting", resumeMesh: shape.file, shapeRunId: runs[0] });
  let optimized = await optimize(shape, target);
  let measured = store.measureGlb(optimized.file).triangles;
  if (measured > target && target > 100) {
    const revised = Math.max(100, Math.floor(target * target / measured) - 1);
    optimized = await optimize(shape, revised);
    measured = store.measureGlb(optimized.file).triangles;
  }
  if (measured < 1 || measured > target) {
    throw new Error("Optimize Mesh produced " + measured + " triangles for a target of " + target + ".");
  }
  const result = await textureMesh(mcp, image, optimized.relative, workspace, report, pause, target);
  return { ...result, runs: runs.concat(result.runs) };
}

async function runRetexture(mcp, image, model, report, pause = delay) {
  const workspace = await workspaceFor(mcp);
  // TRELLIS.2 accepts an absolute local path for an existing catalog mesh.
  return textureMesh(mcp, image, fs.realpathSync(model), workspace, report, pause);
}

async function generate(options, report) {
  const mode = options.mode || "generate";
  if (!["generate", "regenerate", "retexture"].includes(mode)) throw new Error("Unknown Modly action.");
  const original = mode === "generate" ? null : store.findAsset(store.load(), options.assetId);
  if (original && original.kind !== "model") throw new Error("Choose a model for this Modly action.");
  if (mode === "retexture" && !/\.glb$/i.test(original.file)) throw new Error("Modly retexturing requires a GLB model.");
  const target = Number(options.target);
  if (mode !== "retexture" && (!Number.isSafeInteger(target) || target < 100 || target > 1000000)) {
    throw new Error("Enter a triangle target from 100 to 1,000,000.");
  }
  const name = original?.name || String(options.name || "").trim();
  if (!name) throw new Error("Enter a name for the generated model.");
  const image = options.image;
  if (typeof image !== "string" || !path.isAbsolute(image) || !/\.(png|jpe?g|webp)$/i.test(image) || !fs.statSync(image, { throwIfNoEntry: false })?.isFile()) {
    throw new Error("Choose an existing PNG, JPG or WebP reference image.");
  }
  report({ stage: "Connecting to Modly MCP", status: "starting" });
  const mcp = await connect();
  try {
    const result = mode === "retexture"
      ? await runRetexture(mcp, image, original.file, report)
      : await runWorkflow(mcp, image, target, report, delay, { resumeMesh: options.resumeMesh, shapeRunId: options.shapeRunId });
    report({ stage: "Registering GLB in Catalogisti", status: "running" });
    if (original) {
      const current = store.load().assets.find((asset) => asset.id === original.id);
      if (!current || original.file !== current.file || original.mtime !== current.mtime) {
        throw new Error("The model changed while Modly was running. The generated GLB is at " + result.file);
      }
    }
    return store.registerAsset({
      file: result.file, name, kind: "model", replaces: original?.id,
      project: original ? undefined : options.project?.trim() || "Unsorted",
      asset_set: original ? undefined : options.asset_set?.trim() || "", category: options.category || undefined,
      source_image: image, tool: mode === "retexture" ? "Modly MCP · TRELLIS.2 Texture Mesh" : "Modly MCP · Hunyuan to 3D",
      note: original ? (mode === "retexture" ? "Retextured with Modly" : "Regenerated with Modly") : undefined,
      run_ids: result.runs, max_triangles: mode === "retexture" ? undefined : target,
    }, "app", true);
  } catch (error) {
    if (/backend.*unavailable|fetch failed|ECONNREFUSED/i.test(error.message)) {
      throw new Error("Modly backend is unavailable. Open Modly and wait for it to finish starting.");
    }
    throw error;
  } finally {
    await mcp.close();
  }
}

module.exports = { connect, generate, runWorkflow, runRetexture, optimizeWithApi };

"use strict";

const fs = require("node:fs");
const path = require("node:path");

const HISTORY = ".modly-run-history.json";
const IMAGE = /\.(png|jpe?g|webp|tga|bmp)$/i;

function workspacePath(root, value) {
  if (typeof value !== "string" || !value) return null;
  const local = value.replace(/^\/workspace\//i, "");
  return path.resolve(root, local);
}

function existingFile(file) {
  try { return fs.statSync(file, { throwIfNoEntry: false })?.isFile() || false; } catch { return false; }
}

function key(file) { return path.resolve(file).toLowerCase(); }

function resolveImage(input, workspace, dir, recordedImages) {
  if (typeof input !== "string" || !IMAGE.test(input)) return null;
  for (const candidate of [workspacePath(workspace, input), workspacePath(dir, input), path.join(workspace, "Images", path.basename(input))]) {
    if (candidate && existingFile(candidate)) return path.resolve(candidate);
  }
  const basename = path.basename(input).toLowerCase();
  const matches = new Map();
  for (const file of recordedImages.get(basename) || []) {
    if (existingFile(file)) matches.set(key(file), file);
  }
  return matches.size === 1 ? matches.values().next().value : null;
}

function indexRuns(workspace, runs) {
  const byOutput = new Map();
  for (const run of Object.values(runs || {})) {
    if (run?.status !== "done") continue;
    const output = workspacePath(workspace, run.output_path);
    if (!output) continue;
    const outputKey = key(output);
    if (!byOutput.has(outputKey)) byOutput.set(outputKey, []);
    byOutput.get(outputKey).push(run);
  }
  return { workspace, byOutput };
}

/** Match Modly run outputs by full path, following mesh inputs through optimize/retessellation runs. */
function createReferenceLookup(images) {
  const histories = new Map();
  const recordedImages = new Map();
  for (const image of images) {
    if (typeof image !== "string") continue;
    const name = path.basename(image).toLowerCase();
    if (!recordedImages.has(name)) recordedImages.set(name, new Set());
    recordedImages.get(name).add(image);
  }
  function history(dir) {
    if (histories.has(dir)) return histories.get(dir);
    let indexed;
    try { indexed = indexRuns(dir, JSON.parse(fs.readFileSync(path.join(dir, HISTORY), "utf8")).runs); }
    catch { /* the review folder may be a workspace subfolder or a separate export */ }
    const parent = path.dirname(dir);
    if (!indexed && parent !== dir) indexed = history(parent);
    histories.set(dir, indexed);
    return indexed;
  }
  return (file, sidecar) => findReferences(file, sidecar, history(path.dirname(file)), recordedImages);
}

function findReferences(file, sidecar, history, recordedImages) {
  const dir = path.dirname(file);
  const { workspace, byOutput } = history || { workspace: dir, byOutput: new Map() };
  const inputs = new Set([sidecar.image, sidecar.source_image, ...(Array.isArray(sidecar.references) ? sidecar.references : [])].filter(Boolean));
  const next = [file], seen = new Set(), runIds = new Set();
  for (const output of next) {
    const outputKey = key(output);
    if (seen.has(outputKey)) continue;
    seen.add(outputKey);
    for (const run of byOutput.get(outputKey) || []) {
      if (run.id) runIds.add(run.id);
      const input = run.inputs?.image || run.params?.image_path;
      if (input) inputs.add(input);
      const mesh = workspacePath(workspace, run.inputs?.mesh || run.params?.mesh_path);
      if (mesh) next.push(mesh);
    }
  }
  const files = new Map();
  for (const input of inputs) {
    const image = resolveImage(input, workspace, dir, recordedImages);
    if (image) files.set(key(image), image);
  }
  return { files: [...files.values()], expected: [...inputs].find((input) => typeof input === "string" && IMAGE.test(input)),
    run_ids: [...runIds] };
}

module.exports = { createReferenceLookup };

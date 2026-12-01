"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);
const MAP_SUFFIXES = Object.freeze({ height: "_height.png", normal: "_n.png", orm: "_orm.png", emission: "_emission.png",
  sheen: "_sheen.png", sss: "_sss.png", translucency: "_translucency.png", flow: "_flow.png" });
const ALIASES = new Map(Object.entries({
  metal: "metallic metalwork metalli metallinen brass bronze copper iron steel gold silver aluminium aluminum chrome nickel tin rust rusty messinki pronssi kupari rauta teras kulta hopea",
  cloth: "fabric textile canvas velvet linen cotton wool silk leather kangas tekstiili sametti pellava puuvilla villa silkki nahka",
  surface: "stone brick cobblestone marble granite slate concrete plaster sand gravel ground terrain wood planks floor wall kivi tiili marmori graniitti betoni maa puu",
  foliage: "leaf leaves plant plants vegetation foliage grass moss lehti lehdet kasvi lehvasto ruoho sammal",
  skin: "skin flesh iho",
  hair: "hair fur hiukset karva turkki",
  liquid: "water liquid oil lava vesi neste oljy laava",
  object: "object prop esine",
}).flatMap(([material, words]) => [material, ...words.split(" ")].map((word) => [word, material])));
const MATERIALS = [...new Set(ALIASES.values())];

function materialFromTags(tags = []) {
  // An exact material tag overrides descriptive names, such as a cloth with a metallic pattern.
  const recent = [...tags].reverse();
  const exact = recent.find((tag) => MATERIALS.includes(tag));
  if (exact) return exact;
  for (const tag of recent) {
    for (const word of tag.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().split(/[^a-z]+/)) {
      if (ALIASES.has(word)) return ALIASES.get(word);
    }
  }
  return "";
}

function status(runtimeDir) {
  const python = path.join(runtimeDir, "python.exe");
  const modelDir = path.join(runtimeDir, "depth-model");
  const files = [python, path.join(runtimeDir, "msvcp140.dll"),
    ...["model.safetensors", "config.json", "preprocessor_config.json"].map((name) => path.join(modelDir, name))];
  const available = files.every((file) => fs.existsSync(file));
  return { available, python, modelDir };
}

async function generate({ runtimeDir, source, outputDir, material, tiling }) {
  const { available, python, modelDir } = status(runtimeDir);
  if (!available) throw new Error("Catalogisti's bundled PBR runtime is missing. Keep the complete application folder together.");
  let stdout;
  try {
    ({ stdout } = await execFileAsync(python, ["-I", "-B", "-X", "utf8", path.join(__dirname, "pbr-catalog.py"), modelDir, source, outputDir,
      material || "auto", typeof tiling === "boolean" ? String(tiling) : "auto"], {
      cwd: outputDir, windowsHide: true, timeout: 20 * 60 * 1000,
      env: { ...process.env, HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1" },
    }));
  } catch (error) {
    if (error.code === "ENOENT") throw new Error("Catalogisti could not start its bundled PBR runtime.");
    if (error.killed) throw new Error("AI PBR Creator timed out.");
    const detail = error.stderr?.trim().split(/\r?\n/).at(-1);
    throw new Error("AI PBR Creator failed" + (detail ? ": " + detail : "."));
  }
  const result = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
  if (!MATERIALS.includes(result.material)) throw new Error("AI PBR Creator returned an unknown material.");
  const maps = {};
  for (const name of result.maps) {
    if (!Object.hasOwn(MAP_SUFFIXES, name)) continue;
    const file = path.join(outputDir, "texture" + MAP_SUFFIXES[name]);
    if (fs.statSync(file, { throwIfNoEntry: false })?.size > 8) maps[name] = file;
  }
  if (!Object.keys(maps).length) throw new Error("AI PBR Creator produced no maps.");
  return { material: result.material, maps };
}

module.exports = { MAP_SUFFIXES, MATERIALS, materialFromTags, status, generate };

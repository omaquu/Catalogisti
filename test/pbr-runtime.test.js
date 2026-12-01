"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const resources = process.argv[2] && path.resolve(process.argv[2]);
const pbr = resources ? require(path.join(resources, "mcp", "pbr")) : require("../mcp/pbr");
const runtimeDir = resources ? path.join(resources, "pbr-runtime") : path.join(__dirname, "..", "build", "pbr-runtime");

async function test() {
  const { available, python } = pbr.status(runtimeDir);
  assert.ok(available, "prepare the PBR runtime before running this test");
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "catalogisti-bundled-pbr-"));
  const before = { PATH: process.env.PATH, HF_HOME: process.env.HF_HOME, PYTHONHOME: process.env.PYTHONHOME };
  try {
    process.env.PATH = "";
    process.env.HF_HOME = path.join(work, "empty-cache");
    process.env.PYTHONHOME = path.join(work, "absent-python");
    const source = path.join(work, "Texture Ä.png");
    execFileSync(python, ["-I", "-B", "-X", "utf8", "-c",
      "import sys; from PIL import Image; Image.linear_gradient('L').convert('RGB').resize((128,128)).save(sys.argv[1])", source], { windowsHide: true });
    const result = await pbr.generate({ runtimeDir, source, outputDir: work, material: "cloth", tiling: true });
    assert.equal(result.material, "cloth");
    assert.deepEqual(Object.keys(result.maps), ["height", "normal", "orm", "sheen"]);
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    for (const map of Object.values(result.maps)) assert.deepEqual(fs.readFileSync(map).subarray(0, 8), png);
    console.log("Bundled PBR generated four maps using an empty model cache and no Python on PATH.");
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    const resolved = fs.realpathSync(work);
    assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
    fs.rmSync(resolved, { recursive: true, force: true });
  }
}

test().catch((error) => { console.error(error); process.exitCode = 1; });

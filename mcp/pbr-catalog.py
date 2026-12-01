"""Run Catalogisti's bundled AI PBR Creator."""

import importlib.util
import json
import os
from pathlib import Path
import sys


def main():
    model_dir, source, output_dir, material, tile = sys.argv[1:]
    spec = importlib.util.spec_from_file_location("pbr_core", Path(__file__).with_name("pbr_core.py"))
    core = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(core)
    core.DEPTH_MODEL = model_dir
    inferred, inferred_tiling, _ = core.classify(source)
    if material == "auto":
        material = inferred if inferred in core.CLASS_MAPS else "object"
    tiling = inferred_tiling if tile == "auto" else tile == "true"
    result = core.generate(source, os.path.join(output_dir, "texture"), material,
                           core.CLASS_MAPS[material], tiling, force=True)
    maps = [name for name, file in result.items() if isinstance(file, str) and os.path.isfile(file)]
    print(json.dumps({"material": material, "maps": maps}))


if __name__ == "__main__":
    main()

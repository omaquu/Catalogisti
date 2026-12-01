"""Run the installed AI PBR Creator core from the Catalogisti desktop app."""

import importlib.util
import json
import os
import sys


def main():
    core_path, source, output_dir, material, tile = sys.argv[1:]
    spec = importlib.util.spec_from_file_location("pbr_core", core_path)
    core = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(core)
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

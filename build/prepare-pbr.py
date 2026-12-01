"""Stage a relocatable Windows PBR runtime from the build-time Python environment."""

import argparse
from importlib.metadata import distribution
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from urllib.request import urlretrieve

from packaging.requirements import Requirement
from packaging.utils import canonicalize_name

PUBLIC_MODEL = "depth-anything/Depth-Anything-V2-Small-hf"
PUBLIC_REVISION = "5426e4f0f36572d16453bbda7a8389317b1bef99"
MODEL_FILES = ["config.json", "preprocessor_config.json", "model.safetensors"]
DEPENDENCIES = ["numpy", "Pillow", "torch", "torchvision", "transformers", "safetensors"]


def copy_dependencies(destination):
    roots = [*DEPENDENCIES]
    try:
        distribution("opencv-python-headless")
        roots.append("opencv-python-headless")
    except ModuleNotFoundError:
        roots.append("opencv-python")
    seen = set()
    while roots:
        name = canonicalize_name(roots.pop())
        if name in seen:
            continue
        seen.add(name)
        package = distribution(name)
        for item in package.requires or ():
            requirement = Requirement(item)
            if requirement.marker is None or requirement.marker.evaluate({"extra": ""}):
                roots.append(requirement.name)
        for item in package.files or ():
            parts = item.parts
            if not parts or ".." in parts or "__pycache__" in parts or item.suffix in {".pyc", ".lib"}:
                continue
            if parts[:2] in {("torch", "include"), ("torch", "share")}:
                continue
            source = package.locate_file(item)
            if source.is_file():
                target = destination / item
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(source, target)


def copy_python(destination):
    source = Path(sys.base_prefix)
    for file in [source / "python.exe", source / "LICENSE.txt", *source.glob("*.dll")]:
        shutil.copyfile(file, destination / file.name)
    ignore_cache = shutil.ignore_patterns("__pycache__", "*.pyc")
    shutil.copytree(source / "DLLs", destination / "DLLs", ignore=ignore_cache)
    shutil.copytree(source / "Lib", destination / "Lib",
                    ignore=shutil.ignore_patterns("site-packages", "__pycache__", "*.pyc", "test", "idlelib", "tkinter", "turtledemo", "ensurepip"))
    copy_dependencies(destination / "Lib" / "site-packages")


def copy_windows_crt(destination):
    vswhere = Path(os.environ["ProgramFiles(x86)"]) / "Microsoft Visual Studio" / "Installer" / "vswhere.exe"
    if not vswhere.is_file():
        raise RuntimeError("Install Visual Studio Build Tools with the C++ workload to stage the Windows DLLs.")
    install = subprocess.check_output([vswhere, "-latest", "-products", "*", "-requires",
                                       "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath"],
                                      text=True).strip()
    redist = Path(install) / "VC" / "Redist" / "MSVC"
    folders = [folder for folder in redist.glob("*/x64/Microsoft.VC*.CRT") if (folder / "msvcp140.dll").is_file()]
    if not folders:
        raise RuntimeError("Could not find the x64 C++ redistributable DLLs in Visual Studio Build Tools.")
    crt = max(folders, key=lambda folder: folder.parent.parent.name)
    for file in crt.glob("*.dll"):
        shutil.copyfile(file, destination / file.name)


def copy_model(destination, local):
    destination.mkdir()
    if local:
        for name in MODEL_FILES:
            shutil.copyfile(local / name, destination / name)
        if (local / "README.md").is_file():
            shutil.copyfile(local / "README.md", destination / "README.md")
        return {"source": "local checkpoint", "model": local.parent.parent.name, "revision": local.name}
    from huggingface_hub import snapshot_download

    snapshot = Path(snapshot_download(PUBLIC_MODEL, revision=PUBLIC_REVISION, allow_patterns=[*MODEL_FILES, "README.md"]))
    for name in [*MODEL_FILES, "README.md"]:
        shutil.copyfile(snapshot / name, destination / name)
    urlretrieve("https://www.apache.org/licenses/LICENSE-2.0.txt", destination / "LICENSE.txt")
    return {"source": "Hugging Face", "model": PUBLIC_MODEL, "revision": PUBLIC_REVISION, "license": "Apache-2.0"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model-dir", type=Path, help="Use an existing checkpoint for a local build")
    args = parser.parse_args()
    if os.name != "nt" or sys.maxsize < 2**32:
        parser.error("The Windows package requires 64-bit Windows Python.")
    local = args.model_dir.resolve() if args.model_dir else None
    build = Path(__file__).resolve().parent
    target = build / "pbr-runtime"
    if target.resolve() != target:
        parser.error("The PBR runtime output must be a regular directory inside build.")
    with tempfile.TemporaryDirectory(prefix="pbr-runtime-stage-", dir=build) as temp:
        staged = Path(temp) / "runtime"
        staged.mkdir()
        model = copy_model(staged / "depth-model", local)
        copy_python(staged)
        copy_windows_crt(staged)
        (staged / "manifest.json").write_text(json.dumps({"python": sys.version.split()[0], **model}, indent=2) + "\n", encoding="utf-8")
        previous = Path(temp) / "previous"
        if target.exists():
            target.rename(previous)
        try:
            staged.rename(target)
        except OSError:
            if previous.exists():
                previous.rename(target)
            raise
    print(f"Staged Catalogisti PBR runtime with {model['model']} at {target}")


if __name__ == "__main__":
    main()

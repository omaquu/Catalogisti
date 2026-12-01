"""Mindflower PBR map generation core (project version of the owner's AI PBR Creator).

Derived from the owner's `C:\\AI PBR Creator\\pbr_worker.py` (kept unchanged in
`tools/pbr/ai_pbr_creator/pbr_worker_original.py`). Same eight map kinds and the
same file suffixes, with these fixes for Godot:

- Normal maps are OpenGL (+Y green up), the convention Godot expects, and written
  in RGB order. The original wrote DirectX normals with red and blue swapped,
  because OpenCV saves BGR.
- ORM is R=occlusion, G=roughness, B=metallic (Godot ORM). The original wrote it as BGR.
- The flow map now converts degrees to radians. The original passed degrees to cos/sin.
- Tiling surfaces stay tileable: depth runs on a wrap-padded image and the
  height is high-passed with wrapped borders, so the relief does not tilt across
  the texture the way a single-photo depth estimate does.
- Height mixes the AI depth (large forms) with luminance detail (fine grain),
  because the depth model works at about 518 px whatever the texture size.
- Occlusion is cavity occlusion from the height, not a blurred copy of the height.
- Roughness and metallic vary per pixel from the albedo inside a per-class range,
  instead of being one constant for the whole texture.

All values are inferred from a single photograph. They are presentation
estimates, not measured material data.
"""
from __future__ import annotations

import os
import re
import numpy as np
import cv2

MAP_SUFFIX = {
    "height": "_height.png",
    "normal": "_n.png",
    "orm": "_orm.png",
    "emission": "_emission.png",
    "sheen": "_sheen.png",
    "sss": "_sss.png",
    "translucency": "_translucency.png",
    "flow": "_flow.png",
}
DERIVED_MARKERS = tuple(s[:-4] + "." for s in MAP_SUFFIX.values()) + (
    "_normal.", "_depth.", "_alpha.", "_albedo.", "_base.")

# Per material class: maps worth making, and roughness / metallic ranges.
CLASS_MAPS = {
    "surface": ["height", "normal", "orm"],
    "object": ["height", "normal", "orm", "emission"],
    "metal": ["height", "normal", "orm", "emission"],
    "foliage": ["normal", "orm", "translucency"],
    "skin": ["height", "normal", "orm", "sss"],
    "cloth": ["height", "normal", "orm", "sheen"],
    "hair": ["normal", "orm", "flow"],
    "liquid": ["normal", "flow"],
}
ROUGHNESS = {"surface": (0.70, 0.96), "object": (0.45, 0.90), "metal": (0.22, 0.62),
             "foliage": (0.60, 0.85), "skin": (0.45, 0.70), "cloth": (0.78, 0.98),
             "hair": (0.35, 0.60), "liquid": (0.04, 0.15)}

# --- Smart filter: which maps a texture needs -----------------------------------
SKIP_RULES = [
    (r"inventory_|_hud_|hud_frame|_frame_v|border_v|glyph|icons?_v|mechanical_module_icons", "interface art"),
    (r"reference|_crop|inspection|_compare_|_test\.|cutouts|three_view|backdrop|atelier", "reference or layout sheet"),
    (r"painting|picture|orrery|spellbook", "flat painting"),
    (r"cloud|sky|cumulus", "sky and clouds"),
    (r"fx_atlas|steam_puff|firefly", "effect sprite"),
]
CLASS_RULES = [
    (r"terrain_|ground|cobble|ballast|ashlar|brick|planks|slate|marble|granite|facade_kit|surface_atlas|meadow_ground|photo_grass|floor_hide|dam_pier", "surface", True),
    (r"leaf|crown|needle|bush|tuft|blade_v|meadow_single|underside", "foliage", False),
    (r"hair_", "hair", False),
    (r"curtain|wardrobe|corset|backpack|leather|book|bed_views|armchair", "cloth", False),
    (r"brass|copper|iron|steel|metal|locomotive|receiver|breech|nozzle|cartridge|sword|shotgun|hammer|wand|staff|weapon|armor|automaton|engineer|lantern|streetlight|lamp|burner|halogen|lens|regulator|socket|pommel|handle|coil|splitter|edge_feed|needlewing|airship|economizer|guard", "metal", False),
    (r"female_|male_|head_|torso|lessclothwoman", "skin", False),
    (r"oak|birch|pine|spruce|trunk|bark|tree", "object", False),
]


def classify(path: str) -> tuple[str, bool, str]:
    """-> (class or 'skip', tiling, reason)."""
    name = os.path.basename(path).lower()
    if any(marker in name for marker in DERIVED_MARKERS):
        return "skip", False, "already a derived map"
    for pattern, reason in SKIP_RULES:
        if re.search(pattern, name):
            return "skip", False, reason
    for pattern, kind, tiling in CLASS_RULES:
        if re.search(pattern, name):
            return kind, tiling, "name: " + pattern.split("|")[0]
    return "object", False, "default object sheet"



_depth_model = None
DEPTH_MODEL = None  # The worker selects the model shipped in the app resources.


def depth_model():
    """Load the local Depth Anything V2 checkpoint."""
    global _depth_model
    if _depth_model is None:
        os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
        import torch
        from transformers import pipeline
        device = 0 if torch.cuda.is_available() else -1
        _depth_model = pipeline(task="depth-estimation", model=DEPTH_MODEL, device=device, trust_remote_code=False)
    return _depth_model


def read_rgba(path: str) -> np.ndarray:
    data = np.fromfile(path, dtype=np.uint8)
    image = cv2.imdecode(data, cv2.IMREAD_UNCHANGED)
    if image is None:
        raise ValueError("unreadable image: " + path)
    if image.ndim == 2:
        image = cv2.cvtColor(image, cv2.COLOR_GRAY2BGRA)
    elif image.shape[2] == 3:
        image = cv2.cvtColor(image, cv2.COLOR_BGR2BGRA)
    if image.dtype != np.uint8:
        image = cv2.normalize(image, None, 0, 255, cv2.NORM_MINMAX).astype(np.uint8)
    return cv2.cvtColor(image, cv2.COLOR_BGRA2RGBA)


def write_rgb(path: str, rgb: np.ndarray) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    data = np.clip(rgb, 0, 255).astype(np.uint8)
    if data.ndim == 3:
        data = cv2.cvtColor(data, cv2.COLOR_RGB2BGR)
    ok, encoded = cv2.imencode(".png", data)
    if not ok:
        raise IOError("png encode failed: " + path)
    encoded.tofile(path)


def _normalize(values: np.ndarray, mask: np.ndarray | None = None, low: float = 1.0, high: float = 99.0) -> np.ndarray:
    sample = values[mask] if mask is not None and mask.any() else values
    a, b = np.percentile(sample, [low, high])
    if b - a < 1e-6:
        return np.full_like(values, 0.5, dtype=np.float32)
    return np.clip((values - a) / (b - a), 0.0, 1.0).astype(np.float32)


def _blur(values: np.ndarray, sigma: float, tiling: bool) -> np.ndarray:
    """Gaussian blur; OpenCV has no wrapped border for filters, so pad by wrapping."""
    if not tiling:
        return cv2.GaussianBlur(values, (0, 0), sigma, borderType=cv2.BORDER_REFLECT)
    pad = int(min(max(1, round(sigma * 3.0)), min(values.shape[:2]) - 1))
    padded = np.pad(values, ((pad, pad), (pad, pad)) + ((0, 0),) * (values.ndim - 2), mode="wrap")
    blurred = cv2.GaussianBlur(padded, (0, 0), sigma, borderType=cv2.BORDER_REFLECT)
    return blurred[pad:pad + values.shape[0], pad:pad + values.shape[1]]


def ai_depth(rgb: np.ndarray, tiling: bool) -> np.ndarray:
    """Relative AI depth (1 = near the camera = high), same size as the input."""
    from PIL import Image
    h, w = rgb.shape[:2]
    source = rgb
    pad_y, pad_x = 0, 0
    if tiling:
        pad_y, pad_x = h // 4, w // 4
        source = np.pad(rgb, ((pad_y, pad_y), (pad_x, pad_x), (0, 0)), mode="wrap")
    result = depth_model()(Image.fromarray(source))
    depth = np.asarray(result["predicted_depth"], dtype=np.float32) if "predicted_depth" in result else None
    if depth is None or depth.ndim != 2:
        depth = np.asarray(result["depth"], dtype=np.float32)
    depth = np.squeeze(depth)
    depth = cv2.resize(depth, (source.shape[1], source.shape[0]), interpolation=cv2.INTER_CUBIC)
    if tiling:
        depth = depth[pad_y:pad_y + h, pad_x:pad_x + w]
    return depth


def height_map(rgb: np.ndarray, alpha: np.ndarray, tiling: bool, with_ai: bool = True) -> np.ndarray:
    """0..1 height. Tiling surfaces are high-passed with wrapped borders."""
    h, w = rgb.shape[:2]
    mask = alpha > 24
    luma = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY).astype(np.float32) / 255.0
    fine_sigma = max(1.0, min(h, w) / 512.0)
    fine = luma - _blur(luma, fine_sigma * 6.0, tiling)
    fine = _blur(fine, fine_sigma * 0.6, tiling)
    if with_ai:
        depth = ai_depth(rgb, tiling)
        if tiling:
            depth = depth - _blur(depth, min(h, w) / 6.0, tiling)
        macro = _normalize(depth, mask)
    else:
        macro = _normalize(_blur(luma, fine_sigma * 4.0, tiling), mask)
    height = 0.72 * macro + 0.28 * _normalize(fine, mask)
    height = _normalize(height, mask, 0.5, 99.5)
    height[~mask] = 0.0
    return height


def _gradient(height: np.ndarray, tiling: bool) -> tuple[np.ndarray, np.ndarray]:
    if tiling:
        dx = (np.roll(height, -1, axis=1) - np.roll(height, 1, axis=1)) * 0.5
        dy = (np.roll(height, -1, axis=0) - np.roll(height, 1, axis=0)) * 0.5
        return dx, dy
    dy, dx = np.gradient(height)
    return dx, dy


def normal_map(height: np.ndarray, tiling: bool, strength: float) -> np.ndarray:
    """OpenGL tangent-space normal (+X right, +Y up the image, +Z out), RGB 0..255."""
    dx, dy = _gradient(height, tiling)
    scale = strength * max(height.shape) / 256.0
    nx = -dx * scale
    ny = dy * scale  # image rows grow downward; +Y green points up the image
    nz = np.ones_like(height)
    length = np.sqrt(nx * nx + ny * ny + nz * nz)
    return np.dstack([nx / length, ny / length, nz / length]) * 127.5 + 127.5


def cavity_occlusion(height: np.ndarray, tiling: bool) -> np.ndarray:
    size = max(2.0, max(height.shape) / 160.0)
    around = _blur(height, size, tiling)
    wide = _blur(height, size * 4.0, tiling)
    cavity = np.clip((around - height) * 3.0 + (wide - height) * 1.5, 0.0, 1.0)
    return np.clip(1.0 - cavity, 0.35, 1.0)


def _hsv(rgb: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    hsv = cv2.cvtColor(rgb, cv2.COLOR_RGB2HSV).astype(np.float32)
    return hsv[..., 0] * 2.0, hsv[..., 1] / 255.0, hsv[..., 2] / 255.0


def orm_map(rgb: np.ndarray, height: np.ndarray, occlusion: np.ndarray, kind: str, alpha: np.ndarray) -> np.ndarray:
    hue, sat, val = _hsv(rgb)
    rough_lo, rough_hi = ROUGHNESS.get(kind, (0.6, 0.9))
    # Highlights and saturated metal colour read smoother; dark grime and pits rougher.
    smooth = np.clip(0.55 * val + 0.25 * height, 0.0, 1.0)
    rough = rough_hi - (rough_hi - rough_lo) * smooth
    metal = np.zeros_like(val)
    if kind == "metal":
        brass = ((hue > 20) & (hue < 60) & (sat > 0.25)).astype(np.float32)
        steel = ((sat < 0.18) & (val > 0.35)).astype(np.float32)
        metal = np.clip(brass + steel * 0.85, 0.0, 1.0)
        metal = cv2.GaussianBlur(metal, (0, 0), 1.2)
        rough = rough * (1.0 - 0.35 * metal)
    occlusion = np.where(alpha > 24, occlusion, 1.0)
    return np.dstack([occlusion, np.clip(rough, 0.0, 1.0), metal]) * 255.0


def emission_map(rgb: np.ndarray, alpha: np.ndarray) -> np.ndarray | None:
    """Only real light sources: bright, saturated-warm or near-white cores, not paper."""
    hue, sat, val = _hsv(rgb)
    lit = ((val > 0.93) & ((sat > 0.35) | (val > 0.985))) & (alpha > 24)
    lit = cv2.morphologyEx(lit.astype(np.uint8), cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    share = lit.mean()
    if share < 0.0008 or share > 0.12:
        return None  # nothing glows, or the whole sheet is just bright
    glow = cv2.GaussianBlur(lit.astype(np.float32), (0, 0), 2.0)
    return rgb.astype(np.float32) * glow[..., None]


def sheen_map(rgb: np.ndarray, height: np.ndarray) -> np.ndarray:
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    edges = cv2.GaussianBlur(cv2.Canny(gray, 30, 150).astype(np.float32) / 255.0, (0, 0), 1.5)
    return np.clip(edges * 0.6 + height * 0.4, 0.0, 1.0) * 255.0


def sss_map(height: np.ndarray, alpha: np.ndarray) -> np.ndarray:
    thin = 1.0 - cv2.GaussianBlur(height, (0, 0), 6.0)
    return np.where(alpha > 24, np.clip(thin, 0.0, 1.0), 0.0) * 255.0


def translucency_map(rgb: np.ndarray, alpha: np.ndarray) -> np.ndarray:
    _, sat, val = _hsv(rgb)
    leaf = np.clip(val * 0.7 + sat * 0.5, 0.0, 1.0)
    return np.where(alpha > 24, cv2.GaussianBlur(leaf, (0, 0), 2.0), 0.0) * 255.0


def flow_map(rgb: np.ndarray) -> np.ndarray:
    gray = cv2.GaussianBlur(cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY).astype(np.float32), (0, 0), 1.5)
    gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3)
    # Strands run ALONG the edges: rotate the gradient by 90 degrees.
    angle = np.arctan2(gy, gx) + np.pi * 0.5
    magnitude = np.clip(np.sqrt(gx * gx + gy * gy) / 64.0, 0.0, 1.0)
    fx = np.cos(angle) * magnitude
    fy = -np.sin(angle) * magnitude
    return np.dstack([fx * 0.5 + 0.5, fy * 0.5 + 0.5, np.zeros_like(fx)]) * 255.0


def generate(path: str, out_base: str, kind: str, maps: list[str], tiling: bool, force: bool = False, log=print) -> dict:
    """Writes the requested maps to `out_base + suffix`. Returns {map: path or reason}."""
    targets = {m: out_base + MAP_SUFFIX[m] for m in maps if m in MAP_SUFFIX}
    source_time = os.path.getmtime(path)
    fresh = {m: p for m, p in targets.items() if os.path.exists(p) and os.path.getmtime(p) >= source_time}
    if not force and len(fresh) == len(targets):
        return {"skipped": "up to date", **fresh}
    rgba = read_rgba(path)
    rgb, alpha = rgba[..., :3], rgba[..., 3]
    needs_height = any(m in targets for m in ("height", "normal", "orm", "sss", "sheen"))
    height = height_map(rgb, alpha, tiling, with_ai=kind not in ("foliage", "hair", "liquid")) if needs_height else None
    result: dict = {}
    for name, target in targets.items():
        if name == "height":
            write_rgb(target, height * 255.0)
        elif name == "normal":
            strength = {"surface": 2.2, "object": 1.6, "metal": 1.4, "skin": 0.8, "cloth": 1.4, "foliage": 1.2, "hair": 1.0, "liquid": 0.8}.get(kind, 1.5)
            base = height if height is not None else height_map(rgb, alpha, tiling, with_ai=False)
            write_rgb(target, normal_map(base, tiling, strength))
        elif name == "orm":
            write_rgb(target, orm_map(rgb, height, cavity_occlusion(height, tiling), kind, alpha))
        elif name == "emission":
            glow = emission_map(rgb, alpha)
            if glow is None:
                result[name] = "skipped: no light source found"
                continue
            write_rgb(target, glow)
        elif name == "sheen":
            write_rgb(target, sheen_map(rgb, height))
        elif name == "sss":
            write_rgb(target, sss_map(height, alpha))
        elif name == "translucency":
            write_rgb(target, translucency_map(rgb, alpha))
        elif name == "flow":
            write_rgb(target, flow_map(rgb))
        result[name] = target
        log("  -> " + name + ": " + os.path.basename(target))
    return result

# Catalogisti

A desktop library for game 3D models and textures. Browse everything as rendered
thumbnails, review quality, tag and categorise assets, swap in fixed versions,
and let AI agents use the same library through an MCP server.

![Catalogisti](docs/screenshot.png)

## Features

- **Models and Textures** as separate libraries. Models: weapon parts, armor,
  props, buildings, vehicles and more. Textures: walls, ground, floors, roofs,
  stone, brick, wood, metal… with their PBR maps (albedo, normal, roughness,
  AO, height, ORM) grouped into one entry.
- **Import** a folder of `.glb`/`.gltf` models, a folder of texture images, single
  files, or a shared texture library `catalog.json`. Categories and tags are
  guessed from file names and from `results.json` / `manifest.json` sidecars
  (Modly batches), triangles and size are measured from the GLB.
- **3D preview** (model-viewer, drag to rotate) and a **large view** with all stats
  (⤢ or double-click the preview).
- **Textures on a material ball**: the texture set on a rotating sphere or tile;
  the height map displaces the surface (depth slider) so relief/parallax shows.
- **Embedded texture sizes** of every GLB (e.g. 2 × 2048×2048 PNG) and
  **Shrink…** to rewrite them at 1024/512/256 px (optionally as JPEG); the
  original stays in the version history.
- **Clean up model…**: remove loose floating pieces and fill small holes, with
  a before/after preview (red = removed, green = new fill). Only triangles
  change, so UVs, skin weights and rigs stay intact; the original stays in the
  version history.
- **Variants**: once one variant of a linked group is approved, the unreviewed
  others count as covered and leave the Unapproved list (marked "Variant of
  approved"), so the same model is not approved twice.
  A model with a glTF skin and an unambiguous unrigged counterpart in the same
  project and series appears on one card with a **Rigged** variant.
- **Moved files are found again automatically**: by folder structure, or by file
  name and size anywhere under the library (also when another tool reorganized
  the folders). Two models with the same file name are never mixed up.
- **Organize files into folders** gives every standalone model a home under
  `<Project>/Assets/<Category>/<Asset>/`, with sibling `Models/` and `Textures/`
  folders. Independent texture sets use `<Project>/Textures/<Category>/<Texture>/`.
  Model and reference paths outside the new layout remain available. Independent
  textures already inside the library are moved. Undo is available.
- **Asset sets** share a folder under `<Project>/Sets/<Asset set>/`. Models go
  in `Models/`, while material maps go in `Textures/<asset>/`. Use **Select assets**
  and **Assign to series** to put models and texture entries from the same project
  in a named series. You can also edit the series of one item in the inspector.
  The assignment organizes the selected files immediately. It moves managed
  files that belong only to the selected asset and copies external or shared
  files. References remain available at their original paths. Embedded GLB maps
  are exported at their original resolution. Asset names do not determine series
  membership.
- **Modly MCP** generates a textured GLB from a reference image. Set the model
  name, destination project, optional asset set and target triangles. The
  workflow uses Hunyuan Shape 2.1, Optimize Mesh and TRELLIS.2 Texture Mesh
  (1024 texture resolution and 2048 px atlas). Catalogisti verifies the final
  triangle count and adds the model for review.
- **Modly actions on assets** let you regenerate a selected model, retexture its
  existing GLB with TRELLIS.2, or generate from an image in the preview. Model
  regeneration and retexturing save the previous GLB in the version history.
  **Use existing GLB** resumes at Optimize Mesh. If the Modly automation
  capabilities endpoint is unavailable, Catalogisti uses Modly's mesh API to
  optimize the GLB before texturing.
- **Refresh sources** scans enabled imported model folders for new files and
  re-reads changed models, including same-name replacements. If an organized
  model has a known changed source copy, refresh updates the managed GLB and
  keeps its previous version. **Refresh thumbnail** redraws the selected
  model's card image from its current file.
- **Modly Library** shows the source image for each GLB when it can find one
  in Modly's history or output folder. Other rows render a model thumbnail as
  they come into view. Enter a name, tags and destination when you approve a
  model. Catalogisti copies the GLB with the chosen filename, keeps its
  embedded textures, and saves the source image alongside it. Use **Choose
  image…** to attach a reference yourself. The originals stay in Modly.
- **Modly MCP** runs in the background after you start a generation. The
  model card and sidebar show its progress while you browse. Open the finished
  model from the sidebar or retry a failed run with the previous settings.
- **Generate PBR textures** runs the bundled AI PBR Creator on the texture's
  albedo. Auto uses tags and then the source filename. An explicit material
  choice also sets its material tag. Height, normal, ORM and material-specific
  maps appear on the existing texture entry. The Windows release includes
  Python and Depth Anything V2 Small for offline generation.
- **Large view** keeps tags, categories, quality review, versions, maps and
  generation controls beside the full-size preview.
- **Delete assets** from the grid with **Select assets → Delete selected**,
  or use the Delete button beside a specific linked variant. Files stay on
  disk unless you choose the Recycle Bin. Refresh skips unchanged models
  removed from the catalog. You can still import them yourself.
- **Select multiple assets** with Ctrl-click or **Select assets**. Use
  **Approve selected** to apply the Approved review to those entries together.
  Catalog search uses current display names. Use `file:` for paths and `#`
  for tags. Long prompts expand from a one-line preview.
- **Ready vs unapproved**: Models/Textures and the category tree list approved
  assets; everything else is under Unapproved. Filter models by triangle count.
- **Tags**: hover a tag to delete it, `+` to add; typing suggests existing tags
  (`i` → `#iron`, `#item`). Click a tag in the sidebar to filter, or search `#tag`.
- **Categories work like tags**: an asset can be in several (e.g. Railway and
  Props); add, remove or invent categories with the same chip editor.
- **Quality review** saves itself as you click or type: Approved / Needs fix /
  Regenerate / Remove, problem flags (reduce triangles, duplicate, texture,
  scale, broken mesh) and notes that agents read.
- **Made from & versions**: the source images the model was generated from
  (front, back, side views…) and every earlier version, viewable in the preview;
  restore an earlier version with one click.
- **Variants**: link versions of the same model (TripoSG and TRELLIS results,
  raw and reduced, old and fixed); "Group variants" shows each set as one card.
- **Same-name check**: importing a model whose name already exists asks what to
  do. Byte-identical files are merged into one asset with both locations;
  different files can be linked as variants or kept apart.
- **Replace with fixed version**: swaps the file, keeps the old file and its
  review in the version history.
- **Delete** removes one model or texture set from the catalog, or, if it is
  linked, optionally all its variants. Files stay on disk unless you tick
  "move to Recycle Bin"; source images are never deleted.
- **Generation requests**: ask for a new asset or a fixed version; agents pick
  them up through MCP.
- **Sources**: the sidebar lists every folder the library reads from. Only
  ticked folders are shown (in the app and to agents); untick one to hide its
  models while keeping their reviews. Hover a source and click × to stop reading from it (its assets leave the catalog,
  files stay on disk), or **Clear all…** to start an empty library and import
  new folders. Reviews, notes and tags are remembered and return if the same
  files are imported again.
- Everything is saved immediately to one file, `library.json`, in
  `%APPDATA%\Catalogisti\library` (override with `CATALOGISTI_DATA`). Changes made
  by agents show up in the open app automatically.

## Run

Download `Catalogisti-<version>-portable.exe` from the Releases page and start it,
or prepare a Windows source build with Node.js, 64-bit Python 3.12 and
Visual Studio Build Tools with the C++ workload:

```powershell
npm ci
python -m pip install --index-url https://download.pytorch.org/whl/cpu torch==2.8.0 torchvision==0.23.0
python -m pip install -r build/pbr-requirements.txt
npm run pbr:prepare
npm start
```

Build the portable exe with `npm run dist`, or use `npm run dist:dir` to run
`Catalogisti.exe` from `dist/win-unpacked`. The build step stages Python, its
libraries and Depth Anything V2 Small. The generated runtime and model files
stay out of version control. Push a version tag to build and publish through
the GitHub Release workflow.

For generation, open Modly with Hunyuan Shape 2.1 and TRELLIS.2 installed.
Catalogisti finds the installed `modly-cli-mcp` package under the npm prefix
or uses `MODLY_MCP_ENTRY` when set to its absolute `server.mjs` path.

## MCP server for agents

Click **Agents** in the app to copy the exact configuration. It looks like:

```json
{
  "mcpServers": {
    "catalogisti": {
      "command": "node",
      "args": ["C:/path/to/Catalogisti/resources/mcp/server.js"],
      "env": { "CATALOGISTI_DATA": "C:/Users/<you>/AppData/Roaming/Catalogisti/library" }
    }
  }
}
```

Node.js must be on the PATH. Tools:

| Tool | Use |
| --- | --- |
| `catalog_summary` | Counts, assets needing fixes, open requests |
| `list_sources` | Folders the library reads from |
| `search_assets` | Search by text, `tags` (all), `any_tags`, kind, category, project, `asset_set`, review, `needs_fix` |
| `list_asset_sets` | Set names and asset counts by project |
| `assign_asset_set` | Assign related model and texture IDs to a series and organize their Windows files |
| `get_asset` | Full record: file, maps, triangles, source image/prompt, versions, review notes |
| `find_or_request` | Find a usable asset for a need; if none, open a request with instructions |
| `list_tags`, `list_categories` | Reuse existing tags and categories |
| `set_review` | Decision, flags, notes, or `append_note` for a dated finding |
| `edit_tags`, `edit_categories`, `update_asset` | Tag, categorise (several categories allowed), rename |
| `link_variants`, `unlink_variant`, `resolve_duplicate` | Variant groups and same-name pairs (merge / link / keep) |
| `add_asset` | Register a generated GLB or texture (`request_id`, or `replaces` for a fixed version) |
| `request_asset`, `list_requests`, `update_request` | Generation work queue |
| `clean_model` | Report or remove loose floating pieces and fill small holes in a .glb (dry run by default) |
| `delete_asset` | Remove from the catalog (the file stays on disk) |

Reuse the name from `list_asset_sets` when the owner's project references show
that assets belong to the same series. Pass existing asset IDs to `assign_asset_set`.
Pass `project` and `asset_set` to `add_asset` for a new set member. Use
`get_asset` to read the current model, source and texture paths, including
`texture_files` for maps exported from the model. Reconnect the Catalogisti MCP
client after updating the app to refresh the tool schemas.

## Tests

```powershell
npm test
npm run pbr:verify # after pbr:prepare
```

## Licence

MIT. `src/model-viewer.umd.js` is Google's model-viewer (Apache-2.0).

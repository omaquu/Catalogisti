(() => {
  "use strict";
  const api = window.catalogisti;
  const $ = (id) => document.getElementById(id);
  const fmt = new Intl.NumberFormat("en-US");
  const DECISION_LABEL = { unreviewed: "Unreviewed", approved: "Approved", needs_fix: "Needs fix", regenerate: "Regenerate", remove: "Remove" };
  const PAGE = 300;

  let lib = { assets: [], requests: [] };
  let info = null;
  const state = { view: "all", kind: "", category: "", project: "", tag: "", selected: null, limit: PAGE, mapView: "albedo" };
  const thumbFailed = new Set();
  let thumbBusy = false;
  let modlyImage = null;
  let modlyContext = null;
  let modlyJob = null;
  let pbrRun = null;
  let thumbPriority = null;
  let selectingAssets = false;
  let ctrlSelection = false;
  let approvingAssets = false;
  let assigningSeries = false;
  const assetSelection = new Set();
  const modlyLibrary = { root: null, models: [], selected: null, details: null, limit: 150, ticket: 0, busy: false };
  const modlyThumbnailCache = new Map();
  const modlyThumbnailRows = new WeakMap();
  const modlyThumbnailQueue = new Set();
  let modlyThumbnailObserver;
  let renderingModlyThumbnail = false;

  function el(tag, props = {}, ...children) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === "class") n.className = v;
      else if (k === "dataset") Object.assign(n.dataset, v);
      else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? "" : v);
    }
    for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) n.append(c.nodeType ? c : String(c));
    return n;
  }

  /** C:\a\b.glb → asset://local/C/a/b.glb (served by the main process). */
  function toUrl(p) {
    if (!p) return "";
    const parts = String(p).replace(/\\/g, "/").replace(/^([A-Za-z]):/, "$1").split("/").filter(Boolean);
    return "asset://local/" + parts.map(encodeURIComponent).join("/");
  }
  function thumbUrl(a) {
    return a.thumbnail ? toUrl(info.dataDir + "/" + a.thumbnail) + "?v=" + encodeURIComponent(a.preview_token || a.thumb_mtime || "") : "";
  }
  function modelUrl(a, file = a.file) {
    return file === a.file ? toUrl(file) + "?v=" + encodeURIComponent(a.preview_token || a.mtime || "") : toUrl(file);
  }
  function supportedImage(file) { return /\.(png|jpe?g|webp)$/i.test(file || ""); }
  function previewImage(a) {
    if (state.media?.type === "image") return state.media.file;
    if (a.kind === "texture") return a.maps?.[state.mapView] || a.maps?.albedo || a.file;
    return null;
  }
  function bytes(n) { return n > 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.round(n / 1024) + " KB"; }
  function decision(a) { return a.review?.decision || "unreviewed"; }
  function needsFix(a) { const d = decision(a); return d === "needs_fix" || d === "regenerate" || (a.review?.flags || []).length > 0; }
  function selectedAsset() { return lib.assets.find((a) => a.id === state.selected) || null; }
  function inSource(a) {
    if (!state.sourcePath) return (a.project || "Unsorted") === state.source && !sources.some((s) => s.path && underPath(a.file, s.path));
    return [a.file, ...(a.locations || [])].some((f) => underPath(f, state.sourcePath));
  }
  function underPath(f, dir) {
    const norm = (x) => String(x || "").replace(/\//g, "\\").toLowerCase().replace(/\\+$/, "");
    const a = norm(f), d = norm(dir);
    return a === d || a.startsWith(d + "\\");
  }
  function cats(a) { return a.categories?.length ? a.categories : [a.category || "Other"]; }
  function groupOf(a) { return a.group ? lib.assets.filter((x) => x.group === a.group) : [a]; }
  /** The approved variant that makes reviewing this one unnecessary (only for still-unreviewed members). */
  function approvedSibling(a) {
    if (!a.group || decision(a) !== "unreviewed") return null;
    return lib.assets.find((x) => x.group === a.group && x.id !== a.id && decision(x) === "approved") || null;
  }
  function awaitingReview(a) { return !ready(a) && !approvedSibling(a); }
  function base(p) { return String(p).split(/[\\/]/).pop(); }
  function say(text) { $("message").textContent = text || ""; }

  async function call(fn, ...args) {
    try { return await fn(...args); } catch (error) { say("⚠ " + error.message); throw error; }
  }

  async function reload() {
    lib = await api.getLibrary();
    renderAll();
    const moved = await api.relinkNote().catch(() => null);
    if (moved) say("Found moved files again: " + moved.files + " file(s), " + moved.source_images + " source image(s)" + (moved.still_missing ? "; " + moved.still_missing + " still missing — use Locate… next to the red source." : "."));
  }

  // ── Filtering ──
  function queryParts() {
    const words = [], tags = [], files = [];
    for (const w of $("query").value.toLowerCase().split(/\s+/).filter(Boolean)) {
      if (w.startsWith("#") && w.length > 1) tags.push(w.slice(1));
      else if (w.startsWith("file:") && w.length > 5) files.push(w.slice(5));
      else words.push(w);
    }
    return { words, tags, files };
  }

  function results() {
    const { words, tags, files } = queryParts();
    let list = lib.assets.filter((a) => {
      if (state.view === "models" && (a.kind !== "model" || !ready(a))) return false;
      if (state.view === "textures" && (a.kind !== "texture" || !ready(a))) return false;
      if (state.view === "unapproved" && !awaitingReview(a)) return false;
      if (state.view === "all" && (state.kind || state.category) && !ready(a)) return false;
      if (!trisOk(a)) return false;
      if (state.view === "needs_fix" && !needsFix(a)) return false;
      if (state.view === "unreviewed" && (decision(a) !== "unreviewed" || approvedSibling(a))) return false;
      if (state.view === "approved" && decision(a) !== "approved") return false;
      if (state.view === "remove" && decision(a) !== "remove") return false;
      if (state.kind && a.kind !== state.kind) return false;
      if (state.category && !cats(a).includes(state.category)) return false;
      if (state.project && a.project !== state.project) return false;
      if (state.assetSet && a.asset_set?.toLowerCase() !== state.assetSet.toLowerCase()) return false;
      if (state.source && !inSource(a)) return false;
      if (state.tag && !(a.tags || []).includes(state.tag)) return false;
      if (tags.length && !tags.every((t) => (a.tags || []).some((x) => x.startsWith(t)))) return false;
      if (files.length && !files.every((part) => [a.file, a.id, a.folder, ...(a.locations || [])].some((file) => file?.toLowerCase().includes(part)))) return false;
      if (words.length) {
        const hay = [a.name, ...cats(a), a.project, a.asset_set, a.review?.notes].join(" ").toLowerCase();
        if (!words.every((w) => hay.includes(w))) return false;
      }
      return true;
    });
    if (!selectingAssets) {
      const baseGroups = new Set(lib.assets.filter((a) => a.group && !a.rigged).map((a) => a.group));
      const rigGroups = new Set(lib.assets.filter((a) => a.rigged && baseGroups.has(a.group)).map((a) => a.group));
      const grouped = $("group-toggle").checked;
      const collapse = (a) => a.group && (rigGroups.has(a.group) || grouped);
      const best = new Map();
      for (const a of list) {
        if (!collapse(a)) continue;
        const cur = best.get(a.group);
        if (!cur) { best.set(a.group, a); continue; }
        const preferred = rigGroups.has(a.group) && a.rigged !== cur.rigged ? !a.rigged
          : decision(a) === "approved" && decision(cur) !== "approved";
        if (preferred) best.set(a.group, a);
      }
      list = list.filter((a) => !collapse(a) || best.get(a.group) === a);
    }
    const sort = $("sort").value;
    const rank = { remove: 0, regenerate: 1, needs_fix: 2, unreviewed: 3, approved: 4 };
    list.sort((x, y) => {
      if (sort === "recent") return String(y.updated).localeCompare(String(x.updated));
      if (sort === "tris") return (y.triangles || 0) - (x.triangles || 0);
      if (sort === "review") return (needsFix(y) - needsFix(x)) || rank[decision(x)] - rank[decision(y)] || x.name.localeCompare(y.name);
      return x.name.localeCompare(y.name);
    });
    return list;
  }

  function ready(a) { return decision(a) === "approved"; }
  const TRIS = { "": [0, Infinity], lt1k: [0, 1000], "1k-5k": [1000, 5000], "5k-20k": [5000, 20000], "20k-100k": [20000, 100000], gt100k: [100000, Infinity] };
  function trisOk(a) {
    const r = $("tris-filter").value;
    if (!r) return true;
    if (a.kind !== "model") return false;
    const [lo, hi] = TRIS[r];
    return (a.triangles || 0) >= lo && (a.triangles || 0) < hi;
  }

  // ── Sidebar ──
  let collapsed = new Set();
  try { collapsed = new Set(JSON.parse(localStorage.getItem("catalogisti.collapsed") || "[]")); } catch { /* optional */ }
  function navItem(label, count, pressed, onclick, { color, sub, caret, onCaret } = {}) {
    return el("button", { class: "nav-item" + (sub ? " sub" : ""), type: "button", "aria-pressed": String(!!pressed), onclick },
      caret !== undefined ? el("span", { class: "caret", role: "button", tabindex: "0", title: "Show or hide categories", onclick: (e) => { e.stopPropagation(); onCaret?.(); } }, caret) : null,
      color ? el("span", { class: "dot", style: "background:" + color }) : null,
      el("span", {}, label), count !== undefined ? el("span", { class: "count" }, fmt.format(count)) : null);
  }

  function setFilter(patch) {
    if (state.view === "modly-library" && patch.view !== "modly-library") clearModlyPreview();
    Object.assign(state, { view: "all", kind: "", category: "", project: "", assetSet: "", tag: "", source: "", sourcePath: null }, patch, { limit: PAGE });
    renderAll();
  }

  function setChoices(project) {
    const names = new Map();
    for (const a of lib.assets) {
      if (a.asset_set && a.project === project) names.set(a.asset_set.toLowerCase(), a.asset_set);
    }
    return [...names.values()].sort().map((value) => el("option", { value }));
  }

  function renderSidebar() {
    const A = lib.assets;
    const openReq = lib.requests.filter((r) => r.status === "open" || r.status === "in_progress").length;
    $("total-pill").textContent = fmt.format(A.length) + " assets";
    const views = [
      ["all", "All assets", A.length, "#4c8dff"],
      ["models", "Models (ready)", A.filter((a) => a.kind === "model" && ready(a)).length, "#38bdf8"],
      ["textures", "Textures (ready)", A.filter((a) => a.kind === "texture" && ready(a)).length, "#a78bfa"],
      ["unapproved", "Unapproved", A.filter(awaitingReview).length, "#6b7280"],
      ["needs_fix", "Needs fixing", A.filter(needsFix).length, "#e4b663"],
      ["remove", "Marked for removal", A.filter((a) => decision(a) === "remove").length, "#f0786a"],
      ["requests", "Generation requests", openReq, "#f472b6"],
      ["modly-library", "Modly Library", modlyLibrary.root ? modlyLibrary.models.length : undefined, "#a78bfa"],
    ];
    const nothingElse = !state.kind && !state.category && !state.project && !state.assetSet && !state.tag && !state.source;
    $("views").replaceChildren(...views.map(([v, label, n, color]) =>
      navItem(label, n, state.view === v && nothingElse, () => {
        setFilter({ view: v });
        if (v === "modly-library") refreshModlyLibrary();
      }, { color })));

    const catItems = [];
    for (const [kind, label, list, color] of [["model", "Models", info.categories.model, "#38bdf8"], ["texture", "Textures", info.categories.texture, "#a78bfa"]]) {
      const ofKind = A.filter((a) => a.kind === kind && ready(a));
      const isOpen = !collapsed.has(kind);
      catItems.push(navItem(label, ofKind.length, state.kind === kind && !state.category, () => setFilter({ kind }), { color, caret: isOpen ? "▾" : "▸",
        onCaret: () => { isOpen ? collapsed.add(kind) : collapsed.delete(kind); try { localStorage.setItem("catalogisti.collapsed", JSON.stringify([...collapsed])); } catch { /* optional */ } renderSidebar(); } }));
      if (!isOpen) continue;
      const custom = [...new Set(ofKind.flatMap(cats))].filter((c) => !list.includes(c)).sort();
      for (const c of [...list, ...custom]) {
        const n = ofKind.filter((a) => cats(a).includes(c)).length;
        if (!n) continue;
        catItems.push(navItem(c, n, state.kind === kind && state.category === c, () => setFilter({ kind, category: c }), { sub: true }));
      }
    }
    $("categories").replaceChildren(...catItems);

    const projects = new Map();
    for (const a of A) projects.set(a.project, (projects.get(a.project) || 0) + 1);
    $("projects").replaceChildren(...[...projects.entries()].sort((x, y) => x[0].localeCompare(y[0])).map(([p, n]) =>
      navItem(p, n, state.project === p && !state.assetSet, () => setFilter({ project: p }), { color: "#57c485" })));
    const sets = new Map();
    for (const a of A) {
      if (!a.asset_set) continue;
      const key = a.project + "\0" + a.asset_set.toLowerCase();
      if (!sets.has(key)) sets.set(key, { project: a.project, assetSet: a.asset_set, count: 0 });
      sets.get(key).count++;
    }
    $("sets-section").hidden = !sets.size;
    $("asset-sets").replaceChildren(...[...sets.values()].sort((x, y) => x.assetSet.localeCompare(y.assetSet)).map(({ project, assetSet, count }) =>
      navItem(assetSet, count, state.project === project && state.assetSet?.toLowerCase() === assetSet.toLowerCase(),
        () => { $("query").value = ""; setFilter({ project, assetSet }); }, { color: "#e4b663" })));

    renderSources();
    $("tag-cloud").replaceChildren(...tagCounts("").slice(0, 30).map(({ tag }) =>
      el("button", { type: "button", onclick: () => setFilter({ tag }), title: "Show #" + tag }, "#" + tag)));
  }

  // ── Sources: the folders the library reads from; hover × to stop reading one ──
  let sources = [];
  async function renderSources() {
    try { sources = await api.listSources(); } catch { sources = []; }
    $("sources").replaceChildren(...(sources.length ? sources.map((s) => {
      const parts = s.path ? s.path.split(/[\\/]/).filter(Boolean) : [];
      const generic = /^(models?|textures?|assets?|glb|export|exports|output|out|files)$/i.test(parts.at(-1) || "");
      const label = s.path ? parts.slice(generic ? -2 : -1).join("/") : s.name + " (added files)";
      const key = s.path ? { path: s.path } : { project: s.name };
      const row = el("div", { class: "source-row" + (s.enabled ? "" : " off") + (s.missing ? " missing" : "") },
        el("input", { type: "checkbox", class: "src-check", checked: s.enabled, title: s.enabled ? "Untick to hide this folder's models (reviews are kept)" : "Tick to show this folder's models",
          "aria-label": "Show models from " + label, onchange: async (e) => {
            await call(api.setSourceEnabled, key, e.target.checked);
            say(e.target.checked ? "Showing " + label + "." : "Hiding " + label + " — its reviews and notes are kept.");
            await reload();
          } }),
        navItem(label, s.count, state.source === (s.path || s.name), () => setFilter({ source: s.path || s.name, sourcePath: s.path }), { color: s.kind === "texture" || s.kind === "texture-library" ? "#a78bfa" : "#38bdf8" }),
        s.missing ? el("button", { class: "src-locate", type: "button", title: "This folder was moved or renamed. Show where it is now; every path inside it (models, source images) is fixed.",
          onclick: async (e) => {
            e.stopPropagation();
            const r = await call(api.locateSource, s.path);
            if (r) { say("Found again: " + r.files + " file(s), " + r.source_images + " source image(s)" + (r.still_missing ? "; " + r.still_missing + " still missing." : ".")); await reload(); }
          } }, "Locate…") : null,
        el("button", { class: "src-x", type: "button", title: "Remove this source", "aria-label": "Remove source " + label, onclick: (e) => { e.stopPropagation(); confirmRemoveSource(s); } }, "×"));
      row.querySelector(".nav-item").title = (s.missing ? "MISSING — folder moved or renamed: " : "") + (s.path || s.name);
      return row;
    }) : [el("p", { class: "hint", style: "padding:0 8px" }, "No sources yet. Use + Import.")]));
    const off = sources.filter((s) => !s.enabled);
    $("hidden-note").hidden = !off.length;
    $("hidden-note").textContent = off.length ? (lib.hidden_count || 0) + " assets hidden in " + off.length + " unticked source" + (off.length > 1 ? "s" : "") + "." : "";
  }

  function confirmRemoveSource(s) {
    const dlg = $("dlg-source");
    $("src-title").textContent = "Remove source?";
    $("src-text").textContent = (s.path ? "Stop reading from " + s.path : "Remove the files added one by one to " + s.name) +
      ". " + s.count + " asset(s) leave the catalog (an asset that also exists in another source stays, using that copy).";
    $("src-ok").textContent = "Remove source";
    dlg.returnValue = "";
    dlg.showModal();
    dlg.onclose = async () => {
      if (dlg.returnValue !== "ok") return;
      const r = await call(api.removeSource, s.path ? { path: s.path } : { project: s.name });
      if (state.source === (s.path || s.name)) setFilter({});
      say("Removed " + r.removed + " asset(s)" + (r.kept_elsewhere ? "; " + r.kept_elsewhere + " kept from their other location" : "") + ". Use + Import to add a new folder.");
      await reload();
    };
  }

  async function fillOrganize() {
    const setsOnly = $("org-sets-only").checked;
    const p = await call(api.organizePlan, setsOnly);
    if (setsOnly !== $("org-sets-only").checked) return;
    $("org-root").textContent = p.root;
    $("org-plan").textContent = p.move + p.copy + p.exported
      ? p.assets + " assets · " + p.move + " moves · " + p.copy + " copies · " + p.exported + " embedded maps to export"
      : "Everything is already in place.";
    $("org-skipped").hidden = !p.skipped.length;
    $("org-skipped").textContent = p.skipped.map((item) => base(item.file) + " (" + item.reason + ")").join(", ");
    $("org-ok").disabled = !(p.move + p.copy + p.exported);
    $("org-undo").hidden = !p.canUndo;
  }

  async function openOrganize() {
    const dlg = $("dlg-organize");
    dlg.returnValue = "";
    await fillOrganize();
    dlg.showModal();
    dlg.onclose = async () => {
      if (dlg.returnValue !== "ok") return;
      say("Organizing files…");
      const r = await call(api.organizeRun, $("org-sets-only").checked);
      say("Organized " + r.moved + " moves, " + r.copied + " copies and " + r.exported + " exported texture maps.");
      await reload();
      renderInspector(true);
    };
  }

  function pickModlyImage(file) {
    modlyImage = file;
    $("modly-image-name").textContent = file ? base(file) : "PNG, JPG or WebP";
    $("modly-image-name").title = file || "";
    $("modly-start").disabled = !file;
  }

  function pickResumeMesh(file, runId) {
    modlyContext.resumeMesh = file || undefined;
    modlyContext.shapeRunId = runId;
    const caption = $("modly-mesh-name");
    caption.textContent = file ? base(file) : "";
    caption.title = file || "";
    $("modly-clear-mesh").hidden = !file;
    $("modly-start").textContent = file ? "Optimize and texture" :
      ({ retexture: "Retexture model", regenerate: "Regenerate model", generate: "Generate model" })[modlyContext.mode];
  }

  function openModly({ mode = "generate", asset = selectedAsset(), image = null } = {}) {
    const current = asset;
    const dlg = $("dlg-modly");
    if (dlg.open || modlyJob?.status === "running") return;
    const existing = mode !== "generate";
    const retexture = mode === "retexture";
    const context = { mode, assetId: existing ? current.id : undefined };
    modlyContext = context;
    $("modly-title").textContent = existing ? (retexture ? "Retexture " : "Regenerate ") + current.name
      : "Generate a model with Modly MCP";
    $("modly-workflow").textContent = retexture ? "TRELLIS.2 Texture Mesh · Existing GLB"
      : "Hunyuan Shape 2.1 → Optimize Mesh → TRELLIS.2 Texture Mesh";
    $("modly-version-hint").hidden = !existing;
    const assetFields = $("modly-asset-fields");
    assetFields.hidden = assetFields.disabled = existing;
    const triangles = $("modly-triangles");
    triangles.hidden = triangles.disabled = retexture;
    $("modly-resume").hidden = retexture;
    pickResumeMesh(null);
    const projects = [...new Set(lib.assets.map((a) => a.project).filter(Boolean))].sort();
    $("modly-projects").replaceChildren(...projects.map((value) => el("option", { value })));
    $("modly-project").value = current?.project || state.project || (projects.includes("Mindflower") ? "Mindflower" : projects[0]) || "Unsorted";
    $("modly-sets").replaceChildren(...setChoices($("modly-project").value));
    $("modly-set").value = current?.asset_set || (state.project === $("modly-project").value ? state.assetSet : "") || "";
    const category = current?.kind === "model" ? cats(current)[0] : "Other";
    $("modly-category").replaceChildren(...[...new Set([...info.categories.model, category])].map((value) => el("option", { value }, value)));
    $("modly-category").value = category;
    $("modly-name").value = image && current?.kind === "texture" ? current.name : "";
    $("modly-target").value = current?.source?.budget || (mode === "regenerate" ? Math.max(100, Math.min(current.triangles || 8000, 1000000)) : 8000);
    $("modly-status").textContent = "";
    pickModlyImage(supportedImage(image) ? image : null);
    dlg.showModal();
    if (!modlyImage && current?.kind === "model") api.references(current.id).then((refs) => {
      if (dlg.open && modlyContext === context && !modlyImage) pickModlyImage(refs.find(supportedImage) || null);
    }).catch(() => {});
  }

  async function generateWithModly(event) {
    event.preventDefault();
    if (!modlyImage || modlyJob?.status === "running") return;
    const options = {
      ...modlyContext,
      image: modlyImage, name: $("modly-name").value.trim(), project: $("modly-project").value.trim(),
      asset_set: $("modly-set").value.trim(), category: $("modly-category").value, target: $("modly-target").valueAsNumber,
    };
    const targetAsset = lib.assets.find((asset) => asset.id === options.assetId);
    const job = modlyJob = { options, form: modlyContext, name: targetAsset?.name || options.name, status: "running", message: "Starting Modly" };
    $("dlg-modly").close();
    renderModlyJobStatus();
    renderGrid();
    try {
      const asset = await api.modlyGenerate(options);
      Object.assign(job, { status: "done", asset, name: asset.name, message: "Ready · " + fmt.format(asset.triangles) + " triangles" });
      await reload().catch((error) => { renderGrid(); say(error.message); });
      const current = selectedAsset();
      if (current?.id === asset.id && state.view !== "modly-library") {
        if (!state.media) renderPreview(current);
        renderMedia(current);
      }
    } catch (error) {
      Object.assign(job, { status: "error", message: error.message });
      renderGrid();
    } finally {
      renderModlyJobStatus();
    }
  }

  function setModlyProgress(bar) {
    if (Number.isFinite(modlyJob?.progress)) bar.value = modlyJob.progress;
    else bar.removeAttribute("value");
  }

  function renderModlyJobStatus() {
    const job = modlyJob;
    const running = job?.status === "running";
    $("btn-modly").disabled = running;
    $("modly-job").hidden = !job;
    $("modly-job-name").textContent = job?.name || "Modly";
    $("modly-job-message").textContent = job?.message || "";
    $("modly-job-bar").hidden = !running;
    setModlyProgress($("modly-job-bar"));
    const action = $("modly-job-action");
    action.hidden = running || !job;
    action.textContent = job?.status === "error" ? "Retry…" : "Show model";
    for (const indicator of $("grid").querySelectorAll(".modly-card-progress")) {
      indicator.title = job?.message || "";
      setModlyProgress(indicator.firstElementChild);
    }
  }

  function showModlyJobResult() {
    const job = modlyJob;
    if (job?.status === "error") {
      // The form still holds this run's settings unless another setup has replaced them.
      if (job.form !== modlyContext) {
        const asset = lib.assets.find((item) => item.id === job.options.assetId);
        if (job.options.assetId && !asset) return;
        openModly({ mode: job.options.mode, asset, image: job.options.image });
        $("modly-name").value = job.options.name;
        $("modly-project").value = job.options.project;
        $("modly-sets").replaceChildren(...setChoices(job.options.project));
        $("modly-set").value = job.options.asset_set;
        $("modly-category").value = job.options.category;
        $("modly-target").value = job.options.target;
      } else $("dlg-modly").showModal();
      pickResumeMesh(job.resumeMesh || job.options.resumeMesh, job.shapeRunId || job.options.shapeRunId);
      $("modly-status").textContent = job.message;
    } else if (job?.asset) {
      $("query").value = "";
      $("tris-filter").value = "";
      setFilter({ project: job.asset.project, assetSet: job.asset.asset_set || "" });
      select(job.asset.id);
    }
  }

  function confirmClearLibrary() {
    const dlg = $("dlg-source");
    $("src-title").textContent = "Clear the whole library?";
    $("src-text").textContent = "All " + lib.assets.length + " assets and every source are removed from the catalog, so you can import new folders from scratch.";
    $("src-ok").textContent = "Clear library";
    dlg.returnValue = "";
    dlg.showModal();
    dlg.onclose = async () => {
      if (dlg.returnValue !== "ok") return;
      const r = await call(api.clearLibrary);
      setFilter({});
      say("Library cleared (" + r.removed + " assets). Use + Import to choose where models are read from.");
      await reload();
    };
  }

  function renderChips() {
    const chips = [];
    if (state.project) chips.push(["Project: " + state.project, { project: "" }]);
    if (state.assetSet) chips.push([state.assetSet, { assetSet: "" }]);
    if (state.source) chips.push(["Source: " + (state.sourcePath ? base(state.sourcePath) : state.source), { source: "", sourcePath: null }]);
    if (state.tag) chips.push(["#" + state.tag, { tag: "" }]);
    if (state.category) chips.push([state.category, { category: "" }]);
    $("chips").hidden = !chips.length;
    $("chips").replaceChildren(...chips.map(([label, patch]) =>
      el("button", { type: "button", onclick: () => { Object.assign(state, patch); renderAll(); } }, label + " ×")));
    const crumb = [state.view === "all" ? (state.kind ? (state.kind === "model" ? "Models" : "Textures") : "All assets") : $("views").querySelector('[aria-pressed="true"] span:not(.dot)')?.textContent || state.view];
    if (state.category) crumb.push(state.category);
    if (state.project) crumb.push(state.project);
    if (state.assetSet) crumb.push(state.assetSet);
    if (state.tag) crumb.push("#" + state.tag);
    $("crumb").textContent = crumb.join(" / ");
  }

  // ── Grid ──
  function modlyCardProgress() {
    const bar = el("progress", { max: 100, "aria-label": "Current Modly stage" });
    setModlyProgress(bar);
    return el("span", { class: "modly-card-progress", title: modlyJob.message }, bar);
  }

  function pendingModlyCard() {
    const { options, name } = modlyJob;
    const { words, tags, files } = queryParts();
    const hay = [name, options.category, options.project, options.asset_set].join(" ").toLowerCase();
    if (!["all", "models", "unapproved"].includes(state.view) || state.kind === "texture" ||
      (state.project && state.project !== options.project) || (state.category && state.category !== options.category) ||
      (state.assetSet && state.assetSet.toLowerCase() !== options.asset_set.toLowerCase()) ||
      state.source || state.tag || tags.length || files.length || !words.every((word) => hay.includes(word))) return null;
    return el("article", { class: "card modly-pending-card" },
      el("div", { class: "thumb model" }, el("img", { src: toUrl(options.image), alt: "" }), modlyCardProgress()),
      el("div", { class: "card-body" }, el("span", { class: "card-name", title: name }, name),
        el("span", { class: "card-sub" }, "Generating with Modly")));
  }

  function card(a, generating) {
    const src = thumbUrl(a);
    const d = decision(a);
    const sub = a.kind === "model" ? (a.triangles ? fmt.format(a.triangles) + " tris · " : "") + cats(a).join(", ") : cats(a).join(", ") + " · " + Object.keys(a.maps || {}).length + " maps";
    const node = el("button", { class: "card", type: "button", "aria-selected": String(!selectingAssets && a.id === state.selected),
      "aria-pressed": selectingAssets ? String(assetSelection.has(a.id)) : undefined, dataset: { id: a.id },
      onclick: (event) => {
        const modifier = event.ctrlKey || event.metaKey;
        if (!selectingAssets && modifier) {
          if (state.selected !== a.id && results().some((x) => x.id === state.selected)) assetSelection.add(state.selected);
          assetSelection.add(a.id);
          selectingAssets = ctrlSelection = true;
          renderGrid();
          return;
        }
        if (!selectingAssets || (ctrlSelection && !modifier)) {
          if (ctrlSelection) {
            selectingAssets = ctrlSelection = false;
            assetSelection.clear();
            renderGrid();
          }
          return select(a.id);
        }
        if (assetSelection.has(a.id)) assetSelection.delete(a.id);
        else assetSelection.add(a.id);
        event.currentTarget.setAttribute("aria-pressed", String(assetSelection.has(a.id)));
        renderSelectionBar();
      } },
      el("div", { class: "thumb " + a.kind },
        src ? el("img", { src, alt: "", loading: "lazy", decoding: "async" }) : el("span", { class: "ph" }, a.kind === "model" ? "rendering…" : "loading…"),
        d !== "unreviewed" || needsFix(a) ? el("span", { class: "badge " + d }, needsFix(a) && d === "unreviewed" ? "Flagged" : DECISION_LABEL[d]) : null,
        a.group ? el("span", { class: "badge group", title: "Linked variants" }, "×" + groupOf(a).length) : null,
        generating ? modlyCardProgress() : null),
      el("div", { class: "card-body" }, el("span", { class: "card-name", title: a.name }, a.name), el("span", { class: "card-sub" }, sub)));
    return node;
  }

  function renderGrid() {
    const showRequests = state.view === "requests";
    const showModly = state.view === "modly-library";
    $("catalog-toolbar").hidden = showModly;
    $("modly-library-view").hidden = !showModly;
    $("grid-wrap").hidden = showRequests || showModly;
    $("requests-view").hidden = !showRequests;
    renderSelectionBar();
    if (showModly) { renderModlyLibrary(); return; }
    if (showRequests) { renderRequests(); $("count").textContent = ""; return; }
    const list = results();
    $("count").textContent = fmt.format(list.length);
    const displayed = list.slice(0, state.limit);
    const running = modlyJob?.status === "running";
    const target = running && lib.assets.find((asset) => asset.id === modlyJob.options.assetId);
    const activeCard = target && (displayed.find((asset) => asset.id === target.id) ||
      (target.group && displayed.find((asset) => asset.group === target.group)));
    const cards = displayed.map((asset) => card(asset, asset === activeCard));
    if (running && modlyJob.options.mode === "generate") {
      const pending = pendingModlyCard();
      if (pending) cards.unshift(pending);
    }
    if (list.length > state.limit) cards.push(el("button", { class: "card", type: "button", onclick: () => { state.limit += PAGE; renderGrid(); } },
      el("div", { class: "thumb" }, el("span", { class: "ph" }, "Show " + Math.min(PAGE, list.length - state.limit) + " more"))));
    $("grid").replaceChildren(...cards);
    if (!lib.assets.length) say(lib.hidden_count
      ? "No source is ticked. Tick a folder under Sources to show its models, or use + Import to add a new folder."
      : "The library is empty. Use + Import to add a folder of models or textures.");
  }

  function renderSelectionBar() {
    $("selection-bar").hidden = ["requests", "modly-library"].includes(state.view);
    $("select-assets").setAttribute("aria-pressed", String(selectingAssets));
    $("select-assets").textContent = selectingAssets ? "Done selecting" : "Select assets";
    $("select-results").hidden = !selectingAssets;
    $("series-assign").hidden = !selectingAssets;
    $("series-assign").disabled = !assetSelection.size;
    $("delete-selected").hidden = !selectingAssets;
    $("delete-selected").disabled = !assetSelection.size;
    $("approve-selected").hidden = !selectingAssets;
    $("approve-selected").disabled = !assetSelection.size || approvingAssets;
    $("selection-count").hidden = !selectingAssets;
    $("selection-count").textContent = fmt.format(assetSelection.size) + " selected";
  }

  function renderModlyLibrary() {
    const { root, models, selected, missing, busy } = modlyLibrary;
    $("modly-library-folder").hidden = !root;
    $("modly-library-folder").textContent = root || "";
    $("modly-library-query").hidden = !root;
    $("modly-library-choose").disabled = busy;
    $("modly-library-refresh").disabled = !root || busy;
    const query = $("modly-library-query").value.trim().toLowerCase();
    const filtered = query ? models.filter((model) => model.relative.toLowerCase().includes(query)) : models;
    modlyThumbnailObserver?.disconnect();
    modlyThumbnailQueue.clear();
    const rows = filtered.slice(0, modlyLibrary.limit).map((model) => el("button", {
      type: "button", class: "modly-library-row", "aria-pressed": String(selected?.file === model.file), disabled: busy,
      onclick: () => previewModlyModel(model),
    }, modlyThumbnail(model), el("span", { class: "modly-library-model-name" }, base(model.file)),
    el("span", { class: "hint" }, bytes(model.size)), el("small", { class: "hint" }, model.relative)));
    if (filtered.length > rows.length) rows.push(el("button", { type: "button",
      onclick: () => { modlyLibrary.limit += 150; renderModlyLibrary(); } }, "Show more models"));
    $("modly-library-models").replaceChildren(...rows);
    $("modly-library-status").textContent = busy ? "Reading model folder…" : missing ? "The folder is unavailable." : !root
      ? "Choose a Modly output folder to review its GLB files."
      : filtered.length ? fmt.format(filtered.length) + " models to review" : "No matching models to review.";
  }

  function modlyThumbnail(model) {
    const tile = el("span", { class: "modly-library-thumb", "aria-hidden": "true" }, "3D");
    const key = model.file + "\0" + model.file_stamp;
    const showModel = () => {
      tile.textContent = "3D";
      const cached = modlyThumbnailCache.get(key);
      if (cached) tile.replaceChildren(el("img", { src: cached, alt: "" }));
      if (modlyThumbnailCache.has(key)) return;
      modlyThumbnailRows.set(tile, { model, key });
      modlyThumbnailObserver ||= new IntersectionObserver((entries) => {
        for (const { target, isIntersecting } of entries) {
          if (isIntersecting && target.isConnected) modlyThumbnailQueue.add(target);
          else modlyThumbnailQueue.delete(target);
        }
        renderModlyThumbnails();
      }, { root: $("modly-library-models"), rootMargin: "160px" });
      modlyThumbnailObserver.observe(tile);
    };
    if (model.source_image) {
      const src = toUrl(model.source_image) + "?v=" + encodeURIComponent(model.source_image_stamp);
      tile.replaceChildren(el("img", { src, alt: "", loading: "lazy", onerror: showModel }));
    } else showModel();
    return tile;
  }

  async function renderModlyThumbnails() {
    if (renderingModlyThumbnail) return;
    renderingModlyThumbnail = true;
    try {
      while (modlyThumbnailQueue.size && state.view === "modly-library") {
        const tile = modlyThumbnailQueue.values().next().value;
        modlyThumbnailQueue.delete(tile);
        modlyThumbnailObserver.unobserve(tile);
        if (!tile.isConnected) continue;
        const { model, key } = modlyThumbnailRows.get(tile);
        if (!modlyThumbnailCache.has(key)) {
          let preview = null;
          try { preview = URL.createObjectURL(await thumbForModel({ ...model, preview_token: model.file_stamp }, $("modly-thumb-stage"))); }
          catch { /* Leave the model icon if the GLB cannot be rendered. */ }
          modlyThumbnailCache.set(key, preview);
          if (modlyThumbnailCache.size > 200) {
            const [oldKey, oldPreview] = modlyThumbnailCache.entries().next().value;
            if (oldPreview) URL.revokeObjectURL(oldPreview);
            modlyThumbnailCache.delete(oldKey);
          }
        }
        const preview = modlyThumbnailCache.get(key);
        if (preview && tile.isConnected) tile.replaceChildren(el("img", { src: preview, alt: "" }));
      }
    } finally { renderingModlyThumbnail = false; }
  }

  async function refreshModlyLibrary(choose = false) {
    if (modlyLibrary.busy) return;
    modlyLibrary.busy = true;
    renderModlyLibrary();
    let errorMessage = "";
    try {
      const result = await (choose ? api.chooseModlyLibrary() : api.listModlyLibrary());
      if (result) {
        const selected = modlyLibrary.selected;
        if (choose || (selected && !result.models.some((a) => a.file === selected.file && a.file_stamp === selected.file_stamp))) {
          clearModlyPreview();
        }
        Object.assign(modlyLibrary, { ...result, missing: !!result.missing, limit: 150 });
        if (choose) $("modly-library-query").value = "";
      }
    } catch (error) { errorMessage = error.message; }
    finally {
      modlyLibrary.busy = false;
      renderModlyLibrary();
      renderSidebar();
      if (errorMessage) $("modly-library-status").textContent = errorMessage;
    }
  }

  function clearModlyPreview() {
    modlyLibrary.ticket++;
    modlyLibrary.selected = modlyLibrary.details = null;
    showModlyReference(null);
    $("modly-library-preview").replaceChildren();
    $("modly-library-empty").hidden = false;
    $("modly-library-details").hidden = true;
  }

  function showModlyReference(file, expected) {
    modlyLibrary.sourceImage = file;
    const thumb = $("modly-library-source-thumb");
    const label = $("modly-library-source-name");
    label.textContent = file ? base(file) : expected ? "Could not find " + base(expected) : "No source image found";
    label.title = file || "";
    thumb.hidden = !file;
    if (file) thumb.src = toUrl(file);
    else thumb.removeAttribute("src");
  }

  function renderModlyDestinations(defaultProject = false) {
    const projects = [...new Set(lib.assets.map((a) => a.project).filter(Boolean))].sort();
    $("modly-library-projects").replaceChildren(...projects.map((value) => el("option", { value })));
    const project = $("modly-library-project");
    if (defaultProject && !project.value) project.value = (projects.includes("Mindflower") ? "Mindflower" : projects[0]) || "Unsorted";
    $("modly-library-series-list").replaceChildren(...setChoices(project.value.trim()));
  }

  async function previewModlyModel(model) {
    const ticket = ++modlyLibrary.ticket;
    modlyLibrary.selected = model;
    modlyLibrary.details = null;
    $("modly-library-empty").hidden = true;
    $("modly-library-details").hidden = false;
    $("modly-library-approve").disabled = true;
    $("modly-library-pick-image").disabled = true;
    $("modly-library-name").value = model.name;
    $("modly-library-tags").value = "";
    $("modly-library-review-status").textContent = "";
    $("modly-library-stats").textContent = "Reading GLB…";
    $("modly-library-preview").replaceChildren();
    showModlyReference(null);
    $("modly-library-category").replaceChildren(...info.categories.model.map((category) => el("option", { value: category }, category)));
    renderModlyDestinations(true);
    renderModlyLibrary();
    try {
      const item = await api.inspectModlyLibraryModel(model.file);
      if (ticket !== modlyLibrary.ticket) return;
      modlyLibrary.details = item;
      showModlyReference(item.source_images[0] || null, item.expected_image);
      $("modly-library-pick-image").disabled = false;
      $("modly-library-preview").replaceChildren(modelViewer(toUrl(item.file) + "?v=" + encodeURIComponent(item.file_stamp), { alt: model.name }));
      $("modly-library-category").value = item.category;
      const sizes = [...new Set(item.textures.filter((t) => t.width && t.height).map((t) => t.width + "×" + t.height))];
      $("modly-library-stats").textContent = [fmt.format(item.triangles) + " triangles",
        item.images ? item.images + " textures" + (sizes.length ? " · " + sizes.join(", ") : "") : "No textures",
        item.rigged ? "Rigged" : ""].filter(Boolean).join(" · ");
      $("modly-library-approve").disabled = false;
    } catch (error) {
      if (ticket !== modlyLibrary.ticket) return;
      $("modly-library-preview").replaceChildren();
      $("modly-library-stats").textContent = error.message;
    }
  }

  async function approveModlyModel(event) {
    event.preventDefault();
    const item = modlyLibrary.details;
    if (!item || modlyLibrary.busy) return;
    const options = { file: item.file, size: item.size, file_stamp: item.file_stamp, name: $("modly-library-name").value,
      project: $("modly-library-project").value, asset_set: $("modly-library-series").value,
      category: $("modly-library-category").value, source_image: modlyLibrary.sourceImage,
      tags: $("modly-library-tags").value.split(",").map((tag) => tag.trim()).filter(Boolean) };
    const approve = $("modly-library-approve");
    const status = $("modly-library-review-status");
    approve.disabled = modlyLibrary.busy = true;
    renderModlyLibrary();
    try {
      const asset = await api.approveModlyLibraryModel(options);
      modlyLibrary.models = modlyLibrary.models.filter((a) => a.file !== modlyLibrary.selected?.file && a.file !== item.file);
      clearModlyPreview();
      await reload();
      say("Added " + base(asset.file) + " to " + asset.project + ".");
    } catch (error) {
      status.textContent = error.message;
      approve.disabled = !modlyLibrary.details;
    } finally {
      modlyLibrary.busy = false;
      renderModlyLibrary();
    }
  }

  function openSeries() {
    const assets = lib.assets.filter((a) => assetSelection.has(a.id));
    if (!assets.length) return;
    const project = assets[0].project;
    if (assets.some((a) => a.project !== project)) {
      say("Select assets from one project to assign a series.");
      return;
    }
    $("series-names").replaceChildren(...setChoices(project));
    $("series-name").value = assets.every((a) => a.asset_set === assets[0].asset_set) ? assets[0].asset_set || "" : "";
    $("series-summary").textContent = project + " · " + fmt.format(assets.length) + " selected assets";
    $("series-status").textContent = "";
    $("dlg-series").showModal();
  }

  function seriesDone(result) {
    return result.asset_set
      ? "Organized " + result.assets.length + " assets in " + result.folder
      : "Cleared the asset series and reorganized the files.";
  }

  function variantName(a) {
    return a.rigged ? a.name.replace(/\s+\(?rigged\)?$/i, "") + " (Rigged)" : a.name;
  }

  function deleteSelected() {
    openDelete(lib.assets.filter((a) => assetSelection.has(a.id)));
  }

  function openDelete(selected, allowWholeGroup = false) {
    const dlg = $("dlg-delete");
    if (!selected.length || dlg.open) return;
    const members = allowWholeGroup && selected.length === 1 ? groupOf(selected[0]) : [];
    const scope = $("del-scope"), status = $("del-status"), confirm = $("del-confirm");
    const trash = $("del-trash"), list = $("del-files");
    let targets = selected, files = [], ticket = 0, deleting = false;

    function draw() {
      const preview = ++ticket;
      files = [];
      $("del-list").replaceChildren(...targets.map((a) => el("li", {}, variantName(a) + " · " + base(a.file))));
      confirm.textContent = targets.length === 1 ? "Delete entry" : "Delete " + targets.length + " entries";
      confirm.disabled = trash.checked;
      list.hidden = !trash.checked;
      list.replaceChildren();
      status.hidden = !trash.checked;
      status.textContent = trash.checked ? "Checking files…" : "";
      if (!trash.checked) return;
      api.previewDeleteAssets(targets.map((a) => a.id)).then((result) => {
        if (!dlg.open || preview !== ticket) return;
        files = result;
        list.replaceChildren(...files.map((file) => el("li", {}, file)));
        status.hidden = !!files.length;
        status.textContent = files.length ? "" : "No files can be moved to the Recycle Bin.";
        confirm.disabled = false;
      }).catch((error) => {
        if (dlg.open && preview === ticket) status.textContent = error.message;
      });
    }

    scope.hidden = members.length < 2;
    scope.replaceChildren(...(members.length < 2 ? [] : [
      el("label", {}, el("input", { type: "radio", name: "del-scope", checked: true,
        onchange: () => { targets = selected; draw(); } }), "Only " + variantName(selected[0])),
      el("label", {}, el("input", { type: "radio", name: "del-scope",
        onchange: () => { targets = members; draw(); } }), "All " + members.length + " linked variants"),
    ]));
    trash.checked = false;
    trash.disabled = false;
    trash.onchange = draw;
    $("del-cancel").disabled = false;
    dlg.addEventListener("close", () => { ticket++; }, { once: true });
    dlg.oncancel = (event) => { if (deleting) event.preventDefault(); };
    $("delete-form").onsubmit = async (event) => {
      event.preventDefault();
      if (deleting) return;
      if (event.submitter === $("del-cancel")) { dlg.close(); return; }
      if (confirm.disabled) return;
      deleting = true;
      confirm.disabled = trash.disabled = $("del-cancel").disabled = true;
      scope.querySelectorAll("input").forEach((input) => { input.disabled = true; });
      status.hidden = false;
      status.textContent = "Removing catalog entries…";
      try {
        const active = selectedAsset();
        const alternatives = active?.group ? groupOf(active).filter((a) => a.id !== active.id).map((a) => a.id) : [];
        const result = await api.deleteAssets(targets.map((a) => a.id), trash.checked ? files : []);
        for (const id of result.removed) assetSelection.delete(id);
        if (result.removed.includes(state.selected)) {
          state.selected = null;
          state.media = null;
        }
        if (!assetSelection.size) selectingAssets = ctrlSelection = false;
        dlg.close();
        await reload();
        if (!state.selected) {
          const survivor = alternatives.find((id) => lib.assets.some((a) => a.id === id));
          if (survivor) select(survivor);
        }
        let message = "Removed " + result.removed.length + (result.removed.length === 1 ? " catalog entry." : " catalog entries.");
        if (result.trashed.length) message += " Moved " + result.trashed.length + " files to the Recycle Bin.";
        if (result.failed.length) message += " Could not recycle " + result.failed.length + " files. " + result.failed[0].error;
        say(message);
      } catch (error) {
        if (dlg.open) {
          status.textContent = error.message;
          confirm.disabled = trash.disabled = $("del-cancel").disabled = false;
          scope.querySelectorAll("input").forEach((input) => { input.disabled = false; });
        } else say(error.message);
      } finally { deleting = false; }
    };
    dlg.showModal();
    draw();
  }

  function renderRequests() {
    const reqs = lib.requests.slice().reverse();
    const head = el("div", { class: "review-foot", style: "margin-bottom:12px" },
      el("button", { class: "primary", type: "button", onclick: () => openRequestDialog(null) }, "+ New request"),
      el("span", { class: "hint" }, "Requests are work for agents: make a missing asset or a fixed version of a broken one."));
    const items = reqs.map((r) => el("div", { class: "req" },
      el("h3", {}, (r.kind === "model" ? "Model" : "Texture") + (r.name ? ": " + r.name : "") + (r.replaces ? " (replaces " + r.replaces + ")" : "")),
      el("span", { class: "status " + r.status }, r.status.replace("_", " ")),
      promptDisclosure(r.prompt),
      r.max_triangles || r.note ? el("p", {}, [r.max_triangles ? fmt.format(r.max_triangles) + " triangles" : "", r.note].filter(Boolean).join(" · ")) : null,
      el("div", { class: "actions" },
        r.result_asset ? el("button", { type: "button", onclick: () => { setFilter({}); select(r.result_asset); } }, "Open result") : null,
        r.status === "open" || r.status === "in_progress"
          ? el("button", { type: "button", onclick: async () => { await call(api.updateRequest, r.id, { status: "cancelled" }); reload(); } }, "Cancel")
          : el("button", { type: "button", onclick: async () => { await call(api.updateRequest, r.id, { status: "open" }); reload(); } }, "Reopen")),
      el("p", { class: "hint" }, "By " + r.by + " · " + String(r.created).slice(0, 16).replace("T", " "))));
    $("requests-view").replaceChildren(head, ...(items.length ? items : [el("p", { class: "hint" }, "No requests yet.")]));
  }

  // ── Inspector ──
  function select(id) {
    if (reviewDirty) flushReview();
    state.selected = id;
    state.mapView = "sphere";
    state.media = null;
    for (const c of $("grid").querySelectorAll(".card")) c.setAttribute("aria-selected", String(c.dataset.id === id));
    renderInspector(true);
  }

  function renderInspector(resetPreview) {
    const showModly = state.view === "modly-library";
    $("modly-library-inspector").hidden = !showModly;
    if (showModly) {
      $("insp-empty").hidden = $("insp").hidden = true;
      return;
    }
    const a = selectedAsset();
    $("insp-empty").hidden = !!a;
    $("insp").hidden = !a;
    if (!a) return;
    $("insp-kind").textContent = a.kind;
    $("insp-kind").className = "kind-badge " + a.kind;
    $("act-clean").hidden = !(a.kind === "model" && /\.glb$/i.test(a.file));
    $("act-regenerate-modly").hidden = $("act-refresh-thumbnail").hidden = a.kind !== "model";
    $("act-delete").textContent = a.group ? "Delete this variant…" : "Delete asset…";
    if (document.activeElement !== $("insp-name")) {
      $("insp-name").value = a.name;
      $("insp-name").dataset.id = a.id;
    }
    if (document.activeElement !== $("insp-set")) $("insp-set").value = a.asset_set || "";
    $("set-names").replaceChildren(...setChoices(a.project));
    renderCategories(a);
    renderDupBanner(a);
    if (resetPreview) renderPreview(a);
    else $("act-generate-image").hidden = !supportedImage(previewImage(a));
    renderMaps(a);
    renderPbrControls(a);
    renderTags(a);
    renderMeta(a);
    if (resetPreview || !reviewDirty) renderReview(a);
    renderVariants(a);
    if (resetPreview) renderMedia(a);
  }

  // ── "Made from & versions": current model, source/reference images, older versions ──
  async function renderMedia(a) {
    const strip = $("media");
    const items = [];
    if (a.kind === "model") {
      items.push({ type: "model", file: a.file, label: "Current" + (a.triangles ? " · " + fmt.format(a.triangles) : ""), thumb: thumbUrl(a) });
      (a.versions || []).forEach((v, i) => items.push({ type: "model", file: v.file, version: i,
        label: "v" + (i + 1) + " · " + String(v.replaced).slice(0, 10), title: "Earlier version, replaced " + String(v.replaced).slice(0, 10) + (v.note ? " — " + v.note : "") + (v.review?.decision ? " · was " + DECISION_LABEL[v.review.decision] : "") }));
      let refs = [];
      try { refs = await api.references(a.id); } catch { /* none */ }
      if (state.selected !== a.id) return;
      for (const r of refs) items.push({ type: "image", file: r, label: base(r).replace(/\.[a-z]+$/i, "").replace(/^.*?_(front|back|left|right|top|bottom|side|input|source|front45|rear45)$/i, "$1") || "source", title: r, thumb: toUrl(r) });
    } else {
      (a.versions || []).forEach((v, i) => items.push({ type: "image", file: v.file, version: i, label: "v" + (i + 1), thumb: toUrl(v.file), title: v.file }));
    }
    $("media-wrap").hidden = items.length < 2;
    strip.replaceChildren(...items.map((it) => {
      const pressed = state.media ? state.media.file === it.file : it.label.startsWith("Current");
      const b = el("button", { type: "button", title: it.title || it.label, "aria-pressed": String(pressed),
        onclick: () => { state.media = it; renderPreview(a); renderMedia(a); } },
        it.thumb ? el("img", { src: it.thumb, alt: "", loading: "lazy" }) : el("span", { class: "ph3d" }, "3D"),
        el("span", {}, it.label));
      return b;
    }));
    const m = state.media;
    if (m && m.version !== undefined) {
      strip.append(el("button", { type: "button", class: "small", style: "width:auto;align-self:center;padding:4px 8px",
        title: "Make this earlier version the current one", onclick: async () => {
          await call(api.restoreVersion, a.id, m.version); state.media = null; say("Restored the earlier version of " + a.name + "."); await reload(); renderInspector(true);
        } }, el("span", {}, "Restore this version")));
    }
  }

  // ── Linked variants ──
  function renderVariants(a) {
    const members = groupOf(a);
    const others = members.filter((x) => x.id !== a.id);
    $("variants-label").textContent = others.length ? "Variants of the same model (" + members.length + ")" : "Variants of the same model";
    $("act-unlink").hidden = !a.group;
    $("variants").replaceChildren(...(others.length ? members.map((x) => el("div", { class: "variant-row" },
      el("button", { type: "button", class: "variant" + (x.id === a.id ? " current" : ""),
        onclick: () => { if (x.id !== a.id) select(x.id); } },
        thumbUrl(x) ? el("img", { src: thumbUrl(x), alt: "" }) : el("span", { class: "ph" }),
        el("span", {}, el("span", { class: "v-name" }, variantName(x)),
          el("span", { class: "v-sub" }, (x.triangles ? fmt.format(x.triangles) + " tris · " : "") + base(x.file) + " · " + x.folder)),
        el("span", { class: "v-dec" }, approvedSibling(x) ? "Variant of approved" : DECISION_LABEL[decision(x)])),
      el("button", { type: "button", class: "small quiet", "aria-label": "Delete variant " + variantName(x) + ", " + base(x.file),
        onclick: () => openDelete([x]) }, "Delete…")))
      : [el("p", { class: "hint" }, "Not linked. Use “+ Link variant” to connect other versions of this " + a.kind + ".")]));
    const sib = approvedSibling(a);
    if (sib) $("variants").prepend(el("p", { class: "hint variant-settled" }, "“" + sib.name + "” in this group is approved, so this variant needs no review of its own. It stays out of Unapproved."));
  }

  function openLinkDialog(a) {
    const dlg = $("dlg-link");
    $("link-title").textContent = "Link variants of " + a.name;
    const chosen = new Set();
    const draw = () => {
      const q = $("link-query").value.toLowerCase().split(/\s+/).filter(Boolean);
      const stem = base(a.file).toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 3);
      const list = lib.assets.filter((x) => x.kind === a.kind && x.id !== a.id && (!a.group || x.group !== a.group))
        .map((x) => ({ x, score: stem.filter((w) => (x.name + " " + x.tags.join(" ")).toLowerCase().includes(w)).length }))
        .filter(({ x }) => q.every((w) => (x.name + " " + x.tags.join(" ") + " " + x.folder).toLowerCase().includes(w)))
        .sort((p, r) => r.score - p.score || p.x.name.localeCompare(r.x.name)).slice(0, 80);
      $("link-list").replaceChildren(...list.map(({ x }) => el("label", {},
        el("input", { type: "checkbox", checked: chosen.has(x.id), onchange: (e) => e.target.checked ? chosen.add(x.id) : chosen.delete(x.id) }),
        thumbUrl(x) ? el("img", { src: thumbUrl(x), alt: "" }) : el("span", { class: "ph" }),
        el("span", {}, x.name, el("br"), el("small", {}, (x.triangles ? fmt.format(x.triangles) + " tris · " : "") + x.folder + (x.group ? " · already in a group" : ""))))));
    };
    $("link-query").value = "";
    $("link-query").oninput = draw;
    draw();
    dlg.returnValue = "";
    dlg.showModal();
    dlg.onclose = async () => {
      if (dlg.returnValue !== "ok" || !chosen.size) return;
      await call(api.linkAssets, [a.id, ...chosen]);
      say("Linked " + (chosen.size + 1) + " variants.");
      await reload(); renderInspector(false);
    };
  }

  // ── 3D viewer with visible loading and error states (never a silent empty box) ──
  let gpuBroken = false;
  function webglWorks() {
    try { const c = document.createElement("canvas"); const g = c.getContext("webgl2") || c.getContext("webgl"); g?.getExtension("WEBGL_lose_context")?.loseContext(); return !!g; } catch { return false; }
  }
  function showGpuBanner(why) {
    gpuBroken = true;
    if (document.querySelector(".gpu-banner")) return;
    document.body.append(el("div", { class: "gpu-banner", role: "alert" },
      el("span", {}, "3D view stopped working (" + why + "). Restart Catalogisti to bring it back; your library is saved."),
      el("button", { type: "button", class: "primary", onclick: () => api.relaunch() }, "Restart now"),
      el("button", { type: "button", onclick: (e) => e.target.closest(".gpu-banner").remove() }, "Later")));
  }
  function modelViewer(src, attrs) {
    const mv = el("model-viewer", { src, "camera-controls": true, "auto-rotate": true, exposure: "1.05", "environment-image": "neutral", "interaction-prompt": "auto", ...attrs });
    const bar = el("i");
    const status = el("div", { class: "viewer-status" }, el("span", {}, "Loading model…"), el("div", { class: "bar" }, bar));
    const fail = (text) => {
      status.hidden = false; status.className = "viewer-status error";
      status.replaceChildren(el("span", {}, text), el("button", { type: "button", class: "small", onclick: () => { status.className = "viewer-status"; status.replaceChildren(el("span", {}, "Loading model…")); mv.src = ""; mv.src = src; } }, "Try again"));
    };
    mv.addEventListener("progress", (e) => { bar.style.width = Math.round((e.detail?.totalProgress || 0) * 100) + "%"; });
    mv.addEventListener("load", () => { status.hidden = true; });
    setTimeout(() => { if (mv.isConnected && !mv.loaded && status.className === "viewer-status") fail("The model has not appeared after 25 seconds. The 3D view may have stopped working: try again or restart Catalogisti."); }, 25000);
    mv.addEventListener("error", (e) => fail("Could not open this model" + (e.detail?.type === "loadfailure" ? " (file missing or damaged)" : "") + "."));
    if (gpuBroken || !webglWorks()) { fail("3D drawing is not available right now. Restart Catalogisti."); showGpuBanner("graphics unavailable"); }
    return el("div", { class: "viewer" }, mv, status);
  }

  function renderPreview(a) {
    const box = $("preview");
    disposeSphere(box);
    const m = state.media;
    $("act-generate-image").hidden = !supportedImage(previewImage(a));
    $("preview-caption").textContent = m && !(m.label || "").startsWith("Current") ? (m.type === "image" ? "Source image: " : "Earlier version: ") + base(m.file) : "";
    if (m && m.type === "image" && a.kind === "model") {
      box.replaceChildren(el("a", { href: "#", title: "Open in the default viewer", onclick: (e) => { e.preventDefault(); api.openFile(m.file); } },
        el("img", { src: toUrl(m.file), alt: "Source image" })));
    } else if (a.kind === "model") {
      const view = modelViewer(modelUrl(a, m?.file || a.file), { "shadow-intensity": "0.8", "interaction-prompt-threshold": "1500", alt: a.name });
      box.replaceChildren(view);
      // No current thumbnail yet: take it from this preview as soon as the model is shown.
      const mv = view.querySelector("model-viewer");
      if (!m && (!a.thumbnail || a.thumb_mtime !== a.mtime || (a.thumb_ver || 1) < THUMB_VER)) mv.addEventListener("load", () => thumbFromPreview(a, mv), { once: true });
    } else if (!m && (state.mapView === "sphere" || state.mapView === "tile")) {
      mountSphere(box, a, state.mapView);
    } else {
      const file = m?.file || (a.maps || {})[state.mapView] || a.file;
      box.replaceChildren(el("a", { href: "#", title: "Open in the default viewer", onclick: (e) => { e.preventDefault(); api.openFile(file); } },
        el("img", { src: toUrl(file), alt: a.name })));
    }
  }

  // ── Material ball for textures (three.js): height map displaces the surface so relief/parallax shows ──
  const spheres = new Map();
  function mountSphere(box, a, shape, depth) {
    spheres.get(box)?.dispose();
    spheres.delete(box);
    if (!window.CatalogistiSphere) { box.replaceChildren(el("p", { class: "hint" }, "3D preview unavailable")); return null; }
    const maps = Object.fromEntries(Object.entries(a.maps || {}).map(([k, v]) => [k, toUrl(v)]));
    const s = window.CatalogistiSphere.mount(box, maps, { shape, depth: depth ?? state.depth ?? 0.035 });
    spheres.set(box, s);
    return s;
  }
  function disposeSphere(box) { spheres.get(box)?.dispose(); spheres.delete(box); }

  function renderMaps(a) {
    const maps = a.kind === "texture" ? ["sphere", "tile", ...Object.keys(a.maps || {})] : [];
    const label = { sphere: "◍ Sphere", tile: "▭ Tile" };
    const items = maps.map((m) => el("button", { type: "button", "aria-pressed": String(m === state.mapView),
      onclick: () => { state.mapView = m; state.media = null; renderPreview(a); renderMaps(a); } }, label[m] || m));
    if (a.kind === "texture" && a.maps?.height && (state.mapView === "sphere" || state.mapView === "tile")) {
      items.push(el("label", { class: "depth" }, "Depth",
        el("input", { type: "range", min: "0", max: "0.12", step: "0.005", value: String(state.depth ?? 0.035),
          oninput: (e) => { state.depth = Number(e.target.value); spheres.get($("preview"))?.setDepth(state.depth); } })));
    }
    $("maps").replaceChildren(...items);
  }

  const PBR_LABELS = { surface: "Surface", object: "Object", metal: "Metal", foliage: "Foliage", skin: "Skin", cloth: "Cloth", hair: "Hair", liquid: "Liquid" };

  function renderPbrControls(asset) {
    const texture = asset?.kind === "texture";
    $("pbr-controls").hidden = !texture;
    if (!texture) return;
    const profile = $("pbr-material");
    if (profile.dataset.assetId !== asset.id) {
      profile.dataset.assetId = asset.id;
      profile.value = "";
    }
    const running = !!pbrRun?.running;
    const hasAlbedo = !!(asset.maps ? asset.maps.albedo : asset.file);
    const currentRun = pbrRun?.id === asset.id ? pbrRun : null;
    $("pbr-generate").disabled = running || !info.pbr.available || !hasAlbedo;
    $("pbr-folder").disabled = running;
    $("pbr-folder").title = info.pbr.folder;
    $("pbr-progress").hidden = !currentRun?.running;
    const status = $("pbr-status");
    status.textContent = currentRun?.message || (!info.pbr.available ? "Choose your AI PBR Creator folder." :
      !hasAlbedo ? "An albedo image is required." : asset.pbr ? "Last generated as " + PBR_LABELS[asset.pbr.material] : "");
    status.hidden = !status.textContent;
  }

  async function generatePbr() {
    const asset = selectedAsset();
    if (asset?.kind !== "texture" || pbrRun?.running) return;
    const run = pbrRun = { id: asset.id, running: true, message: "Generating with AI PBR Creator…" };
    renderPbrControls(asset);
    try {
      const { material, maps } = await api.generatePbr(asset.id, $("pbr-material").value);
      run.message = PBR_LABELS[material] + " · " + maps.join(", ");
      say("Generated " + maps.length + " PBR maps for " + asset.name + ".");
      await reload();
      const current = selectedAsset();
      if (current?.id === asset.id && state.view !== "modly-library") {
        if (!current.maps?.[state.mapView] && !["sphere", "tile"].includes(state.mapView)) state.mapView = "sphere";
        renderPreview(current);
        renderMaps(current);
      }
    } catch (error) {
      run.message = error.message;
      say(error.message);
    } finally {
      run.running = false;
      renderPbrControls(selectedAsset());
    }
  }

  function textureSummary(a) {
    const t = a.textures || [];
    if (!t.length) return a.embedded_images ? a.embedded_images + " embedded" : "none embedded";
    const sizes = new Map();
    for (const x of t) { const k = x.width ? x.width + "×" + x.height + " " + (x.mime || "").replace("image/", "").toUpperCase() : "unknown"; sizes.set(k, (sizes.get(k) || 0) + 1); }
    const total = t.reduce((n, x) => n + (x.bytes || 0), 0);
    const box = el("span", {}, [...sizes].map(([k, n]) => n + " × " + k).join(", ") + (total ? " · " + bytes(total) + " of the file" : ""));
    if (/\.glb$/i.test(a.file) && t.some((x) => x.width > 256)) box.append(" ", el("button", { type: "button", class: "small", onclick: () => openShrink(a) }, "Shrink…"));
    return box;
  }

  // ── Clean up: loose pieces, small holes, texture size — with a before/after preview ──
  function openClean(a) {
    const dlg = $("dlg-clean");
    $("clean-title").textContent = "Clean up: " + a.name;
    $("clean-before").replaceChildren(modelViewer(toUrl(a.file), { "shadow-intensity": "1", alt: "Original" }));
    $("clean-after").replaceChildren();
    $("clean-tex").replaceChildren(el("strong", {}, "Textures: "), textureSummary(a));
    const opts = () => ({ maxPercent: $("clean-loose").checked ? Number($("clean-pct").value) : 0, inside: $("clean-inside").checked,
      holePercent: $("clean-holes").checked ? Number($("clean-hole").value) : 0 });
    let timer, run = 0;
    const update = () => {
      $("clean-pct-out").textContent = $("clean-pct").value;
      $("clean-hole-out").textContent = $("clean-hole").value;
      $("clean-pct").disabled = $("clean-inside").disabled = !$("clean-loose").checked;
      $("clean-hole").disabled = !$("clean-holes").checked;
      $("clean-summary").textContent = "Checking…";
      clearTimeout(timer);
      timer = setTimeout(async () => {
        const my = ++run, o = opts();
        let s, p;
        try { s = await api.meshAnalyze(a.id, o); p = await api.meshPreview(a.id, o); } catch (e) { $("clean-summary").textContent = "⚠ " + e.message; return; }
        if (my !== run || !dlg.open) return;
        const lines = [fmt.format(s.triangles) + " triangles in " + fmt.format(s.pieces) + " separate piece(s)."];
        if (s.fragmented) lines.push("This mesh falls apart into many small bits, so nothing is removed automatically.");
        else if (o.maxPercent) lines.push(s.loose ? "Removes " + s.loose + " loose piece(s), " + fmt.format(s.looseTriangles) + " triangles." : "No loose floating pieces found.");
        if (o.holePercent) {
          if (!s.holes) lines.push("The surface is closed: there are no open edges to fill. Gaps you see are dark or transparent spots in the texture, or a tunnel through the shape, which filling cannot fix.");
          else {
            lines.push(p.filledHoles ? "Fills " + p.filledHoles + " small hole(s) with " + fmt.format(p.addedTriangles) + " triangles." : "No small holes that can be closed cleanly.");
            if (p.skippedHoles) lines.push(p.skippedHoles + " small hole(s) are too twisted to close cleanly and stay open.");
            if (s.holes > s.smallHoles) lines.push(s.holes - s.smallHoles + " larger opening(s) left open (raise the size slider to include them).");
          }
        }
        $("clean-summary").textContent = lines.join(" ");
        $("clean-summary").className = "clean-summary" + (s.fragmented ? " warn" : "");
        $("clean-ok").disabled = !p.changed;
        $("clean-after-cap").textContent = p.changed ? "After: red = removed, green = new fill" : "After: no change";
        $("clean-after").replaceChildren(modelViewer(toUrl(p.file || a.file), { "shadow-intensity": "1", alt: "Cleaned preview" }));
        syncViews($("clean-before").querySelector("model-viewer"), $("clean-after").querySelector("model-viewer"));
      }, 250);
    };
    for (const id of ["clean-loose", "clean-pct", "clean-inside", "clean-holes", "clean-hole"]) $(id).oninput = update;
    dlg.returnValue = "";
    dlg.showModal();
    update();
    dlg.onclose = async () => {
      run++;
      $("clean-before").replaceChildren(); $("clean-after").replaceChildren();
      if (dlg.returnValue !== "ok") return;
      const r = await call(api.meshClean, a.id, opts());
      say(r.changed ? "Cleaned " + a.name + ": " + [r.removedPieces ? r.removedPieces + " loose piece(s) removed" : "", r.filledHoles ? r.filledHoles + " hole(s) filled" : ""].filter(Boolean).join(", ") + ". The original is in the version history." : "Nothing to clean.");
      await reload(); renderInspector(true);
    };
  }

  // Turning either view turns the other, so before/after stay comparable.
  function syncViews(x, y) {
    if (!x || !y) return;
    const follow = (from, to) => from.addEventListener("camera-change", (e) => {
      if (e.detail?.source !== "user-interaction") return;
      x.autoRotate = y.autoRotate = false;
      const o = from.getCameraOrbit();
      to.cameraOrbit = o.theta + "rad " + o.phi + "rad " + o.radius + "m";
      to.fieldOfView = from.getFieldOfView() + "deg";
      to.cameraTarget = from.getCameraTarget().toString();
      to.jumpCameraToGoal();
    });
    follow(x, y); follow(y, x);
    x.autoRotate = y.autoRotate = false;
    y.cameraOrbit = x.cameraOrbit = "30deg 75deg auto";
  }

  function openShrink(a) {
    const dlg = $("dlg-shrink");
    const biggest = Math.max(...(a.textures || []).map((x) => Math.max(x.width || 0, x.height || 0)));
    $("shrink-text").textContent = a.name + ": " + textureSummary(a).textContent.replace(" Shrink…", "") + ". File " + bytes(a.size) + ".";
    $("shrink-size").replaceChildren(...[2048, 1024, 512, 256].filter((s) => s < biggest).map((s, i) => new Option(s + " px", String(s), i === 0, i === 0)));
    $("shrink-jpeg").checked = false;
    dlg.returnValue = "";
    dlg.showModal();
    dlg.onclose = async () => {
      if (dlg.returnValue !== "ok") return;
      say("Shrinking textures…");
      const r = await call(api.shrinkTextures, a.id, Number($("shrink-size").value), $("shrink-jpeg").checked);
      say(r.changed ? "Shrunk " + r.changed + " texture(s): " + bytes(r.before) + " → " + bytes(r.after) + ". The original stays in the version history." : "Nothing to shrink.");
      await reload(); renderInspector(true);
    };
  }

  // ── Large viewer with stats ──
  function openBigView(a) {
    const dlg = $("dlg-view");
    $("view-title").textContent = a.name;
    const stage = $("view-stage");
    disposeSphere(stage);
    if (a.kind === "model") {
      stage.replaceChildren(modelViewer(modelUrl(a, state.media?.type === "model" ? state.media.file : a.file), { "shadow-intensity": "1", "interaction-prompt-threshold": "800", alt: a.name }));
    } else {
      dlg.addEventListener("transitionend", () => {}, { once: true });
      requestAnimationFrame(() => mountSphere(stage, a, "sphere"));
    }
    const stats = el("dl", { class: "meta" });
    const add = (k, v) => { if (v !== undefined && v !== null && v !== "") stats.append(el("dt", {}, k), el("dd", {}, v)); };
    add("Kind", a.kind === "model" ? "3D model" : "Texture set");
    add("Categories", cats(a).join(", "));
    if (a.kind === "model") {
      add("Triangles", fmt.format(a.triangles || 0) + (a.source?.budget ? " (budget " + fmt.format(a.source.budget) + ")" : ""));
      if (a.bounds) add("Size (m)", a.bounds.map((x) => x.toFixed(2)).join(" × "));
      const summary = textureSummary(a);
      add("Textures", typeof summary === "string" ? summary : summary.textContent.replace(" Shrink…", ""));
    } else {
      add("Maps", Object.keys(a.maps || {}).join(", "));
      if (a.pixel_size) add("Pixels", a.pixel_size.join(" × "));
    }
    add("File size", a.size ? bytes(a.size) : "");
    add("Tags", (a.tags || []).map((t) => "#" + t).join(" "));
    add("Review", DECISION_LABEL[decision(a)] + ((a.review?.flags || []).length ? " · " + a.review.flags.map((f) => info.flags[f]).join("; ") : ""));
    if (a.review?.notes) add("Notes", a.review.notes);
    add("File", a.file);
    $("view-stats").replaceChildren(stats);
    dlg.showModal();
    dlg.onclose = () => { disposeSphere(stage); stage.replaceChildren(); };
  }

  function promptDisclosure(prompt) {
    if (!prompt) return null;
    return el("details", { class: "prompt-disclosure" },
      el("summary", { title: "Show or hide full prompt" }, el("span", { class: "prompt-first-line" }, prompt.replace(/\s+/g, " ").trim()),
        el("span", { class: "prompt-more", "aria-label": "Full prompt" }, "…")),
      el("p", {}, prompt));
  }

  function renderMeta(a) {
    const rows = [];
    const add = (k, v, cls) => { if (v !== undefined && v !== null && v !== "") rows.push(el("dt", {}, k), el("dd", { class: cls || "" }, v)); };
    if (a.kind === "model") {
      const budget = a.source?.budget;
      add("Triangles", fmt.format(a.triangles || 0) + (budget ? " / budget " + fmt.format(budget) : ""), budget && a.triangles > budget ? "over" : "");
      if (a.bounds) add("Size (m)", a.bounds.map((x) => x.toFixed(2)).join(" × "));
      const retexture = /\.glb$/i.test(a.file) ? el("button", { type: "button", class: "small",
        onclick: () => openModly({ mode: "retexture", asset: a, image: previewImage(a) }) }, "Retexture with Modly…") : null;
      add("Textures", el("span", {}, textureSummary(a), " ", retexture), a.embedded_images ? "" : "over");
      const maps = Object.entries(a.texture_files || {});
      if (maps.length) add("Exported maps", el("span", {}, ...maps.map(([name, file]) =>
        el("a", { href: "#", style: "display:block", onclick: (e) => { e.preventDefault(); api.showInFolder(file); } }, name))));
    } else {
      add("Maps", Object.keys(a.maps || {}).join(", "));
      if (a.pixel_size) add("Pixels", a.pixel_size.join(" × "));
    }
    add("Project", a.project + (a.folder && a.folder !== "." ? " / " + a.folder : ""));
    add("File", el("details", { class: "file-details" }, el("summary", {}, "Show paths"),
      [a.file, ...(a.locations || [])].map((file) => el("a", {
        href: "#", onclick: (e) => { e.preventDefault(); api.showInFolder(file); },
      }, file))));
    add("File size", a.size ? bytes(a.size) : "");
    if (a.source?.image) add("Source image", el("a", { href: "#", onclick: (e) => { e.preventDefault(); api.openFile(a.source.image); } }, a.source.image.split(/[\\/]/).pop()));
    if (a.source?.prompt) add("Prompt", promptDisclosure(a.source.prompt));
    if (a.source?.tool) add("Made with", a.source.tool);
    add("Added", String(a.created).slice(0, 10) + (a.added_by ? " by " + a.added_by : ""));
    if (a.review?.updated) add("Reviewed", String(a.review.updated).slice(0, 16).replace("T", " ") + (a.review.by ? " by " + a.review.by : ""));
    $("meta").replaceChildren(...rows);
  }

  // ── Tags with hover delete, + add and autocomplete ──
  function tagCounts(prefix) {
    const counts = new Map();
    for (const a of lib.assets) for (const t of a.tags || []) counts.set(t, (counts.get(t) || 0) + 1);
    const p = prefix.toLowerCase().replace(/^#+/, "");
    return [...counts.entries()]
      .filter(([t]) => !p || t.startsWith(p) || (p.length > 1 && t.includes(p)))
      .sort((x, y) => (p ? Number(!x[0].startsWith(p)) - Number(!y[0].startsWith(p)) : 0) || y[1] - x[1] || x[0].localeCompare(y[0]))
      .map(([tag, count]) => ({ tag, count }));
  }

  function normTag(t) { return t.trim().replace(/^#+/, "").toLowerCase().replace(/[^a-z0-9_\-& ]+/g, "").replace(/\s+/g, "-").slice(0, 40); }

  /**
   * Chip editor used for tags and categories: hover a chip for ×, "+" opens an input
   * that suggests existing values as you type (i → #iron, #item).
   */
  function chipEditor(box, { values, prefix = "", cls = "", noun, suggest, normalize, onAdd, onRemove }, keepOpen = false) {
    const chips = values.map((v) => el("span", { class: "tag " + cls }, prefix + v,
      el("button", { class: "x", type: "button", title: "Remove " + prefix + v, "aria-label": "Remove " + noun + " " + v, onclick: () => onRemove(v) }, "×")));
    const addBtn = el("button", { class: "tag-add", type: "button", title: "Add a " + noun, "aria-label": "Add " + noun }, "+");
    box.replaceChildren(...chips, addBtn);
    const reset = () => chipEditor(box, { values, prefix, cls, noun, suggest, normalize, onAdd, onRemove });
    const open = () => {
      const wrap = el("span", { class: "tag-input-wrap" });
      const input = el("input", { class: "tag-input", placeholder: "new " + noun + "…", "aria-label": "New " + noun, autocomplete: "off" });
      const list = el("div", { class: "suggest", role: "listbox", hidden: true });
      wrap.append(input, list);
      addBtn.replaceWith(wrap);
      input.focus();
      let options = [], active = -1;
      const draw = () => {
        const typed = normalize(input.value);
        options = suggest(typed).filter((o) => !values.some((v) => v.toLowerCase() === o.value.toLowerCase())).slice(0, 12);
        if (typed && !options.some((o) => o.value.toLowerCase() === typed.toLowerCase())) options.push({ value: typed, count: 0, isNew: true });
        active = options.length ? 0 : -1;
        list.hidden = !options.length;
        list.replaceChildren(...options.map((o, i) => el("button", { type: "button", role: "option", "aria-selected": String(i === active),
          onmousedown: (e) => { e.preventDefault(); commit(o.value); } }, prefix + o.value, el("span", {}, o.isNew ? "new" : String(o.count)))));
      };
      const highlight = () => [...list.children].forEach((b, i) => b.setAttribute("aria-selected", String(i === active)));
      const commit = (v) => { v = normalize(v); if (v) onAdd(v); else reset(); };
      input.addEventListener("input", draw);
      input.addEventListener("focus", draw);
      input.addEventListener("keydown", (e) => {
        if (e.key === "ArrowDown" && options.length) { e.preventDefault(); active = (active + 1) % options.length; highlight(); }
        else if (e.key === "ArrowUp" && options.length) { e.preventDefault(); active = (active - 1 + options.length) % options.length; highlight(); }
        else if (e.key === "Enter" || e.key === "Tab" || e.key === ",") {
          if (!input.value.trim()) { if (e.key === "Enter") reset(); return; }
          e.preventDefault(); commit(active >= 0 ? options[active].value : input.value);
        } else if (e.key === "Escape") { e.preventDefault(); reset(); }
      });
      input.addEventListener("blur", () => setTimeout(() => { if (wrap.isConnected) reset(); }, 120));
      draw();
    };
    addBtn.addEventListener("click", open);
    if (keepOpen) open();
  }

  function renderTags(a, keepOpen = false) {
    chipEditor($("tags"), {
      values: a.tags || [], prefix: "#", noun: "tag", normalize: normTag,
      suggest: (typed) => (typed ? tagCounts(typed) : []).map((o) => ({ value: o.tag, count: o.count })),
      onAdd: async (t) => { Object.assign(a, await call(api.editTags, a.id, [t], [])); renderTags(a, true); renderSidebar(); },
      onRemove: async (t) => { Object.assign(a, await call(api.editTags, a.id, [], [t])); renderTags(a); renderSidebar(); },
    }, keepOpen);
  }

  function categoryCounts(kind) {
    const counts = new Map(info.categories[kind].map((c) => [c, 0]));
    for (const x of lib.assets) if (x.kind === kind) for (const c of cats(x)) counts.set(c, (counts.get(c) || 0) + 1);
    return [...counts.entries()].map(([value, count]) => ({ value, count }));
  }

  function renderCategories(a, keepOpen = false) {
    chipEditor($("cats"), {
      values: cats(a), cls: "cat", noun: "category",
      normalize: (v) => v.trim().replace(/\s+/g, " ").slice(0, 40).replace(/^./, (c) => c.toUpperCase()),
      // Empty input lists every category, so the standard ones are one click away.
      suggest: (typed) => {
        const t = typed.toLowerCase();
        return categoryCounts(a.kind).filter((o) => !t || o.value.toLowerCase().startsWith(t) || (t.length > 1 && o.value.toLowerCase().includes(t)))
          .sort((x, y) => Number(!x.value.toLowerCase().startsWith(t)) - Number(!y.value.toLowerCase().startsWith(t)) || y.count - x.count);
      },
      onAdd: async (c) => { Object.assign(a, await call(api.editCategories, a.id, [c], [])); renderCategories(a); renderSidebar(); renderGrid(); },
      onRemove: async (c) => { Object.assign(a, await call(api.editCategories, a.id, [], [c])); renderCategories(a); renderSidebar(); renderGrid(); },
    }, keepOpen);
  }

  // ── Same name as another asset: merge identical copies, link different versions, or keep apart ──
  function renderDupBanner(a) {
    const box = $("dup-banner");
    const others = (a.possible_duplicate_of || []).map((id) => lib.assets.find((x) => x.id === id)).filter(Boolean);
    box.hidden = !others.length;
    if (!others.length) return;
    box.replaceChildren(el("strong", {}, "Same name already in the library"), ...others.map((o) => {
      const identical = a.size === o.size && (!a.sha256 || !o.sha256 || a.sha256 === o.sha256);
      return el("div", { class: "row" },
        el("span", {}, o.name + " — in " + base((o.file || "").replace(/[\\/][^\\/]*$/, "")) + (identical ? " (same file size, likely identical)" : " (different file)")),
        identical ? el("button", { type: "button", class: "small primary", onclick: () => resolveDup(a, o, "merge") }, "Merge: same model, other location") : null,
        el("button", { type: "button", class: "small", onclick: () => resolveDup(a, o, "link") }, "Link as variants"),
        el("button", { type: "button", class: "small", onclick: () => resolveDup(a, o, "keep") }, "Keep separate"),
        el("button", { type: "button", class: "small", onclick: () => select(o.id) }, "Open"));
    }));
  }

  async function resolveDup(a, o, action) {
    await call(api.resolveDuplicate, a.id, o.id, action);
    say(action === "merge" ? "Merged: " + o.name + " now lists both locations." : action === "link" ? "Linked as variants." : "Kept as separate assets.");
    await reload();
    select(action === "merge" ? o.id : a.id);
  }

  function openDupDialog(dups) {
    const dlg = $("dlg-dups");
    const choice = new Map();
    $("dups-list").replaceChildren(...dups.map((d) => {
      const best = d.matches.find((m) => m.identical) || d.matches[0];
      const action = best.identical ? "merge" : "link";
      choice.set(d.id, { into: best.id, action });
      const sel = el("select", { "aria-label": "What to do with " + d.name, onchange: (e) => { choice.get(d.id).action = e.target.value; } },
        ...(best.identical ? [new Option("Merge (same model, other location)", "merge", true, true)] : []),
        new Option("Link as variants", "link", !best.identical, !best.identical),
        new Option("Keep separate", "keep"), new Option("Decide later", "later"));
      return el("div", { class: "dup-row" },
        el("div", {}, el("strong", {}, d.name), el("small", {}, "New: " + d.file), el("small", {}, "Existing: " + best.file),
          el("small", { class: best.identical ? "same" : "diff" }, best.identical ? "Byte-identical file" : "Different file with the same name")),
        sel);
    }));
    dlg.returnValue = "";
    dlg.showModal();
    dlg.onclose = async () => {
      if (dlg.returnValue !== "ok") { say("Same-name assets are marked; open one to decide later."); return; }
      let n = 0;
      for (const [id, c] of choice) if (c.action !== "later") { await call(api.resolveDuplicate, id, c.into, c.action); n++; }
      say("Settled " + n + " same-name pair(s).");
      await reload();
    };
  }

  // ── Review ──
  // Review saves itself: decisions and flags at once, notes shortly after typing stops.
  let reviewDirty = false, reviewTimer = null, reviewFor = null;

  function renderReview(a) {
    const r = a.review || {};
    reviewFor = a.id;
    $("decision").replaceChildren(...info.decisions.map((d) => el("button", { type: "button", role: "radio", "aria-checked": String((r.decision || "unreviewed") === d),
      dataset: { d }, onclick: (e) => { for (const b of $("decision").children) b.setAttribute("aria-checked", String(b === e.currentTarget)); saveReviewSoon(0); } }, DECISION_LABEL[d])));
    $("flags").replaceChildren(...Object.entries(info.flags).map(([k, label]) => el("label", {},
      el("input", { type: "checkbox", value: k, checked: (r.flags || []).includes(k), onchange: () => saveReviewSoon(0) }), label)));
    $("notes").value = r.notes || "";
    setSaved(r.updated ? "Saved " + String(r.updated).slice(11, 16) : "Changes save automatically");
  }

  function setSaved(text, cls = "") { $("saved").textContent = text; $("saved").className = cls; }

  function saveReviewSoon(delay) {
    reviewDirty = true;
    setSaved("Saving…", "saving");
    clearTimeout(reviewTimer);
    reviewTimer = setTimeout(flushReview, delay);
  }

  async function flushReview() {
    clearTimeout(reviewTimer);
    if (!reviewDirty || !reviewFor) return;
    const a = lib.assets.find((x) => x.id === reviewFor);
    if (!a) { reviewDirty = false; return; }
    const d = $("decision").querySelector('[aria-checked="true"]')?.dataset.d || "unreviewed";
    const flags = [...$("flags").querySelectorAll("input:checked")].map((i) => i.value);
    reviewDirty = false;
    try {
      Object.assign(a, await api.setReview(a.id, { decision: d, flags, notes: $("notes").value }));
      setSaved("Saved ✓ " + new Date().toTimeString().slice(0, 5));
      renderSidebar(); renderGrid(); renderMeta(a);
    } catch (error) {
      reviewDirty = true;
      setSaved("Not saved: " + error.message, "error");
    }
  }

  // ── Dialogs and actions ──
  function openRequestDialog(asset) {
    const dlg = $("dlg-request");
    $("req-title").textContent = asset ? "Request a fixed version of " + asset.name : "Request a new asset";
    const notes = asset?.review?.notes ? " Problems: " + asset.review.notes : "";
    $("req-prompt").value = asset ? "Regenerate " + asset.name + " (" + cats(asset).join(", ") + ")." + notes : "";
    $("req-tris").value = asset?.source?.budget || asset?.triangles || "";
    dlg.returnValue = "";
    dlg.showModal();
    dlg.onclose = async () => {
      if (dlg.returnValue !== "ok" || !$("req-prompt").value.trim()) return;
      await call(api.createRequest, { kind: asset?.kind || "model", name: asset?.name || "", prompt: $("req-prompt").value.trim(),
        category: asset?.category, tags: asset?.tags, replaces: asset?.id || null, max_triangles: Number($("req-tris").value) || null });
      say("Request created. Agents see it with list_requests.");
      reload();
    };
  }

  function wire() {
    $("modly-library-choose").addEventListener("click", () => refreshModlyLibrary(true));
    $("modly-library-refresh").addEventListener("click", () => refreshModlyLibrary());
    $("modly-library-query").addEventListener("input", () => { modlyLibrary.limit = 150; renderModlyLibrary(); });
    $("modly-library-pick-image").addEventListener("click", async () => {
      if (!modlyLibrary.details || modlyLibrary.busy) return;
      const ticket = modlyLibrary.ticket;
      try {
        const file = await api.modlyPickImage();
        if (file && modlyLibrary.ticket === ticket) showModlyReference(file);
      } catch (error) {
        if (modlyLibrary.ticket === ticket) $("modly-library-review-status").textContent = error.message;
      }
    });
    $("modly-library-project").addEventListener("input", () => renderModlyDestinations());
    $("modly-library-approval").addEventListener("submit", approveModlyModel);
    $("btn-import").addEventListener("click", () => {
      const m = $("import-menu"); m.hidden = !m.hidden; $("btn-import").setAttribute("aria-expanded", String(!m.hidden));
    });
    document.addEventListener("click", (e) => { if (!e.target.closest("#import-menu, #btn-import")) $("import-menu").hidden = true; });
    for (const b of $("import-menu").querySelectorAll("button")) b.addEventListener("click", async () => {
      $("import-menu").hidden = true;
      const k = b.dataset.import;
      say("Importing…");
      let r;
      if (k === "files") r = await call(api.importFiles);
      else if (k === "texlib") r = await call(api.importTextureLibrary, info.textureLibrary || null);
      else r = await call(api.importFolder, k);
      if (r === null) { say(""); return; }
      const moved = r && r.relinked && (r.relinked.files || r.relinked.source_images) ? " Re-linked " + r.relinked.files + " moved file(s) and " + r.relinked.source_images + " source image(s)." : "";
      say((Array.isArray(r) ? "Added " + r.length + " file(s)." : "Added " + r.added + " asset(s)" + (r.skipped ? ", " + r.skipped + " already in the library." : ".")) + moved);
      await reload();
      if (r.duplicates?.length) openDupDialog(r.duplicates);
    });
    $("btn-mcp").addEventListener("click", () => {
      $("mcp-json").textContent = JSON.stringify(info.mcp, null, 2);
      $("mcp-data").textContent = "Library file: " + info.libraryFile + ". Needs Node.js on the PATH.";
      $("dlg-mcp").showModal();
    });
    $("mcp-copy").addEventListener("click", async () => { await api.copy($("mcp-json").textContent); $("mcp-copy").textContent = "Copied"; });
    $("mcp-close").addEventListener("click", () => $("dlg-mcp").close());
    $("btn-clear").addEventListener("click", confirmClearLibrary);
    $("btn-organize").addEventListener("click", openOrganize);
    $("org-sets-only").addEventListener("change", fillOrganize);
    $("btn-modly").addEventListener("click", () => openModly());
    $("btn-refresh").addEventListener("click", async () => {
      $("btn-refresh").disabled = true;
      say("Refreshing model sources…");
      try {
        const result = await call(api.refreshSources);
        for (const id of result.updated) thumbFailed.delete(id);
        if (result.updated.includes(state.selected)) state.media = null;
        await reload();
        renderInspector(true);
        say(result.sources ? "Scanned " + result.sources + " folders · " + result.ids.length + " new models · " +
          result.updated.length + " updated models" + (result.failed.length ? " · " + result.failed.length + " failed: " + result.failed[0].error : "")
          : result.updated.length ? result.updated.length + " updated models" : "No imported model folders. Add a folder with + Import.");
      } catch { /* call already reports the error */ }
      finally { $("btn-refresh").disabled = false; }
    });
    $("modly-project").addEventListener("input", () => $("modly-sets").replaceChildren(...setChoices($("modly-project").value.trim())));
    $("modly-image").addEventListener("click", async () => {
      const file = await call(api.modlyPickImage);
      if (file) pickModlyImage(file);
    });
    $("modly-form").addEventListener("submit", generateWithModly);
    $("modly-pick-mesh").addEventListener("click", async () => {
      const file = await call(api.modlyPickMesh);
      if (file) pickResumeMesh(file);
    });
    $("modly-clear-mesh").addEventListener("click", () => pickResumeMesh(null));
    $("modly-close").addEventListener("click", () => $("dlg-modly").close());
    $("modly-job-action").addEventListener("click", showModlyJobResult);
    $("pbr-material").replaceChildren(el("option", { value: "" }, "Auto (tags)"),
      ...info.pbrMaterials.map((material) => el("option", { value: material }, PBR_LABELS[material])));
    $("pbr-generate").addEventListener("click", generatePbr);
    $("pbr-folder").addEventListener("click", async () => {
      try {
        const status = await api.choosePbrFolder();
        if (status) { info.pbr = status; renderPbrControls(selectedAsset()); }
      } catch (error) { say(error.message); }
    });
    api.onModlyProgress(({ stage, progress, detail, resumeMesh, shapeRunId }) => {
      if (modlyJob?.status !== "running") return;
      if (resumeMesh) Object.assign(modlyJob, { resumeMesh, shapeRunId });
      modlyJob.progress = progress;
      modlyJob.message = detail ? stage + " · " + detail : stage;
      renderModlyJobStatus();
    });
    $("org-change").addEventListener("click", async () => { const r = await call(api.organizeRoot); if (r) fillOrganize(); });
    $("org-undo").addEventListener("click", async () => {
      $("dlg-organize").close();
      const r = await call(api.organizeUndo);
      say("Undone: " + r.restored + " file operation(s) reversed.");
      await reload();
    });
    $("btn-export").addEventListener("click", async () => { const p = await call(api.exportLibrary); if (p) say("Exported to " + p); });
    $("query").addEventListener("input", () => { state.limit = PAGE; renderGrid(); });
    $("select-assets").addEventListener("click", () => {
      selectingAssets = !selectingAssets;
      ctrlSelection = false;
      if (!selectingAssets) assetSelection.clear();
      renderGrid();
    });
    $("select-results").addEventListener("click", () => {
      for (const asset of results()) assetSelection.add(asset.id);
      renderGrid();
    });
    $("series-assign").addEventListener("click", openSeries);
    $("delete-selected").addEventListener("click", deleteSelected);
    $("approve-selected").addEventListener("click", async () => {
      if (!assetSelection.size || approvingAssets) return;
      const ids = [...assetSelection];
      approvingAssets = true;
      renderSelectionBar();
      try {
        await flushReview();
        const count = await call(api.approveAssets, ids);
        assetSelection.clear();
        selectingAssets = ctrlSelection = false;
        await reload();
        say("Approved " + count + (count === 1 ? " asset." : " assets."));
      } catch { /* call reports the failure */ }
      finally { approvingAssets = false; renderSelectionBar(); }
    });
    $("series-cancel").addEventListener("click", () => $("dlg-series").close());
    $("dlg-series").addEventListener("cancel", (event) => { if (assigningSeries) event.preventDefault(); });
    $("series-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      const name = $("series-name").value.trim();
      if (assigningSeries || !name) return;
      assigningSeries = true;
      $("series-save").disabled = true;
      $("series-cancel").disabled = true;
      $("series-status").textContent = "Organizing files…";
      try {
        const result = await api.assignAssetSet([...assetSelection], name);
        $("dlg-series").close();
        selectingAssets = ctrlSelection = false;
        assetSelection.clear();
        await reload();
        $("query").value = "";
        setFilter({ project: result.project, assetSet: result.asset_set });
        renderInspector(true);
        say(seriesDone(result));
      } catch (error) {
        $("series-status").textContent = error.message;
      } finally {
        assigningSeries = false;
        $("series-save").disabled = false;
        $("series-cancel").disabled = false;
      }
    });
    $("sort").addEventListener("change", renderGrid);
    $("tris-filter").addEventListener("change", () => { state.limit = PAGE; renderSidebar(); renderGrid(); });
    $("zoom").addEventListener("input", () => {
      document.documentElement.style.setProperty("--card", $("zoom").value + "px");
      try { localStorage.setItem("catalogisti.zoom", $("zoom").value); } catch { /* optional */ }
    });
    try { const z = localStorage.getItem("catalogisti.zoom"); if (z) { $("zoom").value = z; document.documentElement.style.setProperty("--card", z + "px"); } } catch { /* optional */ }

    $("insp-name").addEventListener("keydown", (event) => {
      if (event.key === "Enter") { event.preventDefault(); event.currentTarget.blur(); }
    });
    $("insp-name").addEventListener("change", async (event) => {
      const input = event.currentTarget;
      const a = lib.assets.find((asset) => asset.id === input.dataset.id);
      if (!a) return;
      const name = input.value.trim();
      if (!name || name === a.name) { input.value = a.name; return; }
      try {
        const updated = await call(api.updateAsset, a.id, { name });
        const current = lib.assets.find((asset) => asset.id === updated.id);
        if (current) Object.assign(current, updated);
        renderGrid();
        renderInspector(state.selected === updated.id);
      } catch {
        if (input.dataset.id === a.id) input.value = a.name;
      }
    });
    $("insp-set").addEventListener("change", async () => {
      const a = selectedAsset();
      if (!a) return;
      try {
        const result = await call(api.assignAssetSet, [a.id], $("insp-set").value);
        await reload();
        renderInspector(true);
        say(seriesDone(result));
      } catch {
        $("insp-set").value = a.asset_set || "";
      }
    });
    $("review").addEventListener("submit", (e) => { e.preventDefault(); flushReview(); });
    $("notes").addEventListener("input", () => saveReviewSoon(700));
    $("notes").addEventListener("blur", () => { if (reviewDirty) flushReview(); });
    window.addEventListener("beforeunload", () => { if (reviewDirty) flushReview(); });
    $("group-toggle").addEventListener("change", () => {
      state.limit = PAGE; renderGrid();
      try { localStorage.setItem("catalogisti.group", $("group-toggle").checked ? "1" : ""); } catch { /* optional */ }
    });
    try { $("group-toggle").checked = localStorage.getItem("catalogisti.group") === "1"; } catch { /* optional */ }
    $("act-link").addEventListener("click", () => { const a = selectedAsset(); if (a) openLinkDialog(a); });
    $("act-unlink").addEventListener("click", async () => {
      const a = selectedAsset(); if (!a) return;
      await call(api.unlinkAsset, a.id); say(a.name + " is no longer linked."); await reload(); renderInspector(false);
    });
    $("act-expand").addEventListener("click", () => { const a = selectedAsset(); if (a) openBigView(a); });
    $("preview").addEventListener("dblclick", () => { const a = selectedAsset(); if (a) openBigView(a); });
    $("view-close").addEventListener("click", () => $("dlg-view").close());
    $("act-show").addEventListener("click", () => { const a = selectedAsset(); if (a) api.showInFolder(a.file); });
    $("act-clean").addEventListener("click", () => { const a = selectedAsset(); if (a) openClean(a); });
    $("act-replace").addEventListener("click", async () => {
      const a = selectedAsset(); if (!a) return;
      const r = await call(api.replaceFile, a.id);
      if (r) { say("Replaced " + a.name + ". The old file is kept in the version history."); await reload(); renderInspector(true); }
    });
    $("act-request").addEventListener("click", () => { const a = selectedAsset(); if (a) openRequestDialog(a); });
    $("act-regenerate-modly").addEventListener("click", () => {
      const a = selectedAsset();
      if (a?.kind === "model") openModly({ mode: "regenerate", asset: a, image: previewImage(a) });
    });
    $("act-generate-image").addEventListener("click", () => {
      const a = selectedAsset();
      const image = a && previewImage(a);
      if (supportedImage(image)) openModly({ asset: a, image });
    });
    $("act-refresh-thumbnail").addEventListener("click", async () => {
      const a = selectedAsset();
      if (a?.kind !== "model") return;
      try {
        const fresh = await call(api.refreshThumbnail, a.id);
        Object.assign(a, fresh);
        thumbFailed.delete(a.id);
        thumbPriority = a.id;
        if (state.selected === a.id) { state.media = null; renderInspector(true); }
        renderGrid();
        say("Rendering a new thumbnail for " + a.name + "…");
        await pumpThumbnails();
      } catch { /* call already reports the error */ }
    });
    $("act-delete").addEventListener("click", () => {
      const a = selectedAsset();
      if (a) openDelete([a], true);
    });
    document.addEventListener("keydown", (e) => {
      if (e.defaultPrevented || document.querySelector("dialog[open]") || e.target.closest("input, textarea, select, [contenteditable=true]")) return;
      if (e.key === "/") { e.preventDefault(); $(state.view === "modly-library" ? "modly-library-query" : "query").focus(); }
      if (e.key === "Delete" && !["requests", "modly-library"].includes(state.view)) {
        if (selectingAssets) deleteSelected();
        else if (state.selected) $("act-delete").click();
      }
    });
    api.onGpuLost((reason) => showGpuBanner("graphics process " + (reason || "stopped")));
    api.onLibraryChanged(async (by) => {
      await reload();
      renderInspector(false);
      say("Library updated" + (by && by !== "app" ? " by " + by : "") + ".");
    });
  }

  // ── Thumbnails: rendered once per file version, cached in the data folder ──
  const THUMB_VER = 2; // bump to re-render every thumbnail once

  async function thumbForModel(a, stage = $("thumb-stage")) {
    const src = modelUrl(a);
    const mv = el("model-viewer", { "environment-image": "neutral", exposure: "1.05", "shadow-intensity": "0", "interaction-prompt": "none", "camera-orbit": "35deg 70deg auto", loading: "eager" });
    stage.replaceChildren(mv);
    try {
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("timeout")), 30000 + Math.round((a.size || 0) / 1e6) * 2000); // big files load longer
        // Only accept the load event of this exact file (a previous model can still be finishing).
        const onLoad = () => { if (mv.src === src && mv.loaded) { clearTimeout(t); mv.removeEventListener("load", onLoad); resolve(); } };
        mv.addEventListener("load", onLoad);
        mv.addEventListener("error", () => { clearTimeout(t); reject(new Error("load error")); }, { once: true });
        mv.src = src;
      });
      await mv.updateComplete;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 250))));
      if (mv.src !== src || !mv.isConnected) throw new Error("stale render");
      return await mv.toBlob({ mimeType: "image/png", idealAspect: false });
    } finally { stage.replaceChildren(); }
  }

  async function saveThumbnail(a, blob) {
    const source = { file: a.file, mtime: a.mtime, preview_token: a.preview_token };
    const rel = await api.saveThumbnail(a.id, new Uint8Array(await blob.arrayBuffer()), THUMB_VER, source);
    if (!rel) return false;
    const current = lib.assets.find((x) => x.id === a.id && x.file === source.file && x.preview_token === source.preview_token && x.mtime === source.mtime);
    if (!current) return false;
    current.thumbnail = rel;
    current.thumb_mtime = current.mtime;
    current.thumb_ver = THUMB_VER;
    const img = $("grid").querySelector('[data-id="' + CSS.escape(a.id) + '"] .thumb');
    if (img) img.replaceChildren(el("img", { src: thumbUrl(current), alt: "" }), ...img.querySelectorAll(".badge, .modly-card-progress"));
    if (thumbPriority === a.id) {
      thumbPriority = null;
      say("Updated the thumbnail for " + current.name + ".");
    }
    return true;
  }

  async function thumbFromPreview(a, mv) {
    const source = { ...a };
    try {
      await mv.updateComplete;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 300))));
      if (!mv.isConnected || state.selected !== a.id || mv.src !== modelUrl(source)) return;
      const blob = await mv.toBlob({ mimeType: "image/png", idealAspect: false });
      if (!await saveThumbnail(source, blob)) return;
      thumbFailed.delete(a.id);
      const current = selectedAsset();
      if (current?.id === a.id) { renderVariants(current); renderMedia(current); }
    } catch { /* the background renderer will try again */ }
  }

  async function thumbForTexture(a) {
    const img = new Image();
    img.src = toUrl(a.maps?.albedo || a.file);
    await img.decode();
    const c = document.createElement("canvas");
    c.width = c.height = 256;
    const s = Math.min(img.naturalWidth, img.naturalHeight);
    c.getContext("2d").drawImage(img, (img.naturalWidth - s) / 2, (img.naturalHeight - s) / 2, s, s, 0, 0, 256, 256);
    return await new Promise((r) => c.toBlob(r, "image/png"));
  }

  async function pumpThumbnails() {
    if (thumbBusy) return;
    thumbBusy = true;
    try {
      for (;;) {
        const visible = new Set(results().slice(0, state.limit).map((a) => a.id));
        const todo = lib.assets.filter((a) => (!a.thumbnail || a.thumb_mtime !== a.mtime || (a.thumb_ver || 1) < THUMB_VER) && !thumbFailed.has(a.id))
          .sort((x, y) => Number(!y.thumbnail) - Number(!x.thumbnail) || Number(visible.has(y.id)) - Number(visible.has(x.id)));
        const next = todo.find((entry) => entry.id === thumbPriority) || todo[0];
        if (!next) break;
        const a = { ...next };
        try {
          const blob = a.kind === "model" ? await thumbForModel(a) : await thumbForTexture(a);
          await saveThumbnail(a, blob);
        } catch {
          const current = lib.assets.find((asset) => asset.id === a.id);
          if (current?.file !== a.file || current?.preview_token !== a.preview_token) continue;
          thumbFailed.add(a.id);
          if (thumbPriority === a.id) { thumbPriority = null; say("Could not render the thumbnail for " + a.name + "."); }
        }
      }
    } finally { thumbBusy = false; }
  }

  function renderAll() {
    const listed = new Set(lib.assets.map((a) => a.id));
    for (const id of assetSelection) if (!listed.has(id)) assetSelection.delete(id);
    renderSidebar();
    renderChips();
    renderGrid();
    if (state.selected && !selectedAsset()) state.selected = null;
    renderInspector(false);
    pumpThumbnails();
  }

  (async () => {
    info = await api.info();
    $("data-path").textContent = info.dataDir;
    wire();
    await customElements.whenDefined("model-viewer").catch(() => {});
    await reload();
  })();
})();

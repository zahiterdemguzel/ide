import { t } from '../../../i18n/index.js';
import { launchCadEditor } from '../cad.js';
import { CAD_EXT, AUDIO_EXT, VIDEO_EXT, MODEL_EXT, EDITABLE_MODEL_EXT, VECTOR_EXT, EDITABLE_VECTOR_EXT, PDF_EXT, SCENE_EXT } from '../../shared/ext.js';
import { renderAudio } from './audio.js';
import { renderVideo } from './video.js';
import { renderZoom } from './zoom.js';
import { renderPixelEditor } from './pixel-editor.js';
import { renderImageAdjust, canAdjust } from './image-adjust.js';
import { isAnimatedWebp } from '../../shared/adjust-ops.js';
import { renderIcoView } from './ico-view.js';
import { assetBtn } from './ui.js';
import { forwardGuard } from './unsaved.js';

// --- asset view: image zoom / pixel editor / audio waveform / 3D model ---
// Dispatches by file type. Peer overlays / session terminals are hidden by the
// center coordinator before showAsset runs.
const assetView = document.getElementById('asset-view');
const assetFile = document.getElementById('asset-file');

// A sub-view (the pixel editor, the 3D viewer) can install a document-level
// listener or an animation loop; it registers a teardown here so showing another
// asset / hiding the view removes it.
let active = null;
window.addEventListener('beforeunload', event => {
  if (active?.needsUnloadWarning?.()) {
    event.preventDefault();
    event.returnValue = '';
  }
});

export function hideAsset() {
  if (active?.shouldClose && !active.shouldClose()) return false;
  const previous = active;
  active = null;
  previous?.cleanup?.();
  previous?.status?.remove();
  assetView.classList.remove('cad-workspace');
  assetView.style.display = 'none';
  document.getElementById('asset-body').replaceChildren();
  document.getElementById('asset-tools').replaceChildren();
  return true;
}

// A late decoder or CAD import can only paint its own detached elements.
function replaceSlot(id) {
  const slot = document.createElement('div');
  slot.id = id;
  document.getElementById(id).replaceWith(slot);
  return slot;
}

function createCadTools(toolbar, status) {
  toolbar.setAttribute('role', 'group');
  toolbar.dataset.i18nAriaLabel = 'cad.tools';
  toolbar.setAttribute('aria-label', t('cad.tools'));
  const tools = { status };
  for (const name of ['file', 'edit', 'view', 'external']) {
    const group = document.createElement('div');
    group.className = 'cad-tool-group';
    group.setAttribute('role', 'group');
    const label = document.createElement('span');
    label.id = 'cad-group-' + name;
    label.className = 'cad-group-label';
    label.dataset.i18n = 'cad.group.' + name;
    label.textContent = t(label.dataset.i18n);
    group.setAttribute('aria-labelledby', label.id);
    const actions = document.createElement('div');
    actions.className = 'cad-group-actions';
    group.append(label, actions);
    toolbar.append(group);
    tools[name] = actions;
  }
  return tools;
}

export async function showAsset(file, ext) {
  if (active && !hideAsset()) return;
  const session = {};
  active = session;
  const registerCleanup = (cleanup, shouldClose, needsUnloadWarning) => {
    if (session !== active) { cleanup(); return; }
    session.cleanup = cleanup;
    session.shouldClose = shouldClose;
    session.needsUnloadWarning = needsUnloadWarning;
  };
  const assetTools = replaceSlot('asset-tools');
  const assetBody = replaceSlot('asset-body');
  assetFile.textContent = file;
  assetFile.title = file;
  assetView.style.display = 'flex';

  if (CAD_EXT.has(ext)) {
    let currentFile = file;
    const nativeButton = assetBtn(t('cad.freecad'), () => launchCadEditor(currentFile));
    nativeButton.dataset.i18n = 'cad.freecad';
    nativeButton.dataset.i18nTitle = 'cad.freecadHint';
    nativeButton.title = t('cad.freecadHint');
    assetView.classList.add('cad-workspace');
    const status = document.createElement('output');
    status.className = 'cad-status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-atomic', 'true');
    assetView.append(status);
    session.status = status;
    const tools = createCadTools(assetTools, status);
    tools.setFile = path => {
      if (session !== active) return;
      currentFile = path;
      assetFile.textContent = path.split(/[\\/]/).pop();
      assetFile.title = path;
    };
    tools.setFile(file);
    tools.external.append(nativeButton);
    status.textContent = t('cad.loading');
    try {
      const [design, editor] = await Promise.all([
        window.api.readCadDesign(file),
        ext === 'dwg' ? import('./dwg-editor.js') : import('./step-editor.js'),
      ]);
      if (session !== active) return;
      if (!design.ok) { status.textContent = design.error || t('cad.openFailed'); return; }
      tools.setFile(design.file);
      const render = ext === 'dwg' ? editor.renderDwgEditor : editor.renderStepEditor;
      assetBody.replaceChildren();
      await render(design.file, assetBody, tools, registerCleanup, design);
    } catch (err) { status.textContent = err.message || t('cad.openFailed'); }
    return;
  }

  // "Open externally" is useful for every asset type — hand the file to the OS's
  // default program (a .glb in the system 3D viewer, an image in the photo app).
  const openExt = assetBtn('Open externally', async () => {
    const r = await window.api.openAssetExternal(file);
    if (r && r.ok === false && r.error) { openExt.textContent = 'Open failed'; }
  });
  openExt.title = "Open in the OS's default program for this file type";
  assetTools.appendChild(openExt);

  // Video streams from a file:// URL instead of the base64 read below — a clip can
  // be hundreds of MB, and <video> only needs the ranges it is playing.
  if (VIDEO_EXT.has(ext)) {
    const u = await window.api.fileUrl(file);
    if (session !== active) return;
    if (!u.ok) { assetBody.textContent = u.error || 'Could not open file'; return; }
    renderVideo(u.url, ext, assetBody, registerCleanup);
    return;
  }

  // Godot scenes are text, not bytes — the scene editor reads the file itself.
  if (SCENE_EXT.has(ext)) {
    renderSceneCoordinator(file, assetBody, assetTools, registerCleanup);
    return;
  }

  const r = await window.api.readAsset(file);
  if (session !== active) return;
  if (!r.ok) { assetBody.textContent = r.error || 'Could not read file'; return; }

  if (MODEL_EXT.has(ext)) {
    renderModelCoordinator(file, r.base64, ext, assetBody, assetTools, registerCleanup);
    return;
  }

  if (VECTOR_EXT.has(ext)) {
    renderVectorCoordinator(file, r.base64, ext, assetBody, assetTools, registerCleanup);
    return;
  }

  if (PDF_EXT.has(ext)) {
    renderPdfCoordinator(file, r.base64, ext, assetBody, assetTools, registerCleanup);
    return;
  }

  // .ico is a multi-image container: show every embedded size, not the one
  // frame Chromium would pick for a plain <img>.
  if (ext === 'ico') {
    renderIcoView(file, r.base64, assetBody, assetTools, registerCleanup);
    return;
  }

  const dataUrl = `data:${r.mime};base64,${r.base64}`;

  if (AUDIO_EXT.has(ext)) { renderAudio(dataUrl, r.base64, assetBody, registerCleanup); return; }

  const img = new Image();
  // PNGs small enough to paint pixel-by-pixel get the editor; the rest, zoom.
  img.onload = () => {
    img.onload = img.onerror = null;
    if (session !== active) return;
    if (ext === 'png' && img.naturalWidth < 200 && img.naturalHeight < 200) renderPixelEditor(file, img, assetBody, assetTools, registerCleanup);
    else renderImage(file, img, ext, canAdjust(ext) && !isAnimatedWebp(r.base64), assetBody, assetTools, registerCleanup);
  };
  img.onerror = () => {
    img.onload = img.onerror = null;
    if (session !== active) return;
    assetBody.textContent = 'Could not decode image';
  };
  img.src = dataUrl;
}

// The plain image preview, with a switch between the zoom view and the adjustment
// view over the same decoded <img>. Each sub-view owns the body and its own slot
// of header buttons (`.asset-view-tools`), kept separate from the shared
// "Open externally" button so toggling doesn't wipe it. `registerCleanup` tears
// down whichever sub-view is active when the asset view closes.
function renderImage(file, img, ext, adjustable, body, tools, registerCleanup) {
  const viewTools = document.createElement('span');
  viewTools.className = 'asset-view-tools';
  tools.insertBefore(viewTools, tools.firstChild);

  let subCleanup = null, subGuard = null;
  const registerSub = (fn, ...guard) => { subCleanup = fn; subGuard = guard; };
  const clear = () => {
    if (subCleanup) { subCleanup(); subCleanup = null; }
    subGuard = null;
    viewTools.innerHTML = '';
    body.innerHTML = '';
  };
  const showZoom = () => { clear(); renderZoom(img, body, viewTools, registerSub, adjustable ? showAdjust : null); };
  const showAdjust = () => { clear(); renderImageAdjust(file, img, ext, body, viewTools, registerSub, showZoom, (applied) => { img = applied; }); };

  registerCleanup(() => { if (subCleanup) subCleanup(); }, ...forwardGuard(() => subGuard));
  showZoom();
}

// 3D model coordinator: switches between the read-only viewer and the editor over
// the same loaded bytes, mirroring renderImage's zoom↔adjust switch. The Edit
// button (read-only viewer) calls showEdit; entering edit mode tags #asset-tools
// with `asset-edit-mode` so the CSS hides "Open externally", leaving only the
// editor's Save button in the header. Each sub-view owns its own header-button
// slot (`viewTools`) and cleanup (`registerSub`); switching re-parses from the
// same base64 so each mode gets a clean scene. Editing is offered for glTF/GLB
// only (EDITABLE_MODEL_EXT) — the formats GLTFExporter can write back.
function renderModelCoordinator(file, base64, ext, body, tools, registerCleanup) {
  const viewTools = document.createElement('span');
  viewTools.className = 'asset-view-tools';
  tools.insertBefore(viewTools, tools.firstChild);

  let disposed = false;
  let gen = 0;
  let subCleanup = null, subGuard = null;
  const makeRegisterSub = (myGen) => (fn, ...guard) => {
    if (disposed || myGen !== gen) { fn(); return; }
    subCleanup = fn;
    subGuard = guard;
  };
  const clear = () => {
    gen++;
    if (subCleanup) { subCleanup(); subCleanup = null; }
    subGuard = null;
    viewTools.innerHTML = '';
    body.innerHTML = '';
  };

  const editable = EDITABLE_MODEL_EXT.has(ext);
  // Loaded on demand so three.js (a large dependency) never costs app startup;
  // guarded so a load/parse failure shows a message instead of a blank pane.
  const showView = async () => {
    clear();
    const myGen = gen;
    tools.classList.remove('asset-edit-mode');
    try {
      const { renderModel } = await import('./model.js');
      if (disposed || myGen !== gen) return;
      renderModel(base64, ext, body, viewTools, makeRegisterSub(myGen), editable ? showEdit : null);
    } catch (e) {
      if (disposed || myGen !== gen) return;
      body.textContent = 'Could not open 3D model: ' + (e && e.message ? e.message : e);
    }
  };
  const showEdit = async () => {
    clear();
    const myGen = gen;
    tools.classList.add('asset-edit-mode');
    try {
      const { renderModelEditor } = await import('./model-editor.js');
      if (disposed || myGen !== gen) return;
      renderModelEditor(file, base64, ext, body, viewTools, makeRegisterSub(myGen));
    } catch (e) {
      if (disposed || myGen !== gen) return;
      body.textContent = 'Could not open 3D editor: ' + (e && e.message ? e.message : e);
    }
  };

  registerCleanup(() => {
    disposed = true;
    gen++;
    if (subCleanup) { subCleanup(); subCleanup = null; }
    tools.classList.remove('asset-edit-mode');
  }, ...forwardGuard(() => subGuard));
  showView();
}

// Godot scene coordinator. A .tscn opens in one of two editors depending on
// what the scene is: a UI (Control) scene gets the 2D canvas editor, anything
// else the three.js scene editor. The kind is decided from the parsed document
// (shared/scene-kind.js — cheap and pure) *before* either editor is imported,
// so opening a UI scene never loads three.js at all. A header button switches
// modes by hand for scenes the heuristic can't call, or mixed ones.
// "Open externally" stays visible (it hands the scene to Godot itself).
function renderSceneCoordinator(file, body, tools, registerCleanup) {
  const viewTools = document.createElement('span');
  viewTools.className = 'asset-view-tools';
  tools.insertBefore(viewTools, tools.firstChild);

  let disposed = false;
  let gen = 0;
  let subCleanup = null, subGuard = null;
  const makeRegisterSub = (myGen) => (fn, ...guard) => {
    if (disposed || myGen !== gen) { fn(); return; }
    subCleanup = fn;
    subGuard = guard;
  };
  const clear = () => {
    gen++;
    if (subCleanup) { subCleanup(); subCleanup = null; }
    subGuard = null;
    viewTools.innerHTML = '';
    body.innerHTML = '';
  };
  registerCleanup(() => {
    disposed = true;
    gen++;
    if (subCleanup) { subCleanup(); subCleanup = null; }
  }, ...forwardGuard(() => subGuard));

  (async () => {
    let text;
    try {
      const r = await window.api.readText(file);
      if (disposed) return;
      if (!r.ok) { body.textContent = r.error || 'Could not read file'; return; }
      text = r.text;
    } catch (e) {
      if (disposed) return;
      body.textContent = 'Could not read scene: ' + (e && e.message ? e.message : e);
      return;
    }

    // Each editor owns its own parsed copy, so switching modes re-reads the
    // file — unsaved edits in the mode being left are not carried across.
    const reread = async () => {
      const r = await window.api.readText(file);
      if (r.ok) text = r.text;
      return text;
    };
    const show2d = async () => {
      clear();
      const myGen = gen;
      try {
        const [{ renderUiSceneEditor }, fresh] = await Promise.all([import('./ui-editor.js'), reread()]);
        if (disposed || myGen !== gen) return;
        renderUiSceneEditor(file, fresh, body, viewTools, makeRegisterSub(myGen), show3d);
      } catch (e) {
        if (disposed || myGen !== gen) return;
        body.textContent = 'Could not open UI editor: ' + (e && e.message ? e.message : e);
      }
    };
    const show3d = async () => {
      clear();
      const myGen = gen;
      try {
        const [{ renderSceneEditor }, fresh] = await Promise.all([import('./scene-editor.js'), reread()]);
        if (disposed || myGen !== gen) return;
        renderSceneEditor(file, fresh, body, viewTools, makeRegisterSub(myGen), show2d);
      } catch (e) {
        if (disposed || myGen !== gen) return;
        body.textContent = 'Could not open scene: ' + (e && e.message ? e.message : e);
      }
    };

    try {
      const [{ parseTscn }, { sceneKind }] = await Promise.all([
        import('../../shared/tscn.js'),
        import('../../shared/scene-kind.js'),
      ]);
      if (disposed) return;
      if (sceneKind(parseTscn(text)) === '2d') { show2d(); return; }
    } catch { /* fall through to the 3D editor */ }
    if (disposed) return;
    show3d();
  })();
}

// PDF coordinator: mirrors renderModelCoordinator for .pdf. The view is a
// pdf.js page renderer (read-only, pan/zoom); Edit hands off to the page-level
// editor (rotate / delete / reorder pages via pdf-lib). Both modules import
// their library lazily, so a PDF costs nothing until one is opened.
function renderPdfCoordinator(file, base64, ext, body, tools, registerCleanup) {
  const viewTools = document.createElement('span');
  viewTools.className = 'asset-view-tools';
  tools.insertBefore(viewTools, tools.firstChild);

  let disposed = false;
  let gen = 0;
  let subCleanup = null, subGuard = null;
  const makeRegisterSub = (myGen) => (fn, ...guard) => {
    if (disposed || myGen !== gen) { fn(); return; }
    subCleanup = fn;
    subGuard = guard;
  };
  const clear = () => {
    gen++;
    if (subCleanup) { subCleanup(); subCleanup = null; }
    subGuard = null;
    viewTools.innerHTML = '';
    body.innerHTML = '';
  };

  const showView = async () => {
    clear();
    const myGen = gen;
    tools.classList.remove('asset-edit-mode');
    try {
      const { renderPdfView } = await import('./pdf-view.js');
      if (disposed || myGen !== gen) return;
      await renderPdfView(base64, body, viewTools, makeRegisterSub(myGen), showEdit);
    } catch (e) {
      if (disposed || myGen !== gen) return;
      body.textContent = 'Could not open PDF: ' + (e && e.message ? e.message : e);
    }
  };
  const showEdit = async () => {
    clear();
    const myGen = gen;
    tools.classList.add('asset-edit-mode');
    try {
      const { renderPdfEditor } = await import('./pdf-editor.js');
      if (disposed || myGen !== gen) return;
      await renderPdfEditor(file, base64, body, viewTools, makeRegisterSub(myGen), (newBase64) => {
        if (disposed) return;
        base64 = newBase64; // the saved bytes become the view's baseline
        showView();
      });
    } catch (e) {
      if (disposed || myGen !== gen) return;
      body.textContent = 'Could not open PDF editor: ' + (e && e.message ? e.message : e);
    }
  };

  registerCleanup(() => {
    disposed = true;
    gen++;
    if (subCleanup) { subCleanup(); subCleanup = null; }
    tools.classList.remove('asset-edit-mode');
  }, ...forwardGuard(() => subGuard));
  showView();
}

// Vector coordinator: mirrors renderModelCoordinator for .svg/.ai. The view is a
// pan/zoom preview (read-only); for SVG (EDITABLE_VECTOR_EXT) an Edit button hands
// off to the full paper.js editor. .ai is view-only (a PDF/PostScript wrapper with
// no pure-JS write-back), so it shows an info card and no Edit button. paper.js is
// loaded lazily by the editor module, so it costs nothing until Edit is pressed.
function renderVectorCoordinator(file, base64, ext, body, tools, registerCleanup) {
  const viewTools = document.createElement('span');
  viewTools.className = 'asset-view-tools';
  tools.insertBefore(viewTools, tools.firstChild);

  let disposed = false;
  let gen = 0;
  let subCleanup = null, subGuard = null;
  const makeRegisterSub = (myGen) => (fn, ...guard) => {
    if (disposed || myGen !== gen) { fn(); return; }
    subCleanup = fn;
    subGuard = guard;
  };
  const clear = () => {
    gen++;
    if (subCleanup) { subCleanup(); subCleanup = null; }
    subGuard = null;
    viewTools.innerHTML = '';
    body.innerHTML = '';
  };

  const editable = EDITABLE_VECTOR_EXT.has(ext);
  const showView = async () => {
    clear();
    const myGen = gen;
    tools.classList.remove('asset-edit-mode');
    try {
      const { renderVectorView } = await import('./vector-view.js');
      if (disposed || myGen !== gen) return;
      renderVectorView(file, base64, ext, body, viewTools, makeRegisterSub(myGen), editable ? showEdit : null);
    } catch (e) {
      if (disposed || myGen !== gen) return;
      body.textContent = 'Could not open vector file: ' + (e && e.message ? e.message : e);
    }
  };
  const showEdit = async () => {
    clear();
    const myGen = gen;
    tools.classList.add('asset-edit-mode');
    try {
      const { renderVectorEditor } = await import('./vector-editor.js');
      if (disposed || myGen !== gen) return;
      renderVectorEditor(file, base64, ext, body, viewTools, makeRegisterSub(myGen));
    } catch (e) {
      if (disposed || myGen !== gen) return;
      body.textContent = 'Could not open vector editor: ' + (e && e.message ? e.message : e);
    }
  };

  registerCleanup(() => {
    disposed = true;
    gen++;
    if (subCleanup) { subCleanup(); subCleanup = null; }
    tools.classList.remove('asset-edit-mode');
  }, ...forwardGuard(() => subGuard));
  showView();
}

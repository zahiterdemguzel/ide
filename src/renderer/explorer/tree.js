import { fileColor } from '../shared/ext.js';
import { fileIcon, folderIcon, setFolderIcon } from '../shared/file-icon-img.js';
import { openFromTree } from '../viewer/center.js';
import { renameOpenFile } from '../viewer/file.js';
import { promptText } from '../shared/prompt.js';
import { confirmDialog, noticeDialog } from '../shared/confirm.js';
import { sendToActiveSession } from '../sessions.js';

// --- file explorer (left, below sessions) ---
// Lazy tree: each folder fetches its children the first time it's expanded.
const fileTree = document.getElementById('file-tree');

// Last clicked tree item, used as the anchor for "New file". Survives a tree
// rebuild (refreshTree) since it stores the path, not the DOM row.
let selected = null; // { rel, dir }
function select(row, rel, dir) {
  fileTree.querySelectorAll('.tree-row.sel').forEach((x) => x.classList.remove('sel'));
  row.classList.add('sel');
  selected = { rel, dir };
  // Focus the tree so the Delete key acts on the selection (see the keydown below).
  fileTree.focus({ preventScroll: true });
}

async function deleteEntry(rel, dir) {
  const okToDelete = await confirmDialog({
    title: dir ? 'Delete folder?' : 'Delete file?',
    message: dir
      ? `Move "${rel}" and everything inside it to the Recycle Bin?`
      : `Move "${rel}" to the Recycle Bin?`,
    ok: 'Delete',
    danger: true,
  });
  if (!okToDelete) return;
  const r = await window.api.deleteFile(rel);
  if (!r.ok) {
    await noticeDialog({ title: 'Delete failed', message: r.error || 'Could not delete.' });
    return;
  }
  if (selected && selected.rel === rel) selected = null;
  await refreshTree();
}

fileTree.tabIndex = -1;
fileTree.addEventListener('keydown', (e) => {
  if (e.key !== 'Delete' || !selected) return;
  e.preventDefault();
  deleteEntry(selected.rel, selected.dir);
});

// --- context menu ---
const ctxMenu = document.createElement('div');
ctxMenu.id = 'tree-ctx-menu';
ctxMenu.innerHTML =
  '<button data-action="new-file"><span class="ctx-icon">＋</span>New file</button>' +
  '<button data-action="new-folder"><span class="ctx-icon">🗀</span>New folder</button>' +
  '<div class="ctx-sep"></div>' +
  '<button data-action="rename"><span class="ctx-icon">✎</span>Rename</button>' +
  '<button data-action="add-to-chat"><span class="ctx-icon">＠</span>Add to chat</button>' +
  '<button data-action="copy-path"><span class="ctx-icon">⧉</span>Copy path</button>' +
  '<button data-action="reveal"><span class="ctx-icon">🗁</span>Show in file browser</button>' +
  '<div class="ctx-sep"></div>' +
  '<button data-action="delete" class="ctx-danger"><span class="ctx-icon">🗑</span>Delete</button>';
document.body.appendChild(ctxMenu);

let ctxTarget = null; // { rel, dir }

function hideCtxMenu() { ctxMenu.style.display = 'none'; ctxTarget = null; }

function showCtxMenu(x, y, rel, dir) {
  ctxTarget = { rel, dir };
  ctxMenu.style.cssText = `display:block; position:fixed; left:${x}px; top:${y}px;`;
  requestAnimationFrame(() => {
    const r = ctxMenu.getBoundingClientRect();
    if (r.right > window.innerWidth) ctxMenu.style.left = (window.innerWidth - r.width - 4) + 'px';
    if (r.bottom > window.innerHeight) ctxMenu.style.top = (window.innerHeight - r.height - 4) + 'px';
  });
}

document.addEventListener('click', hideCtxMenu);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideCtxMenu(); });

// Let other explorer views (e.g. search results) open the same context menu.
export function showTreeContextMenu(ev, rel, dir) {
  ev.preventDefault();
  ev.stopPropagation();
  showCtxMenu(ev.clientX, ev.clientY, rel, dir);
}

ctxMenu.addEventListener('click', async (e) => {
  e.stopPropagation();
  const btn = e.target.closest('[data-action]');
  if (!btn || !ctxTarget) return;
  const { rel, dir } = ctxTarget;
  hideCtxMenu();

  if (btn.dataset.action === 'new-file') {
    // Create alongside a file, or inside a folder.
    await createFileIn(dirOf(rel, dir));

  } else if (btn.dataset.action === 'new-folder') {
    await createFolderIn(dirOf(rel, dir));

  } else if (btn.dataset.action === 'rename') {
    const parts = rel.split('/');
    const oldName = parts[parts.length - 1];
    const newName = await promptText({ title: 'Rename', label: 'New name', placeholder: oldName, value: oldName, ok: 'Rename' });
    if (!newName || newName === oldName) return;
    const newRel = parts.slice(0, -1).concat(newName).join('/');
    const r = await window.api.renameFile(rel, newRel);
    if (!r.ok) {
      await noticeDialog({ title: 'Rename failed', message: r.error || 'Could not rename.' });
      return;
    }
    if (selected && selected.rel === rel) selected = { rel: newRel, dir };
    renameOpenFile(rel, newRel);
    await refreshTree();

  } else if (btn.dataset.action === 'delete') {
    await deleteEntry(rel, dir);

  } else if (btn.dataset.action === 'add-to-chat') {
    sendToActiveSession('@' + rel);

  } else if (btn.dataset.action === 'copy-path') {
    await navigator.clipboard.writeText(rel);

  } else if (btn.dataset.action === 'reveal') {
    await window.api.revealInFolder(rel);
  }
});

async function fetchDirTree(rel, expandedSet = null) {
  const r = await window.api.listDir(rel);
  if (!r.ok) return [];
  const nodes = [];
  const childLoads = [];
  for (const e of r.entries) {
    const childRel = rel ? rel + '/' + e.name : e.name;
    const open = !!(e.dir && expandedSet && expandedSet.has(childRel));
    const node = { name: e.name, dir: e.dir, rel: childRel, open, children: null };
    nodes.push(node);
    if (open) {
      childLoads.push(fetchDirTree(childRel, expandedSet).then((ch) => { node.children = ch; }));
    }
  }
  await Promise.all(childLoads);
  return nodes;
}

function dataSignature(nodes, out = []) {
  for (const n of nodes) {
    out.push(n.rel + ':' + (n.dir ? (n.open ? '▾' : '▸') : ''));
    if (n.children) dataSignature(n.children, out);
  }
  return out;
}

function renderDirNodes(nodes, container, depth) {
  const frag = document.createDocumentFragment();
  for (const e of nodes) {
    const childRel = e.rel;
    const row = document.createElement('div');
    row.className = 'tree-row';
    row.dataset.rel = childRel;
    row.style.paddingLeft = (depth * 12 + 8) + 'px';
    const twist = document.createElement('span');
    twist.className = 'tree-twist';
    twist.textContent = e.dir ? (e.open ? '▾' : '▸') : '';
    const icon = e.dir ? folderIcon(e.open) : fileIcon(e.name);
    const name = document.createElement('span');
    name.className = 'tree-name';
    name.textContent = e.name;
    name.title = e.name;
    if (!e.dir) name.style.color = fileColor(e.name);
    row.append(twist, icon, name);
    frag.appendChild(row);

    row.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      select(row, childRel, e.dir);
      showCtxMenu(ev.clientX, ev.clientY, childRel, e.dir);
    });

    if (e.dir) {
      const kids = document.createElement('div');
      kids.style.display = e.open ? 'block' : 'none';
      frag.appendChild(kids);
      row.onclick = async () => {
        select(row, childRel, true);
        const open = kids.style.display === 'none';
        kids.style.display = open ? 'block' : 'none';
        twist.textContent = open ? '▾' : '▸';
        setFolderIcon(icon, open);
        // Re-listed every time: changes inside a collapsed folder aren't tracked.
        if (open) await loadDir(childRel, kids, depth + 1, expandedWithin(kids));
      };
      if (e.open && e.children) renderDirNodes(e.children, kids, depth + 1);
    } else {
      row.draggable = true;
      row.addEventListener('dragstart', (ev) => {
        ev.dataTransfer.setData('text/plain', '@' + childRel);
        ev.dataTransfer.effectAllowed = 'copy';
      });
      row.onclick = () => {
        select(row, childRel, false);
        openFromTree(childRel);
      };
    }
  }
  container.replaceChildren(frag);
}

function expandedWithin(container) {
  return new Set([...container.querySelectorAll('.tree-row')]
    .filter((row) => row.querySelector('.tree-twist')?.textContent === '▾')
    .map((row) => row.dataset.rel));
}

async function loadDir(rel, container, depth, expandedSet = null) {
  const nodes = await fetchDirTree(rel, expandedSet);
  renderDirNodes(nodes, container, depth);
}

// Coalesces refreshes: keep at most one rebuild in flight and fold any requests
// made meanwhile into a single follow-up run instead of chaining N rebuilds.
let refreshInFlight = null;
let refreshQueued = false;

export function refreshTree() {
  if (refreshInFlight) {
    refreshQueued = true;
    return refreshInFlight;
  }
  refreshInFlight = (async () => {
    try {
      do {
        refreshQueued = false;
        await rebuildTree();
      } while (refreshQueued);
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

async function rebuildTree() {
  // Capture which folders are currently open so we can restore them after the rebuild.
  const expanded = new Set(
    [...fileTree.querySelectorAll('.tree-row')]
      .filter(row => row.querySelector('.tree-twist')?.textContent === '▾')
      .map(row => row.dataset.rel)
      .filter(Boolean)
  );
  // Fetch directory entries as data first; most disk events are content edits that
  // leave the listing unchanged, so compare signatures before creating any DOM nodes.
  const data = await fetchDirTree('', expanded.size ? expanded : null);
  if (dataSignature(data).join('\n') === treeSignature(fileTree)) return;
  // Build the new tree off-screen so there's no half-filled flicker.
  const nextTree = document.createElement('div');
  renderDirNodes(data, nextTree, 0);
  // Re-apply the selection highlight on the fresh rows before they go on screen.
  if (selected) {
    for (const row of nextTree.querySelectorAll('.tree-row')) {
      if (row.dataset.rel === selected.rel) { row.classList.add('sel'); break; }
    }
  }
  // Decode the (cached) icons first so the swapped-in rows don't flash blank icons.
  await Promise.all([...nextTree.querySelectorAll('img')].map((img) => img.decode().catch(() => {})));
  // Swapping children clamps scrollTop to 0, so put it back in the same task —
  // otherwise every file add/remove would jump the tree to the top.
  const scroll = fileTree.scrollTop;
  fileTree.replaceChildren(...nextTree.childNodes);
  fileTree.scrollTop = scroll;
}

// What a tree looks like to the user: each row's path plus its open/closed
// state. Two trees with the same signature render identically.
function treeSignature(container) {
  return [...container.querySelectorAll('.tree-row')]
    .map((row) => row.dataset.rel + ':' + row.querySelector('.tree-twist').textContent)
    .join('\n');
}
function rowFor(rel) {
  for (const row of fileTree.querySelectorAll('.tree-row')) {
    if (row.dataset.rel === rel) return row;
  }
  return null;
}

// Reveal a repo-relative folder in the tree: expand each ancestor (lazy-loading
// its children as the click handler would), then select and scroll to it. Used
// to open an in-repo folder link in the explorer instead of the OS file browser.
export async function revealInTree(rel) {
  const parts = rel.split('/').filter(Boolean);
  if (!parts.length) return;
  let path = '';
  let row = null;
  for (const part of parts) {
    path = path ? path + '/' + part : part;
    row = rowFor(path);
    if (!row) return; // path isn't in the tree (e.g. a hidden/ignored dir)
    const twist = row.querySelector('.tree-twist');
    if (twist && twist.textContent === '▸') await row.onclick(); // expand + lazy-load
  }
  select(row, rel, true);
  row.scrollIntoView({ block: 'nearest' });
}

// No manual refresh button: the main process watches the repo and pushes a
// debounced `tree-changed` whenever something changes on disk, so the tree stays
// in sync on its own. refreshTree() only re-fetches the folders that are actually
// expanded, so an auto-refresh is cheap.
window.api.onTreeChanged((paths) => { if (affectsVisibleTree(paths)) refreshTree(); });

// A change deep inside a collapsed folder can't alter any visible row, so it
// needn't re-list anything. Walk each changed path down through the expanded
// folders: it matters only if it lands on a row position that isn't an existing
// collapsed folder (a new or removed entry, or a file row). `null` = unknown.
function affectsVisibleTree(paths) {
  if (!paths) return true;
  const twistByRel = new Map();
  for (const row of fileTree.querySelectorAll('.tree-row')) {
    twistByRel.set(row.dataset.rel, row.querySelector('.tree-twist')?.textContent);
  }
  return paths.some((changed) => {
    const parts = changed.split('/');
    for (let depth = 1; depth <= parts.length; depth++) {
      const rel = parts.slice(0, depth).join('/');
      const twist = twistByRel.get(rel);
      if (twist === '▾' && depth < parts.length) continue; // expanded: look inside
      return depth === parts.length || twist !== '▸';
    }
    return true;
  });
}

// Where a new file lands relative to a tree item: inside it when it's a folder,
// alongside it (its parent dir) when it's a file.
function dirOf(rel, dir) {
  if (dir) return rel;
  const slash = rel.lastIndexOf('/');
  return slash === -1 ? '' : rel.slice(0, slash);
}

// Where the toolbar's New file lands: inside the selected folder, alongside the
// selected file, or at the repo root when nothing is selected.
function targetDir() {
  return selected ? dirOf(selected.rel, selected.dir) : '';
}

// Prompt for a filename and create it under `dir` (repo-relative, '' = root),
// re-prompting on error. Opens the file on success.
async function createFileIn(dir) {
  let error = '';
  for (;;) {
    const name = await promptText({
      title: 'New file',
      label: dir ? `Create in ${dir}/` : 'Create at repo root',
      placeholder: 'run.py',
      error,
    });
    if (!name) return;
    const rel = dir ? dir + '/' + name : name;
    const r = await window.api.createFile(rel);
    if (r.ok) { await refreshTree(); openFromTree(r.rel); return; }
    error = r.error || 'Could not create file';
  }
}

document.getElementById('files-new').onclick = () => createFileIn(targetDir());

// Prompt for a folder name and create it under `dir` (repo-relative, '' = root),
// re-prompting on error. Refreshes the tree on success.
async function createFolderIn(dir) {
  let error = '';
  for (;;) {
    const name = await promptText({
      title: 'New folder',
      label: dir ? `Create in ${dir}/` : 'Create at repo root',
      placeholder: 'assets',
      error,
    });
    if (!name) return;
    const rel = dir ? dir + '/' + name : name;
    const r = await window.api.createFolder(rel);
    if (r.ok) { await refreshTree(); return; }
    error = r.error || 'Could not create folder';
  }
}

document.getElementById('files-new-folder').onclick = () => createFolderIn(targetDir());

// Collapse every open folder, keeping already-loaded children in the DOM.
function collapseAll() {
  for (const row of fileTree.querySelectorAll('.tree-row')) {
    const twist = row.querySelector('.tree-twist');
    if (twist && twist.textContent === '▾') {
      twist.textContent = '▸';
      const icon = row.querySelector('.tree-icon');
      if (icon) setFolderIcon(icon, false);
      if (row.nextElementSibling) row.nextElementSibling.style.display = 'none';
    }
  }
}
document.getElementById('files-collapse').onclick = collapseAll;

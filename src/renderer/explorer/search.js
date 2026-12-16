import { fileColor } from '../shared/ext.js';
import { fileIcon } from '../shared/file-icon-img.js';
import { openFromTree } from '../viewer/center.js';
import { showTreeContextMenu } from './tree.js';

// Search: filenames first (fast, recursive), then references (git grep, slower)
// streamed in under a "References" heading once they arrive. A run token guards
// against a slow refs response landing after the query already changed.
const fileTree = document.getElementById('file-tree');
const searchInput = document.getElementById('file-search');
const searchResults = document.getElementById('search-results');
let searchRun = 0;

function resultRow(file, lineNo, text, term) {
  const row = document.createElement('div');
  row.className = 'tree-row search-row';
  const name = document.createElement('span');
  name.className = 'tree-name';
  name.style.color = fileColor(file);
  name.textContent = lineNo ? `${file}:${lineNo}` : file;
  name.title = file;
  row.append(fileIcon(file), name);
  if (text) {
    const snip = document.createElement('span');
    snip.className = 'search-snippet';
    snip.textContent = text.trim();
    row.appendChild(snip);
  }
  // Search hits are always files; mirror the file-tree's drag-to-insert behavior.
  row.draggable = true;
  row.addEventListener('dragstart', (ev) => {
    ev.dataTransfer.setData('text/plain', '@' + file);
    ev.dataTransfer.effectAllowed = 'copy';
  });
  row.onclick = () => {
    document.querySelectorAll('.tree-row.sel').forEach((x) => x.classList.remove('sel'));
    row.classList.add('sel');
    openFromTree(file, lineNo ? { line: lineNo, term } : null);
  };
  // Search hits are always files; reuse the file-tree's context menu.
  row.addEventListener('contextmenu', (ev) => {
    document.querySelectorAll('.tree-row.sel').forEach((x) => x.classList.remove('sel'));
    row.classList.add('sel');
    showTreeContextMenu(ev, file, false);
  });
  return row;
}

function searchHeading(label) {
  const h = document.createElement('div');
  h.className = 'search-heading';
  h.textContent = label;
  return h;
}

const MAX_RENDERED_HITS = 500;

async function runSearch(q) {
  const run = ++searchRun;
  if (!q) { searchResults.hidden = true; searchResults.innerHTML = ''; fileTree.hidden = false; return; }
  fileTree.hidden = true;
  searchResults.hidden = false;
  searchResults.innerHTML = '';

  const nameRes = await window.api.searchNames(q);
  if (run !== searchRun) return;
  const nameFrag = document.createDocumentFragment();
  nameFrag.appendChild(searchHeading(`Files (${nameRes.files.length})`));
  if (!nameRes.files.length) nameFrag.appendChild(searchHeading('— no matches'));
  const shownFiles = nameRes.files.slice(0, MAX_RENDERED_HITS);
  for (const f of shownFiles) nameFrag.appendChild(resultRow(f));
  if (nameRes.files.length > MAX_RENDERED_HITS) {
    nameFrag.appendChild(searchHeading(`Showing first ${MAX_RENDERED_HITS} of ${nameRes.files.length} files`));
  }

  // References run in the background; don't block the filename results on them.
  const refsHeading = searchHeading('References…');
  nameFrag.appendChild(refsHeading);
  searchResults.appendChild(nameFrag);
  window.api.searchRefs(q).then((refRes) => {
    if (run !== searchRun) return;
    const matches = refRes.matches || [];
    refsHeading.textContent = `References (${matches.length})`;
    const refFrag = document.createDocumentFragment();
    if (!matches.length) refFrag.appendChild(searchHeading('— no matches'));
    const shown = matches.slice(0, MAX_RENDERED_HITS);
    for (const m of shown) refFrag.appendChild(resultRow(m.file, m.line, m.text, q));
    if (matches.length > MAX_RENDERED_HITS) {
      refFrag.appendChild(searchHeading(`Showing first ${MAX_RENDERED_HITS} of ${matches.length} references`));
    }
    searchResults.appendChild(refFrag);
  });
}

let searchTimer;
searchInput.oninput = (e) => {
  clearTimeout(searchTimer);
  const q = e.target.value.trim();
  searchTimer = setTimeout(() => runSearch(q), 150);
};

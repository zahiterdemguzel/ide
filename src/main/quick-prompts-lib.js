// Quick prompts file format: a JSON array of strings, one per prompt, in the order
// the user arranged them. Pure text/list helpers, no electron or IO, so they're
// unit-tested directly; quick-prompts.js owns the file and the IPC.

// Relative to the project root, so the list travels with the project in git.
const PROMPTS_FILE = ['.vscode', 'quick-prompts.json'];

// Trim, drop blanks and exact duplicates, keeping the user's order. Settings rows
// are edited in place, so a half-cleared row must not leave an empty prompt behind.
function normalizePrompts(list) {
  if (!Array.isArray(list)) return [];
  const texts = list.filter((item) => typeof item === 'string').map((item) => item.trim());
  return [...new Set(texts.filter(Boolean))];
}

// null = not a prompts file (bad JSON, a merge conflict, another shape), which the
// caller must tell apart from an empty list so it never overwrites the content.
function parsePromptsFile(text) {
  let parsed;
  try { parsed = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { return null; }
  return Array.isArray(parsed) ? normalizePrompts(parsed) : null;
}

// One prompt per line, so git diffs show exactly which prompt changed.
const serializePrompts = (list) => `${JSON.stringify(normalizePrompts(list), null, 2)}\n`;

module.exports = { PROMPTS_FILE, normalizePrompts, parsePromptsFile, serializePrompts };

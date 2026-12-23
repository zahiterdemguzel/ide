// Which focused elements should keep the keyboard to themselves. Document-level
// editor shortcuts check these, because focus can be in any panel of the IDE
// (the commit box, a search field, a console), not only in the editor.

const NON_TEXT_INPUTS = new Set(['range', 'color', 'checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image']);

export function isFormField(el) {
  return Boolean(el) && (el.isContentEditable === true || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));
}

// Fields with their own Ctrl+Z / Ctrl+A. A slider or a colour picker has none, so
// undo should still reach the editor after one was used.
export function isTextEntry(el) {
  if (!isFormField(el) || el.tagName === 'SELECT') return false;
  return el.tagName !== 'INPUT' || !NON_TEXT_INPUTS.has(el.type);
}

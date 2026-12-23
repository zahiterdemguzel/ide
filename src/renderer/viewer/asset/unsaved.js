import { t } from '../../../i18n/index.js';

// The last two registerCleanup arguments for an editor that can hold unsaved
// work: ask before leaving it, and warn when the window closes.
export function unsavedGuard(hasUnsaved) {
  return [() => !hasUnsaved() || window.confirm(t('editor.discardUnsaved')), hasUnsaved];
}

// The same pair for a coordinator, answering for whichever sub-view is open.
// `current()` returns that sub-view's pair, or null.
export function forwardGuard(current) {
  return [() => current()?.[0]?.() ?? true, () => current()?.[1]?.() ?? false];
}

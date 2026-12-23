import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isFormField, isTextEntry } from '../src/renderer/shared/form-focus.js';

test('text fields keep the keyboard', () => {
  for (const el of [{ tagName: 'TEXTAREA' }, { tagName: 'INPUT', type: 'text' }, { tagName: 'INPUT', type: 'number' }, { tagName: 'DIV', isContentEditable: true }]) {
    assert.ok(isFormField(el));
    assert.ok(isTextEntry(el));
  }
});

test('sliders and selects are form fields without their own undo', () => {
  for (const el of [{ tagName: 'INPUT', type: 'range' }, { tagName: 'INPUT', type: 'color' }, { tagName: 'SELECT' }]) {
    assert.ok(isFormField(el));
    assert.equal(isTextEntry(el), false);
  }
});

test('anything else, or no focus, leaves shortcuts to the editor', () => {
  for (const el of [null, { tagName: 'CANVAS' }, { tagName: 'BUTTON' }]) {
    assert.equal(isFormField(el), false);
    assert.equal(isTextEntry(el), false);
  }
});

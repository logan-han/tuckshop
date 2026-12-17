/// <reference types="vitest/jsdom" />
import '@testing-library/jest-dom';

// Node 25+ has its own localStorage and sessionStorage, which Vitest 4 keeps over jsdom's while it
// swaps in jsdom's Storage class. Use jsdom's, as tests on Node 24 and earlier already do.
for (const name of ['localStorage', 'sessionStorage'] as const) {
  Object.defineProperty(globalThis, name, {
    value: jsdom.window[name],
    configurable: true,
    writable: true,
  });
}

// jsdom renders <dialog> but has no showModal/close; the item dialog calls both.
if (typeof HTMLDialogElement !== 'undefined' && !HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
}

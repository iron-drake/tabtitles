/**
 * Cross-origin isolation. Browsers only allow SharedArrayBuffer, and so multi-threaded WebAssembly,
 * on pages served with these two headers. Without them the app still works, on one CPU thread.
 */
export const ISOLATION_HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

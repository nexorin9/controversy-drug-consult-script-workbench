import '@testing-library/jest-dom/vitest';
import 'fake-indexeddb/auto';

// Vitest global setup: 注册 fake-indexeddb + jest-dom 断言
// 让 Zustand persist(idb-keyval) 在 jsdom 下能跑通

// 静默特定不需要的 console.error / warn（已知）
const originalError = console.error;
const originalWarn = console.warn;
console.error = (...args: unknown[]) => {
  const msg = String(args[0]);
  if (msg.includes('Not implemented: HTMLCanvasElement.prototype.getContext')) return;
  if (msg.includes('Could not parse CSS stylesheet')) return;
  originalError.apply(console, args);
};
console.warn = (...args: unknown[]) => {
  const msg = String(args[0]);
  if (msg.includes('React Router Future Flag Warning')) return;
  originalWarn.apply(console, args);
};
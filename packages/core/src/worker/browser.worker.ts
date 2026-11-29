/**
 * Browser Web Worker entry point
 * This file is the entry point for the browser worker bundle
 */

// Psychoscript's VM timeslice yield calls `setImmediate`, which exists in Node/Bun
// but not in browser DedicatedWorkerGlobalScope. Polyfill with a zero-delay
// MessageChannel macrotask (avoiding the browser's 4ms nested setTimeout clamp).
if (typeof (globalThis as { setImmediate?: unknown }).setImmediate !== 'function') {
  const g = globalThis as unknown as {
    setImmediate: (fn: (...args: unknown[]) => void, ...args: unknown[]) => number;
  };
  if (typeof MessageChannel !== 'undefined') {
    const channel = new MessageChannel();
    const queue: Array<() => void> = [];
    channel.port1.onmessage = () => {
      const fn = queue.shift();
      if (fn) fn();
    };
    g.setImmediate = (fn, ...args) => {
      queue.push(() => fn(...args));
      channel.port2.postMessage(undefined);
      return queue.length;
    };
  } else {
    g.setImmediate = (fn, ...args) => setTimeout(fn, 0, ...args) as unknown as number;
  }
}

import { MESSAGE_TYPES, type WorkerMessage } from '../types/index.js';
import { MessageHandler } from './MessageHandler.js';

// Declare self as DedicatedWorkerGlobalScope
declare const self: DedicatedWorkerGlobalScope;

// Initialize the message handler
const messageHandler = new MessageHandler({
  postMessage: (message: WorkerMessage, transfer?: Transferable[]) => {
    if (transfer && transfer.length > 0) {
      self.postMessage(message, transfer);
    } else {
      self.postMessage(message);
    }
  },
  postProgress: (message: string, percent?: number, data?: unknown) => {
    self.postMessage({
      type: MESSAGE_TYPES.EXECUTION_PROGRESS,
      payload: { message, percent, data },
    });
  },
});

// Set up the main message listener
self.onmessage = async function (event: MessageEvent<WorkerMessage>) {
  try {
    await messageHandler.handleMessage(event.data);
  } catch (error) {
    const err = error as Error;
    self.postMessage({
      type: MESSAGE_TYPES.ERROR,
      payload: err.message,
      id: event.data.id,
    });
  }
};

// Handle unhandled errors
self.onerror = function (error) {
  self.postMessage({
    type: MESSAGE_TYPES.ERROR,
    payload: typeof error === 'string' ? error : 'Unknown worker error',
  });
};

// Handle unhandled promise rejections
self.onunhandledrejection = function (event: PromiseRejectionEvent) {
  self.postMessage({
    type: MESSAGE_TYPES.ERROR,
    payload: event.reason?.message || 'Unhandled promise rejection',
  });
};

// Worker initialized


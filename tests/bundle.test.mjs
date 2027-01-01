// Behavioral check that dist/migo-wx-adapter.bundle.js, when evaluated as a
// plain script (no module loader, no `import`), publishes the same `wx`
// surface as the ESM entry. This is the contract the migo runtime relies on
// when injecting the bundle as a boot prelude.
//
// Run inside a fresh `vm.Context` so the test process's own globals don't
// mask whatever the adapter sets, and so re-running the raw script twice
// (below) is a clean test of the idempotency guard.

import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const bundlePath = resolve(__dirname, "../dist/migo-wx-adapter.bundle.js");
const bundleSrc = readFileSync(bundlePath, "utf8");

const fakeMigo = {
  createCanvas: () => ({ width: 0, height: 0 }),
  getSystemInfoSync: () => ({ platform: "ios" }),
  getGamepads: () => [],
  onGamepadConnected: () => {},
};

const sandbox = { console, migo: fakeMigo };

// Crucially, do NOT pre-populate wx — the bundle must set it itself.
vm.createContext(sandbox);
vm.runInContext(bundleSrc, sandbox, { filename: bundlePath });

// 1. wx published, aliasing migo's own capabilities (same reference).
assert.equal(typeof sandbox.wx, "object", "wx is published");
assert.equal(sandbox.wx.createCanvas, fakeMigo.createCanvas, "wx.createCanvas === migo.createCanvas");
assert.equal(sandbox.wx.getSystemInfoSync, fakeMigo.getSystemInfoSync);

// 2. Gamepads are wx API too -- same reference as migo's.
assert.equal(sandbox.wx.getGamepads, fakeMigo.getGamepads, "wx.getGamepads === migo.getGamepads");
assert.equal(sandbox.wx.onGamepadConnected, fakeMigo.onGamepadConnected);

// An engine without WebGPU says so through wx.getGPU(); one that has it answers for itself.
assert.equal(vm.runInContext("wx.getGPU()", sandbox), undefined, "no WebGPU, and the call does not throw");
const withGpu = { console, migo: { ...fakeMigo, getGPU: () => "the engine's" } };
vm.createContext(withGpu);
vm.runInContext(bundleSrc, withGpu, { filename: bundlePath });
assert.equal(withGpu.wx.getGPU, withGpu.migo.getGPU, "the engine's own getGPU is kept");

// 3. Idempotent: re-evaluating the bundle doesn't rebuild wx or throw.
const wxBefore = sandbox.wx;
vm.runInContext(bundleSrc, sandbox, { filename: bundlePath });
assert.equal(sandbox.wx, wxBefore, "second eval is a no-op (sentinel honored)");
assert.equal(sandbox.__migoWxAdapterInjected, true);

// 4. WXWebAssembly is published beside wx, and only where the engine has WebAssembly: a jitless
//    engine has none, and a game looking for it must see none rather than a shell that fails.
assert.equal(typeof sandbox.WXWebAssembly, "object", "WXWebAssembly is published");
assert.equal(sandbox.WXWebAssembly.Memory, vm.runInContext("WebAssembly.Memory", sandbox));
const jitless = { console, migo: fakeMigo };
vm.createContext(jitless);
vm.runInContext("delete globalThis.WebAssembly", jitless);
vm.runInContext(bundleSrc, jitless, { filename: bundlePath });
assert.equal(typeof jitless.wx, "object", "wx is published without WebAssembly");
assert.equal("WXWebAssembly" in jitless, false, "and WXWebAssembly is not");

// 5. requirePlugin is published beside wx; a plugin nothing here provides is not defined.
assert.equal(typeof sandbox.requirePlugin, "function", "requirePlugin is published");
assert.throws(() => vm.runInContext('requirePlugin("NoSuchPlugin")', sandbox), /plugin "NoSuchPlugin" is not defined/);
assert.equal(typeof vm.runInContext('requirePlugin("UnityPlugin").default', sandbox), "function", "UnityPlugin is provided");

// 6. Fails loudly if migo isn't present -- confirms the adapter can't
//    silently publish an empty/broken wx.
const emptySandbox = { console };
vm.createContext(emptySandbox);
assert.throws(
  () => vm.runInContext(bundleSrc, emptySandbox, { filename: bundlePath }),
  /globalThis\.migo is not present/,
  "throws when migo hasn't booted yet"
);

console.log("BUNDLE TEST PASSED");

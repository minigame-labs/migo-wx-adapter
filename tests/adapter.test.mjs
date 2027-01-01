// Behavioral test of the wx-adapter against a faked migo runtime.
// Run with `node tests/adapter.test.mjs` from this dir or via npm test.

import assert from "node:assert/strict";
import { brotliCompressSync, brotliDecompressSync } from "node:zlib";

// ---- Fake migo runtime, installed on globalThis BEFORE importing the
//      adapter. The adapter reads `globalThis.migo` at module-eval time.
const fakeMigo = {
  createCanvas: () => ({ width: 0, height: 0 }),
  getSystemInfoSync: () => ({ platform: "android" }),
  onTouchStart: (cb) => cb,
  clearStorage: () => {},
  env: Object.defineProperty({ USER_DATA_PATH: "/user", CACHE_PATH: "/cache" }, Symbol.for("migo.localFileUrls"), { value: true }),
  // migo's brand-free name for an API wx names after itself.
  updateHostApp: () => {},
  // The engine's scopes: it refuses one it does not define, before its host hears of it.
  authorize(options) {
    asked.push(options.scope);
    if (options.scope === "scope.friendInteraction" && !decided.refuse) return engineAnswer(options, { errMsg: "authorize:ok" });
    const why = options.scope === "scope.friendInteraction" ? "auth deny: scope.friendInteraction is not granted" : "invalid scope";
    return engineAnswer(options, null, { errMsg: `authorize:fail ${why}` });
  },
  getSetting: (options) => engineAnswer(options || {}, { errMsg: "getSetting:ok", authSetting: { ...decided.setting } }),
  openSetting: (options) => engineAnswer(options || {}, { errMsg: "openSetting:ok", authSetting: { ...decided.setting } }),
  // Requests the platform's reference says only the open data domain has (and two its main domain has).
  getFriendCloudStorage: () => {},
  getGroupCloudStorage: () => {},
  getUserCloudStorage: () => {},
  setUserCloudStorage: () => {},
  getGroupMembersInfo: () => {},
  // Gamepads are a wx API (device/gamepad) -- they reach wx like any other.
  getGamepads: () => [],
  onGamepadConnected: () => {},
  offGamepadConnected: () => {},
  onGamepadDisconnected: () => {},
  offGamepadDisconnected: () => {},
  // The package's files, as the engine's file system reads them: a module exporting add(a, b).
  getFileSystemManager: () => ({
    readFile({ filePath, success, fail }) {
      reads.push(filePath);
      const data = PACKAGE[filePath];
      queueMicrotask(() => (data ? success({ data }) : fail({ errMsg: `readFile:fail no such file or directory ${filePath}` })));
    },
    readFileSync(filePath) {
      if (!PACKAGE[filePath]) throw new Error(`readFileSync:fail no such file or directory ${filePath}`);
      return new Uint8Array(PACKAGE[filePath]).buffer;
    },
    readCompressedFileSync({ filePath, compressionAlgorithm }) {
      assert.equal(compressionAlgorithm, "br");
      if (!PACKAGE[filePath]) throw new Error(`readCompressedFileSync:fail no such file or directory ${filePath}`);
      return new Uint8Array(brotliDecompressSync(PACKAGE[filePath])).buffer;
    },
    readCompressedFile({ filePath, compressionAlgorithm, success, fail }) {
      compressedReads.push([filePath, compressionAlgorithm]);
      const data = PACKAGE[filePath];
      queueMicrotask(() => (data
        ? success({ data: new Uint8Array(brotliDecompressSync(data)).buffer })
        : fail({ errMsg: `readCompressedFile:fail no such file or directory ${filePath}` })));
    },
  }),
};
const asked = [];
const decided = { refuse: false, setting: { "scope.camera": true, "scope.friendInteraction": false } };
// As the engine answers: through the callbacks when one is given, through a promise otherwise.
function engineAnswer({ success, fail, complete }, result, error) {
  if (!success && !fail && !complete) return error ? Promise.reject(error) : Promise.resolve(result);
  queueMicrotask(() => {
    if (error) fail?.(error); else success?.(result);
    complete?.(error || result);
  });
}
const reads = [];
const compressedReads = [];
const PACKAGE = {
  "wasm/add.wasm": new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01,
    0x7f, 0x03, 0x02, 0x01, 0x00, 0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00, 0x0a, 0x09,
    0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
  ]).buffer,
};
Object.defineProperty(globalThis, "migo", {
  value: fakeMigo, writable: true, configurable: true, enumerable: true,
});
// The engine's Web Audio interfaces, as it installs them for web content (writable, configurable, not enumerable), and
// one global of another family that stays.
class FakeAudioContext {}
fakeMigo.createWebAudioContext = () => new FakeAudioContext();
const WEB_AUDIO = ["AudioContext", "OfflineAudioContext", "AudioNode", "GainNode", "AudioBuffer", "PeriodicWave", "webkitAudioContext"];
for (const name of WEB_AUDIO) {
  Object.defineProperty(globalThis, name, { value: name === "AudioContext" ? FakeAudioContext : class {}, writable: true, configurable: true });
}
const stays = class Path2D {};
Object.defineProperty(globalThis, "Path2D", { value: stays, writable: true, configurable: true });

const { default: wx } = await import("../src/index.js");

// 1. Shared capabilities are the SAME function reference as migo's --
//    aliasing/copying, not reimplementation.
assert.equal(wx.createCanvas, fakeMigo.createCanvas, "wx.createCanvas === migo.createCanvas (same reference)");
assert.equal(wx.getSystemInfoSync, fakeMigo.getSystemInfoSync);
assert.equal(wx.clearStorage, fakeMigo.clearStorage);

// 2. Every migo name reaches wx -- nothing on migo is kept off wx, but the ten APIs the platform's reference gives only
//    to the open data domain (3. below). Gamepads included: they are wx's own device API, not a browser-only extra.
// The three that take or answer scope names are wrapped, for the friend scope (above).
const SPEAK_SCOPES = ["authorize", "getSetting", "openSetting"];
const OPEN_DATA_ONLY = ["getFriendCloudStorage", "getGroupCloudStorage", "getUserCloudStorage"];
for (const key of Object.getOwnPropertyNames(fakeMigo)) {
  // env's user data directory is the platform's URL of it (below).
  if (key === "updateHostApp" || key === "env" || OPEN_DATA_ONLY.includes(key)) continue;
  if (SPEAK_SCOPES.includes(key)) {
    assert.equal(typeof wx[key], "function", `wx.${key}`);
    continue;
  }
  assert.equal(wx[key], fakeMigo[key], `wx.${key} === migo.${key}`);
}

// The platform's way to WebGPU answers undefined where there is none, and games call it to find out before they take WebGL.
assert.equal(typeof wx.getGPU, "function", "wx.getGPU is there to be asked");
assert.equal(wx.getGPU(), undefined, "and answers that there is no WebGPU");
assert.equal("getGPU" in fakeMigo, false, "migo itself is left as it was");

// 3. An API wx names after the platform reaches wx under that name, and only
//    under it.
// The friend scope goes by the platform's name on this side: asked for, in the table of decisions, and in a refusal.
{
  const FRIENDS = "scope.WxFriendInteraction";
  const SETTING = { "scope.camera": true, [FRIENDS]: false };
  const calledBack = (name, options = {}) => new Promise((resolve) => {
    const heard = [];
    wx[name]({ ...options, success: (r) => heard.push("success", r), fail: (e) => heard.push("fail", e), complete: (r) => { heard.push("complete", r); resolve(heard); } });
  });
  const options = { scope: FRIENDS };
  assert.deepEqual(await wx.authorize(options), { errMsg: "authorize:ok" });
  assert.deepEqual(options, { scope: FRIENDS }, "content's own options are not written to");
  await assert.rejects(wx.authorize({ scope: "scope.nonsense" }), { errMsg: "authorize:fail invalid scope" });
  assert.deepEqual(asked, ["scope.friendInteraction", "scope.nonsense"]);
  decided.refuse = true;
  const refusal = { errMsg: `authorize:fail auth deny: ${FRIENDS} is not granted` };
  await assert.rejects(wx.authorize({ scope: FRIENDS }), refusal);
  assert.deepEqual(await calledBack("authorize", { scope: FRIENDS }), ["fail", refusal, "complete", refusal]);
  for (const name of ["getSetting", "openSetting"]) {
    const answer = { errMsg: `${name}:ok`, authSetting: SETTING };
    assert.deepEqual(await wx[name](), answer);
    assert.deepEqual(await calledBack(name), ["success", answer, "complete", answer]);
  }
}
assert.equal(wx.updateWeChatApp, fakeMigo.updateHostApp, "wx.updateWeChatApp === migo.updateHostApp");
assert.equal(typeof wx.updateHostApp, "undefined", "migo's own name is not a wx name");
// The open data domain's APIs are not the main domain's: a Cocos 2.x downloader reads these two to tell the domains apart.
for (const name of OPEN_DATA_ONLY) {
  assert.equal(typeof wx[name], "undefined", `wx.${name}: only the open data domain has it`);
  assert.equal(typeof fakeMigo[name], "function", `migo.${name} stays the engine's`);
}
assert.equal(wx.setUserCloudStorage, fakeMigo.setUserCloudStorage, "the main domain's cloud storage call is wx's");
assert.equal(wx.getGroupMembersInfo, fakeMigo.getGroupMembersInfo, "a main-domain API that names the open data domain is wx's");

// 4. globalThis.wx is the published object.
assert.equal(globalThis.wx, wx, "globalThis.wx is set");
assert.equal(globalThis.__migoWxAdapterInjected, true);

// 4b. The platform's global object has no Web Audio: the engine's interfaces are gone, and code that looks for one --
//     an engine choosing its audio by window.AudioContext -- finds none. Web Audio is wx.createWebAudioContext().
for (const name of WEB_AUDIO) {
  assert.equal(name in globalThis, false, `${name} is not a global`);
}
assert.equal(typeof AudioContext, "undefined", "typeof AudioContext, as on the platform");
assert.equal(globalThis.Path2D, stays, "a global of another family stays");
assert.equal(wx.createWebAudioContext, fakeMigo.createWebAudioContext, "wx.createWebAudioContext is migo's");
assert.ok(wx.createWebAudioContext() instanceof FakeAudioContext, "and still makes a context");

// 5. WXWebAssembly: instantiate takes a path in the package and reads it through the engine's
//    file system; everything else is WebAssembly's own.
const WXW = globalThis.WXWebAssembly;
assert.equal(typeof WXW, "object", "WXWebAssembly is published");
for (const name of ["Memory", "Table", "Global", "Module", "CompileError", "LinkError", "RuntimeError"]) {
  assert.equal(WXW[name], WebAssembly[name], `WXWebAssembly.${name} is WebAssembly.${name}`);
}
for (const name of ["compile", "compileStreaming", "instantiateStreaming", "validate"]) {
  assert.equal(WXW[name], undefined, `WXWebAssembly.${name} is not offered: it takes bytes, and the platform's takes a path`);
}
const { instance, module } = await WXW.instantiate("wasm/add.wasm", {});
assert.equal(instance.exports.add(2, 3), 5, "the module read from the package runs");
assert.ok(module instanceof WebAssembly.Module);
assert.deepEqual(reads, ["wasm/add.wasm"], "read once, by its package path");

const refused = async (source, pattern, what) => {
  let result;
  try {
    result = WXW.instantiate(source, {});
  } catch (e) {
    assert.fail(`${what}: instantiate threw instead of rejecting: ${e}`);
  }
  await assert.rejects(result, pattern, what);
};
// Held to the message: bytes reaching the path handling also fail with a TypeError, later and
// for no reason a game could act on.
const wantsPath = { name: "TypeError", message: /takes the path of a \.wasm file in the game's package/ };
await refused(PACKAGE["wasm/add.wasm"], wantsPath, "bytes are refused, as the platform refuses them");
await refused("", wantsPath, "an empty path is refused");
await refused("wasm/missing.wasm", /wasm\/missing\.wasm: readFile:fail no such file/, "a missing file names itself");
reads.length = 0;
// The platform also takes a brotli-compressed module (.wasm.br): decoded by the engine's
// readCompressedFile, not read as bytes and handed to WebAssembly.
PACKAGE["wasm/add.wasm.br"] = brotliCompressSync(PACKAGE["wasm/add.wasm"]);
const compressed = await WXW.instantiate("wasm/add.wasm.br", {});
assert.equal(compressed.instance.exports.add(20, 22), 42, "the brotli module read from the package runs");
assert.deepEqual(compressedReads, [["wasm/add.wasm.br", "br"]], "decoded by readCompressedFile, as br");
assert.deepEqual(reads, [], "and not read as plain bytes");
await refused("wasm/missing.wasm.br", /wasm\/missing\.wasm\.br: readCompressedFile:fail no such file/, "a missing .br names itself");

// Instance takes a path too, and has the instance when it returns: a game whose code was split loads its second part
// so, inside a call the first part made. A Module it takes as WebAssembly's does.
const inPlace = new WXW.Instance("wasm/add.wasm.br", {});
assert.equal(inPlace.exports.add(4, 5), 9, "a brotli module of the package, at once");
assert.equal(new WXW.Instance("wasm/add.wasm").exports.add(1, 1), 2, "and a plain one");
assert.equal(new WXW.Instance(module, {}).exports.add(6, 1), 7, "a Module is instantiated");
assert.ok(inPlace instanceof WebAssembly.Instance && inPlace instanceof WXW.Instance);
assert.throws(() => new WXW.Instance("wasm/missing.wasm.br", {}), /no such file/, "a missing file is thrown");

// The user data directory is the platform's URL of it, and the rest of env the engine's. An engine whose file calls do not
// take the URL keeps its own path.
assert.deepEqual(wx.env, { USER_DATA_PATH: "wxfile://usr", CACHE_PATH: "/cache" });
assert.equal(fakeMigo.env.USER_DATA_PATH, "/user", "the engine's own is not touched");
fakeMigo.env = { USER_DATA_PATH: "/user", CACHE_PATH: "/cache" };
delete globalThis.__migoWxAdapterInjected;
delete globalThis.requirePlugin;
await import("../src/index.js?an-engine-of-before");
assert.equal(globalThis.wx.env.USER_DATA_PATH, "/user", "an engine that does not take the URL");

// Idempotency on re-entry is exercised in bundle.test.mjs, which runs the
// raw script twice via vm.runInContext -- ESM import caching makes a second
// `import()` of this same module a no-op regardless, so it isn't a
// meaningful test of the guard at this level.

console.log("ADAPTER TEST PASSED");

// UnityPlugin: the start-up a Tuanjie (Unity) mini-game export hands to a plugin the platform hosts. The export's game.js
// carries the engine (`webgl.wasm.framework.unityweb.js`, an Emscripten factory it publishes as
// `unityNamespace.UnityModule`), its SDK and its configuration, and asks `requirePlugin('UnityPlugin').default` for the
// manager that loads the rest: the WebAssembly in the `wasmcode` subpackage, the data package in `data-package` (or on
// the build's CDN), and the engine's start. The platform's plugin is its provider's own code; this is the same role,
// written from what the export, its framework and its SDK (MIT) ask of it:
//
//   - `new UnityManager(managerConfig)`, then `onLaunchProgress(cb)`, `onModulePrepared(cb)`, `onLogError` and
//     `startGame()`; game.js publishes it as `GameGlobal.manager`, where the framework and the SDK reach it.
//   - The framework's Module: `instantiateWasm` compiles the brotli-compressed module through WXWebAssembly;
//     `wasmInstantiated`, which the framework waits for before it lets go of its "wasm-instantiate" dependency; the data
//     package, which it waits for as "wasm-preloadAssets" and which is written into its file system in `preRun`; the
//     canvas, the context attributes, `IsWxGame`.
//   - `UnityLoader.SystemInfo` (a global the framework reads bare) and `UnityLoader.UnityCache.XMLHttpRequest`, the
//     request class its web requests are made with (unityCacheRequestClass).
//   - `GameGlobal.Module`, the engine's module, which the SDK calls into (SendMessage), and the same module as
//     `GameGlobal.unityNamespace.Module`, where the SDK's audio reads it (a clip's bytes from its heap, its callbacks).
//   - `manager.gameInstance.Module`, the same module, where the SDK's video, open data domain and adverts read it and
//     where the code splitter puts the first part's exports.
//   - A game whose code was split (`preInstantiateWasm` and the rest on unityNamespace): see `_instantiateSplit`.
//   - What the framework and the SDK call on the manager: `Logger`, `TimeLogger`, `reporter`, `fs`, `isVisible`,
//     `getCachePath`, `PLUGIN_CACHE_PATH` (made when the manager is), `hideLoadingPage`, `font`, and the rest below.
//
// What the game downloads from its CDN is kept in its user data (unity-cache.js). What the platform's plugin adds for its
// own product -- a launch cover with a progress bar, launch reports to its analytics -- is not here: the launch events
// still fire, and reports go nowhere.

import { createFileCache } from "./unity-cache.js";

const LAUNCH = { launchPlugin: 0, loadWasm: 1, compileWasm: 2, loadAssets: 3, readAssets: 5, prepareGame: 6 };
const DATA_MAGICS = ["TuanjieWebData1.0\0", "UnityWebData1.0\0"];

// UTF-8 to a string, for a path in a data package: the platform's globals have no TextDecoder to count on.
function utf8(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length;) {
    const b = bytes[i++];
    let cp;
    if (b < 0x80) cp = b;
    else if (b < 0xe0) cp = ((b & 0x1f) << 6) | (bytes[i++] & 0x3f);
    else if (b < 0xf0) { cp = ((b & 0x0f) << 12) | ((bytes[i] & 0x3f) << 6) | (bytes[i + 1] & 0x3f); i += 2; }
    else { cp = ((b & 0x07) << 18) | ((bytes[i] & 0x3f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f); i += 3; }
    out += String.fromCodePoint(cp);
  }
  return out;
}

function dataMagic(bytes) {
  return DATA_MAGICS.find((m) => m.length <= bytes.length && [...m].every((c, i) => bytes[i] === c.charCodeAt(0)));
}
// Whether these are a data package's bytes: a server that sends the file with a Content-Encoding has it decompressed on
// its way here.
function isDataPackage(buffer) {
  return dataMagic(new Uint8Array(buffer)) !== undefined;
}

/// The files of a data package: `[path, bytes]` in the order it lists them. Its header is a magic string, the header's
/// length (u32, little-endian) and, for each file, its offset, its size and its path's length (u32 each) and its path.
export function parseDataPackage(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = dataMagic(bytes);
  if (!magic) throw new Error("UnityPlugin: the data package does not start with a data package's magic");
  const headerSize = view.getUint32(magic.length, true);
  const files = [];
  for (let p = magic.length + 4; p < headerSize;) {
    const offset = view.getUint32(p, true), size = view.getUint32(p + 4, true), pathLength = view.getUint32(p + 8, true);
    p += 12;
    const path = utf8(bytes.subarray(p, p + pathLength));
    p += pathLength;
    if (offset + size > bytes.length) throw new Error(`UnityPlugin: the data package's ${path} runs past its end`);
    files.push([path, bytes.subarray(offset, offset + size)]);
  }
  return files;
}

function osName(platform) {
  return { android: "Android", ios: "iOS", ohos: "HarmonyOS", windows: "Windows", mac: "macOS", linux: "Linux" }[platform] || String(platform || "");
}

function systemInfo(wx, config) {
  const sys = typeof wx.getSystemInfoSync === "function" ? wx.getSystemInfoSync() : {};
  const win = typeof wx.getWindowInfo === "function" ? wx.getWindowInfo() : sys;
  const webgl = config && config.contextConfig && config.contextConfig.contextType === 2 ? 2 : 1;
  return {
    width: win.screenWidth || sys.screenWidth || 0,
    height: win.screenHeight || sys.screenHeight || 0,
    os: osName(sys.platform),
    osVersion: String(sys.system || ""),
    browser: "",
    browserVersion: "",
    gpu: "",
    language: String(sys.language || ""),
    hasWebGL: webgl,
    hasFullscreen: false,
    hasCursorLock: false,
    hasThreads: false,
    hasWasm: true,
    hasWasmThreads: false,
    mobile: !["windows", "mac", "linux"].includes(sys.platform),
  };
}

function readPackageFile(fs, path) {
  return new Promise((resolve, reject) => {
    const fail = (err) => reject(new Error(`UnityPlugin: ${path}: ${err && err.errMsg}`));
    if (path.endsWith(".br")) {
      fs.readCompressedFile({ filePath: path, compressionAlgorithm: "br", success: (res) => resolve(res.data), fail });
    } else {
      fs.readFile({ filePath: path, success: (res) => resolve(res.data), fail });
    }
  });
}

function loadSubpackage(wx, name) {
  return new Promise((resolve, reject) => {
    if (typeof wx.loadSubpackage !== "function") { resolve(); return; }
    wx.loadSubpackage({ name, success: () => resolve(), fail: (err) => reject(new Error(`UnityPlugin: the subpackage ${name}: ${err && err.errMsg}`)) });
  });
}

function download(wx, url) {
  return new Promise((resolve, reject) => {
    wx.request({
      url, responseType: "arraybuffer",
      success: (res) => (res.statusCode >= 200 && res.statusCode < 300 ? resolve(res.data) : reject(new Error(`UnityPlugin: ${url}: HTTP ${res.statusCode}`))),
      fail: (err) => reject(new Error(`UnityPlugin: ${url}: ${err && err.errMsg}`)),
    });
  });
}

// `UnityLoader.UnityCache.XMLHttpRequest`: the class the framework makes the engine's web requests with
// (UnityWebRequest, and the engine's own -- Unity Analytics asks its server for a configuration as the first scene
// loads). The framework's `_JS_WebRequest_*` uses one in two ways:
//
//   - as a fetch: `openAndSend(url, init)` -- taken off the request and called bare -- for a promise of a response
//     with `status`, `url`, `headers` (`entries()`), `parsedBody` (the body's bytes) and `originXHR` (the request);
//     `init` has the method, the headers and the body (a view of the engine's heap). It reads `signal.aborted` to tell
//     an abort from a failure, and `paramsCache.method` and `.url` -- in its error handler too, so they are there from
//     the start -- to decide on a retry;
//   - as an XMLHttpRequest (`open`, `send`, `responseType`, `onload`, `status`, `response`; `onerror`, `ontimeout`,
//     `onabort`), for an asset bundle and a retry, reading `isReadFromCache` and handing it an `onsave`.
//
// A GET for bytes the cache keeps (unity-cache.js) is answered from its file when there is one (`isReadFromCache`), and
// is saved to it when there is not; `onsave` hears the file's path once it is there -- the SDK's audio plays that file,
// and the framework's bundle file system lets go of the bytes -- and `onsavefail` that it will not be. Any other
// request is wx.request, its body copied as it is sent: the engine's heap may move after.
export function unityCacheRequestClass(wx, cache) {
  const OPENED = 1, DONE = 4;
  class UnityCacheXMLHttpRequest {
    constructor() {
      this.readyState = 0;
      this.status = 0;
      this.statusText = "";
      this.response = null;
      this.responseText = "";
      this.responseType = "";
      this.responseURL = "";
      this.timeout = 0;
      this.withCredentials = false;
      this.upload = {};
      for (const type of ["readystatechange", "loadstart", "progress", "load", "error", "timeout", "abort", "loadend", "save", "savefail"]) {
        this[`on${type}`] = null;
      }
      this.isReadFromCache = false;
      this.paramsCache = { method: "", url: "" };
      this.postData = undefined;
      this.signal = { aborted: false };
      this._headers = {};
      this._keep = false;
      this._responseHeaders = {};
      this._task = null;
      this._pending = null;
      this._done = false;
      this.openAndSend = (url, init) => this._openAndSend(url, init || {});
    }

    open(method, url) {
      this.paramsCache = { method: String(method || "GET").toUpperCase(), url: String(url) };
      this._headers = {};
      this._responseHeaders = {};
      this.status = 0;
      this.response = null;
      this.responseText = "";
      this._task = null;
      this._done = false;
      this._state(OPENED);
    }

    setRequestHeader(name, value) {
      // Headers of this prefix are the game's words to the cache, not to the server. Of them, `skipclean` keeps the file
      // when room is made; `preload` (the bytes are not wanted, only the file) is answered as any other request is.
      const key = String(name).toLowerCase();
      if (key === "wechatminigame-skipclean") this._keep = String(value) !== "0";
      else if (!key.startsWith("wechatminigame-")) this._headers[String(name)] = String(value);
    }
    getResponseHeader(name) {
      const want = String(name).toLowerCase();
      const key = Object.keys(this._responseHeaders).find((k) => k.toLowerCase() === want);
      return key === undefined ? null : String(this._responseHeaders[key]);
    }
    getAllResponseHeaders() {
      return Object.keys(this._responseHeaders).map((k) => `${k.toLowerCase()}: ${this._responseHeaders[k]}\r\n`).join("");
    }
    overrideMimeType() {}

    send(body) {
      if (this.readyState !== OPENED) throw new Error("Failed to execute 'send' on 'XMLHttpRequest': The object's state must be OPENED.");
      this.postData = body;
      this.isReadFromCache = false;
      this._dispatch("loadstart");
      const { method, url } = this.paramsCache;
      const kept = cache && method === "GET" && this.responseType === "arraybuffer" && cache.cacheable(url);
      const file = kept ? cache.getCachePath(url) : "";
      if (!file) {
        this._request(body, kept);
        return;
      }
      this.isReadFromCache = true;
      this._task = { abort() {} };
      cache.read(file).then((bytes) => {
        this._loaded({ statusCode: 200, header: {}, data: bytes });
        this._saved(file);
      }, () => {
        if (this._done) return;
        this.isReadFromCache = false;
        this._request(body, kept);
      });
    }

    // Told in a task of its own: the framework sets `onsave` in its answer to the response.
    _saved(file, error) {
      setTimeout(() => { if (!this.signal.aborted) this._dispatch(error ? "savefail" : "save", error || file); }, 0);
    }

    _request(body, kept) {
      let data = body;
      if (ArrayBuffer.isView(body)) data = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
      else if (body instanceof ArrayBuffer) data = body.slice(0);
      const binary = this.responseType === "arraybuffer";
      const options = {
        url: this.paramsCache.url,
        method: this.paramsCache.method,
        header: { ...this._headers },
        responseType: binary ? "arraybuffer" : "text",
        dataType: "text",
        success: (res) => {
          this._loaded(res);
          if (!kept) return;
          if (!(this.status >= 200 && this.status < 300) || !this.response.byteLength) {
            this._saved("", new Error(`HTTP ${this.status}, ${this.response.byteLength} bytes`));
            return;
          }
          cache.save(cache.pathOf(this.paramsCache.url), this.response, this._keep)
            .then((file) => this._saved(file), (error) => this._saved("", error));
        },
        fail: (err) => this._failed(err),
      };
      if (data !== undefined && data !== null) options.data = data;
      if (this.timeout > 0) options.timeout = this.timeout;
      this._task = wx.request(options);
    }

    abort() {
      if (this.signal.aborted) return;
      this.signal.aborted = true;
      if (this._task && typeof this._task.abort === "function") this._task.abort();
      // A request in flight ends now, whether or not the platform reports the abort after.
      this._settle(null, new Error("Aborted."));
      if (this._task && !this._done) {
        this._done = true;
        this._state(DONE);
        this._dispatch("abort");
        this._dispatch("loadend");
      }
    }

    _state(state) {
      this.readyState = state;
      this._dispatch("readystatechange");
    }

    _dispatch(type, detail) {
      const handler = this[`on${type}`];
      if (typeof handler === "function") handler.call(this, detail === undefined ? { type, target: this } : detail);
    }

    _loaded(res) {
      if (this._done) return;
      this._done = true;
      this.status = res.statusCode | 0;
      this._responseHeaders = res.header || {};
      const data = res.data;
      if (this.responseType === "arraybuffer") {
        this.response = data instanceof ArrayBuffer ? data : new ArrayBuffer(0);
      } else {
        this.responseText = typeof data === "string" ? data : data == null ? "" : JSON.stringify(data);
        this.response = this.responseText;
      }
      this.responseURL = this.paramsCache.url;
      this._state(DONE);
      const size = this.response instanceof ArrayBuffer ? this.response.byteLength : this.responseText.length;
      this._settle({
        ok: this.status >= 200 && this.status < 300,
        status: this.status,
        statusText: this.statusText,
        url: this.responseURL,
        redirected: false,
        headers: new Map(Object.keys(this._responseHeaders).map((k) => [k.toLowerCase(), String(this._responseHeaders[k])])),
        parsedBody: new Uint8Array(this.response instanceof ArrayBuffer ? this.response : new ArrayBuffer(0)),
        originXHR: this,
      }, null);
      const progress = { type: "load", target: this, lengthComputable: true, loaded: size, total: size };
      this._dispatch("load", progress);
      this._dispatch("loadend", { ...progress, type: "loadend" });
    }

    _failed(err) {
      if (this._done) return;
      this._done = true;
      const message = String((err && err.errMsg) || "request:fail");
      const aborted = /abort/i.test(message);
      const timedOut = !aborted && /time ?out/i.test(message);
      if (aborted) this.signal.aborted = true;
      this._state(DONE);
      this._settle(null, new Error(aborted ? "Aborted." : timedOut ? "Connection timed out." : message));
      if (aborted) {
        this._dispatch("abort");
      } else if (timedOut) {
        this._dispatch("timeout");
      } else {
        // The weapp-adapter's XMLHttpRequest, which the framework's handlers were written against, hands onerror the
        // platform's errMsg.
        this._dispatch("error", message);
      }
      this._dispatch("loadend");
    }

    _settle(response, error) {
      const pending = this._pending;
      if (!pending) return;
      this._pending = null;
      if (error) pending.reject(error);
      else pending.resolve(response);
    }

    _openAndSend(url, init) {
      this.open(init.method || "GET", url);
      const headers = init.headers || {};
      for (const name of Object.keys(headers)) this.setRequestHeader(name, headers[name]);
      if (init.timeout > 0) this.timeout = init.timeout;
      this.responseType = "arraybuffer";
      return new Promise((resolve, reject) => {
        this._pending = { resolve, reject };
        this.send(init.body);
      });
    }
  }
  UnityCacheXMLHttpRequest.UNSENT = 0;
  UnityCacheXMLHttpRequest.OPENED = OPENED;
  UnityCacheXMLHttpRequest.HEADERS_RECEIVED = 2;
  UnityCacheXMLHttpRequest.LOADING = 3;
  UnityCacheXMLHttpRequest.DONE = DONE;
  return UnityCacheXMLHttpRequest;
}

function ensureDirectory(fs, path) {
  try {
    fs.accessSync(path);
  } catch {
    try { fs.mkdirSync(path, true); } catch (error) { console.warn("[UnityPlugin] could not make " + path + ": " + (error && (error.errMsg || error.message))); }
  }
}

// The engine's persistent directory, /idbfs, where it keeps PlayerPrefs and what a game saves: in a browser IndexedDB
// holds it (IDBFS), which the platform does not have. Here it is the engine's in-memory file system with a `syncfs`
// that mirrors it to a directory of the game's user data: read in when the engine populates it, written back -- and
// what it no longer has removed -- when the engine flushes it. The framework mounts it through the
// `tuanjieFileSystemInit` hook it calls in place of IDBFS's.
//
// An engine that never flushes it (Unity 2021's framework does not, in a mini-game) is given `changed`: a function called
// at every change under the directory, for its caller to have `flush` called. A flush then writes only what changed.
export function persistentFileSystem(FS, fs, root, changed = null) {
  const MEMFS = FS.filesystems && FS.filesystems.MEMFS;
  if (!MEMFS) throw new Error("UnityPlugin: the engine's file system has no MEMFS to keep /idbfs in");
  const exists = (path) => { try { fs.accessSync(path); return true; } catch { return false; } };
  const isDir = (path) => { try { return fs.statSync(path).isDirectory(); } catch { return false; } };
  const mkdirs = (path) => { if (!exists(path)) fs.mkdirSync(path, true); };
  // What is stored already, where changes are told of: a file's node by the path it is stored at, while it is as it was.
  const stored = new Map(), clean = new Set();
  let populating = false;
  const isStored = (target, node) => { stored.set(target, node); clean.add(node); };
  const tell = (node) => { if (!populating) { clean.delete(node); changed(); } };
  function populate(mountpoint, from) {
    if (!isDir(from)) return;
    for (const name of fs.readdirSync(from)) {
      const source = `${from}/${name}`, target = `${mountpoint}/${name}`;
      if (isDir(source)) {
        try { FS.mkdir(target); } catch { /* already there */ }
        populate(target, source);
      } else {
        FS.writeFile(target, new Uint8Array(fs.readFileSync(source)));
        if (changed) isStored(source, FS.lookupPath(target).node);
      }
    }
  }
  function entries(dir, out) {
    for (const name of FS.readdir(dir)) {
      if (name === "." || name === "..") continue;
      const path = `${dir}/${name}`;
      const isDirectory = FS.isDir(FS.stat(path).mode);
      out.push([path, isDirectory]);
      if (isDirectory) entries(path, out);
    }
    return out;
  }
  // MEMFS's operations on a node, each telling of what it changed; a new node has them too.
  const watching = new Map();
  function watched(node) {
    const told = (ops, names, target) => {
      if (!ops) return ops;
      if (!watching.has(ops)) {
        const own = Object.assign({}, ops);
        for (const name of names) {
          if (typeof ops[name] !== "function") continue;
          own[name] = (...args) => {
            const result = ops[name](...args);
            if (name === "mknod" || name === "symlink") watched(result);
            tell(target(args));
            return result;
          };
        }
        watching.set(ops, own);
        watching.set(own, own);
      }
      return watching.get(ops);
    };
    node.node_ops = told(node.node_ops, ["mknod", "symlink", "rename", "unlink", "rmdir", "setattr"], (args) => args[0]);
    node.stream_ops = told(node.stream_ops, ["write", "allocate", "msync"], (args) => args[0].node);
    return node;
  }
  function flush(mountpoint, to) {
    mkdirs(to);
    const kept = new Set();
    for (const [path, isDirectory] of entries(mountpoint, [])) {
      const target = to + path.slice(mountpoint.length);
      kept.add(target);
      if (isDirectory) { mkdirs(target); continue; }
      const node = changed && FS.lookupPath(path).node;
      if (changed && clean.has(node) && stored.get(target) === node) continue;
      const bytes = FS.readFile(path);
      fs.writeFileSync(target, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      if (changed) isStored(target, node);
    }
    for (const [target, node] of [...stored]) if (!kept.has(target)) { stored.delete(target); if (![...stored.values()].includes(node)) clean.delete(node); }
    const prune = (dir) => {
      for (const name of fs.readdirSync(dir)) {
        const path = `${dir}/${name}`;
        if (isDir(path)) { prune(path); if (!kept.has(path)) fs.rmdirSync(path, true); } else if (!kept.has(path)) fs.unlinkSync(path);
      }
    };
    prune(to);
  }
  return Object.assign({}, MEMFS, changed && { mount: (...args) => watched(MEMFS.mount(...args)) }, {
    syncfs(mount, toMemory, callback) {
      try {
        populating = true;
        try { if (toMemory) populate(mount.mountpoint, root); } finally { populating = false; }
        if (!toMemory) flush(mount.mountpoint, root);
        callback(null);
      } catch (error) {
        callback(error);
      }
    },
  });
}

// DATA_CDN as the package expects it: a prefix that ends its directory, or nothing.
function directory(url) {
  const text = String(url || "");
  return text && !text.endsWith("/") ? `${text}/` : text;
}

export function createUnityPlugin(options) {
  const env = (options && options.customEnv) || {};
  const wx = env.wx || globalThis.wx;
  const debug = (...args) => { if (typeof console.debug === "function") console.debug("[UnityPlugin]", ...args); };

  class UnityManager {
    constructor(config) {
      this.config = config;
      this.gameInstance = { Module: null };
      this.mainCalled = false;
      this.Module = null;
      this.onLogError = null;
      this.assetPath = `${String(config.DATA_CDN || "").replace(/\/$/, "")}/Assets`;
      this.isVisible = true;
      if (typeof wx.onShow === "function") wx.onShow(() => { this.isVisible = true; });
      if (typeof wx.onHide === "function") wx.onHide(() => { this.isVisible = false; });
      this._files = wx.getFileSystemManager();
      this.PLUGIN_CACHE_PATH = `${wx.env.USER_DATA_PATH}/__GAME_FILE_CACHE`;
      ensureDirectory(this._files, this.PLUGIN_CACHE_PATH);
      // The cache's calls are the manager's and its `fs`'s both: the framework and the SDK use either.
      const cache = createFileCache(this._files, this.PLUGIN_CACHE_PATH, env.unityNamespace || globalThis.unityNamespace || {});
      this.fs = cache;
      for (const name of ["getCachePath", "cleanCache", "cleanAllCache", "removeFile", "writeFile", "addFileInfo", "modifyFileInfo", "removeFileInfo"]) {
        this[name] = cache[name];
      }
      const timers = new Map();
      const timeStart = (label) => { timers.set(label, Date.now()); };
      const timeEnd = (label) => {
        const start = timers.get(label);
        timers.delete(label);
        const elapsed = start === undefined ? 0 : Date.now() - start;
        debug(`${label}: ${elapsed} ms`);
        return elapsed;
      };
      this.Logger = {
        pluginLog: debug,
        eventLog: debug,
        pluginError: (...args) => console.error("[UnityPlugin]", ...args),
        timeStart,
        timeEnd,
      };
      this.TimeLogger = { timeStart, timeEnd };
      // Reports to the platform's analytics: none here.
      this.reporter = { wxAssetBundle: { reportEmptyContent() {} }, alarm: { malloc() {} } };
      // The platform's common font (a system font the SDK can subset): none is offered here.
      this.font = {
        getCommonFont({ fail, complete } = {}) {
          if (typeof fail === "function") fail({ errMsg: "getCommonFont:fail no common font is offered" });
          if (typeof complete === "function") complete();
        },
        reportGetFontCost() {},
      };
      // What a newer splitter asks before the parts are joined: the platform's settings for it, by name. None is set, so it
      // goes by its own. The rest of the platform's `wasmsplit` runs single functions of a third part, which a splitter
      // does in the iOS high-performance mode only -- a mode no game is told it is in here.
      this.wasmsplit = { getFeatures: () => ({}) };
      this._progress = [];
      this._prepared = [];
      this._launchedAt = Date.now();
      this._stageAt = this._launchedAt;
      this._preloadList = [];
      this._concurrent = 0;
      this._started = false;
      this._split = false;
      this._secondPart = null;
    }

    onLaunchProgress(callback) { if (typeof callback === "function") this._progress.push(callback); }
    onModulePrepared(callback) { if (typeof callback === "function") this._prepared.push(callback); }

    hideLoadingPage() {}
    showAbort() {}
    setGameStage() {}
    setDataCDN(cdn) {
      this.config.DATA_CDN = cdn;
      this.assetPath = `${String(cdn || "").replace(/\/$/, "")}/Assets`;
      (env.unityNamespace || globalThis.unityNamespace).DATA_CDN = directory(cdn);
    }
    setPreloadList(list) { this._preloadList = Array.isArray(list) ? list.slice() : []; }
    setConcurrent(count) { this._concurrent = count | 0; }
    reportGameSceneError() {}
    reportCustomLaunchInfo() {}
    writeLog(...args) { console.log(...args); }
    writeWarn(...args) { console.warn(...args); }
    printErr(...args) { console.error(...args); }
    // What a split game's own code tells the plugin as it loads its second part. The platform's plugin reports it to the
    // splitter's tool, which decides by it what the first part should hold.
    beforeLoadSubWasm() {}
    subWasmDownloaded() { if (this._secondPart) this._secondPart.resolve(); }
    subWasmDownloadError(error) {
      if (this._secondPart) this._secondPart.reject(new Error(`UnityPlugin: the subpackage wasmcode1: ${error && error.errMsg}`));
    }
    subWasmCompiled() {}
    reportWaitTime() {}
    reportCalledFuncs() {}
    startFetchJsCode() {}
    reportInvokeWasmFuncInfo() {}
    // A video drawn by the platform's own view (iOS): none here, so the SDK plays it as an ordinary video.
    createWKVideo() { return null; }

    _emit(type) {
      const now = Date.now();
      const event = {
        type,
        data: {
          costTimeMs: now - this._stageAt,
          runTimeMs: now - this._launchedAt,
          loadDataPackageFromSubpackage: !!this.config.loadDataPackageFromSubpackage,
          isVisible: this.isVisible,
          useCodeSplit: this._split,
          isHighPerformance: false,
          needDownloadDataPackage: !this.config.loadDataPackageFromSubpackage,
        },
      };
      this._stageAt = now;
      for (const callback of this._progress) {
        try { callback(event); } catch (error) { this._error(error); }
      }
    }

    _error(error) {
      console.error("[UnityPlugin]", error && (error.stack || error.message) || error);
      if (typeof this.onLogError === "function") {
        try { this.onLogError(error); } catch { /* the game's own handler failed: nothing more to tell */ }
      }
    }

    _dataPackage() {
      const c = this.config;
      const file = `${c.DATA_FILE_MD5}.${c.GAME_NAME}.data.unityweb.bin`;
      const suffix = c.compressDataPackage ? ".br" : ".txt";
      if (c.loadDataPackageFromSubpackage) {
        return loadSubpackage(wx, "data-package").then(() => readPackageFile(this._files, `data-package/${file}${suffix}`));
      }
      // On the CDN it is the same file as in the subpackage, by the same name. The platform keeps it as it is once it is
      // decompressed, under the name without the suffix, and later launches read that.
      const ns = env.unityNamespace || globalThis.unityNamespace || {};
      const cdn = String(c.DATA_CDN || "").replace(/\/$/, "");
      const kept = `${this.PLUGIN_CACHE_PATH}/${file}`;
      const fetched = async () => {
        let data = await download(wx, `${cdn}/${ns.dataFileSubPrefix || ""}${file}${suffix}`);
        if (c.compressDataPackage && !isDataPackage(data)) data = await this._decompressed(data, `${kept}.br`);
        // Not waited for, and no launch fails for it: a file that could not be kept is downloaded again.
        if (isDataPackage(data)) this.fs.writeFile(kept, data).catch((error) => debug(String(error)));
        return data;
      };
      if (!this.fs.getCachePath(kept)) return fetched();
      return this.fs.read(kept).then((data) => { parseDataPackage(data); return data; }).catch(fetched);
    }

    // The file system is what decompresses, and it does so from a file.
    async _decompressed(data, path) {
      await new Promise((resolve, reject) => this._files.writeFile({
        filePath: path, data, success: resolve, fail: (err) => reject(new Error(`UnityPlugin: ${path}: ${err && err.errMsg}`)),
      }));
      try {
        return await readPackageFile(this._files, path);
      } finally {
        try { this._files.unlinkSync(path); } catch { /* it is the cache's to remove */ }
      }
    }

    // A game whose code was split (`unityNamespace.useWasmCodeSplit`). The platform's tool cuts a game's WebAssembly in two -- what a launch needs in the
    // `wasmcode` subpackage, the rest in `wasmcode1` -- and puts the code that joins them in the game's package, on
    // unityNamespace. The plugin's part is to call it around the first part's instantiation:
    //
    //   - `preInstantiateWasm(_, imports)` adds what the parts import from each other (`asm2wasm`, `primary`, `wasm_split`);
    //   - `postInstantiateWasm(imports, result, receive)` hands the first part's exports to the second, and `receive` the
    //     instance once the engine may start;
    //   - `compileSubWasm()` fetches the second part, telling the manager when it has (`subWasmDownloaded`).
    //
    // When the first part calls a function it does not have, that code loads the second. On Android it does so where it
    // stands, inside the call, with `new WXWebAssembly.Instance(path)` -- after a wait for the subpackage that holds the
    // thread (`loadSubpackage`'s `waiterMode`), if it is not there yet, which no engine here can do. So the second part is
    // fetched before the engine starts, and is only ever compiled inside a call.
    _instantiateSplit(ns, path, imports, receive) {
      const secondPart = new Promise((resolve, reject) => { this._secondPart = { resolve, reject }; });
      ns.compileSubWasm();
      ns.preInstantiateWasm(path, imports);
      return Promise.all([globalThis.WXWebAssembly.instantiate(path, imports), secondPart])
        .then(([result]) => ns.postInstantiateWasm(imports, result, receive));
    }

    startGame() {
      if (this._started) return;
      this._started = true;
      const c = this.config;
      const ns = env.unityNamespace || globalThis.unityNamespace;
      if (!ns || typeof ns.UnityModule !== "function") {
        this._error(new Error("UnityPlugin: unityNamespace.UnityModule, the engine's factory, is not there"));
        return;
      }
      this._split = !!ns.useWasmCodeSplit;
      // The build's configuration, where the rest of the package reads it: game.js makes the SDK's audio its URLs of
      // DATA_CDN, the framework knows its bundles by it, and a splitter's code finds the build's files.
      const names = { eventLog: this.Logger.eventLog, DATA_CDN: directory(c.DATA_CDN) };
      for (const key of ["DATA_FILE_MD5", "CODE_FILE_MD5", "GAME_NAME", "APPID", "DATA_FILE_SIZE", "OPT_DATA_FILE_SIZE", "useOffscreenCanvas", "PROFILER_UPLOAD_URL"]) {
        names[key] = c[key];
      }
      const name = (namespace) => {
        for (const key of Object.keys(names)) if (namespace[key] === undefined) namespace[key] = names[key];
      };
      name(ns);
      this._emit(LAUNCH.launchPlugin);
      const UnityLoader = Object.assign(ns.UnityLoader || {}, {
        SystemInfo: systemInfo(wx, c),
        UnityCache: { XMLHttpRequest: unityCacheRequestClass(wx, this.fs) },
      });
      ns.UnityLoader = UnityLoader;
      globalThis.UnityLoader = UnityLoader;
      // The framework's main loop schedules itself only when the loop runner is on; this plugin leaves the frames to it.
      if (ns.isLoopRunnerEnable === undefined) ns.isLoopRunnerEnable = true;

      const cdn = String(c.DATA_CDN || "").replace(/\/$/, "");
      const resolveBuildUrl = (path) => (/^[a-z]+:\/\//i.test(path) || !cdn ? path : `${cdn}/${path}`);
      const codePath = `wasmcode/${c.CODE_FILE_MD5}.${c.GAME_NAME}.wasm.code.unityweb.wasm.br`;
      const wasmcode = loadSubpackage(wx, "wasmcode");
      let files = null;
      const manager = this;
      const canvas = env.canvas || globalThis.canvas;
      // The engine names its canvas by id for its input and its CSS selector (jsCanvasSelector): a mini-game canvas has
      // none of its own.
      if (canvas && !canvas.id) canvas.id = "canvas";
      const persistentDirectory = (changed) => persistentFileSystem(ns.FS, this._files, `${wx.env.USER_DATA_PATH}/__UNITY_IDBFS`, changed);
      const mountPersistent = (type) => {
        const FS = ns.FS;
        FS.mkdir("/idbfs");
        const node = FS.mount(type, { autoPersist: !!Module.autoSyncPersistentDataPath }, "/idbfs");
        Module.addRunDependency("JS_FileSystem_Mount");
        FS.syncfs(true, (error) => {
          if (error) manager._error(error);
          Module.removeRunDependency("JS_FileSystem_Mount");
        });
        return node;
      };
      const Module = {
        canvas,
        IsWxGame: true,
        webglContextAttributes: { preserveDrawingBuffer: false, powerPreference: 2 },
        streamingAssetsUrl: resolveBuildUrl("StreamingAssets"),
        resolveBuildUrl,
        locateFile: (path) => path,
        print: (text) => console.log(text),
        printErr: (text) => { console.error(text); },
        errorHandler: (error) => { manager._error(error); return false; },
        abortHandler: (reason) => { manager._error(reason); return false; },
        instantiateWasm(imports, receive) {
          manager._emit(LAUNCH.loadWasm);
          wasmcode
            .then(() => (manager._split ? manager._instantiateSplit(ns, codePath, imports, receive)
              : globalThis.WXWebAssembly.instantiate(codePath, imports).then((result) => receive(result.instance, result.module))))
            .catch((error) => manager._error(error));
          return {};
        },
        calledMainCb() { manager.mainCalled = true; },
        wasmInstantiated() { manager._emit(LAUNCH.compileWasm); },
        // /idbfs on the game's user data rather than IndexedDB (persistentFileSystem). Tuanjie's framework and Unity's
        // each have a hook of their own to mount it.
        tuanjieFileSystemInit() { mountPersistent(persistentDirectory()); },
        unityFileSystemInit() {
          // Unity 2022's writes it back through IDBFS itself, whenever the engine asks or -- with autoSyncPersistentDataPath
          // -- a file changes, to the mount it kept, and only if it was told there is an IndexedDB. So it stays IDBFS, with
          // the user data for its database.
          if (ns.IDBFS && typeof ns.IDBFS.queuePersist === "function") {
            Module.indexedDB = true;
            Module.__unityIdbfsMount = mountPersistent(Object.assign(ns.IDBFS, { syncfs: persistentDirectory().syncfs }));
            return;
          }
          // An older one's does not, in a mini-game: the changes are written here, as often as that framework would (a
          // second after the first of them) and when the game goes to the background, after which it may be killed. It is
          // not told of an IndexedDB, which it would look for changes for with a timer of the page's loader.
          let mount = null, timer = 0;
          const write = () => {
            if (!timer) return;
            clearTimeout(timer);
            timer = 0;
            mount.type.syncfs(mount, false, (error) => { if (error) manager._error(error); });
          };
          const own = persistentDirectory(() => { if (!timer) timer = setTimeout(write, 1000); });
          if (typeof wx.onHide === "function") wx.onHide(write);
          mount = mountPersistent(own).mount;
        },
        preRun: [() => {
          // The data package's files, where the engine reads them: the root of its file system.
          for (const [path, bytes] of files) {
            const slash = path.lastIndexOf("/");
            const dir = slash < 0 ? "" : path.slice(0, slash);
            if (dir) Module.FS_createPath("/", dir, true, true);
            Module.FS_createDataFile(`/${dir}`, path.slice(slash + 1), bytes, true, true, true);
          }
          files = null;
          manager._emit(LAUNCH.readAssets);
          for (const callback of manager._prepared) {
            try { callback(Module); } catch (error) { manager._error(error); }
          }
        }],
      };
      this.Module = Module;
      this.gameInstance.Module = Module;
      // The engine starts once its code's subpackage is there, after startGame has returned: game.js publishes the
      // manager as GameGlobal.manager only then, and the engine calls it from its first line.
      const data = this._dataPackage();
      data.catch(() => {}); // it may fail before the code is there; it is told of below, once
      wasmcode
        .then(() => {
          // The SDK reaches the engine's module as GameGlobal.Module (its SendMessage, its exports) and, in its audio,
          // as GameGlobal.unityNamespace.Module: a clip is read from that module's heap when it loads, and its
          // callbacks go through it. Nothing in the package publishes either, so the plugin does -- on the namespace
          // the SDK reads, which is the one game.js hands over unless something replaced the global first.
          const global = globalThis.GameGlobal || globalThis;
          global.Module = Module;
          ns.Module = Module;
          if (global.unityNamespace && global.unityNamespace !== ns) {
            global.unityNamespace.Module = Module;
            name(global.unityNamespace);
          }
          const ready = ns.UnityModule(Module);
          data
            .then((buffer) => {
              files = parseDataPackage(buffer);
              this._emit(LAUNCH.loadAssets);
              Module.removeRunDependency("wasm-preloadAssets");
            })
            .catch((error) => this._error(error));
          return ready;
        })
        .then(() => this._emit(LAUNCH.prepareGame), (error) => this._error(error));
    }
  }

  return { default: UnityManager };
}

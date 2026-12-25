// requirePlugin and the UnityPlugin provider, against fakes of what they reach: the engine's file system (for game.json,
// the package and the game's user data), the platform's subpackage loading and WXWebAssembly, and -- for UnityPlugin --
// an engine factory that behaves as the Emscripten framework a Tuanjie export carries does where the plugin meets it
// (its run dependencies, its file system calls, instantiateWasm, preRun).
// Run with `node tests/plugins.test.mjs` from this dir or via npm test.

import assert from "node:assert/strict";
import { installRequirePlugin, registerPluginProvider } from "../src/require-plugin.js";
import { createFileCache } from "../src/plugins/unity-cache.js";
import { createUnityPlugin, parseDataPackage, persistentFileSystem, unityCacheRequestClass } from "../src/plugins/unity.js";

const encoder = new TextEncoder();
const bytes = (...values) => new Uint8Array(values);
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// ---- An in-memory file system with the platform's FileSystemManager calls the plugin makes.
function fakeFileSystem(files = {}) {
  const store = new Map(Object.entries(files));
  const dirs = new Set();
  const parent = (path) => path.slice(0, path.lastIndexOf("/"));
  const addDirs = (path) => { for (let p = path; p && !dirs.has(p); p = parent(p)) dirs.add(p); };
  for (const path of store.keys()) addDirs(parent(path));
  const missing = (call, path) => Object.assign(new Error(`${call}:fail no such file or directory ${path}`), { errMsg: `${call}:fail no such file or directory ${path}` });
  const asBuffer = (data) => (typeof data === "string" ? encoder.encode(data).buffer : data);
  const fs = {
    store, dirs, made: [],
    accessSync(path) { if (!store.has(path) && !dirs.has(path)) throw missing("accessSync", path); },
    statSync(path) {
      if (!store.has(path) && !dirs.has(path)) throw missing("statSync", path);
      return { isDirectory: () => dirs.has(path), isFile: () => store.has(path), size: store.has(path) ? asBuffer(store.get(path)).byteLength : 0, lastModifiedTime: 1 };
    },
    mkdirSync(path, recursive) { if (!recursive && !dirs.has(parent(path))) throw missing("mkdirSync", path); addDirs(path); fs.made.push(path); },
    readdirSync(dir) {
      if (!dirs.has(dir)) throw missing("readdirSync", dir);
      const names = new Set();
      for (const p of [...store.keys(), ...dirs]) if (parent(p) === dir) names.add(p.slice(dir.length + 1));
      return [...names];
    },
    readFileSync(path, encoding) {
      if (!store.has(path)) throw missing("readFileSync", path);
      const data = store.get(path);
      if (encoding === "utf8") return typeof data === "string" ? data : new TextDecoder().decode(data);
      return asBuffer(data).slice(0);
    },
    writeFileSync(path, data) {
      if (!dirs.has(parent(path))) throw missing("writeFileSync", path);
      store.set(path, asBuffer(data).slice(0));
    },
    unlinkSync(path) { if (!store.delete(path)) throw missing("unlinkSync", path); },
    rmdirSync(path) { dirs.delete(path); },
    readFile({ filePath, success, fail }) {
      queueMicrotask(() => (store.has(filePath) ? success({ data: asBuffer(store.get(filePath)).slice(0) }) : fail(missing("readFile", filePath))));
    },
    readCompressedFile({ filePath, fail }) { queueMicrotask(() => fail(missing("readCompressedFile", filePath))); },
    writeFile({ filePath, data, success, fail }) {
      queueMicrotask(() => { try { fs.writeFileSync(filePath, data); } catch (error) { fail(error); return; } success(); });
    },
    rename({ oldPath, newPath, success, fail }) {
      queueMicrotask(() => {
        if (!store.has(oldPath)) { fail(missing("rename", oldPath)); return; }
        store.set(newPath, store.get(oldPath)); store.delete(oldPath); success();
      });
    },
    unlink({ filePath, complete }) { store.delete(filePath); queueMicrotask(() => complete && complete()); },
  };
  return fs;
}

// ---- A data package: the magic, the header's end, then each file's offset, size, path length and path, then the files.
function dataPackage(entries, magic = "TuanjieWebData1.0\0") {
  const paths = entries.map(([path]) => encoder.encode(path));
  let headerEnd = magic.length + 4;
  for (const p of paths) headerEnd += 12 + p.length;
  const total = headerEnd + entries.reduce((n, [, data]) => n + data.length, 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  for (let i = 0; i < magic.length; i++) out[i] = magic.charCodeAt(i);
  view.setUint32(magic.length, headerEnd, true);
  let p = magic.length + 4, offset = headerEnd;
  entries.forEach(([, data], i) => {
    view.setUint32(p, offset, true); view.setUint32(p + 4, data.length, true); view.setUint32(p + 8, paths[i].length, true);
    out.set(paths[i], p + 12);
    p += 12 + paths[i].length;
    out.set(data, offset);
    offset += data.length;
  });
  return out.buffer;
}

// =====================================================================================================================
// requirePlugin
{
  const made = [];
  registerPluginProvider("TestPlugin", (options, declared) => { made.push([options, declared]); return { default: "the plugin's exports" }; });
  const declaration = { version: "1.0.0", provider: "wx0123" };
  const gameJson = JSON.stringify({ plugins: { TestPlugin: declaration, Unprovided: { version: "2" } } });
  const migo = { getFileSystemManager: () => fakeFileSystem({ "game.json": gameJson }) };
  const global = {};
  installRequirePlugin(global, migo);
  assert.equal(typeof global.requirePlugin, "function", "requirePlugin is published");
  assert.equal(Object.keys(global).includes("requirePlugin"), false, "and is not enumerable, as the platform's globals are not");

  const options = { customEnv: { tag: 1 } };
  const exports = global.requirePlugin("TestPlugin", options);
  assert.equal(exports.default, "the plugin's exports", "a declared, provided plugin's exports");
  assert.deepEqual(made, [[options, declaration]], "made with the options and the game's declaration of it");
  assert.equal(global.requirePlugin("TestPlugin"), exports, "made once, and shared by every requirePlugin of it");
  assert.equal(made.length, 1);

  assert.throws(() => global.requirePlugin("Unprovided"), /plugin "Unprovided" is not defined: this platform provides no plugin of that name/,
    "a declared plugin no provider here implements is not defined");
  registerPluginProvider("Undeclared", () => ({}));
  assert.throws(() => global.requirePlugin("Undeclared"), /plugin "Undeclared" is not defined: game.json declares no plugin of that name/,
    "a provided plugin the game does not declare is not defined");

  // A game.json an editor wrote with a byte order mark declares its plugins as one without.
  const marked = {};
  installRequirePlugin(marked, { getFileSystemManager: () => fakeFileSystem({ "game.json": `\uFEFF${gameJson}` }) });
  assert.throws(() => marked.requirePlugin("Undeclared"), /plugin "Undeclared" is not defined: game.json declares no plugin of that name/,
    "a byte order mark does not make game.json unreadable, which would let any provided plugin be required");
  assert.deepEqual(marked.requirePlugin("TestPlugin").default, "the plugin's exports", "and a declared one is still required");

  // game.json unreadable (a game run without one): every provided plugin may be required.
  const bare = {};
  installRequirePlugin(bare, { getFileSystemManager: () => fakeFileSystem({}) });
  assert.deepEqual(bare.requirePlugin("Undeclared"), {}, "without a game.json, a provided plugin is required by its name");
  assert.throws(() => bare.requirePlugin("Nothing"), /is not defined: this platform provides no plugin/);

  // A requirePlugin already there (the host's own) is left alone.
  const hosted = { requirePlugin: () => "the host's" };
  installRequirePlugin(hosted, migo);
  assert.equal(hosted.requirePlugin(), "the host's", "a host's own requirePlugin is kept");
}

// =====================================================================================================================
// requirePlugin of a game engine plugin: declared with a `path`, its code in that folder of the package
{
  const gameJson = JSON.stringify({ plugins: {
    cocos: { provider: "wx7095f7fa398a2f30", version: "3.8.0", path: "cocos/" },
    noManifest: { provider: "wx01", version: "1", path: "missing" },
    noPath: { provider: "wx02", version: "1" },
  } });
  const files = { "game.json": gameJson, "cocos/plugin.json": JSON.stringify({ main: "./base.js" }) };
  const loaded = [];
  const global = {
    // The engine's package module loader: what it evaluates a package file as, by the file's path in the package.
    [Symbol.for("migo.packageModule")]: (path) => { loaded.push(path); return { file: path }; },
  };
  installRequirePlugin(global, { getFileSystemManager: () => fakeFileSystem(files) });

  const engine = global.requirePlugin("cocos");
  assert.deepEqual(engine, { file: "/cocos/base.js" }, "the plugin's exports are its entry's, plugin.json's main in its folder");
  assert.equal(global.requirePlugin("cocos"), engine, "made once");
  const chunk = global.requirePlugin("cocos/coordinates-converts-utils-bf8713a9.js");
  assert.deepEqual(chunk, { file: "/cocos/coordinates-converts-utils-bf8713a9.js" }, "a file of the plugin, by its path in the plugin");
  assert.deepEqual(loaded, ["/cocos/base.js", "/cocos/coordinates-converts-utils-bf8713a9.js"], "each loaded once, from the package root");

  assert.throws(() => global.requirePlugin("noManifest"), /plugin "noManifest" has no readable missing\/plugin.json/,
    "a plugin folder without its plugin.json names no entry");
  assert.throws(() => global.requirePlugin("noPath"), /plugin "noPath" is not defined: this platform provides no plugin/,
    "a declared plugin with neither a provider here nor a folder is not defined");
  assert.throws(() => global.requirePlugin("other/file.js"), /plugin "other" is not defined: game.json declares no plugin/,
    "a file of an undeclared plugin is not defined either");

  // An engine without the package module loader: the plugin cannot be loaded, and says why.
  const old = {};
  installRequirePlugin(old, { getFileSystemManager: () => fakeFileSystem(files) });
  assert.throws(() => old.requirePlugin("cocos"), /this engine loads no package module by its path/);
}

// =====================================================================================================================
// parseDataPackage
{
  // "Data/资源.bin" is a three-byte UTF-8 path, "\u{1F3B2}.txt" a four-byte one.
  const pkg = dataPackage([
    ["data.unity3d", bytes(1, 2, 3)],
    ["Data/资源.bin", bytes(4)],
    ["\u{1F3B2}.txt", bytes()],
  ]);
  const files = parseDataPackage(pkg);
  assert.deepEqual(files.map(([path]) => path), ["data.unity3d", "Data/资源.bin", "\u{1F3B2}.txt"], "the paths, decoded as UTF-8, in order");
  assert.deepEqual([...files[0][1]], [1, 2, 3], "each file's bytes");
  assert.deepEqual([...files[1][1]], [4]);
  assert.equal(files[2][1].length, 0, "an empty file is a file");
  assert.equal(parseDataPackage(dataPackage([["a", bytes(9)]], "UnityWebData1.0\0"))[0][0], "a", "Unity's own magic is a data package too");
  assert.throws(() => parseDataPackage(encoder.encode("not a package at all").buffer), /does not start with a data package's magic/);
  const truncated = pkg.slice(0, pkg.byteLength - 3);
  assert.throws(() => parseDataPackage(truncated), /runs past its end/, "a file that runs past the package's end is refused");
}

// =====================================================================================================================
// persistentFileSystem: /idbfs mirrored to the game's user data
{
  // The engine's file system, as far as syncfs reaches it.
  const memory = new Map(); // path -> Uint8Array, or null for a directory
  const FS = {
    filesystems: { MEMFS: { mount: "MEMFS.mount", node_ops: "MEMFS.node_ops" } },
    mkdir(path) { if (memory.has(path)) throw new Error("EEXIST"); memory.set(path, null); },
    writeFile(path, data) { memory.set(path, new Uint8Array(data)); },
    readFile(path) { return memory.get(path); },
    unlink(path) { memory.delete(path); },
    readdir(dir) { return [".", "..", ...[...memory.keys()].filter((p) => p.slice(0, p.lastIndexOf("/")) === dir).map((p) => p.slice(dir.length + 1))]; },
    stat(path) { return { mode: memory.get(path) === null ? 0o40000 : 0o100000 }; },
    isDir(mode) { return (mode & 0o170000) === 0o40000; },
  };
  memory.set("/idbfs", null);
  const root = "usr/__UNITY_IDBFS";
  const fs = fakeFileSystem({ [`${root}/top.txt`]: encoder.encode("top").buffer, [`${root}/prefs/player.dat`]: bytes(7, 8).buffer });
  const idbfs = persistentFileSystem(FS, fs, root);
  assert.equal(idbfs.mount, "MEMFS.mount", "the engine's MEMFS, kept in memory");
  assert.equal(idbfs.node_ops, "MEMFS.node_ops");
  assert.equal(FS.filesystems.MEMFS.syncfs, undefined, "MEMFS itself is not changed");
  const mount = { mountpoint: "/idbfs" };
  const sync = (toMemory) => new Promise((resolve, reject) => idbfs.syncfs(mount, toMemory, (error) => (error ? reject(error) : resolve())));

  await sync(true);
  assert.deepEqual([...memory.get("/idbfs/prefs/player.dat")], [7, 8], "populated from the user data, directories and all");
  assert.equal(new TextDecoder().decode(memory.get("/idbfs/top.txt")), "top");

  memory.delete("/idbfs/top.txt");
  memory.set("/idbfs/prefs/player.dat", bytes(9));
  memory.set("/idbfs/saves", null);
  memory.set("/idbfs/saves/slot1", bytes(1, 1));
  await sync(false);
  assert.deepEqual([...new Uint8Array(fs.store.get(`${root}/prefs/player.dat`))], [9], "a changed file is written back");
  assert.deepEqual([...new Uint8Array(fs.store.get(`${root}/saves/slot1`))], [1, 1], "a new file, in a new directory");
  assert.equal(fs.store.has(`${root}/top.txt`), false, "what the engine no longer has is removed");
  memory.delete("/idbfs/saves/slot1");
  memory.delete("/idbfs/saves");
  await sync(false);
  assert.equal(fs.dirs.has(`${root}/saves`), false, "a directory too");

  // The first flush of a game that has never saved makes the directory.
  const fresh = fakeFileSystem({});
  fresh.dirs.add("usr");
  const freshFs = persistentFileSystem(FS, fresh, "usr/__UNITY_IDBFS");
  await new Promise((resolve) => freshFs.syncfs(mount, true, resolve));
  await new Promise((resolve) => freshFs.syncfs(mount, false, resolve));
  assert.ok(fresh.store.has("usr/__UNITY_IDBFS/prefs/player.dat"), "flushed into a directory it made");

  // A failure is the callback's, not a throw through the engine.
  const broken = persistentFileSystem(FS, { ...fs, readdirSync() { throw new Error("disk gone"); }, statSync: () => ({ isDirectory: () => true }) }, root);
  const error = await new Promise((resolve) => broken.syncfs(mount, true, resolve));
  assert.match(String(error), /disk gone/, "an error reaches syncfs's callback");
  assert.throws(() => persistentFileSystem({ filesystems: {} }, fs, root), /no MEMFS/);
}

// The engine's file system as emscripten builds it, as far as /idbfs goes: nodes, whose tables of operations are shared.
function emscriptenFileSystem() {
  const DIR = 0o40000, FILE = 0o100000;
  const dirOps = {
    mknod: (parent, name, mode) => MEMFS.createNode(parent, name, mode),
    rename(node, dir, name) { delete node.parent.contents[node.name]; dir.contents[name] = node; node.parent = dir; node.name = name; },
    unlink(parent, name) { delete parent.contents[name]; }, rmdir(parent, name) { delete parent.contents[name]; }, setattr() {},
  };
  const fileOps = { setattr(node, { size }) { if (size !== undefined) node.data = node.data.slice(0, size); } };
  const fileStream = { write(stream, buffer) { stream.node.data = Uint8Array.from([...stream.node.data, ...buffer]); return buffer.length; }, read() {} };
  const MEMFS = {
    mount: () => MEMFS.createNode(null, "/", DIR),
    createNode(parent, name, mode) {
      const node = { parent, name, mode, node_ops: mode === DIR ? dirOps : fileOps, stream_ops: mode === DIR ? {} : fileStream, contents: {}, data: new Uint8Array(0) };
      if (parent) parent.contents[name] = node;
      return node;
    },
  };
  let root = null, point = "";
  const node = (path) => path.slice(point.length).split("/").filter(Boolean).reduce((at, name) => { if (!at.contents[name]) throw new Error(`ENOENT ${path}`); return at.contents[name]; }, root);
  const split = (path) => [node(path.slice(0, path.lastIndexOf("/"))), path.slice(path.lastIndexOf("/") + 1)];
  const make = (path, mode) => { const [dir, name] = split(path); if (dir.contents[name]) throw new Error("EEXIST"); return dir.node_ops.mknod(dir, name, mode); };
  const FS = {
    filesystems: { MEMFS }, reads: [],
    mount(type, options, mountpoint) { point = mountpoint; root = type.mount({ mountpoint }); root.mount = { type, options, mountpoint }; return root; },
    syncfs(populate, callback) { root.mount.type.syncfs(root.mount, populate, callback); },
    mkdir(path) { if (path !== "/idbfs") make(path, DIR); },
    lookupPath: (path) => ({ node: node(path) }),
    open: (path) => { let is; try { is = node(path); } catch { is = make(path, FILE); } return { node: is, stream_ops: is.stream_ops }; },
    write: (stream, data) => stream.stream_ops.write(stream, data, 0, data.length),
    truncate(path, size) { const is = node(path); is.node_ops.setattr(is, { size }); },
    writeFile(path, data) { const stream = FS.open(path); FS.truncate(path, 0); FS.write(stream, data); },
    readFile(path) { FS.reads.push(path); return node(path).data; },
    readdir: (dir) => [".", "..", ...Object.keys(node(dir).contents)],
    stat: (path) => ({ mode: node(path).mode }), isDir: (mode) => mode === DIR,
    unlink(path) { const [dir, name] = split(path); dir.node_ops.unlink(dir, name); },
    rmdir(path) { const [dir, name] = split(path); dir.node_ops.rmdir(dir, name); },
    rename(from, to) { const [dir, name] = split(to), is = node(from); is.parent.node_ops.rename(is, dir, name); },
  };
  return FS;
}

// Told of its changes: every kind of change is, a flush writes what changed and nothing else, and MEMFS stays itself.
{
  const FS = emscriptenFileSystem(), root = "usr/__UNITY_IDBFS";
  const fs = fakeFileSystem({ [`${root}/a`]: bytes(1).buffer, [`${root}/d/b`]: bytes(2).buffer });
  let told = 0;
  const type = persistentFileSystem(FS, fs, root, () => { told++; });
  const mounted = FS.mount(type, {}, "/idbfs").mount;
  const wrote = [], write = fs.writeFileSync;
  fs.writeFileSync = (path, data) => { wrote.push(path.slice(root.length)); write(path, data); };
  const flush = () => { wrote.length = 0; FS.reads.length = 0; type.syncfs(mounted, false, (error) => assert.equal(error, null)); return [...wrote].sort(); };
  const of = (path) => [...new Uint8Array(fs.store.get(root + path))];
  type.syncfs(mounted, true, (error) => assert.equal(error, null));
  assert.equal(told, 0, "what is read in at the start is no change");
  assert.deepEqual([...FS.readFile("/idbfs/d/b")], [2]);
  assert.deepEqual(flush(), [], "and is not written again");
  assert.deepEqual(FS.reads, [], "nor read for it");

  const change = (what, files, act) => { const before = told; act(); assert.ok(told > before, `${what} is told of`); assert.deepEqual(flush(), files, what); assert.deepEqual(flush(), [], `${what}: once`); };
  const log = FS.open("/idbfs/d/b");
  change("a write to a file that stays open", ["/d/b"], () => FS.write(log, bytes(3)));
  assert.deepEqual(of("/d/b"), [2, 3]);
  change("a new file", ["/c"], () => FS.writeFile("/idbfs/c", bytes(4)));
  change("a file cut short", ["/d/b"], () => FS.truncate("/idbfs/d/b", 1));
  assert.deepEqual(of("/d/b"), [2]);
  change("a file under another name", ["/e"], () => FS.rename("/idbfs/c", "/idbfs/e"));
  assert.deepEqual([fs.store.has(`${root}/c`), of("/e")], [false, [4]]);
  change("a file over another", ["/a"], () => FS.rename("/idbfs/e", "/idbfs/a"));
  assert.deepEqual(of("/a"), [4]);
  change("a file gone", [], () => FS.unlink("/idbfs/a"));
  assert.equal(fs.store.has(`${root}/a`), false);
  change("a directory", ["/n/f"], () => { FS.mkdir("/idbfs/n"); FS.writeFile("/idbfs/n/f", bytes(5)); });
  change("a directory under another name, and what is in it", ["/m/f"], () => FS.rename("/idbfs/n", "/idbfs/m"));
  assert.deepEqual([fs.dirs.has(`${root}/n`), of("/m/f")], [false, [5]]);
  change("the last file of a directory gone", [], () => FS.unlink("/idbfs/m/f"));
  change("a directory gone", [], () => FS.rmdir("/idbfs/m"));
  assert.equal(fs.dirs.has(`${root}/m`), false);
  assert.equal(fs.dirs.has(`${root}/n`), false);
  const before = told, other = FS.filesystems.MEMFS.createNode(null, "x", 0o100000);
  other.stream_ops.write({ node: other }, bytes(1));
  assert.equal(told, before, "a file of the engine's outside the directory is nobody's change");
}

// =====================================================================================================================
// UnityPlugin's manager: the start-up, against a fake of the export's framework
{
  const CONFIG = { DATA_FILE_MD5: "d00d", CODE_FILE_MD5: "c0de", GAME_NAME: "webgl", DATA_CDN: "https://cdn.example.com/game", loadDataPackageFromSubpackage: true, compressDataPackage: false };
  const dataPath = "data-package/d00d.webgl.data.unityweb.bin.txt";
  const codePath = "wasmcode/c0de.webgl.wasm.code.unityweb.wasm.br";

  function setUp({ withFactory = true } = {}) {
    const fs = fakeFileSystem({ [dataPath]: dataPackage([["data.unity3d", bytes(1, 2)], ["Il2CppData/Metadata/global-metadata.dat", bytes(3)]]) });
    fs.dirs.add("wxfile://usr");
    const subpackages = [];
    const shown = [];
    const wx = {
      env: { USER_DATA_PATH: "wxfile://usr" },
      getFileSystemManager: () => fs,
      loadSubpackage({ name, success }) { subpackages.push(name); setTimeout(success, 0); },
      getSystemInfoSync: () => ({ platform: "android", screenWidth: 360, screenHeight: 640, system: "Android 12", language: "zh_CN" }),
      onShow: (cb) => shown.push(["show", cb]),
      onHide: (cb) => shown.push(["hide", cb]),
    };
    const instantiated = [];
    globalThis.WXWebAssembly = { instantiate: (path, imports) => { instantiated.push([path, imports]); return Promise.resolve({ instance: "instance", module: "module" }); } };
    globalThis.GameGlobal = {};
    delete globalThis.UnityLoader;
    const seen = { managerAtStart: undefined, calls: 0, created: [], received: null, ran: false };
    const ns = {};
    if (withFactory) {
      // The framework, where the plugin meets it: run dependencies on the wasm and on the data, the data written in
      // preRun once both are let go of, and a promise of the module that settles when it has run.
      ns.UnityModule = (Module) => {
        seen.calls++;
        seen.managerAtStart = globalThis.GameGlobal.manager;
        seen.loopRunnerAtStart = ns.isLoopRunnerEnable;
        seen.systemInfoAtStart = globalThis.UnityLoader && globalThis.UnityLoader.SystemInfo;
        const deps = new Set(["wasm-instantiate", "wasm-preloadAssets"]);
        return new Promise((resolve) => {
          Module.addRunDependency = (d) => deps.add(d);
          Module.removeRunDependency = (d) => {
            deps.delete(d);
            if (deps.size === 0 && !seen.ran) { seen.ran = true; for (const f of Module.preRun) f(); resolve(Module); }
          };
          Module.FS_createPath = (parent, path) => seen.created.push(["dir", parent, path]);
          Module.FS_createDataFile = (parent, name, data) => seen.created.push(["file", parent, name, [...data]]);
          Module.instantiateWasm({ env: "imports" }, (instance, module) => {
            seen.received = [instance, module];
            Module.wasmInstantiated();
            Module.removeRunDependency("wasm-instantiate");
          });
        });
      };
    }
    const canvas = {};
    const { default: UnityManager } = createUnityPlugin({ customEnv: { wx, unityNamespace: ns, canvas } });
    return { wx, fs, ns, canvas, seen, subpackages, instantiated, shown, UnityManager };
  }

  // The data package on the CDN: the file the subpackage would hold, by its name there; kept decompressed.
  {
    const whole = dataPackage([["data.unity3d", bytes(7, 8, 9)]]);
    const packed = bytes(1, 2, 3).buffer;
    const plain = `${CONFIG.DATA_CDN}/d00d.webgl.data.unityweb.bin`, kept = "wxfile://usr/__GAME_FILE_CACHE/d00d.webgl.data.unityweb.bin";
    const launch = async (config, served, files = {}, change = () => {}) => {
      const u = setUp(), asked = [], errors = [];
      for (const [path, data] of Object.entries(files)) { u.fs.dirs.add("wxfile://usr/__GAME_FILE_CACHE"); u.fs.store.set(path, data); }
      u.wx.request = ({ url, success }) => { asked.push(url); queueMicrotask(() => success(url in served ? { statusCode: 200, data: served[url] } : { statusCode: 404, data: new ArrayBuffer(0) })); };
      u.fs.readCompressedFile = ({ filePath, compressionAlgorithm, success, fail }) => queueMicrotask(() => {
        const is = u.fs.store.get(filePath);
        if (compressionAlgorithm === "br" && is && String(new Uint8Array(is)) === "1,2,3") success({ data: whole }); else fail({ errMsg: "readCompressedFile:fail" });
      });
      change(u);
      const m = new u.UnityManager({ ...CONFIG, loadDataPackageFromSubpackage: false, ...config });
      m.onLogError = (error) => errors.push(error.message);
      const error = console.error;
      console.error = () => {};
      try { m.startGame(); await new Promise((resolve) => setTimeout(resolve, 30)); } finally { console.error = error; }
      return { asked, errors, started: JSON.stringify(u.seen.created) === JSON.stringify([["file", "/", "data.unity3d", [7, 8, 9]]]), store: u.fs.store };
    };
    const keptWhole = (store) => store.has(kept) && Buffer.from(store.get(kept)).equals(Buffer.from(whole));

    let r = await launch({}, { [`${plain}.txt`]: whole });
    assert.deepEqual([r.asked, r.errors, r.started], [[`${plain}.txt`], [], true], "not compressed, it is a .txt there");
    assert.ok(keptWhole(r.store), "and is kept");
    r = await launch({ compressDataPackage: true }, { [`${plain}.br`]: packed });
    assert.deepEqual([r.asked, r.errors, r.started], [[`${plain}.br`], [], true], "compressed, a .br, which is decompressed here");
    assert.ok(keptWhole(r.store), "what is kept is decompressed");
    assert.equal(r.store.has(`${kept}.br`), false, "the compressed one is not left behind");
    r = await launch({ compressDataPackage: true }, { [`${plain}.br`]: whole });
    assert.deepEqual([r.errors, r.started], [[], true], "a server's Content-Encoding has it decompressed already");
    r = await launch({}, {}, { [kept]: whole });
    assert.deepEqual([r.asked, r.errors, r.started], [[], [], true], "the next launch downloads nothing");
    r = await launch({}, { [`${plain}.txt`]: whole }, { [kept]: whole.slice(0, whole.byteLength - 1) });
    assert.deepEqual([r.asked.length, r.errors, r.started, keptWhole(r.store)], [1, [], true, true], "a kept file that is not whole is downloaded again");
    r = await launch({}, { [`${plain}.txt`]: whole }, {}, (u) => { u.fs.writeFile = ({ fail }) => queueMicrotask(() => fail({ errMsg: "writeFile:fail the maximum size of the file storage limit is exceeded" })); });
    assert.deepEqual([r.errors, r.started], [[], true], "a file that cannot be kept stops no launch");
    r = await launch({}, {});
    assert.deepEqual([r.errors.length, r.started], [1, false], "a file that is not there is told of");
    assert.match(r.errors[0], /\.txt: HTTP 404/);
  }

  const t = setUp();
  const manager = new t.UnityManager({ ...CONFIG });
  assert.ok(t.fs.dirs.has("wxfile://usr/__GAME_FILE_CACHE"), "PLUGIN_CACHE_PATH is made with the manager, where the SDK makes its own directories");
  assert.equal(manager.PLUGIN_CACHE_PATH, "wxfile://usr/__GAME_FILE_CACHE");
  for (const name of ["pluginLog", "eventLog", "pluginError", "timeStart", "timeEnd"]) assert.equal(typeof manager.Logger[name], "function", `Logger.${name}`);
  assert.equal(manager.getCachePath("anything"), "", "nothing has a cached copy");
  assert.equal(manager.isVisible, true);
  t.shown.find(([what]) => what === "hide")[1]();
  assert.equal(manager.isVisible, false, "isVisible follows onHide");
  t.shown.find(([what]) => what === "show")[1]();
  assert.equal(manager.isVisible, true, "and onShow");

  const events = [];
  manager.onLaunchProgress((event) => events.push(event.type));
  const prepared = [];
  manager.onModulePrepared((Module) => prepared.push(Module));
  const errors = [];
  manager.onLogError = (error) => errors.push(error);

  // The SDK's own namespace global, made by its index.js when that runs before game.js publishes the one it hands over.
  const sdkNamespace = {};
  globalThis.GameGlobal.unityNamespace = sdkNamespace;

  // As game.js has it: startGame, then the manager published as GameGlobal.manager.
  manager.startGame();
  assert.equal(t.seen.calls, 0, "the engine does not start inside startGame");
  globalThis.GameGlobal.manager = manager;
  manager.startGame();
  for (let i = 0; i < 20 && !prepared.length; i++) await tick();
  await tick();

  assert.deepEqual(errors, [], "no error on the way");
  assert.equal(t.seen.calls, 1, "the engine started once, however often startGame is called");
  assert.equal(t.seen.managerAtStart, manager, "and only once GameGlobal.manager was there for it to call");
  assert.equal(t.seen.loopRunnerAtStart, true, "with the framework's loop runner on");
  assert.deepEqual(t.subpackages.sort(), ["data-package", "wasmcode"], "both subpackages loaded");
  assert.deepEqual(t.instantiated, [[codePath, { env: "imports" }]], "the wasm instantiated from its subpackage, brotli-compressed, through WXWebAssembly");
  assert.deepEqual(t.seen.received, ["instance", "module"], "and handed to the framework");
  assert.deepEqual(t.seen.created, [
    ["file", "/", "data.unity3d", [1, 2]],
    ["dir", "/", "Il2CppData/Metadata"],
    ["file", "/Il2CppData/Metadata", "global-metadata.dat", [3]],
  ], "the data package's files written where the engine reads them");
  assert.equal(prepared.length, 1, "onModulePrepared called with the module");
  const Module = prepared[0];
  assert.equal(manager.gameInstance.Module, Module, "gameInstance.Module, where the SDK's video, adverts and open data domain read it");
  assert.equal(manager.mainCalled, false);
  Module.calledMainCb();
  assert.equal(manager.mainCalled, true, "the manager says once the engine's main has been called");
  assert.equal(globalThis.GameGlobal.Module, Module, "GameGlobal.Module, which the SDK calls SendMessage on");
  assert.equal(t.ns.CODE_FILE_MD5, "c0de", "the build's configuration on the namespace, where the SDK and the framework read it");
  assert.equal(t.ns.DATA_CDN, "https://cdn.example.com/game/", "DATA_CDN as the prefix of a directory: game.js makes the SDK's audio its URLs of it");
  manager.setDataCDN("https://other.example.com");
  assert.equal(manager.assetPath, "https://other.example.com/Assets");
  assert.equal(t.ns.DATA_CDN, "https://other.example.com/");
  assert.equal(t.ns.Module, Module, "unityNamespace.Module, where the SDK's audio reads a clip from the heap");
  assert.equal(sdkNamespace.Module, Module, "on GameGlobal.unityNamespace too, the object the SDK's audio reads, when it is another");
  assert.equal(Module.canvas, t.canvas);
  assert.equal(t.canvas.id, "canvas", "the canvas has an id for the engine's selector");
  assert.equal(Module.IsWxGame, true);
  assert.equal(t.seen.systemInfoAtStart.os, "Android", "UnityLoader.SystemInfo, a global the framework reads bare");
  assert.equal(t.seen.systemInfoAtStart.width, 360);
  assert.equal(t.seen.systemInfoAtStart.mobile, true);
  const Request = globalThis.UnityLoader.UnityCache.XMLHttpRequest;
  assert.equal(typeof new Request().openAndSend, "function", "UnityLoader.UnityCache.XMLHttpRequest, the plugin's request class");
  assert.deepEqual([...new Set(events)].sort((a, b) => a - b), [0, 1, 2, 3, 5, 6], "every launch stage reported");
  assert.equal(events[0], 0, "the plugin's launch first");
  assert.equal(events[events.length - 1], 6, "the game prepared last");

  assert.equal(manager.fs.accessSync("wxfile://usr/__GAME_FILE_CACHE/none"), false, "the manager's fs is the cache, whose accessSync answers");
  // The SDK's audio: a clip's bytes kept in a file of a directory that is not there yet.
  await manager.writeFile("wxfile://usr/__GAME_FILE_CACHE/temp-audio/1.mp3", bytes(5, 6).buffer);
  assert.deepEqual([...new Uint8Array(t.fs.store.get("wxfile://usr/__GAME_FILE_CACHE/temp-audio/1.mp3"))], [5, 6], "writeFile makes the file");

  // A game whose code was split, by what the splitter's code in its package does: it asks for the second part's
  // subpackage and tells the manager once it is there, adds imports before the first part is instantiated, and needs
  // the second part on hand -- it may compile it where it stands -- from then on.
  {
    const split = setUp();
    const log = [];
    let there = false, imported = null;
    split.wx.loadSubpackage = ({ name, success }) => {
      split.subpackages.push(name);
      setTimeout(success, name === "wasmcode1" ? 30 : 0);
    };
    Object.assign(split.ns, {
      useWasmCodeSplit: true,
      compileSubWasm() {
        split.ns.eventLog("start");
        log.push(`wasmcode1/${split.ns.CODE_FILE_MD5}.${split.ns.GAME_NAME}`);
        split.wx.loadSubpackage({ name: "wasmcode1", success() { globalThis.GameGlobal.manager.subWasmDownloaded(1); there = true; } });
        return new Promise(() => {});
      },
      preInstantiateWasm(_, imports) {
        // A newer splitter reads the platform's settings for it here, each with a default of its own.
        assert.equal(globalThis.GameGlobal.manager.wasmsplit.getFeatures().delayInitTime, undefined);
        log.push(`pre ${split.instantiated.length}`); imports.asm2wasm = {}; imported = imports;
      },
      postInstantiateWasm(imports, result, receive) {
        log.push(`post ${there} ${imports === imported} ${globalThis.GameGlobal.manager.gameInstance.Module === split.ns.Module}`);
        receive(result.instance, result.module);
      },
    });
    const splitManager = new split.UnityManager({ ...CONFIG });
    const launch = [];
    splitManager.onLaunchProgress((event) => launch.push(event.data.useCodeSplit));
    globalThis.GameGlobal.manager = splitManager;
    splitManager.startGame();
    for (let i = 0; i < 100 && !split.seen.ran; i++) await tick();
    assert.deepEqual(log, ["wasmcode1/c0de.webgl", "pre 0", "post true true true"],
      "the second part fetched, the imports completed before the first part is instantiated, and the parts joined once both are there");
    assert.deepEqual(split.instantiated, [[codePath, { env: "imports", asm2wasm: {} }]]);
    assert.deepEqual(split.seen.received, ["instance", "module"], "the instance handed on by the splitter's code");
    assert.deepEqual([...new Set(launch)], [true], "and the launch events say so");

    // Its second part cannot be had: the game hears of it.
    const cut = setUp();
    cut.wx.loadSubpackage = ({ success }) => setTimeout(success, 0);
    Object.assign(cut.ns, {
      useWasmCodeSplit: true, preInstantiateWasm() {}, postInstantiateWasm() { assert.fail("joined without its second part"); },
      compileSubWasm() { setTimeout(() => globalThis.GameGlobal.manager.subWasmDownloadError({ errMsg: "loadSubpackage:fail gone" }), 0); },
    });
    const cutManager = new cut.UnityManager({ ...CONFIG });
    const told = [];
    cutManager.onLogError = (error) => told.push(String(error));
    globalThis.GameGlobal.manager = cutManager;
    const loud = console.error;
    console.error = () => {};
    try {
      cutManager.startGame();
      for (let i = 0; i < 20 && !told.length; i++) await tick();
    } finally { console.error = loud; }
    assert.match(told.join(), /the subpackage wasmcode1: loadSubpackage:fail gone/);
  }

  // Unity's framework (Tuanjie's calls tuanjieFileSystemInit) mounts /idbfs through its own hook, and writes it back
  // through IDBFS: queuePersist, which the engine's sync reaches only with Module.indexedDB, for the mount it kept.
  {
    const unity = setUp();
    unity.fs.store.set("wxfile://usr/__UNITY_IDBFS/save", bytes(3).buffer);
    unity.fs.dirs.add("wxfile://usr/__UNITY_IDBFS");
    const memory = new Map([["/idbfs", null]]);
    const mounts = [];
    unity.ns.IDBFS = { mount: "IDBFS.mount", queuePersist() {}, syncfs() { assert.fail("IndexedDB asked for"); } };
    unity.ns.FS = {
      filesystems: { MEMFS: {} }, mkdir() {},
      mount(type, options, mountpoint) { mounts.push([type, options]); this.node = { mount: { type, mountpoint } }; return this.node; },
      syncfs(populate, callback) { const { mount } = this.node; mount.type.syncfs(mount, populate, callback); },
      writeFile(path, data) { memory.set(path, data); }, readFile: (path) => memory.get(path),
      readdir: () => [".", "..", ...[...memory.keys()].filter((p) => p !== "/idbfs").map((p) => p.slice(7))],
      stat: () => ({ mode: 0 }), isDir: () => false,
    };
    globalThis.GameGlobal.manager = new unity.UnityManager({ ...CONFIG });
    globalThis.GameGlobal.manager.startGame();
    for (let i = 0; i < 20 && !unity.seen.ran; i++) await tick();
    const engine = globalThis.GameGlobal.manager.gameInstance.Module;
    engine.autoSyncPersistentDataPath = true;
    engine.unityFileSystemInit();
    assert.deepEqual([...memory.get("/idbfs/save")], [3], "what was saved is there when the engine starts");
    assert.equal(mounts[0][0], unity.ns.IDBFS, "still IDBFS's mount, which marks changed files");
    assert.deepEqual(mounts[0][1], { autoPersist: true });
    assert.equal(engine.indexedDB, true, "the engine's sync goes through");
    memory.set("/idbfs/save", bytes(4));
    unity.ns.IDBFS.syncfs(engine.__unityIdbfsMount.mount, false, (error) => assert.equal(error, null));
    assert.deepEqual([...new Uint8Array(unity.fs.store.get("wxfile://usr/__UNITY_IDBFS/save"))], [4], "and what it saves is written to the user data");
  }

  // Unity 2021's does not write it back in a mini-game, and with Module.indexedDB would look for a timer that is not
  // there: the plugin writes the changes, at most once a second, and at once when the game is hidden.
  {
    const unity = setUp(), saved = "wxfile://usr/__UNITY_IDBFS/save";
    unity.fs.store.set(saved, bytes(3).buffer);
    unity.fs.dirs.add("wxfile://usr/__UNITY_IDBFS");
    unity.ns.FS = emscriptenFileSystem();
    unity.ns.IDBFS = { mount() { assert.fail("IDBFS mounted"); }, syncfs() { assert.fail("IndexedDB asked for"); } };
    globalThis.GameGlobal.manager = new unity.UnityManager({ ...CONFIG });
    globalThis.GameGlobal.manager.startGame();
    for (let i = 0; i < 20 && !unity.seen.ran; i++) await tick();
    const engine = globalThis.GameGlobal.manager.gameInstance.Module;
    const timers = [], { setTimeout: set, clearTimeout: clear } = globalThis;
    globalThis.setTimeout = (run, delay) => timers.push({ run, delay });
    globalThis.clearTimeout = (id) => { timers[id - 1].run = () => assert.fail("a timer that was cleared"); };
    try {
      engine.unityFileSystemInit();
      const now = () => [...new Uint8Array(unity.fs.store.get(saved))];
      assert.deepEqual([...unity.ns.FS.readFile("/idbfs/save")], [3], "what was saved is there when the engine starts");
      assert.equal(engine.indexedDB, undefined, "the engine is told of no IndexedDB");
      assert.equal(timers.length, 0, "nothing to write yet");
      unity.ns.FS.writeFile("/idbfs/save", bytes(4));
      unity.ns.FS.writeFile("/idbfs/save", bytes(5));
      assert.deepEqual(timers.map(({ delay }) => delay), [1000], "one write for the changes of a second");
      assert.deepEqual(now(), [3]);
      timers[0].run();
      assert.deepEqual(now(), [5], "the changes are written to the user data");
      unity.ns.FS.writeFile("/idbfs/save", bytes(6));
      for (const [what, callback] of unity.shown) if (what === "hide") callback();
      assert.deepEqual(now(), [6], "a hidden game's at once");
      for (const [what, callback] of unity.shown) if (what === "hide") callback();
      assert.equal(timers.length, 2);
      assert.throws(() => timers[1].run(), /a timer that was cleared/, "and not again a second later");
    } finally {
      globalThis.setTimeout = set;
      globalThis.clearTimeout = clear;
    }
  }

  // A canvas that has an id keeps it.
  const named = setUp();
  named.canvas.id = "game";
  globalThis.GameGlobal.manager = new named.UnityManager({ ...CONFIG });
  globalThis.GameGlobal.manager.startGame();
  for (let i = 0; i < 20 && !named.seen.ran; i++) await tick();
  assert.equal(named.canvas.id, "game", "a canvas's own id is kept");

  // An export without its framework: the game's error handler hears of it.
  const bare = setUp({ withFactory: false });
  const lost = new bare.UnityManager({ ...CONFIG });
  const heard = [];
  lost.onLogError = (error) => heard.push(String(error));
  const quiet = console.error;
  console.error = () => {};
  try { lost.startGame(); } finally { console.error = quiet; }
  assert.equal(heard.length, 1);
  assert.match(heard[0], /unityNamespace\.UnityModule, the engine's factory, is not there/);

  // A data package that is not there: the error reaches the game, and the engine is never prepared.
  const missing = setUp();
  missing.fs.store.delete(dataPath);
  const stuck = new missing.UnityManager({ ...CONFIG });
  globalThis.GameGlobal.manager = stuck;
  const failures = [];
  stuck.onLogError = (error) => failures.push(String(error));
  const stuckPrepared = [];
  stuck.onModulePrepared(() => stuckPrepared.push(1));
  console.error = () => {};
  try {
    stuck.startGame();
    for (let i = 0; i < 20 && !failures.length; i++) await tick();
  } finally { console.error = quiet; }
  assert.match(failures.join(), /data-package\/d00d\.webgl\.data\.unityweb\.bin\.txt: readFile:fail no such file/, "the missing data package names itself");
  assert.equal(stuckPrepared.length, 0);
}

// =====================================================================================================================
// The download cache: the game's CDN files, kept in its user data
{
  const ROOT = "wxfile://usr/__GAME_FILE_CACHE", CDN = "https://cdn.example.com/game/1.2/";
  const HASH = (digit) => String(digit).repeat(32);
  const namespace = (over = {}) => ({
    DATA_CDN: CDN, bundleHashLength: 32, maxStorage: 1, releaseMemorySize: 200 * 1024, needCacheTextures: true, texturesPath: "Assets/Textures",
    isCacheableFile: (path) => path.includes("StreamingAssets") && !path.includes("json"), ...over,
  });
  const make = (over) => {
    const files = fakeFileSystem({});
    files.dirs.add("wxfile://usr");
    files.dirs.add(ROOT);
    return { files, cache: createFileCache(files, ROOT, namespace(over)) };
  };
  const kb = (n) => new ArrayBuffer(n * 1024);

  // Where a URL's file is, as the framework's bundle file system works it out for itself.
  const { files, cache } = make();
  assert.equal(cache.pathOf(`${CDN}StreamingAssets/a b.bundle?v=1`), `${ROOT}/StreamingAssets/a%20b.bundle`);
  assert.equal(cache.pathOf("https://elsewhere.example.com/x.bundle"), "", "another server's files are not kept");
  assert.equal(cache.pathOf(`${CDN}../../save`), "", "nor what would leave the cache's directory");
  assert.equal(createFileCache(files, ROOT, namespace({ DATA_CDN: "" })).pathOf("StreamingAssets/x"), "", "nor anything without a CDN");
  assert.equal(cache.cacheable(`${CDN}StreamingAssets/x.bundle`), true, "isCacheableFile says what is kept");
  assert.equal(cache.cacheable(`${CDN}StreamingAssets/x.json`), false);
  assert.equal(cache.cacheable(`${CDN}Assets/Textures/png/1.png`), true, "and texturesPath, for textures");
  assert.equal(createFileCache(files, ROOT, namespace({ needCacheTextures: false })).cacheable(`${CDN}Assets/Textures/png/1.png`), false);

  const url = `${CDN}StreamingAssets/aa/ui_${HASH(1)}.bundle`, path = `${ROOT}/StreamingAssets/aa/ui_${HASH(1)}.bundle`;
  assert.equal(cache.getCachePath(url), "", "not there yet");
  assert.equal(cache.accessSync(path), false);
  assert.equal(await cache.save(cache.pathOf(url), bytes(1, 2, 3).buffer), path);
  assert.equal(cache.getCachePath(`${url}?v=2`), path, "a file's path, by its URL without the query");
  assert.equal(cache.accessSync(path), true, "accessSync answers whether it is there, by path");
  assert.equal(cache.accessSync(url), true, "or URL");
  assert.deepEqual([...new Uint8Array(await cache.read(path))], [1, 2, 3]);
  assert.deepEqual([...files.store.keys()], [path], "under its own name only, whole");

  // A new version takes the place of the old; another file, and a name with no version, do not.
  await cache.save(`${ROOT}/StreamingAssets/aa/map_${HASH(1)}.bundle`, kb(1));
  await cache.save(`${ROOT}/StreamingAssets/aa/ui_${HASH(2)}.bundle`, kb(1));
  assert.deepEqual([...files.store.keys()].map((p) => p.slice(p.lastIndexOf("/") + 1)).sort(), [`map_${HASH(1)}.bundle`, `ui_${HASH(2)}.bundle`]);

  // Full: the least recently used make room, releaseMemorySize more than is needed, and what is kept stays.
  const full = make({ isErasableFile: ({ relativePath }) => !relativePath.startsWith("/__GAME_FILE_CACHE/loaded") });
  full.files.store.set(`${ROOT}/earlier`, kb(100));
  await full.cache.save(`${ROOT}/kept`, kb(100), true);
  for (const name of ["loaded", "a", "b", "c", "d"]) await full.cache.save(`${ROOT}/${name}`, kb(150));
  full.cache.getCachePath(`${ROOT}/a`);
  await full.cache.save(`${ROOT}/e`, kb(150));
  const left = () => [...full.files.store.keys()].map((p) => p.slice(ROOT.length + 1)).sort();
  assert.deepEqual(left(), ["a", "d", "e", "kept", "loaded"],
    "an earlier launch's went first, then b and c: a was used since, and two are not to be removed");
  assert.equal(await full.cache.cleanCache(1024), true);
  assert.deepEqual(left(), ["a", "e", "kept", "loaded"], "cleanCache removes at least so many bytes");
  assert.equal(await full.cache.cleanCache(1024 * 1024), false, "and says when it could not");
  assert.equal(await full.cache.removeFile(`${ROOT}/kept`), true);
  assert.deepEqual(left(), ["loaded"]);
  assert.equal(await full.cache.cleanAllCache(), true);
  assert.deepEqual(left(), []);

  // The game's own files count against the same allowance, and are not the cache's to remove.
  const shared = make();
  await shared.cache.save(`${ROOT}/old`, kb(100));
  shared.cache.addFileInfo({ path: "wxfile://usr/save.dat", size: 900 * 1024, erasable: false });
  shared.files.store.set("wxfile://usr/save.dat", kb(900));
  await shared.cache.save(`${ROOT}/new`, kb(100));
  assert.deepEqual([...shared.files.store.keys()].sort(), [`${ROOT}/new`, "wxfile://usr/save.dat"].sort());

  // The user data is full before the cache is: it makes room and tries again. Another failure removes nothing.
  const tight = make();
  await tight.cache.save(`${ROOT}/old`, kb(1));
  const { writeFile } = tight.files;
  tight.files.writeFile = (options) => (tight.files.store.has(`${ROOT}/old`)
    ? options.fail({ errMsg: "writeFile:fail the maximum size of the file storage limit is exceeded" }) : writeFile(options));
  assert.equal(await tight.cache.save(`${ROOT}/new`, kb(1)), `${ROOT}/new`);
  tight.files.writeFile = ({ fail }) => fail({ errMsg: "writeFile:fail permission denied" });
  await assert.rejects(tight.cache.save(`${ROOT}/more`, kb(1)), /permission denied/);
  assert.equal(tight.files.store.has(`${ROOT}/new`), true);

  // The request class: downloaded and saved, then read from the file.
  const calls = [];
  const wx = { request: (options) => { calls.push(options); return { abort() {} }; } };
  const web = make();
  const Request = unityCacheRequestClass(wx, web.cache);
  const get = (address, answer) => new Promise((resolve) => {
    const request = new Request(), heard = [];
    request.open("GET", address, true);
    request.responseType = "arraybuffer";
    request.setRequestHeader("wechatminigame-skipclean", "1");
    request.setRequestHeader("wechatminigame-preload", "1");
    request.setRequestHeader("X-Game", "1");
    request.onload = () => heard.push(["load", request.isReadFromCache, [...new Uint8Array(request.response)]]);
    request.onsave = (file) => { heard.push(["save", file]); resolve(heard); };
    request.onsavefail = () => { heard.push(["savefail"]); resolve(heard); };
    const before = calls.length;
    request.send(null);
    if (calls.length > before) calls[before].success(answer);
  });
  const answer = { statusCode: 200, header: {}, data: bytes(7, 8).buffer };
  assert.deepEqual(await get(url, answer), [["load", false, [7, 8]], ["save", path]], "downloaded, and onsave told of its file");
  assert.deepEqual(calls[0].header, { "X-Game": "1" }, "the cache's headers are not the server's");
  assert.deepEqual(await get(url, answer), [["load", true, [7, 8]], ["save", path]], "the next time, from the file");
  assert.equal(calls.length, 1, "with no request");
  assert.deepEqual(await get(`${CDN}StreamingAssets/gone.bundle`, { statusCode: 404, header: {}, data: bytes(1).buffer }), [["load", false, [1]], ["savefail"]],
    "a failure's page is not kept");
  assert.equal(web.files.store.size, 1);
  // A cached file that cannot be read is downloaded.
  const { readFile } = web.files;
  web.files.readFile = ({ fail }) => { web.files.readFile = readFile; fail({ errMsg: "readFile:fail" }); setTimeout(() => calls[2].success(answer), 0); };
  assert.deepEqual(await get(url, answer), [["load", false, [7, 8]], ["save", path]]);
  // What the cache does not keep is asked of the server every time.
  const plain = new Request();
  plain.open("GET", `${CDN}StreamingAssets/list.json`, true);
  plain.responseType = "arraybuffer";
  plain.onsave = () => assert.fail("saved");
  plain.send(null);
  calls[3].success(answer);
  await tick();
  assert.equal(web.files.store.size, 1);
}

// =====================================================================================================================
// UnityPlugin's request class (UnityLoader.UnityCache.XMLHttpRequest), as the framework's _JS_WebRequest_* uses it
{
  const calls = [];
  const wx = {
    request(options) {
      const task = { aborted: 0, abort() { this.aborted++; } };
      calls.push({ options, task });
      return task;
    },
  };
  const Request = unityCacheRequestClass(wx);

  // _JS_WebRequest_Create: a request, and its signal handed to the fetch's init before anything is sent. Its error
  // handler reads paramsCache.method: there before the request is opened (a throw there was a TypeError out of the
  // engine's first scene).
  const created = new Request();
  assert.equal(created.signal.aborted, false);
  assert.equal(created.paramsCache.method, "", "paramsCache is there before the request is opened");
  assert.equal(created.isReadFromCache, false, "nothing is read from a cache");

  // _JS_WebRequest_Send: openAndSend taken off the request and called bare, with the body a view of the engine's heap.
  const heap = new Uint8Array([9, 9, 1, 2, 3, 9]);
  const fetchImpl = created.openAndSend;
  const sent = fetchImpl("https://config.example.com/config", { method: "POST", headers: { "Content-Type": "application/json" }, body: heap.subarray(2, 5), signal: created.signal });
  heap.set([7, 7, 7], 2);
  assert.equal(calls.length, 1, "one request");
  const { options } = calls[0];
  assert.equal(options.url, "https://config.example.com/config");
  assert.equal(options.method, "POST");
  assert.deepEqual(options.header, { "Content-Type": "application/json" });
  assert.ok(options.data instanceof ArrayBuffer, "the body, as an ArrayBuffer");
  assert.deepEqual([...new Uint8Array(options.data)], [1, 2, 3], "the view's bytes alone, copied as it was sent");
  assert.equal(options.responseType, "arraybuffer", "the engine wants the body's bytes");
  assert.notEqual(options.dataType, "json", "and nothing parsed");
  assert.deepEqual(created.paramsCache, { method: "POST", url: "https://config.example.com/config" });
  options.success({ statusCode: 200, header: { "Content-Type": "text/plain", "X-Extra": "1" }, data: new Uint8Array([5, 6]).buffer });
  const response = await sent;
  assert.equal(response.status, 200);
  assert.equal(response.url, "https://config.example.com/config");
  assert.deepEqual([...response.parsedBody], [5, 6], "parsedBody, the body's bytes");
  assert.deepEqual([...response.headers.entries()], [["content-type", "text/plain"], ["x-extra", "1"]], "headers, as the framework reads them");
  assert.equal(response.originXHR, created);
  assert.equal(created.getResponseHeader("content-type"), "text/plain");

  // A request that fails: the promise rejects with the platform's message, which the framework hands the engine.
  const failing = new Request();
  const failed = failing.openAndSend("https://blocked.example.com/", { method: "GET", headers: {} });
  calls[calls.length - 1].options.fail({ errMsg: "request:fail url not in domain list" });
  await assert.rejects(failed, /request:fail url not in domain list/);
  assert.equal(failing.signal.aborted, false, "a failure is not an abort");
  assert.equal(calls[calls.length - 1].options.data, undefined, "a GET sends no body");

  // _JS_WebRequest_Abort (and the framework's own timeout): the fetch rejects at once, the signal says aborted, and the
  // platform's late report of the abort changes nothing.
  const aborting = new Request();
  const events = [];
  aborting.onabort = () => events.push("abort");
  aborting.onloadend = () => events.push("loadend");
  const abortedFetch = aborting.openAndSend("https://slow.example.com/", { method: "GET", headers: {} });
  const call = calls[calls.length - 1];
  aborting.abort();
  await assert.rejects(abortedFetch, /^Error: Aborted\.$/);
  assert.equal(aborting.signal.aborted, true);
  assert.equal(call.task.aborted, 1, "the platform's request aborted");
  call.options.fail({ errMsg: "request:fail abort" });
  call.options.success({ statusCode: 200, header: {}, data: new ArrayBuffer(1) });
  assert.deepEqual(events, ["abort", "loadend"], "one abort, one end");
  aborting.abort();
  assert.equal(call.task.aborted, 1, "a second abort does nothing");

  // A platform timeout.
  const slow = new Request();
  const timedOut = [];
  slow.ontimeout = () => timedOut.push(true);
  const slowFetch = slow.openAndSend("https://slow.example.com/", { method: "GET", headers: {}, timeout: 5000 });
  assert.equal(calls[calls.length - 1].options.timeout, 5000);
  calls[calls.length - 1].options.fail({ errMsg: "request:fail timeout" });
  await assert.rejects(slowFetch, /Connection timed out\./);
  assert.deepEqual(timedOut, [true]);

  // As an XMLHttpRequest (an asset bundle, a retry): open, responseType, send, onload with status and response.
  const xhr = new Request();
  let loaded = null;
  xhr.open("get", "https://cdn.example.com/a.bundle", true);
  xhr.responseType = "arraybuffer";
  xhr.onload = function () { loaded = [this.status, [...new Uint8Array(this.response)], this.readyState]; };
  xhr.send();
  assert.equal(calls[calls.length - 1].options.method, "GET");
  calls[calls.length - 1].options.success({ statusCode: 404, header: {}, data: new Uint8Array([1]).buffer });
  assert.deepEqual(loaded, [404, [1], 4], "a 404 loads, as an XMLHttpRequest's does");
  let errored = null;
  const lost = new Request();
  lost.onerror = (message) => { errored = message; };
  lost.open("GET", "https://cdn.example.com/b.bundle");
  lost.send();
  calls[calls.length - 1].options.fail({ errMsg: "request:fail net::ERR_CONNECTION_REFUSED" });
  assert.equal(errored, "request:fail net::ERR_CONNECTION_REFUSED", "onerror has the platform's errMsg, as the weapp-adapter's XMLHttpRequest gives it");
  const text = new Request();
  text.open("GET", "https://cdn.example.com/c.json");
  text.send();
  assert.equal(calls[calls.length - 1].options.responseType, "text");
  calls[calls.length - 1].options.success({ statusCode: 200, header: {}, data: "{\"a\":1}" });
  assert.equal(text.responseText, "{\"a\":1}", "text is the text, not parsed");
  assert.throws(() => new Request().send(), /must be OPENED/);
}

delete globalThis.WXWebAssembly;
delete globalThis.GameGlobal;
delete globalThis.UnityLoader;
console.log("PLUGINS TEST PASSED");

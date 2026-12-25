// The download cache of a Unity (Tuanjie) mini-game: what the game downloads from its CDN, kept as files in the game's
// user data, so that the next launch does not download it again and an asset bundle is read from its file rather than held
// in the engine's heap. The export says what it wants of it in unity-namespace.js, whose settings and predicates these
// are:
//
//   - a file is at `<user data>/__GAME_FILE_CACHE/` plus its URL after `DATA_CDN`, without its query (the framework's
//     WXFS reads bundles by that path itself);
//   - `isCacheableFile(url)`, and for a texture `needCacheTextures` and `texturesPath`, say what is kept;
//   - `maxStorage` (MB) is the most it holds; to make room it removes the least recently used, `releaseMemorySize` bytes
//     more than it needs, but nothing `isErasableFile` or a request's `wechatminigame-skipclean` header keeps;
//   - a name's last `bundleHashLength` hex digits are its version: a new one replaces the others.

const MB = 1024 * 1024;

export function createFileCache(files, root, namespace) {
  let entries = null; // path -> { size, time, keep }: made of what is there when room is first counted
  let clock = 0; // orders this session's uses after every file that was there before it
  const saving = new Map(); // path -> the promise of its file

  const stat = (path) => { try { return files.statSync(path); } catch { return null; } };
  function scan(dir, into) {
    let names;
    try { names = files.readdirSync(dir); } catch { return into; }
    for (const name of names) {
      const path = `${dir}/${name}`, info = stat(path);
      if (!info) continue;
      if (info.isDirectory()) scan(path, into);
      else into.set(path, { size: info.size || 0, time: -1 / (1 + (info.lastModifiedTime || 0)), keep: false });
    }
    return into;
  }
  const known = () => entries || (entries = scan(root, new Map()));
  const used = () => { let sum = 0; for (const entry of known().values()) sum += entry.size; return sum; };
  const touch = (path) => { const entry = entries && entries.get(path); if (entry) entry.time = ++clock; };

  // The file of a URL, or of a path that is one already; "" for what the cache does not hold files of.
  function pathOf(source) {
    let path = String(source || "");
    if (!path.startsWith(`${root}/`)) {
      const cdn = namespace.DATA_CDN;
      if (!cdn || !path.startsWith(cdn)) return "";
      path = `${root}/${path.slice(cdn.length).replace(/^\/+/, "")}`;
    }
    path = path.split("?")[0].replace(/ /g, "%20");
    return path.length > root.length + 1 && !path.split("/").includes("..") ? path : "";
  }
  function has(path) {
    if (!path) return false;
    try { files.accessSync(path); } catch { return false; }
    return true;
  }
  function drop(path) {
    try { files.unlinkSync(path); } catch { if (has(path)) return false; }
    known().delete(path);
    return true;
  }
  function erasable(path, entry) {
    if (entry.keep || saving.has(path)) return false;
    return typeof namespace.isErasableFile !== "function"
      || !!namespace.isErasableFile({ path, relativePath: `/__GAME_FILE_CACHE${path.slice(root.length)}`, size: entry.size });
  }
  // Remove the least recently used until `bytes` are free of them; how many bytes that came to.
  function release(bytes) {
    let freed = 0;
    for (const [path, entry] of [...known()].sort((a, b) => a[1].time - b[1].time)) {
      if (freed >= bytes) break;
      if (path.startsWith(`${root}/`) && erasable(path, entry) && drop(path)) freed += entry.size;
    }
    return freed;
  }
  function makeRoom(size) {
    const limit = (namespace.maxStorage || 200) * MB, over = used() + size - limit;
    if (over > 0) release(over + (namespace.releaseMemorySize || 0));
  }
  function versionless(path) {
    const digits = namespace.bundleHashLength;
    if (!(digits > 0)) return null;
    const slash = path.lastIndexOf("/") + 1;
    const runs = [...path.slice(slash).matchAll(new RegExp(`(?<![0-9a-f])[0-9a-f]{${digits | 0}}(?![0-9a-f])`, "gi"))];
    if (!runs.length) return null;
    const at = slash + runs[runs.length - 1].index;
    return `${path.slice(0, at)}*${path.slice(at + (digits | 0))}`;
  }
  function removeOtherVersions(path) {
    const name = versionless(path);
    if (name === null) return;
    for (const [other, entry] of [...known()]) {
      if (other !== path && versionless(other) === name && erasable(other, entry)) drop(other);
    }
  }

  const call = (name, options) => new Promise((resolve, reject) => files[name]({
    ...options, success: resolve, fail: (err) => reject(new Error(String((err && err.errMsg) || err))),
  }));
  // The file under its name only once it is whole: a game that is killed meanwhile leaves no half of one to be read.
  async function write(path, data) {
    const dir = path.slice(0, path.lastIndexOf("/")), part = `${path}.part`;
    if (!has(dir)) files.mkdirSync(dir, true);
    try {
      await call("writeFile", { filePath: part, data });
    } catch (error) {
      // The user data is the game's too, and may be full before the cache is.
      if (!/exceeded|no space/i.test(error.message) || !release(Math.max(data.byteLength || data.length || 0, namespace.releaseMemorySize || 0))) throw error;
      await call("writeFile", { filePath: part, data });
    }
    await call("rename", { oldPath: part, newPath: path });
  }
  function save(path, data, keep) {
    if (saving.has(path)) return saving.get(path);
    const bytes = ArrayBuffer.isView(data) ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data;
    const size = bytes.byteLength === undefined ? bytes.length : bytes.byteLength;
    const saved = (async () => {
      try {
        if (path.startsWith(`${root}/`)) makeRoom(size);
        await write(path, bytes);
        known().set(path, { size, time: ++clock, keep: !!keep });
        removeOtherVersions(path);
        return path;
      } finally {
        saving.delete(path);
      }
    })();
    saving.set(path, saved);
    return saved;
  }

  return {
    pathOf,
    /// Whether a download of `url` is kept.
    cacheable(url) {
      if (!pathOf(url)) return false;
      if (typeof namespace.isCacheableFile === "function" && namespace.isCacheableFile(url)) return true;
      return !!(namespace.needCacheTextures && namespace.texturesPath && url.includes(namespace.texturesPath));
    },
    save,
    read(path) { touch(path); return call("readFile", { filePath: path }).then((res) => res.data); },

    // What the framework and the SDK call, on the manager and on its `fs`.
    getCachePath(source) {
      const path = pathOf(source);
      if (!has(path)) return "";
      touch(path);
      return path;
    },
    accessSync: (source) => has(pathOf(source)),
    writeFile: (path, data) => save(path, data, false),
    removeFile: (source) => Promise.resolve(drop(pathOf(source) || String(source))),
    cleanCache: (bytes) => Promise.resolve(release(bytes) >= bytes),
    cleanAllCache() {
      let all = true;
      for (const path of [...known().keys()]) if (path.startsWith(`${root}/`) && !saving.has(path)) all = drop(path) && all;
      return Promise.resolve(all);
    },
    // Files the game writes to its user data itself: they count against the same allowance, and are the game's to remove.
    addFileInfo({ path, size }) { known().set(path, { size: size || 0, time: ++clock, keep: false }); },
    modifyFileInfo({ path, size }) { const entry = known().get(path); if (entry) { entry.size = size || 0; entry.time = ++clock; } },
    removeFileInfo(path) { known().delete(path); },
    setSyncReadCacheEnabled() {},
  };
}

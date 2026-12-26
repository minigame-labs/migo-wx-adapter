// requirePlugin, the mini-game platform's: the exports of a plugin the game declares in its game.json `plugins`, by the
// name it gives it there. On the platform a plugin is code its provider hosts, not part of the game's package; here it is
// a provider this adapter carries (src/plugins/), registered under the plugin's name. A plugin the game does not declare,
// or that no provider here implements, is "not defined", as the platform says of one the game may not use -- the words a
// Tuanjie export looks for to tell its owner the plugin must be enabled.
//
// The exports are made once per plugin and shared by every requirePlugin of it, as the platform's are.
//
// A game engine plugin (the platform's "game engine plugin", how Cocos Creator and others ship an engine the platform caches for
// every game that uses it) is declared with a `path` as well: the folder of the package that holds the plugin's code, its
// plugin.json naming the entry (`main`). The developer tool runs the plugin from that folder, and so does this adapter
// where it carries no provider of the plugin. A released package may declare the plugin without the `path`, which only the
// tool reads: the folder is then the one of the plugin's own name, if it holds a plugin.json. `requirePlugin(alias)` is
// the entry's exports, and `requirePlugin("alias/file.js")` -- which an engine plugin's loader makes for each of its
// chunks -- any file of it.
// They are package modules, loaded by their path in the package whoever asks: a plugin's files are the plugin's, not
// the requiring file's neighbours.

const providers = new Map();

/// Register `factory(options)` -> exports as the provider of the plugin `name`.
export function registerPluginProvider(name, factory) {
  providers.set(String(name), factory);
}

// The plugins game.json declares, or null when it cannot be read (then any provided plugin may be required).
function declaredPlugins(migo) {
  try {
    const text = migo.getFileSystemManager().readFileSync("game.json", "utf8");
    // An editor's byte order mark is not part of the JSON; the platform's tools read past it.
    const json = JSON.parse(String(text).replace(/^\uFEFF/, ""));
    return json && typeof json.plugins === "object" && json.plugins !== null ? json.plugins : {};
  } catch {
    return null;
  }
}

// The folder a declared plugin's code is in, without its surrounding slashes: the one it gives, else the one of its own
// name where the package has a plugin there; null when there is neither.
function pluginFolder(migo, alias, declaration) {
  const path = declaration && typeof declaration.path === "string" ? declaration.path.replace(/^\/+|\/+$/g, "") : "";
  if (path !== "") return path;
  if (!declaration) return null;
  try {
    migo.getFileSystemManager().accessSync(`${alias}/plugin.json`);
    return alias;
  } catch {
    return null;
  }
}

// The entry of the plugin in `folder`: its plugin.json's `main`, by the package path of both.
function pluginEntry(migo, alias, folder) {
  let manifest;
  try {
    manifest = JSON.parse(String(migo.getFileSystemManager().readFileSync(`${folder}/plugin.json`, "utf8")));
  } catch (error) {
    throw new Error(`requirePlugin: plugin "${alias}" has no readable ${folder}/plugin.json: ${error && error.message}`);
  }
  const main = manifest && typeof manifest.main === "string" ? manifest.main.replace(/^(\.\/)+/, "") : "";
  if (main === "") throw new Error(`requirePlugin: plugin "${alias}" names no entry: ${folder}/plugin.json has no "main"`);
  return main;
}

export function installRequirePlugin(global, migo) {
  if (typeof global.requirePlugin === "function") return;
  let declared;
  const made = new Map();
  Object.defineProperty(global, "requirePlugin", {
    value: function requirePlugin(name, options) {
      const key = String(name);
      if (made.has(key)) return made.get(key);
      if (declared === undefined) declared = declaredPlugins(migo);
      // The alias game.json gives the plugin, and the file of it asked for ("" for the plugin's own exports).
      const slash = key.indexOf("/");
      const alias = slash < 0 ? key : key.slice(0, slash);
      const file = slash < 0 ? "" : key.slice(slash + 1);
      if (declared !== null && !Object.prototype.hasOwnProperty.call(declared, alias)) {
        throw new Error(`requirePlugin: plugin "${alias}" is not defined: game.json declares no plugin of that name`);
      }
      const declaration = declared && declared[alias];
      const factory = file === "" ? providers.get(alias) : undefined;
      const folder = pluginFolder(migo, alias, declaration);
      let exports;
      if (factory) {
        exports = factory(options === undefined ? {} : options, declaration);
      } else if (folder !== null) {
        // The engine's loader of a package module by its package path (what it evaluates a CommonJS package file as).
        const packageModule = global[Symbol.for("migo.packageModule")];
        if (typeof packageModule !== "function") {
          throw new Error(`requirePlugin: plugin "${alias}" is not defined: this engine loads no package module by its path`);
        }
        exports = packageModule(`/${folder}/${file === "" ? pluginEntry(migo, alias, folder) : file}`);
      } else {
        throw new Error(`requirePlugin: plugin "${key}" is not defined: this platform provides no plugin of that name`);
      }
      made.set(key, exports);
      return exports;
    },
    writable: true, enumerable: false, configurable: true,
  });
}

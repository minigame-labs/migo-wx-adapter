// migo-wx-adapter entry point. Publishes `globalThis.wx`, aliased to the
// migo runtime's own `migo.*` capabilities, so mini-game content written
// against the `wx` global (unmodified WeChat mini-game source, or content
// from a similarly-shaped mini-game platform) runs on migo unchanged.
//
// Usage (game side, before content that references `wx` runs):
//
//   import "@minigame-labs/migo-wx-adapter";       // ESM
//   // or, in CommonJS / require-style:
//   require("./wx-adapter/src/index.js");
//
// One-shot: idempotent on re-entry, and safe to load alongside
// @minigame-labs/migo-web-adapter (the BOM/DOM adapter) -- they touch disjoint
// globals (`wx` here, `window`/`document`/etc. there).
//
// What this is NOT: a reimplementation of wx. `migo`'s capabilities for
// every name wx also defines are the *same functions* wx would call --
// this adapter is a naming/shaping layer, not new behavior. If migo does
// not implement a given wx API, `wx.thatApi` is `undefined` here exactly
// as it is on `migo` directly; this adapter cannot manufacture capabilities
// the runtime doesn't have. The one exception is wx.getGPU, whose answer
// says that there is no WebGPU. Beside wx it publishes the platform's own globals
// a mini-game reaches for -- WXWebAssembly and requirePlugin -- written in
// terms of migo.*, and takes away what the engine publishes and the platform's
// main domain does not have, which mini-game code decides by: Web Audio's
// interfaces (see hideWebAudio) and the open data domain's APIs (see
// OPEN_DATA_DOMAIN_ONLY).

import { installRequirePlugin, registerPluginProvider } from "./require-plugin.js";
import { createUnityPlugin } from "./plugins/unity.js";

// Where wx's name for an API carries the platform's own brand, migo -- which
// carries no platform's brand -- names it for what it does; wx publishes it
// under wx's name instead.
const WX_NAMES = {
  updateHostApp: "updateWeChatApp",
};

// The authorization scope whose name carries it: what content asks for, and what getSetting's table is keyed by.
const WX_FRIEND_SCOPE = "scope.WxFriendInteraction";
const MIGO_FRIEND_SCOPE = "scope.friendInteraction";

// The ten APIs the platform's reference says are "only available in the open data domain" (the sub-domain a game
// renders its friend ranking in): its main domain's `wx` has none of them. The engine publishes each one on `migo` -- as
// a request the host may not answer -- so that every domain of content has the capability's name. Seen from a main-domain
// game they are a capability the platform does not offer, and code decides by them: a Cocos Creator 2.x export's
// downloader takes `wx.getGroupCloudStorage && wx.getFriendCloudStorage` to mean "this is the open data domain" and
// then uses `{}` as its file system manager, so the first `fs.access` throws and the game never starts.
const OPEN_DATA_DOMAIN_ONLY = new Set([
  "getFriendCloudStorage", "getGroupCloudStorage", "getUserCloudStorage", "getUserCloudStorageKeys",
  "getPotentialFriendList", "getGroupInfo", "modifyFriendInteractiveStorage", "shareMessageToFriend",
  "sendGiftToFriend", "getFriendSendGiftStatus",
]);

if (!globalThis.__migoWxAdapterInjected) {
  globalThis.__migoWxAdapterInjected = true;

  if (typeof globalThis.migo !== "object" || globalThis.migo === null) {
    throw new Error(
      "@minigame-labs/migo-wx-adapter: globalThis.migo is not present. " +
      "This adapter must load after the migo runtime has booted (migo " +
      "installs its namespace during bootstrap, before any content runs)."
    );
  }

  const wx = {};
  const keys = Object.getOwnPropertyNames(globalThis.migo);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (OPEN_DATA_DOMAIN_ONLY.has(key)) continue;
    // Mirror the descriptor as-is, the same way the engine's own namespace
    // projection does: preserves getters/setters and writability rather
    // than flattening everything to a plain value copy.
    const desc = Object.getOwnPropertyDescriptor(globalThis.migo, key);
    if (desc) Object.defineProperty(wx, WX_NAMES[key] || key, desc);
  }

  // The platform's way to WebGPU, which answers undefined where there is none: games call it to find out, and take WebGL
  // then. Without the function that call throws, and the game stops there. An engine with WebGPU has its own.
  if (!("getGPU" in wx)) wx.getGPU = function getGPU() { return undefined; };

  speakWxUserDataPath(wx, globalThis.migo);
  for (const name of ["authorize", "getSetting", "openSetting"]) speakWxScopes(wx, name);

  Object.defineProperty(globalThis, "wx", {
    value: wx, writable: true, enumerable: true, configurable: true,
  });

  publishWXWebAssembly(globalThis.migo);
  hideWebAudio(globalThis);

  // requirePlugin and the plugins the platform hosts that this adapter provides: UnityPlugin, the start-up of a
  // Tuanjie (Unity) mini-game export (src/plugins/unity.js).
  registerPluginProvider("UnityPlugin", createUnityPlugin);
  installRequirePlugin(globalThis, globalThis.migo);
}

// The user data directory by the platform's URL of it, `wxfile://usr`, which every client of it answers: content tells its
// own cached files from remote ones by how their path starts. A Cocos Creator game that loads its textures' compressed
// files in their place knows a cached one by `wxfile://usr/gamecaches/`; told `/user`, it asked its cache for files that
// are not in it, and its login page never came. An engine whose calls take the URL as they take `/user` says so on its
// env; one from before keeps its own path. Trying the URL would not tell: a host may run the adapter before the game's
// files are mounted.
function speakWxUserDataPath(wx, migo) {
  const { env } = migo;
  if (typeof env !== "object" || env === null) return;
  if (env[Symbol.for("migo.localFileUrls")] !== true) return;
  wx.env = { ...env, USER_DATA_PATH: "wxfile://usr" };
}

// Makes `wx[name]` take and answer the friend scope by the platform's name. The engine refuses a scope it does not
// define, so the platform's own jumping game, which authorizes this one before its first jump, could not be started:
// the host was never asked.
function speakWxScopes(wx, name) {
  const inner = wx[name];
  if (typeof inner !== "function") return;
  const answer = (res) => {
    if (typeof res !== "object" || res === null) return res;
    const { authSetting } = res;
    if (typeof authSetting === "object" && authSetting !== null && MIGO_FRIEND_SCOPE in authSetting) {
      authSetting[WX_FRIEND_SCOPE] = authSetting[MIGO_FRIEND_SCOPE];
      delete authSetting[MIGO_FRIEND_SCOPE];
    }
    if (typeof res.errMsg === "string") res.errMsg = res.errMsg.replaceAll(MIGO_FRIEND_SCOPE, WX_FRIEND_SCOPE);
    return res;
  };
  wx[name] = function (options) {
    let asked = options;
    if (typeof options === "object" && options !== null) {
      asked = { ...options };
      if (asked.scope === WX_FRIEND_SCOPE) asked.scope = MIGO_FRIEND_SCOPE;
      for (const callback of ["success", "fail", "complete"]) {
        const told = options[callback];
        if (typeof told === "function") asked[callback] = (res) => told(answer(res));
      }
    }
    const settled = inner(asked);
    if (typeof settled !== "object" || settled === null || typeof settled.then !== "function") return settled;
    return settled.then(answer, (error) => { throw answer(error); });
  };
}

// The platform's global object has no Web Audio: a mini-game reaches it through wx.createWebAudioContext(), whose
// context makes every node. The engine installs Web Audio's interfaces as globals for web content, which a browser's
// environment needs (migo-web-adapter builds on them). Seen from a mini-game they are a capability the platform does not
// offer, and code that chooses its audio by `window.AudioContext` takes a path it never takes there: an Egret
// mini-game export then loads each sound through XMLHttpRequest, which a mini-game's weapp-adapter answers with
// wx.request, which fails for a path in the package -- and its loading never ends. wx.createWebAudioContext() is
// unchanged: the engine makes its context without these names.
function hideWebAudio(global) {
  // Web Audio's interfaces, by the Web Audio API's IDL, and the prefixed constructors browsers once had.
  const WEB_AUDIO_INTERFACES = [
    "AnalyserNode", "AudioBuffer", "AudioBufferSourceNode", "AudioContext", "AudioDestinationNode", "AudioListener",
    "AudioNode", "AudioParam", "AudioParamMap", "AudioProcessingEvent", "AudioScheduledSourceNode", "AudioWorklet",
    "AudioWorkletNode", "BaseAudioContext", "BiquadFilterNode", "ChannelMergerNode", "ChannelSplitterNode",
    "ConstantSourceNode", "ConvolverNode", "DelayNode", "DynamicsCompressorNode", "GainNode", "IIRFilterNode",
    "MediaElementAudioSourceNode", "MediaStreamAudioDestinationNode", "MediaStreamAudioSourceNode",
    "MediaStreamTrackAudioSourceNode", "OfflineAudioCompletionEvent", "OfflineAudioContext", "OscillatorNode",
    "PannerNode", "PeriodicWave", "ScriptProcessorNode", "StereoPannerNode", "WaveShaperNode",
    "webkitAudioContext", "webkitOfflineAudioContext",
  ];
  for (const name of WEB_AUDIO_INTERFACES) {
    if (!Object.prototype.hasOwnProperty.call(global, name)) continue;
    if (!Reflect.deleteProperty(global, name)) {
      throw new Error(`@minigame-labs/migo-wx-adapter: the global ${name} cannot be removed, and the platform has none`);
    }
  }
}

// The platform's wasm global. Its `instantiate` takes the path of a .wasm file in the game's
// package -- not bytes, not a URL -- and so does its `Instance`, which has the instance when it
// returns; its other members are WebAssembly's own. Without it a
// game built for the platform that loads wasm this way stops on a ReferenceError: a Cocos Creator
// 3.8 mini-game build stopped there, before its first scene.
//
// Published only where the engine has WebAssembly: a jitless engine has none, and content that
// looks for WXWebAssembly then sees what it sees on a platform without wasm.
function publishWXWebAssembly(migo) {
  const W = globalThis.WebAssembly;
  if (typeof W !== "object" || W === null || "WXWebAssembly" in globalThis) return;
  // The ones that take wasm bytes or a stream. The platform's object takes a path instead.
  const TAKE_BYTES = new Set(["compile", "compileStreaming", "instantiate", "instantiateStreaming", "validate"]);
  const wxwasm = {};
  for (const key of Object.getOwnPropertyNames(W)) {
    if (TAKE_BYTES.has(key)) continue;
    Object.defineProperty(wxwasm, key, Object.getOwnPropertyDescriptor(W, key));
  }
  Object.defineProperty(wxwasm, "instantiate", {
    value: function instantiate(path, imports) {
      // Never throws: every refusal is the promise's, as WebAssembly.instantiate's are.
      return new Promise((resolve, reject) => {
        if (typeof path !== "string" || path === "") {
          throw new TypeError("WXWebAssembly.instantiate takes the path of a .wasm file in the game's package");
        }
        if (path.endsWith(".br")) {
          // The platform takes a brotli-compressed module (.wasm.br) as well as a .wasm: the
          // engine's readCompressedFile decodes it, and WebAssembly gets the module's bytes.
          migo.getFileSystemManager().readCompressedFile({
            filePath: path,
            compressionAlgorithm: "br",
            success: (res) => resolve(res.data),
            fail: (err) => reject(new Error("WXWebAssembly.instantiate: " + path + ": " + (err && err.errMsg))),
          });
          return;
        }
        migo.getFileSystemManager().readFile({
          filePath: path,
          success: (res) => resolve(res.data),
          fail: (err) => reject(new Error("WXWebAssembly.instantiate: " + path + ": " + (err && err.errMsg))),
        });
      }).then((bytes) => W.instantiate(bytes, imports));
    },
    writable: true, enumerable: false, configurable: true,
  });
  Object.defineProperty(wxwasm, "Instance", {
    // `new` answers the engine's own Instance, whatever it was given: `instanceof` holds on both.
    value: new Proxy(W.Instance, {
      construct(Instance, [source, imports], newTarget) {
        let module = source;
        if (typeof source === "string") {
          const files = migo.getFileSystemManager();
          module = new W.Module(source.endsWith(".br")
            ? files.readCompressedFileSync({ filePath: source, compressionAlgorithm: "br" }) : files.readFileSync(source));
        }
        return Reflect.construct(Instance, [module, imports], newTarget);
      },
    }),
    writable: true, enumerable: false, configurable: true,
  });
  Object.defineProperty(globalThis, "WXWebAssembly", {
    value: wxwasm, writable: true, enumerable: false, configurable: true,
  });
}

export default globalThis.wx;

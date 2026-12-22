// Just enough of the VS Code API for DevMind's modules to run under plain Node in tests.
const fs = require('fs'), path = require('path');
class EventEmitter { constructor() { this.l = []; this.event = (f) => { this.l.push(f); return { dispose() {} }; }; } fire(v) { this.l.forEach((f) => f(v)); } dispose() {} }
global.__settings = global.__settings || {};
module.exports = {
  EventEmitter,
  ConfigurationTarget: { Global: 1 },
  Uri: { joinPath: (u, ...p) => ({ fsPath: path.join(u.fsPath, ...p) }), file: (p) => ({ fsPath: p }) },
  workspace: {
    get workspaceFolders() { return global.__root ? [{ uri: { fsPath: global.__root } }] : undefined; },
    getConfiguration: () => ({ get: (k, d) => (global.__settings[k] !== undefined ? global.__settings[k] : d), update: async (k, v) => { global.__settings[k] = v; } }),
    fs: { readFile: async (u) => fs.readFileSync(u.fsPath) },
  },
  window: { showWarningMessage: async () => global.__answer },
};

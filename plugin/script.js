"use strict";

const path = require("node:path");
const server = require("server");
const { createPluginApp } = require("./lib/app");

let appInstance = null;

function resolveStorageDir() {
  if (typeof __storageDir__ === "string" && __storageDir__) {
    return __storageDir__;
  }
  return path.join(typeof __dirname === "string" ? __dirname : ".", "data");
}

function load() {
  appInstance = createPluginApp({
    server,
    storageDir: resolveStorageDir(),
    logger: console,
  });
  return appInstance.load();
}

function unload() {
  if (appInstance) {
    appInstance.unload();
    appInstance = null;
  }
}

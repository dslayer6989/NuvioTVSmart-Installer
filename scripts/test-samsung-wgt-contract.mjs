import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { validateSamsungPluginWebServicePackage } = require("../src/samsungWgtContract.js");
const JSZip = require("jszip");

const configXml = `<?xml version="1.0" encoding="UTF-8"?>
<widget xmlns="http://www.w3.org/ns/widgets" xmlns:tizen="http://tizen.org/ns/widgets" id="NuvioLive1.NuvioLiveTV" version="1.8.0">
  <tizen:application id="NuvioLive1.NuvioLiveTV" package="NuvioLive1" required_version="2.3"/>
  <feature name="http://tizen.org/feature/web.service"/>
  <tizen:privilege name="http://tizen.org/privilege/application.launch"/>
  <tizen:service id="NuvioLive1.PluginService" type="ui" auto-restart="false" on-boot="false">
    <tizen:content src="services/tizen/plugin-service.js"/>
    <tizen:name>Nuvio Plugin Network Service</tizen:name>
  </tizen:service>
</widget>
`;

const indexHtml = `<!DOCTYPE html>
<html><head><script type="module">
    import * as service from "wrt:service";
    if (typeof window !== "undefined") {
      window.__NUVIO_TIZEN_SERVICE_BRIDGE__ = service;
    }
  </script></head><body></body></html>
`;

const mainJs = `window.__NUVIO_TIZEN_PLUGIN_SERVICE_ENABLED__ = true;
window.__NUVIO_TIZEN_PLUGIN_SERVICE_ID__ = "NuvioLive1.PluginService";
`;

const realService = `var SERVICE_TAG = "[Nuvio PluginService]";
var DEFAULT_PORT = 2711;
var pluginHttp = require("../plugin-http.cjs");
`;

async function buildWgt(entries) {
  const zip = new JSZip();
  Object.entries(entries).forEach(([name, content]) => zip.file(name, content));
  return zip.generateAsync({ type: "nodebuffer" });
}

async function withWgt(entries, run) {
  const dir = mkdtempSync(path.join(tmpdir(), "wgt-contract-"));
  const packagePath = path.join(dir, "test.wgt");
  try {
    writeFileSync(packagePath, await buildWgt(entries));
    await run(packagePath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const logged = [];
const emit = (event, payload) => logged.push(payload);
const event = { sender: { send() {} } };

function baseEntries() {
  return {
    "config.xml": configXml,
    "index.html": indexHtml,
    "main.js": mainJs
  };
}

test("accepts the pre-1.8.0 layout where plugin-service.js is the service", async () => {
  await withWgt(
    {
      ...baseEntries(),
      "services/tizen/plugin-service.js": realService,
      "services/plugin-http.cjs": "function createPluginHttpServer() {}"
    },
    async (packagePath) => {
      await assert.doesNotReject(
        () => validateSamsungPluginWebServicePackage(event, packagePath, emit)
      );
    }
  );
});

test("accepts the 1.8.0 loader-shim layout (plugin-service.cjs behind loader.cjs)", async () => {
  await withWgt(
    {
      ...baseEntries(),
      "services/tizen/plugin-service.js": 'module.exports = require("./loader.cjs")("plugin", "1.8.0");',
      "services/tizen/loader.cjs": 'module.exports = function loadService(name) { var entry = name + "-service.cjs"; return require("./" + entry); };',
      "services/tizen/plugin-service.cjs": realService,
      "services/plugin-http.cjs": "function createPluginHttpServer() {}"
    },
    async (packagePath) => {
      await assert.doesNotReject(
        () => validateSamsungPluginWebServicePackage(event, packagePath, emit)
      );
    }
  );
});

test("rejects the shim layout when the loader or the real service is missing", async () => {
  await withWgt(
    {
      ...baseEntries(),
      "services/tizen/plugin-service.js": 'module.exports = require("./loader.cjs")("plugin", "1.8.0");',
      "services/plugin-http.cjs": "function createPluginHttpServer() {}"
    },
    async (packagePath) => {
      await assert.rejects(
        () => validateSamsungPluginWebServicePackage(event, packagePath, emit),
        /services\/tizen\/loader\.cjs required by the plugin-service loader shim.*services\/tizen\/plugin-service\.cjs required by the plugin-service loader/s
      );
    }
  );
});

test("rejects a service without the fixed port 2711", async () => {
  await withWgt(
    {
      ...baseEntries(),
      "services/tizen/plugin-service.js": realService.replace("var DEFAULT_PORT = 2711;", "var DEFAULT_PORT = 0;"),
      "services/plugin-http.cjs": "function createPluginHttpServer() {}"
    },
    async (packagePath) => {
      await assert.rejects(
        () => validateSamsungPluginWebServicePackage(event, packagePath, emit),
        /PluginService fixed port 2711/
      );
    }
  );
});

test("rejects fallback port logic in the service", async () => {
  await withWgt(
    {
      ...baseEntries(),
      "services/tizen/plugin-service.js": realService + "var FALLBACK_PORT = 11470;",
      "services/plugin-http.cjs": "function createPluginHttpServer() {}"
    },
    async (packagePath) => {
      await assert.rejects(
        () => validateSamsungPluginWebServicePackage(event, packagePath, emit),
        /PluginService fallback port logic/
      );
    }
  );
});

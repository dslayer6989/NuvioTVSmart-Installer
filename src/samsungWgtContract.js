"use strict";

// Validates that a Samsung WGT carries the local Tizen Plugin Web Service the
// TV app needs: a fixed port 2711 listener, the canonical plugin-http loader
// and no fallback ports. Extracted from main.js so it can be unit-tested.
//
// Two package layouts are valid:
// - Through 1.5.x, services/tizen/plugin-service.js IS the service.
// - From NuvioMedia 1.8.0, plugin-service.js is a one-line loader shim
//   (require("./loader.cjs")("plugin", "<version>")) and the real service is
//   services/tizen/plugin-service.cjs, which loader.cjs resolves. The shim must
//   never be treated as the service itself.

const fs = require("node:fs");
const JSZip = require("jszip");
const { DOMParser } = require("@xmldom/xmldom");

const tizenPluginServicePath = "services/tizen/plugin-service.js";
const tizenPluginServiceLoaderPath = "services/tizen/loader.cjs";
const tizenPluginServiceRealPath = "services/tizen/plugin-service.cjs";
const tizenPluginServiceSourcePath = "services/plugin-http.cjs";
const tizenPluginServicePort = 2711;

const loaderShimPattern = /module\.exports\s*=\s*require\(\s*["']\.\/loader\.cjs["']\s*\)\s*\(\s*["']plugin["']/;
const loaderEntryPattern = /name\s*\+\s*["']-service\.cjs["']/;

function elementsByTagName(doc, tagName, namespaceUri, localName) {
  const elements = Array.from(doc.getElementsByTagName(tagName));
  try {
    elements.push(...Array.from(doc.getElementsByTagNameNS(namespaceUri, localName)));
  } catch {}

  return Array.from(new Set(elements));
}

async function readZipText(zip, entryPath) {
  const entry = zip.files[entryPath];
  if (!entry || entry.dir) return "";
  return entry.async("string");
}

// Returns the plugin service source, following the 1.8.0 loader shim when the
// packaged plugin-service.js is the shim rather than the service itself.
async function resolvePluginServiceSource(zip, missing) {
  const shim = await readZipText(zip, tizenPluginServicePath);
  if (!loaderShimPattern.test(shim)) {
    return shim;
  }
  const loader = await readZipText(zip, tizenPluginServiceLoaderPath);
  if (!loader) {
    missing.push(`${tizenPluginServiceLoaderPath} required by the plugin-service loader shim`);
  } else if (!loaderEntryPattern.test(loader)) {
    missing.push(`${tizenPluginServiceLoaderPath} must resolve the <name>-service.cjs entry`);
  }
  const service = await readZipText(zip, tizenPluginServiceRealPath);
  if (!service) {
    missing.push(`${tizenPluginServiceRealPath} required by the plugin-service loader`);
  }
  return service;
}

async function validateSamsungPluginWebServicePackage(event, packagePath, emit) {
  const zip = await JSZip.loadAsync(fs.readFileSync(packagePath));
  const configFile = zip.files["config.xml"];
  const mainFile = zip.files["main.js"];
  if (!configFile || !mainFile || mainFile.dir) {
    throw new Error("Invalid Samsung WGT: config.xml and main.js are required for local Tizen services.");
  }

  const mainJs = await mainFile.async("string");
  const pluginBridgePath = "services/tizen/wrt-service-bridge.js";
  const pluginServiceEntry = zip.files[tizenPluginServicePath];
  const pluginHttpEntry = zip.files[tizenPluginServiceSourcePath];
  const pluginBridgeEntry = zip.files[pluginBridgePath];
  const hasPluginFiles = [pluginServiceEntry, pluginHttpEntry].some(
    (entry) => entry && !entry.dir
  );
  const hasLegacyPluginBridge = pluginBridgeEntry && !pluginBridgeEntry.dir;
  const pluginEnabled = /__NUVIO_TIZEN_PLUGIN_SERVICE_ENABLED__\s*=\s*true\b/.test(mainJs);
  if (!pluginEnabled && !hasPluginFiles && !hasLegacyPluginBridge) {
    return;
  }

  const missing = [];
  if (!pluginServiceEntry || pluginServiceEntry.dir) {
    missing.push(tizenPluginServicePath);
  }

  const pluginServiceSource = await resolvePluginServiceSource(zip, missing);
  if (!pluginHttpEntry || pluginHttpEntry.dir) {
    missing.push(tizenPluginServiceSourcePath);
  }
  if (!pluginServiceSource.includes('require("../plugin-http.cjs")')) {
    missing.push("PluginService canonical relative plugin-http loader");
  }
  if (!pluginServiceSource.includes(`var DEFAULT_PORT = ${tizenPluginServicePort};`)) {
    missing.push(`PluginService fixed port ${tizenPluginServicePort}`);
  }
  if (/11470|11471|FALLBACK_PORT|candidateIndex/.test(pluginServiceSource)) {
    missing.push("PluginService fallback port logic");
  }

  const xml = await configFile.async("string");
  const doc = new DOMParser().parseFromString(xml, "text/xml");
  const application = doc.getElementsByTagName("tizen:application")[0]
    || doc.getElementsByTagNameNS("http://tizen.org/ns/widgets", "application")[0];
  const packageId = application?.getAttribute("package") || "";
  const pluginServiceId = packageId ? `${packageId}.PluginService` : "";
  const features = elementsByTagName(doc, "feature", "http://www.w3.org/ns/widgets", "feature");
  if (!features.some((feature) => feature.getAttribute("name") === "http://tizen.org/feature/web.service")) {
    missing.push("config.xml feature http://tizen.org/feature/web.service");
  }

  const privileges = elementsByTagName(doc, "tizen:privilege", "http://tizen.org/ns/widgets", "privilege");
  if (!privileges.some((privilege) => privilege.getAttribute("name") === "http://tizen.org/privilege/application.launch")) {
    missing.push("config.xml privilege http://tizen.org/privilege/application.launch");
  }

  const services = elementsByTagName(doc, "tizen:service", "http://tizen.org/ns/widgets", "service");
  const declaredPluginService = services.find((service) => {
    const contents = elementsByTagName(service, "tizen:content", "http://tizen.org/ns/widgets", "content");
    return service.getAttribute("id") === pluginServiceId
      && contents.some((content) => content.getAttribute("src") === tizenPluginServicePath);
  });
  if (!declaredPluginService) {
    missing.push(`config.xml tizen:service -> ${pluginServiceId || "<package>.PluginService"}`);
  }

  const indexHtml = await zip.files["index.html"]?.async("string") || "";
  const hasInlineWrtServiceBridge = /<script\b[^>]*\btype=["']module["'][^>]*>[\s\S]*?\bimport\s+\*\s+as\s+service\s+from\s+["']wrt:service["']\s*;?/i.test(indexHtml);
  if (!hasInlineWrtServiceBridge) {
    missing.push("index.html wrt:service module bridge");
  }
  if (pluginBridgeEntry && !pluginBridgeEntry.dir) {
    missing.push(`${pluginBridgePath} must not be packaged; use the inline wrt:service bridge`);
  }
  if (!/__NUVIO_TIZEN_PLUGIN_SERVICE_ENABLED__\s*=\s*true\b/.test(mainJs)) {
    missing.push("main.js PluginService enable flag");
  }
  const declaredPluginServiceId = declaredPluginService?.getAttribute("id") || "";
  if (!pluginServiceId || !mainJs.includes(JSON.stringify(pluginServiceId))) {
    missing.push(`main.js PluginService id ${declaredPluginServiceId || pluginServiceId || "<package>.PluginService"}`);
  }

  for (const obsoletePath of [
    "services/tizen/plugin-http.cjs",
    "assets/libs/quickjs-emscripten-legacy.global.js",
    "assets/libs/quickjs-emscripten-legacy.LICENSE"
  ]) {
    const obsoleteEntry = zip.files[obsoletePath];
    if (obsoleteEntry && !obsoleteEntry.dir) {
      missing.push(`${obsoletePath} must not be packaged`);
    }
  }

  const engineFsFile = zip.files["services/tizen/enginefs-service.js"];
  if (engineFsFile && /require\(["']\.\/plugin-service\.js["']\)/.test(await engineFsFile.async("string"))) {
    missing.push("independent EngineFS and PluginService lifecycles");
  }

  if (missing.length > 0) {
    throw new Error(`Samsung WGT is missing the local Tizen Plugin Web Service contract: ${missing.join(", ")}.`);
  }

  if (emit) {
    emit(event, {
      type: "info",
      text: "Samsung WGT includes the canonical local Tizen Plugin Web Service contract (external helper and inline wrt:service bridge)."
    });
  }
}

module.exports = {
  validateSamsungPluginWebServicePackage,
  tizenPluginServicePath,
  tizenPluginServiceLoaderPath,
  tizenPluginServiceRealPath,
  tizenPluginServiceSourcePath,
  tizenPluginServicePort
};

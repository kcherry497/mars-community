// Metro config: the app imports the gateway contract straight from the repo's
// shared/ package (single source of truth, no copy). `@ia/shared` resolves to
// ../../shared/src/index.ts, and that folder is watched so edits hot-reload.
const path = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");

const projectRoot = __dirname;
const sharedEntry = path.resolve(projectRoot, "../../shared/src/index.ts");

const config = getDefaultConfig(projectRoot);

config.watchFolders = [...(config.watchFolders ?? []), path.dirname(sharedEntry)];

const upstream = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === "@ia/shared") return { type: "sourceFile", filePath: sharedEntry };
  return upstream ? upstream(context, moduleName, platform) : context.resolveRequest(context, moduleName, platform);
};

module.exports = config;

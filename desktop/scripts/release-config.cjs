const path = require("node:path");
const { build } = require("../package.json");

module.exports = {
  ...build,
  extraResources: build.extraResources.map((rule) =>
    rule.to === "frontend/dist" && process.env.ORCHESTRATOR_FRONTEND_DIST
      ? { ...rule, from: path.resolve(process.env.ORCHESTRATOR_FRONTEND_DIST) }
      : rule,
  ),
};

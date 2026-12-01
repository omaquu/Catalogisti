"use strict";

const path = require("node:path");
const { status } = require("../mcp/pbr");

module.exports = function checkPbr() {
  if (!status(path.join(__dirname, "pbr-runtime")).available) {
    throw new Error("Prepare the bundled PBR runtime before packaging: npm run pbr:prepare");
  }
};

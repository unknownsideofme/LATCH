const fs = require("fs");
const path = require("path");

const tomlPath = path.join(__dirname, "..", "wrangler.toml");
const backends = process.env.BACKENDS;
const timeout = process.env.TIMEOUT_MS || process.env.TIMEOUT || "9000";

if (backends) {
  let content = fs.readFileSync(tomlPath, "utf8");
  if (!content.includes("[vars]")) {
    content += `\n[vars]\nBACKENDS = "${backends.trim()}"\nTIMEOUT_MS = "${timeout.trim()}"\n`;
    fs.writeFileSync(tomlPath, content, "utf8");
    console.log("[build] Successfully injected BACKENDS into wrangler.toml from Build Variables.");
  }
} else {
  console.log("[build] No BACKENDS build variable found. Deploying with existing configuration.");
}

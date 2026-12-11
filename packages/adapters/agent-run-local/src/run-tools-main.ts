// The output tools' MCP server as a standalone Node script: `scripts/embed-cli-assets.ts` bundles this entry into
// `run-tools.generated.ts` (RUN_TOOLS_JS), which the `docker` harness mounts into the container
// (`node /opt/footing/run-tools.mjs <state dir>`). The same code as `footing __run-tools` on the host.
import { serveRunTools } from "./run-tools.ts";

const stateDir = process.argv[2];
if (!stateDir) {
  process.stderr.write("usage: run-tools.mjs <state dir>\n");
  process.exit(2);
}
await serveRunTools(stateDir);

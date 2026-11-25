import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import codegraphFirstGate from "./extensions/codegraph-first-gate.ts";
import codeGraphTools from "./extensions/codegraph-tools.ts";

/**
 * pi-codegraph entry point: the codegraph-first gates, then the codegraph tool with its
 * session wiring. Handlers run in registration order, so this keeps the order the two
 * extensions had when Pi discovered them side by side in gentle-shell.
 */
export default function piCodegraph(pi: ExtensionAPI): void {
  codegraphFirstGate(pi);
  codeGraphTools(pi);
}

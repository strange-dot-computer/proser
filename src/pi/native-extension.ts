// Pi resolves its own SDK when loading this entry point.
// @ts-ignore The host SDK is available through Pi's extension loader.
import { createEditToolDefinition, createWriteToolDefinition } from "@earendil-works/pi-coding-agent";
import { registerProserPiExtension, type PiExtensionApiLike } from "./extension.js";

export default function proserPiExtension(pi: PiExtensionApiLike): void {
  registerProserPiExtension(pi, { nativeMutations: [createEditToolDefinition, createWriteToolDefinition] });
}

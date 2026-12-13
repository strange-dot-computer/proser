export type ReaderMode = "flow" | "viewport";

export function parseReaderModeFlags(flags: Record<string, string | boolean>): ReaderMode | undefined {
  if (flags.flow === undefined && flags.viewport === undefined) return undefined;
  if (flags.flow !== undefined && flags.viewport !== undefined) throw new Error("Choose either --flow or --viewport.");
  const mode = flags.flow !== undefined ? "flow" : "viewport";
  if (flags[mode] !== true) throw new Error(`--${mode} takes no value.`);
  return mode;
}

/**
 * Build the sealed `schemaView` for Rust `src/bin/cli/core/validate/index.rs.njk`.
 *
 * Fixed keys, zero `undefined`, pure data only.
 *
 * @param {{ inputSchemaJson?: string|null, decision?: { mode: string, reasons: string[] }, mcpNeedsValidation?: boolean, needsFormats?: boolean }} [params]
 */
export function buildRustSchemaView({
  inputSchemaJson = null,
  decision = { mode: 'none', reasons: [] },
  mcpNeedsValidation = false,
  needsFormats,
} = {}) {
  const mode = decision.mode;
  return {
    mode,
    needsFormats: needsFormats !== undefined
      ? Boolean(needsFormats)
      : Boolean(mode === 'library' || mcpNeedsValidation),
    library: mode === 'library' ? { inputSchemaJson } : null,
  };
}

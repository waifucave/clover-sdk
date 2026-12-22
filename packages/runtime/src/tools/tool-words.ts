// `RuntimeConfig.toolDescriptions` applied to one tool as the model is shown it: the host's description, and of the inputs
// only those it names (with its words) and the required ones. The tool itself, and what a call may carry, are unchanged.
import type { ToolWords } from "@waifucave/clover-agent-sdk";

export function withToolWords<T extends { description: string; inputSchema: Record<string, unknown> }>(spec: T, words: ToolWords): T {
  const given = words.properties;
  if (given === undefined) return { ...spec, description: words.description };
  const schema = structuredClone(spec.inputSchema) as { properties?: Record<string, Record<string, unknown>>; required?: string[] };
  const required = new Set(schema.required ?? []);
  const properties: Record<string, Record<string, unknown>> = {};
  for (const [name, property] of Object.entries(schema.properties ?? {})) {
    const said = Object.hasOwn(given, name) ? given[name] : undefined;
    if (said !== undefined) properties[name] = { ...property, description: said };
    else if (required.has(name)) properties[name] = property;
  }
  return { ...spec, description: words.description, inputSchema: { ...schema, properties } };
}

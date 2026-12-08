// Strict structured output: the provider compiles the schema into a grammar, so the reply cannot break it.
// Strict mode (Anthropic, OpenAI, via OpenRouter) accepts a subset of JSON Schema: every object closed, every
// property required, no length or range limits. zod's schema is converted to that subset here; zod still checks
// the limits on the reply, as the providers' own SDKs do. A schema that cannot be made strict (a record, an
// unknown value, too many unions) is sent as before, as a hint.
type J = Record<string, unknown>;

// limits the strict grammar rejects; zod keeps checking them after the reply
const DROP = new Set(["$schema", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minLength", "maxLength", "maxItems", "pattern", "format", "default"]);
const MAX_UNIONS = 16; // Anthropic's limit on union-typed parameters per request

export function toStrictSchema(schema: J): J | null {
  let unions = 0;
  let ok = true;
  const nullable = (s: J): J => {
    if (Array.isArray(s.anyOf)) return (s.anyOf as J[]).some((b) => b.type === "null") ? s : { ...s, anyOf: [...(s.anyOf as J[]), { type: "null" }] };
    unions++;
    return { anyOf: [s, { type: "null" }] };
  };
  const walk = (node: unknown): J => {
    if (!node || typeof node !== "object" || Array.isArray(node)) { ok = false; return {}; }
    if (Array.isArray((node as J).type)) { // zod writes .nullable() as type: ["string", "null"]; strict grammars take anyOf
      const { type, ...rest } = node as J;
      return walk({ anyOf: (type as string[]).map((t) => (t === "null" ? { type: "null" } : { ...rest, type: t })) });
    }
    const src = node as J;
    if ("oneOf" in src || "allOf" in src || "not" in src || "$ref" in src || "patternProperties" in src || "propertyNames" in src) ok = false;
    if (!("type" in src || "anyOf" in src || "enum" in src || "const" in src)) ok = false; // an unknown value has no grammar
    const out: J = {};
    for (const [k, v] of Object.entries(src)) {
      if (DROP.has(k) || (k === "minItems" && Number(v) > 1)) continue;
      if (k === "items") out.items = walk(v);
      else if (k === "anyOf") { unions++; out.anyOf = (v as unknown[]).map(walk); }
      else if (k === "properties" || k === "required" || k === "additionalProperties") continue;
      else out[k] = v;
    }
    // the grammar drops the limits, so say them in words: the model still aims for them, zod still enforces them
    const said = [
      src.maxLength !== undefined && `at most ${src.maxLength} characters`,
      src.maxItems !== undefined && `at most ${src.maxItems} items`,
      Number(src.minItems) > 1 && `at least ${src.minItems} items`,
      src.minimum !== undefined && `minimum ${src.minimum}`,
      src.maximum !== undefined && `maximum ${src.maximum}`,
    ].filter(Boolean);
    if (said.length) out.description = [src.description, `(${said.join(", ")})`].filter(Boolean).join(" ");
    if (src.type === "object") {
      if (src.additionalProperties !== undefined && src.additionalProperties !== false) ok = false; // a record: keys unknown
      const required = new Set((src.required as string[] | undefined) ?? []);
      const props: J = {};
      for (const [k, v] of Object.entries((src.properties as J | undefined) ?? {})) {
        const w = walk(v);
        props[k] = required.has(k) ? w : nullable(w); // optional becomes "required, may be null"; nulls are dropped before zod
      }
      Object.assign(out, { properties: props, required: Object.keys(props), additionalProperties: false });
    }
    return out;
  };
  const strict = walk(schema);
  return ok && unions <= MAX_UNIONS ? strict : null;
}

// Undo the "optional becomes nullable" step: a null for a field the original schema had as optional is removed,
// so zod sees it missing, as it was written to.
export function dropOptionalNulls(value: unknown, schema: J): unknown {
  if (Array.isArray(value)) return schema.items ? value.map((v) => dropOptionalNulls(v, schema.items as J)) : value;
  if (!value || typeof value !== "object") return value;
  const branches = Array.isArray(schema.anyOf) ? (schema.anyOf as J[]).filter((b) => b.type === "object") : [schema];
  const obj = { ...(value as J) };
  for (const s of branches) {
    const props = (s.properties as J | undefined) ?? {};
    const required = new Set((s.required as string[] | undefined) ?? []);
    for (const [k, v] of Object.entries(obj)) {
      if (!(k in props)) continue;
      if (v === null && !required.has(k)) delete obj[k];
      else obj[k] = dropOptionalNulls(v, props[k] as J);
    }
  }
  return obj;
}

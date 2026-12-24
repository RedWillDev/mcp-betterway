import { Ajv } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import { fullFormats, type FormatName } from "ajv-formats/dist/formats.js";
import type { ValidateFunction } from "ajv";
import type {
  jsonSchemaValidator,
  JsonSchemaType,
} from "@modelcontextprotocol/client";
import type { ArgumentValidator, JsonObject } from "../core/types.ts";
import { accelerator } from "../core/accelerator.ts";

const MAX_SCHEMA_NODES = 1024,
  MAX_DATA_NODES = 4096;
const schemaMaps = new Set([
  "properties",
  "$defs",
  "definitions",
  "dependentSchemas",
  "dependencies",
]);
const schemaArrays = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
const schemaChildren = new Set([
  "items",
  "additionalItems",
  "additionalProperties",
  "contains",
  "propertyNames",
  "not",
  "if",
  "then",
  "else",
  "unevaluatedItems",
  "unevaluatedProperties",
]);
const forbidden = new Set([
  "pattern",
  "patternProperties",
  "$dynamicRef",
  "$recursiveRef",
  "$id",
  "id",
  "$anchor",
  "$dynamicAnchor",
  "$recursiveAnchor",
  "$async",
]);
const formats: Partial<Record<FormatName, number>> = {
  date: 10,
  time: 64,
  "date-time": 64,
  uuid: 45,
  uri: 2048,
  "uri-reference": 2048,
  email: 254,
  hostname: 253,
  ipv4: 15,
  ipv6: 45,
};

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Limit JSON data independently of schema keywords and before invoking AJV. */
function boundedData(value: unknown, maxNodes = MAX_DATA_NODES): boolean {
  let remaining = maxNodes;
  function walk(node: unknown, depth: number): boolean {
    if (--remaining < 0 || depth > 32) return false;
    if (node === null || typeof node === "string" || typeof node === "boolean")
      return true;
    if (typeof node === "number") return Number.isFinite(node);
    if (Array.isArray(node))
      return node.length <= 1024 && node.every((v) => walk(v, depth + 1));
    if (
      !record(node) ||
      Object.keys(node).length > 256 ||
      Object.hasOwn(node, "__proto__")
    )
      return false;
    return Object.values(node).every((v) => walk(v, depth + 1));
  }
  return walk(value, 0);
}

/** Expand local JSON pointers under a work budget; deny cycles, scope changes and untrusted regexes. */
export function isSafeSchema(root: unknown): root is JsonObject {
  if (!record(root) || !boundedData(root)) return false;
  let text: string;
  try {
    text = JSON.stringify(root);
    if (Buffer.byteLength(text) > 64 * 1024) return false;
  } catch {
    return false;
  }
  const draft = root.$schema;
  if (
    draft !== undefined &&
    draft !== "http://json-schema.org/draft-07/schema#" &&
    draft !== "https://json-schema.org/draft/2020-12/schema"
  )
    return false;
  const resolved = new Map<string, unknown>();
  function resolve(pointer: string): unknown {
    if (resolved.has(pointer)) return resolved.get(pointer);
    if (!pointer.startsWith("#/") || pointer.includes("%")) return undefined;
    let node: unknown = root;
    for (const encoded of pointer.slice(2).split("/")) {
      if (/~(?![01])/.test(encoded)) return undefined;
      const key = encoded.replace(/~1/g, "/").replace(/~0/g, "~");
      if (!node || typeof node !== "object" || !Object.hasOwn(node, key))
        return undefined;
      node = (node as Record<string, unknown>)[key];
    }
    resolved.set(pointer, node);
    return node;
  }
  function children(node: unknown, visit: (child: unknown) => boolean): boolean {
    if (typeof node === "boolean") return true;
    if (!record(node)) return false;
    for (const [key, value] of Object.entries(node)) {
      if (forbidden.has(key)) return false;
      if (key === "format" && (typeof value !== "string" || !Object.hasOwn(formats, value))) return false;
      if (key === "uniqueItems" && value === true && (typeof node.maxItems !== "number" || node.maxItems > 256)) return false;
      if (key === "$ref" && (typeof value !== "string" || !visit(resolve(value)))) return false;
      if (schemaMaps.has(key)) {
        if (!record(value)) return false;
        for (const child of Object.values(value))
          if (
            !(key === "dependencies" && Array.isArray(child)) &&
            !visit(child)
          )
            return false;
      } else if (schemaArrays.has(key) || (key === "items" && Array.isArray(value))) {
        if (!Array.isArray(value) || value.length > 64 || !value.every(visit)) return false;
      } else if (schemaChildren.has(key) && !visit(value)) return false;
    }
    return true;
  }

  const wasm = text.length >= 1024 && text.includes('"$ref"') ? accelerator() : null;
  if (wasm) {
    const nodes: unknown[] = [root];
    const indices = new Map<unknown, number>([[root, 0]]);
    const edges: number[] = [], offsets = [0];
    for (let i = 0; i < nodes.length; i++) {
      if (!children(nodes[i], child => {
        if (edges.length >= MAX_SCHEMA_NODES - 1) return false;
        let index = indices.get(child);
        if (index === undefined) {
          if (nodes.length >= MAX_SCHEMA_NODES) return false;
          index = nodes.length;
          indices.set(child, index);
          nodes.push(child);
        }
        edges.push(index);
        return true;
      })) return false;
      offsets.push(edges.length);
    }
    const pointer = wasm.schema_buffer(offsets.length + edges.length);
    if (!pointer) return false;
    const graph = new Uint32Array(wasm.memory.buffer, pointer, offsets.length + edges.length);
    graph.set(offsets);
    graph.set(edges, offsets.length);
    return wasm.schema_check(nodes.length) === 1;
  }

  let remaining = MAX_SCHEMA_NODES;
  const active = new Set<unknown>();
  function walk(node: unknown, depth: number): boolean {
    if (--remaining < 0 || depth > 32 || active.has(node)) return false;
    active.add(node);
    try { return children(node, child => walk(child, depth + 1)); }
    finally { active.delete(node); }
  }
  return walk(root, 0);
}

const metaDraft7 = new Ajv({ allErrors: false }),
  metaDraft2020 = new Ajv2020({ allErrors: false });
/** Meta-schema check before publishing a tool, without compiling remote validation code. */
export function isSupportedSchema(schema: unknown): schema is JsonObject {
  if (!isSafeSchema(schema)) return false;
  try {
    return (
      (schema.$schema === "http://json-schema.org/draft-07/schema#"
        ? metaDraft7
        : metaDraft2020
      ).validateSchema(schema) === true
    );
  } catch {
    return false;
  }
}

function compiler(draft7: boolean) {
  const options = {
    strict: true,
    allowUnionTypes: true,
    allErrors: false,
    validateSchema: true,
    ownProperties: true,
    inlineRefs: false,
    addUsedSchema: false,
    loopRequired: 64,
    loopEnum: 64,
  };
  const ajv = draft7 ? new Ajv(options) : new Ajv2020(options);
  for (const [name, max] of Object.entries(formats)) {
    const format = fullFormats[name as FormatName];
    const validator =
      typeof format === "object" && !(format instanceof RegExp)
        ? format.validate
        : format;
    ajv.addFormat(name, {
      type: "string",
      validate: (value: string) =>
        value.length <= max &&
        (validator instanceof RegExp
          ? validator.test(value)
          : typeof validator === "function"
            ? (validator as (text: string) => boolean)(value) === true
            : false),
    });
  }
  return ajv;
}

function createCompiler() {
  const cache = new Map<string, ValidateFunction | null>();
  const shared = new Map<boolean, ReturnType<typeof compiler>>();
  return (schema: JsonObject) => {
    let key: string;
    try {
      key = JSON.stringify(schema);
    } catch {
      return null;
    }
    if (!cache.has(key)) {
      let compiled: ValidateFunction | null = null;
      try {
        if (!isSafeSchema(schema)) throw new Error("Unsupported schema");
        const draft7 = schema.$schema === "http://json-schema.org/draft-07/schema#";
        // AJV traverses non-schema metadata for identifiers. Keep any such document
        // in a dedicated compiler so its references cannot affect another validator.
        const scoped = /"(?:\$ref|\$id|id|\$anchor|\$dynamicAnchor|\$recursiveAnchor)"\s*:/.test(key);
        let ajv = scoped ? undefined : shared.get(draft7);
        if (!ajv) {
          ajv = compiler(draft7);
          if (!scoped) shared.set(draft7, ajv);
        }
        try { compiled = ajv.compile(schema); }
        finally { if (!scoped) ajv.removeSchema(); }
      } catch {
        /* Invalid/unsupported schemas fail closed. */
      }
      if (cache.size >= 128) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(key, compiled);
    }
    return cache.get(key) ?? null;
  };
}
function check(validator: ValidateFunction | null, value: unknown): boolean {
  if (!validator || !boundedData(value)) return false;
  try {
    return validator(value) === true;
  } catch {
    return false;
  }
}
export function createValidator(): ArgumentValidator {
  const get = createCompiler();
  return (schema, value) => check(get(schema), value);
}

/** Replace the SDK's default validator for untrusted upstream output schemas as well. */
export function createOutputValidator(): jsonSchemaValidator {
  const get = createCompiler();
  return {
    getValidator<T>(schema: JsonSchemaType) {
      if (!isSafeSchema(schema)) throw new Error("Unsupported output schema");
      const validator = get(schema);
      if (!validator) throw new Error("Invalid output schema");
      return (input: unknown) =>
        check(validator, input)
          ? { valid: true, data: input as T, errorMessage: undefined }
          : {
              valid: false,
              data: undefined,
              errorMessage: "Invalid or unsupported structured output",
            };
    },
  };
}

import type { JsonPrimitive } from "../core/types.ts";

export type JsonSchemaType = "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";

// Deliberately small subset: every keyword sent to the model is also enforced at runtime.
export type JsonSchema = {
  readonly type: JsonSchemaType;
  readonly description?: string;
  readonly properties?: { readonly [name: string]: JsonSchema };
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
  readonly items?: JsonSchema;
  readonly enum?: readonly JsonPrimitive[];
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
};

export class SchemaDefinitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SchemaDefinitionError";
  }
}

const TYPES = new Set<string>(["object", "array", "string", "number", "integer", "boolean", "null"]);
const COMMON_KEYWORDS = ["type", "description", "enum"];
const KEYWORDS_BY_TYPE: Record<JsonSchemaType, readonly string[]> = {
  object: [...COMMON_KEYWORDS, "properties", "required", "additionalProperties"],
  array: [...COMMON_KEYWORDS, "items", "minItems", "maxItems"],
  string: [...COMMON_KEYWORDS, "minLength", "maxLength"],
  number: [...COMMON_KEYWORDS, "minimum", "maximum"],
  integer: [...COMMON_KEYWORDS, "minimum", "maximum"],
  boolean: COMMON_KEYWORDS,
  null: COMMON_KEYWORDS,
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertCount(schema: Record<string, unknown>, keyword: string, path: string): void {
  const value = schema[keyword];
  if (value !== undefined && !(Number.isInteger(value) && (value as number) >= 0)) {
    throw new SchemaDefinitionError(`${path}.${keyword} must be a non-negative integer`);
  }
}

export function assertSupportedSchema(schema: unknown, path = "$"): asserts schema is JsonSchema {
  if (!isPlainObject(schema)) throw new SchemaDefinitionError(`${path} must be an object schema`);
  const type = schema.type;
  if (typeof type !== "string" || !TYPES.has(type)) {
    throw new SchemaDefinitionError(`${path}.type must be one of ${[...TYPES].join(", ")}`);
  }
  const allowed = KEYWORDS_BY_TYPE[type as JsonSchemaType];
  for (const keyword of Object.keys(schema)) {
    if (!allowed.includes(keyword)) {
      throw new SchemaDefinitionError(`${path}: keyword "${keyword}" is not supported for type ${type}`);
    }
  }
  if (schema.description !== undefined && typeof schema.description !== "string") {
    throw new SchemaDefinitionError(`${path}.description must be a string`);
  }
  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum) || schema.enum.length === 0) {
      throw new SchemaDefinitionError(`${path}.enum must be a non-empty array`);
    }
    for (const option of schema.enum) {
      if (option !== null && !["string", "number", "boolean"].includes(typeof option)) {
        throw new SchemaDefinitionError(`${path}.enum may only contain primitive values`);
      }
    }
  }

  if (type === "object") {
    if (schema.additionalProperties !== false && schema.additionalProperties !== true) {
      throw new SchemaDefinitionError(`${path}.additionalProperties must be declared explicitly as true or false`);
    }
    const properties = schema.properties ?? {};
    if (!isPlainObject(properties)) throw new SchemaDefinitionError(`${path}.properties must be an object`);
    for (const [name, child] of Object.entries(properties)) assertSupportedSchema(child, `${path}.properties.${name}`);
    if (schema.required !== undefined) {
      if (!Array.isArray(schema.required) || schema.required.some((name) => typeof name !== "string")) {
        throw new SchemaDefinitionError(`${path}.required must be an array of strings`);
      }
      for (const name of schema.required as string[]) {
        if (!Object.hasOwn(properties, name)) {
          throw new SchemaDefinitionError(`${path}.required lists undefined property "${name}"`);
        }
      }
    }
  } else if (type === "array") {
    if (schema.items === undefined) throw new SchemaDefinitionError(`${path}.items is required for arrays`);
    assertSupportedSchema(schema.items, `${path}.items`);
    assertCount(schema, "minItems", path);
    assertCount(schema, "maxItems", path);
  } else if (type === "string") {
    assertCount(schema, "minLength", path);
    assertCount(schema, "maxLength", path);
  } else if (type === "number" || type === "integer") {
    for (const keyword of ["minimum", "maximum"]) {
      const value = schema[keyword];
      if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value))) {
        throw new SchemaDefinitionError(`${path}.${keyword} must be a finite number`);
      }
    }
  }
}

function typeMatches(type: JsonSchemaType, value: unknown): boolean {
  switch (type) {
    case "object":
      return isPlainObject(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
  }
}

export function validateJson(schema: JsonSchema, value: unknown, maxErrors = 20): string[] {
  const errors: string[] = [];

  const visit = (current: JsonSchema, candidate: unknown, path: string): void => {
    if (errors.length >= maxErrors) return;
    if (!typeMatches(current.type, candidate)) {
      errors.push(`${path}: expected ${current.type}`);
      return;
    }
    if (current.enum !== undefined && !current.enum.includes(candidate as JsonPrimitive)) {
      errors.push(`${path}: must be one of ${current.enum.map((option) => JSON.stringify(option)).join(", ")}`);
    }

    if (current.type === "object") {
      const record = candidate as Record<string, unknown>;
      const properties = current.properties ?? {};
      for (const name of current.required ?? []) {
        if (!Object.hasOwn(record, name)) errors.push(`${path}.${name}: is required`);
      }
      for (const [name, child] of Object.entries(record)) {
        const childSchema = properties[name];
        if (childSchema) visit(childSchema, child, `${path}.${name}`);
        else if (current.additionalProperties === false) errors.push(`${path}.${name}: is not allowed`);
      }
    } else if (current.type === "array") {
      const items = candidate as unknown[];
      if (current.minItems !== undefined && items.length < current.minItems) {
        errors.push(`${path}: must contain at least ${current.minItems} items`);
      }
      if (current.maxItems !== undefined && items.length > current.maxItems) {
        errors.push(`${path}: must contain at most ${current.maxItems} items`);
      }
      items.forEach((item, index) => visit(current.items as JsonSchema, item, `${path}[${index}]`));
    } else if (current.type === "string") {
      const length = [...(candidate as string)].length;
      if (current.minLength !== undefined && length < current.minLength) {
        errors.push(`${path}: must be at least ${current.minLength} characters`);
      }
      if (current.maxLength !== undefined && length > current.maxLength) {
        errors.push(`${path}: must be at most ${current.maxLength} characters`);
      }
    } else if (current.type === "number" || current.type === "integer") {
      const number = candidate as number;
      if (current.minimum !== undefined && number < current.minimum) errors.push(`${path}: must be >= ${current.minimum}`);
      if (current.maximum !== undefined && number > current.maximum) errors.push(`${path}: must be <= ${current.maximum}`);
    }
  };

  visit(schema, value, "$");
  return errors;
}

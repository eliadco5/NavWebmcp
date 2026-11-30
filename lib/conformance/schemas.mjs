// The spec's JSON Schemas, read from the repository's spec/schemas/.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import Ajv from "ajv";

const here = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_DIR = path.join(here, "..", "..", "spec", "schemas");

export function schemaDir() {
  if (!existsSync(path.join(SCHEMA_DIR, "result.schema.json"))) throw new Error(`navwebmcp-conformance: the spec's schemas are missing (expected ${SCHEMA_DIR})`);
  return SCHEMA_DIR;
}

export async function loadSchemas() {
  const dir = schemaDir();
  // Draft-07, as the spec publishes. Formats are descriptive only: the kit checks shapes.
  const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });
  const cache = new Map();
  return {
    dir,
    errorCodes: JSON.parse(readFileSync(path.join(dir, "error-codes.json"), "utf8")).codes,
    validator(file) {
      if (!cache.has(file)) {
        const schema = JSON.parse(readFileSync(path.join(dir, file), "utf8"));
        delete schema.$schema;
        cache.set(file, ajv.compile(schema));
      }
      return cache.get(file);
    },
  };
}

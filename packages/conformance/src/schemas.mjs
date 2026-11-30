// The spec's JSON Schemas: from this package's schemas/ (copied in at pack
// time), else from the repository's spec/schemas/ when run from a checkout.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import Ajv from "ajv";

const here = path.dirname(fileURLToPath(import.meta.url));
const CANDIDATES = [path.join(here, "..", "schemas"), path.join(here, "..", "..", "..", "spec", "schemas")];

export function schemaDir() {
  const dir = CANDIDATES.find((d) => existsSync(path.join(d, "result.schema.json")));
  if (!dir) throw new Error("navwebmcp-conformance: the spec's schemas are missing (expected schemas/ next to src/)");
  return dir;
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

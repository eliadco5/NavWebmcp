// GET /spec/... — the NavWebMcp specification this server conforms to
// (NavWebMcp 2.14.0): /spec/SPEC.md and the JSON Schemas under /spec/schemas/.
// getCapabilities names it (`spec.path`). Public, cacheable, compiled into the
// bundle (lib/spec/files.generated.ts, `npm run gen:spec`).
import { SPEC_FILES } from "@/lib/spec/files.generated";

export const dynamic = "force-static";

export function generateStaticParams() {
  return [{ path: [] }, ...Object.keys(SPEC_FILES).map((f) => ({ path: f.split("/") }))];
}

const TYPES: Record<string, string> = { md: "text/markdown; charset=utf-8", json: "application/json; charset=utf-8" };

export async function GET(_req: Request, { params }: { params: Promise<{ path?: string[] }> }) {
  const parts = (await params).path ?? [];
  const file = parts.length ? parts.join("/") : "SPEC.md";
  const body = SPEC_FILES[file];
  if (body === undefined) return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain" } });
  const ext = file.split(".").pop() ?? "";
  return new Response(body, {
    headers: { "Content-Type": TYPES[ext] ?? "text/plain; charset=utf-8", "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*" },
  });
}

import { env } from "@/env";

// Search engines fetch this file to verify IndexNow submissions for this host.
export function GET() {
  if (!env.INDEXNOW_KEY) return new Response("Not found", { status: 404 });

  return new Response(env.INDEXNOW_KEY, {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

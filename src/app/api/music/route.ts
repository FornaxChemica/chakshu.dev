import { NextRequest, NextResponse } from "next/server";
import { getMusicPayload } from "../../../../lib/listenbrainz";

// OpenNext on Cloudflare rejects App Router `runtime = "edge"` unless the route is
// split into a separate edge function. Default/nodejs bundle still runs on Workers.
export const runtime = "nodejs";

const CACHE_CONTROL = "public, max-age=0, s-maxage=30, stale-while-revalidate=60";

function parseLimit(value: string | null, fallback: number, max: number) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), 1), max);
}

/** Cloudflare Workers Cache API (`caches.default`). Absent in plain `next dev`. */
function getEdgeCache(): Cache | null {
  try {
    const cachesObj = (globalThis as unknown as { caches?: { default?: Cache } }).caches;
    return cachesObj?.default ?? null;
  } catch {
    return null;
  }
}

export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const recentLimit = parseLimit(searchParams.get("recentLimit"), 25, 50);
  const artistLimit = parseLimit(searchParams.get("artistLimit"), 7, 25);

  // Stable key: pathname + the limits we actually use (ignore unrelated query noise).
  const cacheUrl = new URL(req.url);
  cacheUrl.search = "";
  cacheUrl.searchParams.set("recentLimit", String(recentLimit));
  cacheUrl.searchParams.set("artistLimit", String(artistLimit));
  const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });

  const edgeCache = getEdgeCache();
  if (edgeCache) {
    const hit = await edgeCache.match(cacheKey);
    if (hit) {
      const headers = new Headers(hit.headers);
      headers.set("X-Music-Cache", "HIT");
      return new NextResponse(hit.body, { status: hit.status, headers });
    }
  }

  try {
    const payload = await getMusicPayload({ recentLimit, artistLimit });
    const response = NextResponse.json(payload, {
      headers: {
        "Cache-Control": CACHE_CONTROL,
        "X-Music-Cache": "MISS",
      },
    });

    // Workers do not auto-cache Worker responses from Cache-Control alone.
    // Cache API stores per-colo for ~s-maxage so 30s polls share one upstream burst.
    if (edgeCache) {
      void edgeCache.put(cacheKey, response.clone()).catch(() => {});
    }

    return response;
  } catch (err) {
    const message = err instanceof Error ? err.message : "listenbrainz_error";
    return NextResponse.json(
      { error: message, source: "listenbrainz" },
      {
        status: 502,
        headers: {
          "Cache-Control": "public, max-age=0, s-maxage=10",
          "X-Music-Cache": "MISS",
        },
      },
    );
  }
}

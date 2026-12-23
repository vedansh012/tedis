import { prisma as db } from "@/server/db/prisma";

export const runtime = "nodejs";

/**
 * Largest slice served for one range request. Returning fewer bytes than
 * requested is allowed for 206 responses (RFC 9110 §15.3.7); the player just
 * asks for the next range. Keeps memory per viewer small.
 */
const MAX_RANGE_CHUNK = 1024 * 1024; // 1 MiB

/**
 * Serves stored media, with byte ranges so `<video>` seeking works. A range is
 * sliced inside Postgres, so only the requested bytes leave the database.
 */
export async function GET(req: Request, { params }: { params: Promise<{ name: string }> }) {
  const { name } = await params;

  const meta = await db.mediaObject.findUnique({
    where: { name },
    select: { contentType: true, size: true },
  });
  if (!meta) return new Response("Not found", { status: 404 });

  const { contentType, size } = meta;
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Accept-Ranges": "bytes",
    "Cache-Control": "public, max-age=31536000, immutable",
  };

  const match = /bytes=(\d*)-(\d*)/.exec(req.headers.get("range") ?? "");
  if (match && (match[1] || match[2])) {
    // "bytes=-500" means the last 500 bytes.
    const start = match[1] ? Number(match[1]) : Math.max(size - Number(match[2]), 0);
    const requestedEnd = match[1] && match[2] ? Number(match[2]) : size - 1;
    if (start > requestedEnd || start >= size) {
      return new Response("Range not satisfiable", {
        status: 416,
        headers: { "Content-Range": `bytes */${size}`, "Accept-Ranges": "bytes" },
      });
    }
    const end = Math.min(requestedEnd, size - 1, start + MAX_RANGE_CHUNK - 1);
    const rows = await db.$queryRaw<{ chunk: Uint8Array }[]>`
      SELECT substring("data" FROM ${start + 1}::int FOR ${end - start + 1}::int) AS chunk
      FROM "media_objects" WHERE "name" = ${name}`;
    if (!rows[0]) return new Response("Not found", { status: 404 });

    return new Response(new Uint8Array(rows[0].chunk), {
      status: 206,
      headers: {
        ...headers,
        "Content-Length": String(end - start + 1),
        "Content-Range": `bytes ${start}-${end}/${size}`,
      },
    });
  }

  const file = await db.mediaObject.findUnique({ where: { name }, select: { data: true } });
  if (!file) return new Response("Not found", { status: 404 });
  return new Response(new Uint8Array(file.data), {
    headers: { ...headers, "Content-Length": String(size) },
  });
}

import { randomBytes } from "node:crypto";
import sharp from "sharp";
import { prisma as db } from "@/server/db/prisma";
import {
  IMAGE_MIME,
  VIDEO_MIME,
  MAX_IMAGE_BYTES,
  MAX_VIDEO_BYTES,
  MAX_TOTAL_MEDIA_BYTES,
} from "@/features/media/constants";

/**
 * Media storage in Postgres, so uploads cost nothing: no object store, no card
 * on file. Bytes go in `media_objects` and are served by /api/media/[name].
 *
 * The free database is small, so total media is capped (MAX_TOTAL_MEDIA_BYTES)
 * to stop uploads from filling it and blocking every other write.
 *
 * Security: images are decoded + re-encoded through sharp (magic-byte
 * validation + EXIF strip); size and MIME allow-lists are enforced before we
 * touch the bytes.
 */
const PUBLIC_PREFIX = "/api/media";

/** True when `url` is one of our own media paths. Rejects off-site URLs. */
export function isTrustedMediaUrl(url: string): boolean {
  return url.startsWith(`${PUBLIC_PREFIX}/`);
}

export interface StoredMedia {
  url: string;
  type: "IMAGE" | "VIDEO";
  width?: number;
  height?: number;
  thumbnailUrl?: string;
}

export type UploadError = "UNSUPPORTED_TYPE" | "TOO_LARGE" | "INVALID_FILE" | "STORAGE_FULL";

function filename(ext: string): string {
  return `${Date.now().toString(36)}_${randomBytes(9).toString("hex")}.${ext}`;
}

class StorageFullError extends Error {}

/** Save the bytes and return the public URL. */
async function persist(name: string, data: Buffer, contentType: string): Promise<string> {
  const used = await db.mediaObject.aggregate({ _sum: { size: true } });
  if ((used._sum.size ?? 0) + data.byteLength > MAX_TOTAL_MEDIA_BYTES) throw new StorageFullError();

  await db.mediaObject.create({
    data: { name, contentType, size: data.byteLength, data: new Uint8Array(data) },
    select: { name: true }, // don't read the bytes straight back
  });
  return `${PUBLIC_PREFIX}/${name}`;
}

async function storeImage(buffer: Buffer): Promise<StoredMedia> {
  // sharp throws if the bytes aren't a valid image → treated as INVALID_FILE.
  const pipeline = sharp(buffer, { failOn: "truncated" })
    .rotate() // honour EXIF orientation, then strip it
    .resize({ width: 1600, height: 1600, fit: "inside", withoutEnlargement: true });

  const { data, info } = await pipeline
    .webp({ quality: 82 })
    .toBuffer({ resolveWithObject: true });

  const url = await persist(filename("webp"), data, "image/webp");
  return { url, type: "IMAGE", width: info.width, height: info.height };
}

async function storeVideo(buffer: Buffer, mime: string): Promise<StoredMedia> {
  const ext = VIDEO_MIME[mime]!;
  const url = await persist(filename(ext), buffer, mime);
  return { url, type: "VIDEO" };
}

/**
 * Validate + store one uploaded file. Returns a discriminated result so the
 * route can map failures to precise HTTP statuses.
 */
export async function storeUpload(
  buffer: Buffer,
  mime: string,
): Promise<{ ok: true; media: StoredMedia } | { ok: false; error: UploadError }> {
  const isImage = mime in IMAGE_MIME;
  const isVideo = mime in VIDEO_MIME;
  if (!isImage && !isVideo) return { ok: false, error: "UNSUPPORTED_TYPE" };

  const limit = isImage ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES;
  if (buffer.byteLength > limit) return { ok: false, error: "TOO_LARGE" };

  try {
    const media = isImage ? await storeImage(buffer) : await storeVideo(buffer, mime);
    return { ok: true, media };
  } catch (err) {
    if (err instanceof StorageFullError) return { ok: false, error: "STORAGE_FULL" };
    console.error("[media] upload failed", err);
    return { ok: false, error: "INVALID_FILE" };
  }
}

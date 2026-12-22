import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { textResult } from "../utils/mcp-result.js";
import type { ToolClient } from "./register.js";

// Base64 adds a third, and MCP stdio clients drop messages over 10 MiB.
export const MAX_ASSET_BYTES = 7 * 1024 * 1024;

const ASSET_ID = /^[\w-]+$/;
const ASSET_URL =
  /^(?:(?:https?:)?\/\/[^?#]+)?\/api\/asset\/([\w-]+)\/?(?:[?#].*)?$/i;

const IMAGE_MIME_TYPES = new Map([
  ["image/png", "image/png"],
  ["image/jpeg", "image/jpeg"],
  ["image/jpg", "image/jpeg"],
  ["image/gif", "image/gif"],
  ["image/webp", "image/webp"],
]);

/** Only the ID is used, so a pasted URL can never choose the request host. */
function parseAssetId(asset: string): string {
  const id = ASSET_ID.test(asset) ? asset : asset.match(ASSET_URL)?.[1];
  if (!id) {
    throw new Error("Expected an asset ID or a /api/asset/<id> URL.");
  }
  return id;
}

async function readCapped(response: Response): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Leaving the loop by throwing cancels the rest of the download.
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_ASSET_BYTES) {
      throw new Error("Image is larger than the 7 MiB get_asset limit.");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function getAsset(
  client: ToolClient,
  asset: string,
): Promise<CallToolResult> {
  const id = parseAssetId(asset);
  const response = await client.fetch(`/api/asset/${id}`);
  const contentType =
    response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ??
    "";
  const mimeType = IMAGE_MIME_TYPES.get(contentType);

  if (!mimeType) {
    await response.body?.cancel();
    return textResult({
      id,
      contentType,
      size: Number(response.headers.get("content-length")) || null,
      message:
        "This asset is not a PNG, JPEG, GIF, or WebP image, so its content is not returned.",
    });
  }

  const data = (await readCapped(response)).toString("base64");
  return { content: [{ type: "image", data, mimeType }] };
}

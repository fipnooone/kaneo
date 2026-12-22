import {
  ReadBuffer,
  serializeMessage,
} from "@modelcontextprotocol/sdk/shared/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { KaneoClient } from "../kaneo/client.js";
import { MAX_ASSET_BYTES } from "./get-asset.js";
import { registerTools } from "./register.js";

const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

function setup(response: () => Response) {
  const apiFetch = vi.fn(async (_url: string, _init?: RequestInit) =>
    response(),
  );
  vi.stubGlobal("fetch", apiFetch);
  const client = new KaneoClient({
    baseUrl: "https://kaneo.test",
    auth: { usingApiKey: true, getAccessToken: async () => "key-1" } as never,
  });
  let handler: ((args: unknown) => Promise<unknown>) | undefined;
  registerTools(
    {
      registerTool: (name, _config, callback) => {
        if (name === "get_asset") handler = callback;
      },
    },
    { client },
  );
  return {
    apiFetch,
    // Parsing with the SDK schema proves clients will accept the result.
    call: async (asset: string) =>
      CallToolResultSchema.parse(await handler?.({ asset })),
  };
}

function image(contentType: string, bytes = pngBytes) {
  return new Response(bytes, { headers: { "content-type": contentType } });
}

afterEach(() => vi.unstubAllGlobals());

describe("get_asset", () => {
  it.each([
    ["bare ID", "asset-1"],
    ["relative URL", "/api/asset/asset-1"],
    ["absolute URL", "https://kaneo.example.com/api/asset/asset-1?v=2#top"],
    ["foreign host", "https://user:pass@evil.example/api/asset/asset-1"],
    ["protocol-relative foreign host", "//evil.example/api/asset/asset-1"],
  ])("requests only the configured instance for a %s", async (_name, input) => {
    const { apiFetch, call } = setup(() => image("image/png"));

    expect((await call(input)).isError).not.toBe(true);
    expect(apiFetch).toHaveBeenCalledOnce();
    const [url, init] = apiFetch.mock.calls[0];
    expect(url).toBe("https://kaneo.test/api/asset/asset-1");
    expect(new Headers(init?.headers).get("authorization")).toBe(
      "Bearer key-1",
    );
  });

  it.each([
    "https://kaneo.example.com/api/task/task-1",
    "/api/asset/..%2Ftask%2Ftask-1",
    "/api/asset/asset-1/../../task/task-1",
    "../task/task-1",
    "https://",
  ])("rejects %s without sending the credential anywhere", async (input) => {
    const { apiFetch, call } = setup(() => image("image/png"));

    expect((await call(input)).isError).toBe(true);
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it.each([
    ["image/png", "image/png"],
    ["image/jpeg", "image/jpeg"],
    ["image/jpg", "image/jpeg"],
    ["image/gif", "image/gif"],
    ["IMAGE/WEBP; charset=binary", "image/webp"],
  ])("returns %s as %s image content", async (contentType, mimeType) => {
    const { call } = setup(() => image(contentType));

    expect((await call("asset-1")).content).toEqual([
      { type: "image", data: "iVBORw==", mimeType },
    ]);
  });

  it.each(["application/octet-stream", "image/avif"])(
    "describes %s instead of downloading it",
    async (contentType) => {
      const cancel = vi.fn();
      const { call } = setup(
        () =>
          new Response(new ReadableStream({ cancel }), {
            headers: { "content-type": contentType, "content-length": "2048" },
          }),
      );

      const result = await call("asset-1");

      expect(result.isError).not.toBe(true);
      expect(result.content).toHaveLength(1);
      const [content] = result.content;
      if (content.type !== "text") throw new Error("Expected text content");
      expect(JSON.parse(content.text)).toMatchObject({
        id: "asset-1",
        contentType,
        size: 2048,
      });
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["missing", {}],
    ["understated", { "content-length": "10" }],
  ])(
    "stops reading past the cap when the declared length is %s",
    async (_name, headers: Record<string, string>) => {
      const chunk = new Uint8Array(1024 * 1024);
      const cancel = vi.fn();
      let sent = 0;
      const { call } = setup(
        () =>
          new Response(
            new ReadableStream({
              pull(controller) {
                sent += chunk.byteLength;
                controller.enqueue(chunk);
              },
              cancel,
            }),
            { headers: { "content-type": "image/png", ...headers } },
          ),
      );

      const result = await call("asset-1");

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: expect.stringContaining("7 MiB") },
      ]);
      expect(cancel).toHaveBeenCalledOnce();
      // The stream may buffer one chunk beyond the one that crossed the cap.
      expect(sent).toBeLessThanOrEqual(MAX_ASSET_BYTES + 2 * chunk.byteLength);
    },
  );

  it("delivers a 7 MiB image intact through default SDK stdio framing", async () => {
    const bytes = Buffer.alloc(7 * 1024 * 1024, "ABC");
    const { call } = setup(() => image("image/png", bytes));
    const result = await call("asset-1");
    const message = serializeMessage({ jsonrpc: "2.0", id: 1, result });
    const stdio = new ReadBuffer();
    stdio.append(Buffer.from(message));
    // 7 MiB is 2,446,677 "ABC" groups plus one trailing "A".
    const data = `${"QUJD".repeat(2_446_677)}QQ==`;
    expect(stdio.readMessage()).toMatchObject({
      result: { content: [{ type: "image", data, mimeType: "image/png" }] },
    });
  });

  it("reports the API's reason when access is denied", async () => {
    const { call } = setup(() =>
      Response.json(
        { message: "Insufficient asset permissions" },
        { status: 403 },
      ),
    );

    const result = await call("asset-1");

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      {
        type: "text",
        text: expect.stringContaining("Insufficient asset permissions"),
      },
    ]);
  });
});

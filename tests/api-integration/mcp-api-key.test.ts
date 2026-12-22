import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import {
  HeadObjectCommand,
  S3Client,
} from "../../apps/api/node_modules/@aws-sdk/client-s3";
import { auth } from "../../apps/api/src/auth";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { signUpWithSession } from "./helpers/auth-session";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
} from "./helpers/fixtures";

const { readObject } = vi.hoisted(() => ({
  readObject: vi.fn(async () => ({
    body: new Uint8Array([1, 2, 3]),
    contentType: "image/png",
    contentLength: 3,
  })),
}));
vi.mock("../../apps/api/src/storage/s3", async (original) => ({
  ...(await original<object>()),
  getPrivateObject: readObject,
}));

const versions = ["2025-06-18", "2026-07-28"];

async function fixture(
  permissions: Record<string, string[]> = { project: ["read"] },
) {
  const { app } = createApp();
  const { user, workspace } = await createWorkspaceMember();
  const key = await auth.api.createApiKey({
    body: { userId: user.id, permissions },
  });
  const originalFetch = globalThis.fetch;
  const forwarded: Headers[] = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin !== "http://127.0.0.1:1337")
      return originalFetch(input, init);
    forwarded.push(new Headers(init?.headers));
    return app.request(`${url.pathname}${url.search}`, init);
  });
  return { app, user, workspace, key, forwarded };
}

function request(
  version: string,
  headers: Record<string, string>,
  name = "whoami",
  args = {},
) {
  return new Request("http://localhost/api/mcp", {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-method": "tools/call",
      "mcp-name": name,
      "mcp-protocol-version": version,
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        ...(version === "2026-07-28"
          ? {
              _meta: {
                "io.modelcontextprotocol/protocolVersion": version,
                "io.modelcontextprotocol/clientInfo": {
                  name: "integration",
                  version: "1",
                },
                "io.modelcontextprotocol/clientCapabilities": {},
              },
            }
          : {}),
      },
    }),
  });
}

async function result(response: Response) {
  expect(response.status).toBe(200);
  const text = await response.text();
  const data = text
    .split("\n")
    .find((line) => line.startsWith("data: "))
    ?.slice(6);
  return (
    JSON.parse(data ?? text) as {
      result: {
        isError?: boolean;
        content: Array<{
          type: string;
          text: string;
          data?: string;
          mimeType?: string;
        }>;
      };
    }
  ).result;
}

beforeEach(async () => {
  await resetTestDatabase();
  readObject.mockClear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe.each(versions)("MCP API-key transport %s", (version) => {
  it.each(["x-api-key", "authorization"])(
    "forwards %s unchanged, charges once and enforces scope",
    async (header) => {
      const { app, user, workspace, key, forwarded } = await fixture();
      await db
        .update(schema.apikeyTable)
        .set({ remaining: 2 })
        .where(eq(schema.apikeyTable.id, key.id));
      const headers = {
        [header]: header === "authorization" ? `Bearer ${key.key}` : key.key,
      };
      const whoami = await result(await app.request(request(version, headers)));
      expect(whoami.isError).not.toBe(true);
      expect(JSON.parse(whoami.content[0].text)).toMatchObject({
        id: user.id,
        name: user.name,
        email: user.email,
      });
      expect(forwarded).toHaveLength(1);
      expect(forwarded[0].get("x-api-key")).toBe(key.key);
      expect(forwarded[0].has("authorization")).toBe(false);
      const [saved] = await db
        .select()
        .from(schema.apikeyTable)
        .where(eq(schema.apikeyTable.id, key.id));
      expect(saved.remaining).toBe(1);
      const denied = await result(
        await app.request(
          request(version, headers, "create_project", {
            workspaceId: workspace.id,
            name: "Forbidden",
            icon: "Folder",
            slug: "forbidden",
          }),
        ),
      );
      expect(denied.isError).toBe(true);
      expect(denied.content[0].text).toMatch(/insufficient.*scope/i);
      expect(
        await db
          .select()
          .from(schema.projectTable)
          .where(eq(schema.projectTable.workspaceId, workspace.id)),
      ).toEqual([]);
    },
  );

  it.each(["invalid", "expired", "disabled", "banned", "quota", "rate"])(
    "rejects %s keys at preflight",
    async (state) => {
      const { app, user, key, forwarded } = await fixture();
      if (state === "banned") {
        await db
          .update(schema.userTable)
          .set({ banned: true })
          .where(eq(schema.userTable.id, user.id));
      } else {
        const updates: Partial<typeof schema.apikeyTable.$inferInsert> = {};
        if (state === "expired")
          updates.expiresAt = new Date(Date.now() - 1000);
        if (state === "disabled") updates.enabled = false;
        if (state === "quota")
          Object.assign(updates, {
            remaining: 0,
            refillAmount: 10,
            refillInterval: 60_000,
            lastRefillAt: new Date(),
          });
        if (state === "rate")
          Object.assign(updates, {
            rateLimitEnabled: true,
            rateLimitMax: 1,
            requestCount: 1,
            lastRequest: new Date(),
            rateLimitTimeWindow: 60_000,
          });
        if (state !== "invalid")
          await db
            .update(schema.apikeyTable)
            .set(updates)
            .where(eq(schema.apikeyTable.id, key.id));
      }
      for (const headers of [
        { "x-api-key": state === "invalid" ? "unknown" : key.key },
        {
          authorization: `Bearer ${state === "invalid" ? "unknown" : key.key}`,
        },
      ]) {
        const response = await app.request(request(version, headers));
        expect(response.status).toBe(
          state === "quota" || state === "rate" ? 429 : 401,
        );
        if (response.status === 429)
          expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(
            0,
          );
        if (state === "rate") {
          expect(response.headers.get("x-ratelimit-limit")).toBe("1");
          expect(response.headers.get("x-ratelimit-remaining")).toBe("0");
        }
      }
      expect(forwarded).toHaveLength(0);
    },
  );

  it.each([
    { permissions: { task: ["read"] }, allowed: true },
    { permissions: { project: ["read"] }, allowed: false },
  ])(
    "reads a private asset only when the key grants task:read ($allowed)",
    async ({ permissions, allowed }) => {
      const { app, user, workspace, key, forwarded } =
        await fixture(permissions);
      const { project } = await createProjectFixture({
        workspaceId: workspace.id,
      });
      const [asset] = await db
        .insert(schema.assetTable)
        .values({
          workspaceId: workspace.id,
          projectId: project.id,
          objectKey: randomUUID(),
          filename: "private.png",
          mimeType: "image/png",
          size: 3,
          surface: "description",
          createdBy: user.id,
        })
        .returning();
      expect((await app.request(`/api/asset/${asset.id}`)).status).toBe(401);

      const read = await result(
        await app.request(
          request(version, { "x-api-key": key.key }, "get_asset", {
            asset: `https://elsewhere.example/api/asset/${asset.id}`,
          }),
        ),
      );

      expect(forwarded).toHaveLength(1);
      expect(forwarded[0].get("x-api-key")).toBe(key.key);
      if (allowed) {
        expect(read.isError).not.toBe(true);
        expect(read.content).toEqual([
          { type: "image", data: "AQID", mimeType: "image/png" },
        ]);
      } else {
        expect(read.isError).toBe(true);
        expect(read.content[0].text).toMatch(/insufficient.*permission/i);
        expect(readObject).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    { permissions: { task: ["read", "update"] }, allowed: true },
    { permissions: { task: ["read"] }, allowed: false },
  ])(
    "uploads a task image only when the key grants task:update ($allowed)",
    async ({ permissions, allowed }) => {
      vi.stubEnv("S3_ENDPOINT", "https://storage.example.test");
      vi.stubEnv("S3_BUCKET", "local-test-bucket");
      vi.stubEnv("S3_ACCESS_KEY_ID", "local-test-key");
      vi.stubEnv("S3_SECRET_ACCESS_KEY", "local-test-secret");
      const send = vi
        .spyOn(S3Client.prototype, "send")
        .mockResolvedValue({ ContentLength: 3, ContentType: "image/png" });
      const { app, user, workspace, key } = await fixture(permissions);
      const { project } = await createProjectFixture({
        workspaceId: workspace.id,
      });
      const [task] = await db
        .insert(schema.taskTable)
        .values({ title: "Upload task", projectId: project.id })
        .returning();
      const call = async (name: string, args: object) =>
        result(
          await app.request(
            request(version, { "x-api-key": key.key }, name, args),
          ),
        );
      const file = {
        taskId: task.id,
        filename: "shot.png",
        contentType: "image/png",
        size: 3,
        surface: "comment",
      };

      const created = await call("create_task_image_upload", file);
      if (!allowed) {
        const finalized = await call("finalize_task_image_upload", {
          ...file,
          key: "any",
        });
        for (const denied of [created, finalized]) {
          expect(denied.isError).toBe(true);
          expect(denied.content[0].text).toMatch(/insufficient.*scope/i);
        }
        expect(send).not.toHaveBeenCalled();
        return;
      }

      const upload = JSON.parse(created.content[0].text);
      expect(new URL(upload.uploadUrl).origin).toBe(
        "https://storage.example.test",
      );
      expect(upload.headers).toEqual({ "Content-Type": "image/png" });
      // The bytes go straight to storage, so issuing a URL must not touch it.
      expect(send).not.toHaveBeenCalled();

      const finalized = await call("finalize_task_image_upload", {
        ...file,
        key: upload.key,
      });
      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls[0][0]).toBeInstanceOf(HeadObjectCommand);
      const stored = JSON.parse(finalized.content[0].text);
      expect(await db.select().from(schema.assetTable)).toEqual([
        expect.objectContaining({
          id: stored.id,
          taskId: task.id,
          objectKey: upload.key,
          surface: "comment",
          createdBy: user.id,
        }),
      ]);
      expect((await call("get_asset", { asset: stored.url })).content).toEqual([
        { type: "image", data: "AQID", mimeType: "image/png" },
      ]);
    },
  );

  it("accepts a session bearer but never lets a cookie rescue absent, empty or mixed credentials", async () => {
    const { app } = await fixture();
    const { cookies, userId } = await signUpWithSession(app, {
      email: "mcp@example.com",
      name: "MCP user",
    });
    const session = await auth.api.getSession({
      headers: new Headers({ cookie: cookies }),
    });
    if (!session) throw new Error("Expected test session");
    const authorization = `Bearer ${session.session.token}`;
    const whoami = await result(
      await app.request(request(version, { authorization })),
    );
    expect(whoami.isError).not.toBe(true);
    expect(JSON.parse(whoami.content[0].text)).toMatchObject({ id: userId });
    const rejected: Record<string, string>[] = [
      {},
      { "x-api-key": "" },
      { authorization: "" },
      { authorization: "Bearer unknown" },
      { authorization, "x-api-key": "" },
      { authorization: "", "x-api-key": "unknown" },
      { authorization, "x-api-key": "unknown" },
    ];
    for (const headers of rejected) {
      expect(
        (await app.request(request(version, { cookie: cookies, ...headers })))
          .status,
      ).toBe(401);
    }
  });
});

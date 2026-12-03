import { assert, it } from "@effect/vitest";
import { Session } from "@opencode/client/effect";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { describe } from "vite-plus/test";

import * as OpenCode2Client from "./OpenCode2Client.ts";

const INFO_BODY = '{"version":"2.0.18","pid":4242,"urls":[],"paths":{"tmp":"/tmp"}}';

const authorizationFor = (password: string | Redacted.Redacted) => {
  const seen: Array<string | undefined> = [];
  const layerCapturing = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        seen.push(request.headers.authorization);
        return HttpClientResponse.fromWeb(
          request,
          new Response(INFO_BODY, { headers: { "content-type": "application/json" } }),
        );
      }),
    ),
  );
  return Effect.gen(function* () {
    const opencode = yield* OpenCode2Client.OpenCode2Client;
    const { client } = yield* opencode.connect({ baseUrl: "http://127.0.0.1:4096", password });
    yield* client.server.info();
    return seen[0];
  }).pipe(Effect.provide(OpenCode2Client.layer.pipe(Layer.provide(layerCapturing))));
};

const utf8Basic = (password: string) =>
  `Basic ${Buffer.from(`opencode:${password}`, "utf8").toString("base64")}`;

describe("OpenCode2Client authorization", () => {
  // OpenCode requires UTF-8 Basic auth; btoa rejects or misencodes non-ASCII.
  it.effect("encodes non-ASCII passwords as UTF-8", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* authorizationFor("pässwörd"), utf8Basic("pässwörd"));
      assert.strictEqual(yield* authorizationFor("pass€word"), utf8Basic("pass€word"));
      assert.strictEqual(yield* authorizationFor(Redacted.make("pässwörd")), utf8Basic("pässwörd"));
    }),
  );
});

describe("OpenCode2Client event subscription", () => {
  it.effect("times out and cancels a subscription with no response headers", () =>
    Effect.gen(function* () {
      const cancelled = yield* Deferred.make<void>();
      const transport = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          assert.strictEqual(request.url, "http://127.0.0.1:4096/api/event");
          return Effect.never.pipe(Effect.ensuring(Deferred.succeed(cancelled, undefined)));
        }),
      );
      const opencode = yield* OpenCode2Client.OpenCode2Client.pipe(
        Effect.provide(OpenCode2Client.layer.pipe(Layer.provide(transport))),
      );
      const { events } = yield* opencode.connect({
        baseUrl: "http://127.0.0.1:4096",
        password: "test-password",
      });
      const opening = yield* events.pipe(Effect.flip, Effect.forkScoped);

      yield* TestClock.adjust("10 seconds");
      assert.isTrue(yield* Deferred.isDone(cancelled));
      const error = yield* Fiber.join(opening);
      assert.strictEqual(error._tag, "HttpClientError");
      assert.strictEqual(error.reason._tag, "TransportError");
      assert.isTrue(Cause.isTimeoutError(error.cause));
    }).pipe(Effect.scoped),
  );
});

const previous = {
  id: "msg_repro088",
  type: "synthetic",
  text: "Fixture message 88",
  time: { created: 1088 },
};

const compaction = (fields: Record<string, unknown>) => ({
  type: "compaction",
  id: "msg_repro089",
  time: { created: 1089 },
  reason: "manual",
  summary: "Fixture compaction",
  ...fields,
});

const listHistory = (messages: ReadonlyArray<unknown>) =>
  Effect.gen(function* () {
    const transport = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          assert.include(request.url, "/api/session/ses_repro/message");
          return HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify({ data: messages, cursor: {} }), {
              headers: { "content-type": "application/json" },
            }),
          );
        }),
      ),
    );
    const opencode = yield* OpenCode2Client.OpenCode2Client.pipe(
      Effect.provide(OpenCode2Client.layer.pipe(Layer.provide(transport))),
    );
    const { client } = yield* opencode.connect({
      baseUrl: "http://127.0.0.1:4096",
      password: "test-password",
    });
    return yield* client.message.list({ sessionID: Session.ID.make("ses_repro"), order: "asc" });
  });

describe("OpenCode2Client message history", () => {
  it.effect.each([
    { status: "running", shape: "native keepID", fields: { metadata: { keepID: previous.id } } },
    { status: "completed", shape: "native keepID", fields: { metadata: { keepID: previous.id } } },
    { status: "running", shape: "native without metadata", fields: {} },
    { status: "completed", shape: "native without metadata", fields: {} },
    {
      status: "completed",
      shape: "legacy metadata",
      fields: { metadata: { recent: previous.id } },
    },
    { status: "running", shape: "top-level", fields: { recent: previous.id } },
  ] as const)("decodes a $status compaction in the $shape format", ({ status, fields }) =>
    Effect.gen(function* () {
      const history = yield* listHistory([previous, compaction({ status, ...fields })]);

      assert.deepStrictEqual(
        history.data.map((message) => message.id),
        [previous.id, "msg_repro089"],
      );
      assert.deepInclude(history.data[1], {
        type: "compaction",
        status,
        summary: "Fixture compaction",
        recent:
          "metadata" in fields && "recent" in fields.metadata ? previous.id : (fields.recent ?? ""),
      });
    }),
  );

  it.effect.each([
    { field: "recent", fields: { status: "completed", recent: 42 } },
    { field: "reason", fields: { status: "completed", reason: "scheduled", recent: previous.id } },
  ] as const)("keeps a compaction with an invalid $field an error", ({ field, fields }) =>
    Effect.gen(function* () {
      const error = yield* listHistory([compaction(fields)]).pipe(Effect.flip);

      assert.strictEqual(error._tag, "ClientError");
      assert.isTrue(Schema.isSchemaError(error.cause));
      assert.include(String(error.cause), field);
    }),
  );
});

const usageApi = (respond: (request: HttpClientRequest.HttpClientRequest) => Response) =>
  Effect.gen(function* () {
    const opencode = yield* OpenCode2Client.make.pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, respond(request))),
        ),
      ),
    );
    return yield* opencode.connect({
      baseUrl: "https://remote.example/prefix",
      password: "secret",
    });
  });

const usageBody = (go: unknown) => ({
  location: { directory: "/remote/project" },
  data: {
    workspace: {
      id: "wrk_1",
      name: "Default",
      usageURL: "https://opencode.ai/console/wrk_1/activity/overview",
    },
    ...(go === undefined ? {} : { go }),
    budgets: [],
  },
});

describe("OpenCode2Client usage limits", () => {
  it.effect("reads Go usage from the connected workspace", () =>
    Effect.gen(function* () {
      const seen: Array<{
        url: string;
        authorization: string | undefined;
        params: Array<readonly [string, string]>;
      }> = [];
      const api = yield* usageApi((request) => {
        seen.push({
          url: request.url,
          authorization: request.headers.authorization,
          params: Array.from(request.urlParams, ([key, value]) => [key, String(value)] as const),
        });
        return Response.json(
          usageBody({
            rolling: { percent: 23, limited: false, resetsAt: 1793491200000 },
            weekly: { percent: 99, limited: true, resetsAt: 1793491200000 },
            monthly: { percent: 150, limited: false, resetsAt: 1793491200000 },
          }),
        );
      });
      const limits = yield* api.usageLimits("/remote/project");
      assert.deepStrictEqual(seen, [
        {
          url: "https://remote.example/prefix/api/experimental/usage/limits",
          authorization: utf8Basic("secret"),
          params: [["location[directory]", "/remote/project"]],
        },
      ]);
      assert.strictEqual(limits?.unavailable, undefined);
      assert.deepStrictEqual(
        limits?.windows.map(({ id, kind, usedPercent, windowDurationMins }) => ({
          id,
          kind,
          usedPercent,
          windowDurationMins,
        })),
        [
          { id: "go_rolling", kind: "session", usedPercent: 23, windowDurationMins: 300 },
          { id: "go_weekly", kind: "weekly", usedPercent: 100, windowDurationMins: 10080 },
          { id: "go_monthly", kind: "monthly", usedPercent: 100, windowDurationMins: undefined },
        ],
      );
      assert.deepStrictEqual(limits?.externalUsage, {
        label: "Default",
        url: "https://opencode.ai/console/wrk_1/activity/overview",
      });
    }),
  );

  it.effect("distinguishes missing endpoints, signed out, and failed probes", () =>
    Effect.gen(function* () {
      for (const [status, body, reason] of [
        [404, {}, undefined],
        [405, {}, undefined],
        [200, { location: { directory: "/remote" }, data: null }, "unsupported"],
        [200, usageBody(undefined), "unsupported"],
        [503, {}, "probeFailed"],
        [401, {}, "probeFailed"],
        [200, { data: { workspace: {} } }, "probeFailed"],
      ] as const) {
        const api = yield* usageApi(() => Response.json(body, { status }));
        const result = yield* api.usageLimits("/remote");
        if (reason === undefined) assert.strictEqual(result, undefined);
        else assert.strictEqual(result?.unavailable?.reason, reason);
      }
    }),
  );

  it.effect("treats an older server's HTML fallback as a missing endpoint", () =>
    Effect.gen(function* () {
      const api = yield* usageApi(
        () =>
          new Response("<!doctype html><title>OpenCode</title>", {
            headers: { "content-type": "text/html; charset=utf-8" },
          }),
      );
      assert.strictEqual(yield* api.usageLimits("/remote"), undefined);
    }),
  );

  it.effect("rejects non-HTTP workspace usage links", () =>
    Effect.gen(function* () {
      for (const url of [
        "not a URL",
        "javascript:alert(1)",
        "custom-app://usage",
        "file:///tmp/x",
      ]) {
        const api = yield* usageApi(() =>
          Response.json({
            ...usageBody({
              rolling: { percent: 1, limited: false, resetsAt: 1793491200000 },
              weekly: { percent: 1, limited: false, resetsAt: 1793491200000 },
              monthly: { percent: 1, limited: false, resetsAt: 1793491200000 },
            }),
            data: {
              ...usageBody(undefined).data,
              workspace: { id: "wrk_1", name: "Default", usageURL: url },
            },
          }),
        );
        const limits = yield* api.usageLimits("/remote");
        assert.strictEqual(limits?.externalUsage, undefined);
      }
    }),
  );
});

import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

const Instant = Schema.Finite.check(
  Schema.isBetween({ minimum: -8640000000000000, maximum: 8640000000000000 }),
);
const Meter = Schema.Struct({
  percent: Schema.Finite,
  limited: Schema.Boolean,
  resetsAt: Instant,
});
const ResponseBody = Schema.Struct({
  location: Schema.Struct({ directory: Schema.String }),
  data: Schema.NullOr(
    Schema.Struct({
      workspace: Schema.Struct({
        id: Schema.String,
        name: Schema.optionalKey(Schema.String),
        usageURL: Schema.String,
      }),
      go: Schema.optionalKey(Schema.Struct({ rolling: Meter, weekly: Meter, monthly: Meter })),
    }),
  ),
});

const resetTime = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

export const readServerUsageLimits = Effect.fn("OpenCode2Client.usageLimits")(function* (
  directory: string,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  return yield* Effect.gen(function* () {
    const response = yield* HttpClient.get("/api/experimental/usage/limits", {
      urlParams: { "location[directory]": directory },
    });
    if (
      response.status === 404 ||
      response.status === 405 ||
      (response.status === 200 &&
        response.headers["content-type"]?.split(";")[0]?.trim() === "text/html")
    )
      return undefined;
    const body = yield* HttpClientResponse.filterStatusOk(response).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(ResponseBody)),
    );
    if (body.data === null)
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: "No OpenCode Console workspace is signed in.",
      });
    const { go, workspace } = body.data;
    const usageURL = URL.parse(workspace.usageURL);
    const externalUsage =
      usageURL?.protocol === "http:" || usageURL?.protocol === "https:"
        ? { externalUsage: { label: workspace.name?.trim() || workspace.id, url: usageURL.href } }
        : {};
    if (!go)
      return {
        ...makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" }),
        ...externalUsage,
      };
    const windows: ServerProviderUsageWindow[] = [];
    for (const [key, kind, label, duration] of [
      ["rolling", "session", "Session", 300],
      ["weekly", "weekly", "Weekly", 10080],
      ["monthly", "monthly", "Monthly", undefined],
    ] as const) {
      const meter = go[key];
      windows.push({
        id: `go_${key}`,
        kind,
        label: `Go · ${label}`,
        usedPercent: meter.limited ? 100 : clampPercent(meter.percent),
        resetsAt: resetTime(meter.resetsAt),
        ...(duration === undefined ? {} : { windowDurationMins: duration }),
      });
    }
    return { ...makeUsageLimits({ checkedAt, windows }), ...externalUsage };
  }).pipe(
    Effect.timeout("5 seconds"),
    Effect.orElseSucceed(() =>
      makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "OpenCode could not read workspace usage.",
      }),
    ),
  );
});

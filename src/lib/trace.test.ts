import { describe, expect, it, vi } from "vitest";
import type { Hit } from "./search";
import { buildOtlpPayload, langfuseConfig, recordAskTrace, recordFeedbackScore, traceIdFor, type AskTrace } from "./trace";

const hit = (docId: string, heading: string, score: number): Hit => ({
  chunk: { chunkId: `${docId}#${heading}`, docId, docTitle: docId, heading, text: "本文" },
  score,
});

const base: AskTrace = {
  question: "カラー剤が切れたら？",
  answer: "店長に報告します [1]",
  noAnswer: false,
  decidedBy: "ai",
  hits: [hit("02_薬剤の取り扱い.md", "3. 在庫と発注", 0.61234), hit("05_衛生管理.md", "1. 道具", 0.3)],
  threshold: 0.2,
  embedder: "local:bigram",
  answerer: "fake",
  timing: { start: 1_000, searched: 1_200, end: 1_900 },
  tags: ["eval"],
};

describe("langfuseConfig", () => {
  it("鍵が2つそろっていなければ送らない", () => {
    expect(langfuseConfig({})).toBeNull();
    expect(langfuseConfig({ LANGFUSE_PUBLIC_KEY: "pk-lf-1" })).toBeNull();
    expect(langfuseConfig({ LANGFUSE_SECRET_KEY: "sk" })).toBeNull();
  });

  it("pk-lf- の公開鍵なら Basic 認証。送り先の既定はクラウド版で、末尾の / は落とす", () => {
    expect(langfuseConfig({ LANGFUSE_PUBLIC_KEY: "pk-lf-1", LANGFUSE_SECRET_KEY: "sk" })?.baseUrl).toBe("https://cloud.langfuse.com");
    const c = langfuseConfig({ LANGFUSE_PUBLIC_KEY: "pk-lf-1", LANGFUSE_SECRET_KEY: "sk", LANGFUSE_BASE_URL: "https://jp.cloud.langfuse.com/" });
    expect(c?.baseUrl).toBe("https://jp.cloud.langfuse.com");
    expect(c?.headers).toEqual({ authorization: `Basic ${Buffer.from("pk-lf-1:sk").toString("base64")}`, "x-langfuse-ingestion-version": "4" });
  });

  it("プロジェクトIDなら Bearer 認証＋langfuse-project-id", () => {
    const want = { authorization: "Bearer sk", "langfuse-project-id": "cmx1", "x-langfuse-ingestion-version": "4" };
    expect(langfuseConfig({ LANGFUSE_PUBLIC_KEY: "cmx1", LANGFUSE_SECRET_KEY: "sk" })?.headers).toEqual(want);
    expect(langfuseConfig({ LANGFUSE_PUBLIC_KEY: "pk-lf-1", LANGFUSE_PROJECT_ID: "cmx1", LANGFUSE_SECRET_KEY: "sk" })?.headers).toEqual(want);
  });
});

describe("buildOtlpPayload", () => {
  let n = 0;
  const ids = { trace: () => "t".repeat(32), span: () => `s${++n}`.padStart(16, "0") };
  const spansOf = (t: AskTrace) => buildOtlpPayload(t, ids).resourceSpans[0].scopeSpans[0].spans;
  const attrOf = (s: { attributes: { key: string; value: unknown }[] }, k: string) => s.attributes.find((a) => a.key === k)?.value;

  it("AIが答えたときは ask・search・answer の3つを作り、同じ trace にぶら下げる", () => {
    const spans = spansOf(base);
    expect(spans.map((s) => s.name)).toEqual(["ask", "search", "answer"]);
    expect(new Set(spans.map((s) => s.traceId)).size).toBe(1);
    expect(spans[1].parentSpanId).toBe(spans[0].spanId);
    expect(spans[2].parentSpanId).toBe(spans[0].spanId);
    expect(attrOf(spans[2], "langfuse.observation.type")).toEqual({ stringValue: "generation" });
    expect(attrOf(spans[2], "langfuse.observation.model.name")).toEqual({ stringValue: "fake" });
    expect(spans[2].startTimeUnixNano).toBe("1200000000");
    expect(spans[2].endTimeUnixNano).toBe("1900000000");
    const out = JSON.parse((attrOf(spans[1], "langfuse.observation.output") as { stringValue: string }).stringValue);
    expect(out).toMatchObject({ topScore: 0.6123, passedFilter: true });
    expect(attrOf(spans[0], "langfuse.trace.tags")).toEqual({ arrayValue: { values: [{ stringValue: "eval" }] } });
  });

  it("ふるい分けで答えなかったときは回答の記録を作らない", () => {
    expect(spansOf({ ...base, decidedBy: "filter", noAnswer: true }).map((s) => s.name)).toEqual(["ask", "search"]);
  });
});

describe("recordAskTrace", () => {
  const env = { LANGFUSE_PUBLIC_KEY: "pk-lf-1", LANGFUSE_SECRET_KEY: "sk" };

  it("鍵がなければ通信しない", async () => {
    const f = vi.fn();
    expect(await recordAskTrace(base, f as unknown as typeof fetch, {})).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  it("OpenTelemetry の受け口に1回だけ送る", async () => {
    const f = vi.fn(async () => new Response("{}", { status: 200 }));
    expect(await recordAskTrace(base, f as unknown as typeof fetch, env)).toBe(true);
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://cloud.langfuse.com/api/public/otel/v1/traces");
    expect(JSON.parse(String(init.body)).resourceSpans[0].scopeSpans[0].spans).toHaveLength(3);
  });

  it("送れなくても例外にしない（回答を止めない）", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const f = vi.fn(async () => {
      throw new Error("network");
    });
    expect(await recordAskTrace(base, f as unknown as typeof fetch, env)).toBe(false);
    warn.mockRestore();
  });
});

describe("traceIdFor", () => {
  it("質問IDから毎回同じ32桁の16進を作る", () => {
    expect(traceIdFor("q#a")).toMatch(/^[0-9a-f]{32}$/);
    expect(traceIdFor("q#a")).toBe(traceIdFor("q#a"));
    expect(traceIdFor("q#a")).not.toBe(traceIdFor("q#b"));
  });

  it("決めた trace ID を記録に使う", () => {
    const spans = buildOtlpPayload({ ...base, traceId: traceIdFor("q#a") }).resourceSpans[0].scopeSpans[0].spans;
    expect(spans.every((s) => s.traceId === traceIdFor("q#a"))).toBe(true);
  });
});

describe("recordFeedbackScore", () => {
  const env = { LANGFUSE_PUBLIC_KEY: "cmx1", LANGFUSE_SECRET_KEY: "sk", LANGFUSE_BASE_URL: "https://jp.cloud.langfuse.com" };

  it("鍵がなければ通信しない", async () => {
    const f = vi.fn();
    expect(await recordFeedbackScore("t1", true, f as unknown as typeof fetch, {})).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  it("点数の受け口に helpful を 1/0 で送り、IDを固定して付け直しを上書きにする", async () => {
    const f = vi.fn(async () => new Response("{}", { status: 200 }));
    expect(await recordFeedbackScore("t1", false, f as unknown as typeof fetch, env)).toBe(true);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://jp.cloud.langfuse.com/api/public/scores");
    expect(JSON.parse(String(init.body))).toEqual({ id: "t1-helpful", traceId: "t1", name: "helpful", value: 0, dataType: "BOOLEAN" });
    expect((init.headers as Record<string, string>)["langfuse-project-id"]).toBe("cmx1");
  });

  it("送れなくても例外にしない", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const f = vi.fn(async () => new Response("bad", { status: 500 }));
    expect(await recordFeedbackScore("t1", true, f as unknown as typeof fetch, env)).toBe(false);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

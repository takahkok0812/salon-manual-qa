import { describe, expect, it, vi } from "vitest";
import type { Hit } from "./search";
import { buildIngestionBatch, langfuseConfig, recordAskTrace, type AskTrace } from "./trace";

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
    expect(langfuseConfig({ LANGFUSE_PUBLIC_KEY: "pk" })).toBeNull();
  });

  it("送り先の既定はクラウド版で、末尾の / は落とす", () => {
    expect(langfuseConfig({ LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk" })?.baseUrl).toBe("https://cloud.langfuse.com");
    const c = langfuseConfig({ LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk", LANGFUSE_BASE_URL: "https://us.cloud.langfuse.com/" });
    expect(c?.baseUrl).toBe("https://us.cloud.langfuse.com");
    expect(c?.auth).toBe(`Basic ${Buffer.from("pk:sk").toString("base64")}`);
  });
});

describe("buildIngestionBatch", () => {
  let n = 0;
  const id = () => `id${++n}`;

  it("AIが答えたときは trace・検索・回答の3件を作り、検索の点数と時間を残す", () => {
    const { batch } = buildIngestionBatch(base, id);
    expect(batch.map((e) => e.type)).toEqual(["trace-create", "span-create", "generation-create"]);
    const traceId = batch[0].body.id;
    expect(batch[1].body.traceId).toBe(traceId);
    expect(batch[2].body.traceId).toBe(traceId);
    expect(batch[1].body.output).toMatchObject({ topScore: 0.6123, passedFilter: true });
    expect(batch[2].body).toMatchObject({ model: "fake", startTime: new Date(1_200).toISOString(), endTime: new Date(1_900).toISOString() });
    expect(batch[0].body.tags).toEqual(["eval"]);
  });

  it("ふるい分けで答えなかったときは回答の記録を作らない", () => {
    const { batch } = buildIngestionBatch({ ...base, decidedBy: "filter", noAnswer: true }, id);
    expect(batch.map((e) => e.type)).toEqual(["trace-create", "span-create"]);
  });
});

describe("recordAskTrace", () => {
  const env = { LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk" };

  it("鍵がなければ通信しない", async () => {
    const f = vi.fn();
    expect(await recordAskTrace(base, f as unknown as typeof fetch, {})).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  it("取り込みAPIに1回だけ送る", async () => {
    const f = vi.fn(async () => new Response("{}", { status: 207 }));
    expect(await recordAskTrace(base, f as unknown as typeof fetch, env)).toBe(true);
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://cloud.langfuse.com/api/public/ingestion");
    expect(JSON.parse(String(init.body)).batch).toHaveLength(3);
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

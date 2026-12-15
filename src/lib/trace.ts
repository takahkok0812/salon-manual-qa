import { randomUUID } from "node:crypto";
import type { Hit } from "./search";

/**
 * 質問1回ぶんの記録を Langfuse に送る（任意）。LANGFUSE_PUBLIC_KEY と LANGFUSE_SECRET_KEY があるときだけ送る。
 * どの区切りが何点で取れ、AIが何を答えたか、どこに時間がかかったかを後から追うため。
 * SDK は使わず、公開の取り込みAPI（/api/public/ingestion）に1回まとめて送る。
 * 送れなくても回答は止めない（失敗はログに出すだけ）。
 */
export type AskTrace = {
  question: string;
  answer: string;
  noAnswer: boolean;
  decidedBy: "filter" | "ai";
  hits: Hit[];
  threshold: number;
  embedder: string;
  answerer: string;
  /** 各段階の開始・終了（ミリ秒） */
  timing: { start: number; searched: number; end: number };
  /** live（画面の質問）・eval（評価）など */
  tags?: string[];
  /** 個人を特定しない属性だけ（ロールなど） */
  metadata?: Record<string, string>;
};

const TIMEOUT_MS = 1500;

type Env = Record<string, string | undefined>;

export function langfuseConfig(env: Env = process.env): { baseUrl: string; auth: string } | null {
  const pk = env.LANGFUSE_PUBLIC_KEY;
  const sk = env.LANGFUSE_SECRET_KEY;
  if (!pk || !sk) return null;
  const baseUrl = (env.LANGFUSE_BASE_URL ?? "https://cloud.langfuse.com").replace(/\/+$/, "");
  return { baseUrl, auth: `Basic ${Buffer.from(`${pk}:${sk}`).toString("base64")}` };
}

/** Langfuse の取り込みAPIに送る1回ぶんのイベント（trace・検索の span・回答の generation）を作る。 */
export function buildIngestionBatch(t: AskTrace, id: () => string = randomUUID) {
  const traceId = id();
  const iso = (ms: number) => new Date(ms).toISOString();
  const sources = t.hits.map((h, i) => ({ n: i + 1, doc: h.chunk.docId, heading: h.chunk.heading, score: Number(h.score.toFixed(4)) }));
  const events: { id: string; timestamp: string; type: string; body: Record<string, unknown> }[] = [
    {
      id: id(),
      timestamp: iso(t.timing.start),
      type: "trace-create",
      body: {
        id: traceId,
        name: "ask",
        timestamp: iso(t.timing.start),
        input: { question: t.question },
        output: { answer: t.answer, noAnswer: t.noAnswer, decidedBy: t.decidedBy },
        tags: t.tags ?? [],
        metadata: { ...t.metadata, embedder: t.embedder, answerer: t.answerer, threshold: t.threshold },
      },
    },
    {
      id: id(),
      timestamp: iso(t.timing.start),
      type: "span-create",
      body: {
        id: id(),
        traceId,
        name: "search",
        startTime: iso(t.timing.start),
        endTime: iso(t.timing.searched),
        input: { question: t.question },
        output: { sources, topScore: sources[0]?.score ?? 0, passedFilter: t.decidedBy === "ai" },
      },
    },
  ];
  if (t.decidedBy === "ai") {
    events.push({
      id: id(),
      timestamp: iso(t.timing.searched),
      type: "generation-create",
      body: {
        id: id(),
        traceId,
        name: "answer",
        model: t.answerer,
        startTime: iso(t.timing.searched),
        endTime: iso(t.timing.end),
        input: { question: t.question, sources: sources.map((s) => `[${s.n}] ${s.doc} / ${s.heading}`) },
        output: t.answer,
      },
    });
  }
  return { batch: events };
}

export async function recordAskTrace(t: AskTrace, fetchImpl: typeof fetch = fetch, env: Env = process.env): Promise<boolean> {
  const cfg = langfuseConfig(env);
  if (!cfg) return false;
  try {
    const res = await fetchImpl(`${cfg.baseUrl}/api/public/ingestion`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: cfg.auth },
      body: JSON.stringify(buildIngestionBatch(t)),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) console.warn(`Langfuse への記録に失敗：${res.status}`);
    return res.ok;
  } catch (e) {
    console.warn(`Langfuse への記録に失敗：${String(e)}`);
    return false;
  }
}

import { createHash, randomBytes } from "node:crypto";
import type { Hit } from "./search";

/**
 * 質問1回ぶんの記録を Langfuse に送る（任意）。LANGFUSE_PUBLIC_KEY と LANGFUSE_SECRET_KEY があるときだけ送る。
 * どの区切りが何点で取れ、AIが何を答えたか、どこに時間がかかったかを後から追うため。
 * SDK は使わず、OpenTelemetry の受け口（/api/public/otel/v1/traces、OTLP/HTTP の JSON）に1回まとめて送る。
 * 旧来の /api/public/ingestion は Langfuse Cloud で 2026-11-16 に廃止された（410 が返る）。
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
  /** 決めておいた trace ID（32桁の16進）。あとで👍👎の点数を同じ記録に付けるために使う。 */
  traceId?: string;
};

const TIMEOUT_MS = 1500;

type Env = Record<string, string | undefined>;

/**
 * 認証は2通りに対応する。
 * - LANGFUSE_PUBLIC_KEY が pk-lf- で始まる：公開鍵と秘密鍵の Basic 認証
 * - それ以外（新しい画面が出す .env の値＝プロジェクトID）または LANGFUSE_PROJECT_ID がある：秘密鍵の Bearer 認証＋プロジェクトID
 */
export function langfuseConfig(env: Env = process.env): { baseUrl: string; headers: Record<string, string> } | null {
  const pk = env.LANGFUSE_PUBLIC_KEY;
  const sk = env.LANGFUSE_SECRET_KEY;
  const projectId = env.LANGFUSE_PROJECT_ID || (pk && !pk.startsWith("pk-lf-") ? pk : undefined);
  if (!sk || (!pk && !projectId)) return null;
  const baseUrl = (env.LANGFUSE_BASE_URL ?? "https://cloud.langfuse.com").replace(/\/+$/, "");
  const headers: Record<string, string> = projectId
    ? { authorization: `Bearer ${sk}`, "langfuse-project-id": projectId }
    : { authorization: `Basic ${Buffer.from(`${pk}:${sk}`).toString("base64")}` };
  return { baseUrl, headers: { ...headers, "x-langfuse-ingestion-version": "4" } };
}

type AttrValue = { stringValue: string } | { doubleValue: number } | { boolValue: boolean } | { arrayValue: { values: { stringValue: string }[] } };
type Attr = { key: string; value: AttrValue };

function attr(key: string, v: string | number | boolean | string[]): Attr {
  if (Array.isArray(v)) return { key, value: { arrayValue: { values: v.map((s) => ({ stringValue: s })) } } };
  if (typeof v === "number") return { key, value: { doubleValue: v } };
  if (typeof v === "boolean") return { key, value: { boolValue: v } };
  return { key, value: { stringValue: v } };
}

/** 質問IDから trace ID を決める（同じ質問IDなら必ず同じ値。保存しなくても点数を結びつけられる）。 */
export const traceIdFor = (questionId: string) => createHash("sha256").update(questionId).digest("hex").slice(0, 32);

const hex = (bytes: number) => randomBytes(bytes).toString("hex");
const nanos = (ms: number) => `${BigInt(Math.round(ms)) * BigInt(1_000_000)}`;
const json = (v: unknown) => JSON.stringify(v);

/** 1回の質問を OTLP の span 3つ（ask・search・answer）にする。answer は AI が答えたときだけ。 */
export function buildOtlpPayload(t: AskTrace, ids: { trace: () => string; span: () => string } = { trace: () => hex(16), span: () => hex(8) }) {
  const traceId = t.traceId ?? ids.trace();
  const rootId = ids.span();
  const sources = t.hits.map((h, i) => ({ n: i + 1, doc: h.chunk.docId, heading: h.chunk.heading, score: Number(h.score.toFixed(4)) }));
  const traceAttrs = [
    attr("langfuse.trace.name", "ask"),
    attr("langfuse.trace.tags", t.tags ?? []),
    attr("langfuse.trace.metadata.embedder", t.embedder),
    attr("langfuse.trace.metadata.answerer", t.answerer),
    attr("langfuse.trace.metadata.threshold", String(t.threshold)),
    ...Object.entries(t.metadata ?? {}).map(([k, v]) => attr(`langfuse.trace.metadata.${k}`, v)),
  ];
  const span = (name: string, spanId: string, parent: string | undefined, start: number, end: number, attributes: Attr[]) => ({
    traceId,
    spanId,
    ...(parent ? { parentSpanId: parent } : {}),
    name,
    kind: 1,
    startTimeUnixNano: nanos(start),
    endTimeUnixNano: nanos(end),
    attributes: [...traceAttrs, ...attributes],
    status: {},
  });
  const spans = [
    span("ask", rootId, undefined, t.timing.start, t.timing.end, [
      attr("langfuse.observation.type", "chain"),
      attr("langfuse.observation.input", json({ question: t.question })),
      attr("langfuse.observation.output", json({ answer: t.answer, noAnswer: t.noAnswer, decidedBy: t.decidedBy })),
    ]),
    span("search", ids.span(), rootId, t.timing.start, t.timing.searched, [
      attr("langfuse.observation.type", "retriever"),
      attr("langfuse.observation.input", json({ question: t.question })),
      attr("langfuse.observation.output", json({ sources, topScore: sources[0]?.score ?? 0, passedFilter: t.decidedBy === "ai" })),
    ]),
  ];
  if (t.decidedBy === "ai") {
    spans.push(
      span("answer", ids.span(), rootId, t.timing.searched, t.timing.end, [
        attr("langfuse.observation.type", "generation"),
        attr("langfuse.observation.model.name", t.answerer),
        attr("langfuse.observation.input", json({ question: t.question, sources: sources.map((s) => `[${s.n}] ${s.doc} / ${s.heading}`) })),
        attr("langfuse.observation.output", t.answer),
      ]),
    );
  }
  return {
    resourceSpans: [
      {
        resource: { attributes: [attr("service.name", "salon-manual-qa")] },
        scopeSpans: [{ scope: { name: "salon-manual-qa" }, spans }],
      },
    ],
  };
}

/**
 * 回答への👍👎を、その質問の記録に点数（helpful：1 か 0）として付ける。
 * 点数の受け口（/api/public/scores）は旧取り込みAPIの廃止の対象外。点数のIDを trace ごとに固定し、付け直しは上書きにする。
 */
export async function recordFeedbackScore(
  traceId: string,
  helpful: boolean,
  fetchImpl: typeof fetch = fetch,
  env: Env = process.env,
): Promise<boolean> {
  const cfg = langfuseConfig(env);
  if (!cfg) return false;
  try {
    const res = await fetchImpl(`${cfg.baseUrl}/api/public/scores`, {
      method: "POST",
      headers: { "content-type": "application/json", ...cfg.headers },
      body: JSON.stringify({ id: `${traceId}-helpful`, traceId, name: "helpful", value: helpful ? 1 : 0, dataType: "BOOLEAN" }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) console.warn(`Langfuse への点数の記録に失敗：${res.status} ${(await res.text().catch(() => "")).slice(0, 200)}`);
    return res.ok;
  } catch (e) {
    console.warn(`Langfuse への点数の記録に失敗：${String(e)}`);
    return false;
  }
}

export async function recordAskTrace(t: AskTrace, fetchImpl: typeof fetch = fetch, env: Env = process.env): Promise<boolean> {
  const cfg = langfuseConfig(env);
  if (!cfg) return false;
  try {
    const res = await fetchImpl(`${cfg.baseUrl}/api/public/otel/v1/traces`, {
      method: "POST",
      headers: { "content-type": "application/json", ...cfg.headers },
      body: JSON.stringify(buildOtlpPayload(t)),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) console.warn(`Langfuse への記録に失敗：${res.status} ${(await res.text().catch(() => "")).slice(0, 200)}`);
    return res.ok;
  } catch (e) {
    console.warn(`Langfuse への記録に失敗：${String(e)}`);
    return false;
  }
}

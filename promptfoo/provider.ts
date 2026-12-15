/**
 * promptfoo から呼ぶ回答側。画面の「自由に質問」と同じ ask()（検索→ふるい分け→AIの回答）をそのまま使う。
 * 使うモデルや埋め込みは画面と同じ環境変数（EMBEDDER・ANSWER_PROVIDER・ANSWER_MODEL_ID）で切り替える。
 */
import { createAnswerer } from "../src/lib/answer";
import { ask } from "../src/lib/ask";
import { createEmbedder } from "../src/lib/embed";
import type { StoredChunk } from "../src/lib/search";
import { loadIndex } from "../scripts/build-index";

const embedder = createEmbedder();
const answerer = createAnswerer();
let items: Promise<StoredChunk[]> | undefined;

export default class SalonManualQaProvider {
  id() {
    return `salon-manual-qa（${answerer.name}／${embedder.name}）`;
  }

  async callApi(question: string) {
    items ??= loadIndex(embedder.name);
    const started = Date.now();
    const res = await ask(question, { items: await items, embedder, answerer, trace: { tags: ["eval"] } });
    return {
      output: res.answer,
      latencyMs: Date.now() - started,
      metadata: {
        decidedBy: res.decidedBy,
        noAnswer: res.noAnswer,
        sources: res.sources.map((s) => `[${s.n}] ${s.docTitle} / ${s.heading}`),
      },
    };
  }
}

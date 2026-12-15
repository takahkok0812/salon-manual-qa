/**
 * samples/eval/questions.json から promptfoo のテストを作る（質問セットは1か所だけで管理する）。
 *   記載なし … 決まり文句（NO_ANSWER）を返したか
 *   答えあり … 決まり文句を返していないか、根拠の番号 [n] を付けたか、
 *              PROMPTFOO_GRADER があれば、answer_points の要点を満たし、資料にない手順を足していないかをAIに採点させる
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { EvalQuestion } from "../src/lib/evaluate";
import { NO_ANSWER } from "../src/lib/prompt";

type Assertion = { type: string; value?: string; provider?: string; metric?: string };

export default function generateTests() {
  const file = path.join(process.cwd(), "samples", "eval", "questions.json");
  const { questions } = JSON.parse(readFileSync(file, "utf8")) as { questions: EvalQuestion[] };
  const grader = process.env.PROMPTFOO_GRADER;

  return questions.map((q) => {
    const assert: Assertion[] = [];
    if (q.type === "no_answer") {
      assert.push({ type: "contains", value: NO_ANSWER, metric: "記載なしと答えた" });
    } else {
      assert.push({ type: "not-contains", value: NO_ANSWER, metric: "答えた" });
      assert.push({ type: "regex", value: "\\[\\d+\\]", metric: "根拠の番号がある" });
      if (grader) {
        assert.push({
          type: "llm-rubric",
          provider: grader,
          metric: "要点を満たす",
          value: [
            "社内マニュアルへの質問に対する回答を採点してください。",
            `質問：${q.question}`,
            "次の要点がすべて回答に含まれていれば合格です（言い回しは違ってよい）。",
            ...q.answer_points.map((p) => `- ${p}`),
            "要点にない手順や心構えを付け足している場合は不合格にしてください。",
          ].join("\n"),
        });
      }
    }
    return { description: `${q.id} ${q.type === "answerable" ? "答えあり" : "記載なし"}`, vars: { question: q.question }, assert };
  });
}

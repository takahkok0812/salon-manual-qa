---
name: rag-eval
description: 検索や回答の作り方（分割・用語集・しきい値・プロンプト・モデル）を変えたあと、評価を回して前回との差を表にまとめるときに使う。
---

# RAGの評価を回して差をまとめる

この手順は、`src/lib/chunk.ts`・`search.ts`・`prompt.ts`・`samples/glossary.json`・`samples/manuals/` を変えたとき、またはモデルを切り替えたときに使う。

## 1. 変える前の数字を確かめる

- README の「評価の結果と、そこから決めたこと」の表が、いまの基準値。
- `.data/eval-latest.md` があれば、前回の実行結果として読む（`.data/` はコミットしない）。

## 2. 検索の評価（順位）

```bash
npm run index   # 分割や用語集を変えたときは必ず作り直す
npm run eval
```

- AWSにつながらないときは `EMBEDDER=local` を付ける。ただし簡易版の数字は README の表（Titan）と比べない。
- 見る数字：上位3件の正解率、外した問題、答えありの最小類似度と記載なしの最大類似度、用語集のあり・なしで順位が下がった質問。

## 3. 回答の評価（中身）

```bash
ANSWER_MODEL_ID=<npm run models で出たID> PROMPTFOO_GRADER=bedrock:<採点に使うモデルID> npm run eval:answers
```

- 記載なしは決まり文句を返したか、答えありは根拠の番号を付けたか、要点（`answer_points`）を満たし、資料にない手順を足していないかを見る。
- `PROMPTFOO_GRADER` がなければ要点の採点は飛ばす（費用がかからない）。
- 結果は `.data/promptfoo-latest.html`。過去の実行との比較は `npm run eval:view`。
- LANGFUSE_PUBLIC_KEY・LANGFUSE_SECRET_KEY があれば、1問ずつの検索結果と回答が tags=eval で Langfuse に残る。

## 4. まとめ方

次の表を作って報告する。数字は実行結果からそのまま写し、推測で埋めない。

| | 変更前 | 変更後 |
|---|---|---|
| 上位3件の正解率（答えあり） | | |
| 外した問題 | | |
| 記載なしと答えた（記載なしの問題数中） | | |
| 要点を満たした（答えありの問題数中） | | |

- 下がった項目があれば、どの質問で何が変わったか（順位・類似度・回答の文）を1行ずつ書く。
- 良くなって採用するときは、README の表に1行足し、「そこから決めたこと」に理由を書く。
- 評価の質問の期待値を変えたときは、`eval-question` の手順に従う。

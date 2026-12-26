export type Chunk = {
  /** 文書ファイル名（例: 01_予約・受付.md） */
  docId: string;
  /** 文書のタイトル（# 見出し） */
  docTitle: string;
  /** 区切りの見出し（## 見出し） */
  heading: string;
  /** 本文（見出しを除く） */
  text: string;
  /** docId と heading から作る一意なID（同じ見出しが2回目以降に出たら ~2, ~3 … を付ける） */
  chunkId: string;
  /** 箇条書き1項目の区切りのとき、元になった見出しの区切りのID（検索ではこの親の全文をAIに渡す） */
  parentId?: string;
  /** ログインした人がアップロードした文書のとき、その人のID（その人の質問にだけ使う）。サンプルは空 */
  owner?: string;
  /** アップロードした文書の区切りが消える時刻（UNIX秒）。DynamoDB の TTL */
  expiresAt?: number;
};

/**
 * Markdownの文書を「## 見出し」ごとに分割する。
 * 冒頭の注記（> で始まる行）は検索の邪魔になるので本文から外す。
 * 1つの区切りが maxChars を超える場合は、段落の切れ目でさらに分ける。
 */
export function splitMarkdown(docId: string, markdown: string, maxChars = 800): Chunk[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const titleLine = lines.find((l) => l.startsWith("# "));
  const docTitle = titleLine ? titleLine.slice(2).trim() : docId;

  const sections: { heading: string; body: string[] }[] = [];
  for (const line of lines) {
    if (line.startsWith("## ")) {
      sections.push({ heading: line.slice(3).trim(), body: [] });
    } else if (sections.length > 0 && !line.startsWith("> ")) {
      sections.at(-1)!.body.push(line);
    }
  }

  const chunks: Chunk[] = [];
  const used = new Set<string>();
  for (const s of sections) {
    const text = s.body.join("\n").trim();
    if (!text) continue;
    const parts = splitByLength(text, maxChars);
    parts.forEach((part, i) => {
      const suffix = parts.length > 1 ? `#${i + 1}` : "";
      chunks.push({
        docId,
        docTitle,
        heading: s.heading,
        text: part,
        chunkId: uniqueId(`${docId}::${s.heading}${suffix}`, used),
      });
    });
  }
  return chunks;
}

/** base がすでに使われていれば ~2, ~3 … を付けて、重ならないIDにする（保存先のキーなので、重なると取り込みが失敗する）。 */
function uniqueId(base: string, used: Set<string>): string {
  let id = base;
  for (let n = 2; used.has(id); n++) id = `${base}~${n}`;
  used.add(id);
  return id;
}

function splitByLength(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const paragraphs = text.split(/\n{2,}/);
  const out: string[] = [];
  let current = "";
  for (const p of paragraphs) {
    if (current && current.length + p.length + 2 > maxChars) {
      out.push(current);
      current = p;
    } else {
      current = current ? `${current}\n\n${p}` : p;
    }
  }
  if (current) out.push(current);
  return out;
}

/**
 * 見出しの区切りに加えて、箇条書き1項目ごとの小さな区切りも作る（検索用）。
 * 見出しの中に話題が複数あると、1項目の話題が他に埋もれて検索で拾えないため。
 * 小さな区切りで探し、AIには親の区切り（見出しの全文）を渡す（search.ts の topSections）。
 */
export function withLineChunks(chunks: Chunk[]): Chunk[] {
  const out: Chunk[] = [];
  const used = new Set(chunks.map((c) => c.chunkId));
  for (const c of chunks) {
    out.push(c);
    const items = splitBulletItems(c.text);
    if (items.length < 2) continue;
    items.forEach((text, i) => out.push({ ...c, text, chunkId: uniqueId(`${c.chunkId}::${i + 1}`, used), parentId: c.chunkId }));
  }
  return out;
}

/** 行頭の「- 」「1. 」で始まる項目に分ける。字下げされた続きの行は直前の項目に含める。 */
function splitBulletItems(text: string): string[] {
  const items: string[] = [];
  for (const line of text.split("\n")) {
    if (/^(-|\d+\.)\s/.test(line)) items.push(line);
    else if (/^\s+\S/.test(line) && items.length > 0) items[items.length - 1] += `\n${line}`;
  }
  return items;
}

export type GlossaryTerm = { term: string; aliases: string[] };

/**
 * 埋め込みに渡す文字列。見出しを先頭に付けて、短い区切りでも意味が伝わるようにする。
 * 用語集の用語を含む区切りには、関連語を書き足す（「店販品」の区切りが「シャンプー」の質問で見つかるように）。
 */
export function toEmbeddingInput(chunk: Chunk, glossary: GlossaryTerm[] = []): string {
  const base = `${chunk.docTitle} / ${chunk.heading}\n${chunk.text}`;
  const related = glossary.filter((g) => chunk.text.includes(g.term)).flatMap((g) => g.aliases);
  return related.length > 0 ? `${base}\n（関連語：${[...new Set(related)].join("、")}）` : base;
}

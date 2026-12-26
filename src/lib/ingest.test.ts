import { BatchWriteCommand, ScanCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it } from "vitest";
import { BigramEmbedder } from "./embed";
import { buildItems, replaceDocChunks } from "./ingest";

const TABLE = "chunks";
type Request = { PutRequest?: { Item: { chunkId: string; docId: string } }; DeleteRequest?: { Key: { chunkId: string } } };

/** DynamoDB の代わり。1回の書き込みに同じキーが2つあると、本物と同じように全体を断る。 */
class FakeTable {
  rows = new Map<string, { chunkId: string; docId: string }>();
  /** 保存（Put）を何回失敗させるか */
  failPuts = 0;
  /** 1回の書き込みで受け付ける件数（残りは UnprocessedItems で返す） */
  accept = 25;
  client = { send: async (cmd: unknown) => this.send(cmd) } as unknown as DynamoDBDocumentClient;

  private send(cmd: unknown) {
    if (cmd instanceof ScanCommand) {
      const docId = cmd.input.ExpressionAttributeValues?.[":d"];
      return { Items: [...this.rows.values()].filter((r) => r.docId === docId).map(({ chunkId }) => ({ chunkId })) };
    }
    if (!(cmd instanceof BatchWriteCommand)) throw new Error("想定外の呼び出し");
    const reqs = cmd.input.RequestItems![TABLE] as Request[];
    const keys = reqs.map((r) => r.PutRequest?.Item.chunkId ?? r.DeleteRequest!.Key.chunkId);
    if (new Set(keys).size !== keys.length) throw new Error("Provided list of item keys contains duplicates");
    if (reqs[0].PutRequest && this.failPuts > 0) {
      this.failPuts--;
      throw new Error("保存に失敗");
    }
    for (const r of reqs.slice(0, this.accept)) {
      if (r.PutRequest) this.rows.set(r.PutRequest.Item.chunkId, r.PutRequest.Item);
      else this.rows.delete(r.DeleteRequest!.Key.chunkId);
    }
    const rest = reqs.slice(this.accept);
    return { UnprocessedItems: rest.length > 0 ? { [TABLE]: rest } : {} };
  }
}

const V1 = "# 規程\n## 手順\n- a\n- b\n## 廃止\n- x\n- y";
const V2 = "# 規程\n## 手順\n- a\n- b\n## 注意\n- c\n- d\n## 返品\n- e\n- f\n## 注意\n- g\n- h";
const build = (md: string) => buildItems("rule.md", md, new BigramEmbedder());

describe("replaceDocChunks", () => {
  it("同じ見出しが2つある版に更新でき、前の版だけにあった区切りは消える", async () => {
    const t = new FakeTable();
    await replaceDocChunks(t.client, TABLE, "rule.md", await build(V1));
    const v2 = await build(V2);
    await replaceDocChunks(t.client, TABLE, "rule.md", v2);
    expect([...t.rows.keys()].sort()).toEqual(v2.map((i) => i.chunkId).sort());
  });

  it("新しい版の保存に失敗しても、前の版は残る", async () => {
    const t = new FakeTable();
    await replaceDocChunks(t.client, TABLE, "rule.md", await build(V1));
    const before = [...t.rows.keys()];
    t.failPuts = 1;
    await expect(replaceDocChunks(t.client, TABLE, "rule.md", await build(V2))).rejects.toThrow("保存に失敗");
    expect([...t.rows.keys()]).toEqual(before);
  });

  it("一度で書き込めなかった分は送り直し、書き込めないままなら前の版を消さずに失敗にする", async () => {
    const t = new FakeTable();
    const v1 = await build(V1);
    await replaceDocChunks(t.client, TABLE, "rule.md", v1);
    t.accept = 4;
    const v2 = await build(V2);
    await replaceDocChunks(t.client, TABLE, "rule.md", v2);
    expect(t.rows.size).toBe(v2.length);
    t.accept = 0;
    await expect(replaceDocChunks(t.client, TABLE, "rule.md", v1)).rejects.toThrow("書き込めない区切り");
    expect(t.rows.size).toBe(v2.length);
  });
});

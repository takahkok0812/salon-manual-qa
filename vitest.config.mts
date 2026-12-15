import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // mobile/ の tsconfig は expo を継承していて、ルートの npm ci では解決できない。
  // 変換には常にルートの tsconfig を使う（mobile 側の型チェックは mobile で行う）。
  tsconfig: path.resolve(import.meta.dirname, "tsconfig.json"),
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
  test: {
    include: ["src/**/*.test.ts", "functions/**/*.test.ts", "mobile/src/**/*.test.ts"],
    environment: "node",
  },
});

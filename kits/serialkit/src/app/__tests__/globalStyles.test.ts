import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const appVuePath = resolve(here, "../App.vue");
const baseCssPath = resolve(here, "../styles/base.css");

describe("serialkit 全局样式契约", () => {
  /**
   * 回归背景：serialkit 曾被 apps/web 通过 `index.ts` 懒加载渲染，
   * 而 tokens.css / base.css 只在独立入口 main.ts 里 import，
   * 导致嵌入后 --color-* / --radius / body 背景全缺失，页面看起来「样式没加载」。
   * 因此样式必须由被导出的根组件 App.vue 引入，两条入口都才拿得到。
   */
  it("App.vue 引入全局设计令牌与基础样式", () => {
    const source = readFileSync(appVuePath, "utf8");
    expect(source).toContain("./styles/tokens.css");
    expect(source).toContain("./styles/base.css");
  });

  /**
   * App.vue 会随 index.ts 进入宿主 apps/web 的模块图，所以 base.css
   * 里任何未限定作用域的选择器都会泄漏到整个 weblink 站点（宿主有自己的浅色主题）。
   */
  it("base.css 不含未限定的 html / body / #app 选择器", () => {
    const css = readFileSync(baseCssPath, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

    const selectors = css
      .split("}")
      .map((block) => block.split("{")[0] ?? "")
      .flatMap((selectorText) => selectorText.split(","))
      .map((part) => part.trim())
      .filter(Boolean);

    const unscoped = selectors.filter((part) =>
      ["html", "body", "#app"].some((tag) => part === tag || part.startsWith(`${tag} `) || part.startsWith(`${tag}.`) || part.startsWith(`${tag}[`)),
    );

    expect(unscoped).toEqual([]);
  });
});
